/**
 * Research workbench service: tasks, forks, skills, workflows.
 *
 * All state is plain JSON in the local database (see db.js). The service is the
 * only writer, so every action goes through one place where fork relations and
 * stage history stay consistent.
 */
import { copyFileSync, cpSync, mkdirSync, readFileSync, readdirSync, existsSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { newId, nowIso } from './db.js'
import { makeT, normalizeLang, LANG_LABELS, LANGS } from './i18n.js'
import { auditStage } from './audit.js'
import {
  appendGateLog,
  appendProjectEvent,
  loadProjectRun,
  projectStateSummary,
  writeProjectState,
} from './project-state.js'
import {
  TOGGLES,
  applyToggleChanges,
  normalizeToggles,
  skillAvailability,
  toggleDefinition,
  toggleView,
} from './toggles.js'
import { discoverWorkflowFiles, readWorkflowFile } from './workflow-dsl.js'
import { findReusableProtocol } from './search-protocol.js'
import { describeTemplate, parseTemplateFromText, selectTemplate, templateAdherence } from './templates.js'
import {
  LOOP_COMPARE_SKILL,
  LOOP_STORE_SKILL,
  LOOP_SKILLS,
  LOOP_STAGE_KEYS,
  LOOP_DEFAULT_MAX_ROUNDS,
  LOOP_MAX_ROUNDS_LIMIT,
  LOOP_FULLTEXT_ATTEMPTS_DEFAULT,
  LOOP_FULLTEXT_ATTEMPTS_LIMIT,
  TEMPLATE_KINDS,
  loopReferenceKey,
  validateTemplateProposal,
} from './loop.js'
import { benchmarkMarkdown, benchmarkReview, countEquations, countReferenceEntries } from './benchmark.js'
import { BUILTIN_TEMPLATES } from './seed/templates.js'
import { loadFeedFromDisk, pushFeed, readFeed, resetFeed } from './run-feed.js'
import { blockIndex, renderDocument, sheetIndex } from './docx-render.js'
import { executorAvailability } from './executor.js'
import {
  MARK_KINDS,
  MAX_ANCHORS,
  anchorsOf,
  compileLessons,
  lessonsToEntry,
  markStats,
  normalizeAnchors,
  normalizeMark,
} from './debug-marks.js'
import {
  SKILL_REVISION_FIELDS,
  WORKFLOW_REVISION_FIELDS,
  activeRevision as activeRevisionOf,
  buildRevision,
  nextVersionLabel,
  resolveSkill,
  resolveWorkflow,
  revisionSummary,
  revisionsOf,
} from './revisions.js'
import { CHANNELS, VERDICTS, agentChannelAvailability, buildReviewPrompt, familyOf, parseVerdict, writeTrace } from './review.js'
import {
  probeCapabilities,
  resetCapabilityCache,
  workflowChecklist,
  workflowJudgePrompt,
  forkJudgePrompt,
  parseJudge,
} from './validator.js'
import { INSTALLABLE_CAPABILITIES, INSTALLABLE_KEYS, installPrompt, isInstallable } from './env-installer.js'

/** Category ids in display order; labels come from the dictionary. */
const CATEGORY_KEYS = ['core', 'search', 'audit', 'experiment', 'writing', 'patents', 'talks', 'meta', 'optional']

// The workflow contracts are long by design (W10's acceptance is several thousand
// characters of per-stage criteria). The old 4000-character ceiling silently cut
// off the last stages, which is exactly where the loop stages now live.
const CONTRACT_CHAR_LIMIT = 20000

const PACKAGE_NAME = '@local/dsh-research-workbench'

const OUTPUT_LANGUAGES = {
  zh: '中文',
  en: 'English',
}

/** Two folder paths are the same folder when normalised case and separators match. */
function sameFolderPath(a, b) {
  const norm = value => String(value ?? '').replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
  return norm(a) !== '' && norm(a) === norm(b)
}

/** Deliverable file extensions a debug pane can show, in preference order. */
const DELIVERABLE_EXTENSIONS = ['docx', 'doc', 'pdf', 'tex', 'md']

/**
 * What a staged upload may be.
 *
 * The upload control exists for one job: hand the template reader a file the user
 * already has. Everything the reader cannot parse is refused at upload time, so the
 * failure names the format instead of surfacing later as a creation-time error.
 */
const UPLOAD_EXTENSIONS = ['docx', 'pdf', 'md', 'markdown', 'txt', 'tex']

/** Hard cap on a staged file. A review's docx/pdf is far below this. */
const MAX_UPLOAD_BYTES = 32 * 1024 * 1024

/**
 * Files at the top of a task folder that count as deliverables.
 *
 * Only the top level: the `.research` directory holds working records (ledgers, logs,
 * intermediate drafts), and offering those in the debugging pane would invite marking up
 * a draft while believing it is the report.
 */
function listDeliverables(folder) {
  if (typeof folder !== 'string' || folder === '' || !existsSync(folder)) return []
  let entries = []
  try { entries = readdirSync(folder, { withFileTypes: true }) } catch { return [] }
  const files = []
  for (const entry of entries) {
    if (entry.isDirectory()) continue
    const name = String(entry.name ?? '')
    // Office lock files carry a tilde-dollar prefix and must never be offered.
    if (name.startsWith('~') && name.charAt(1) === '$') continue
    const dot = name.lastIndexOf('.')
    if (dot <= 0) continue
    const ext = name.slice(dot + 1).toLowerCase()
    if (!DELIVERABLE_EXTENSIONS.includes(ext)) continue
    const path = join(folder, name)
    let size = 0
    try { size = statSync(path).size } catch { size = 0 }
    files.push({ name, path, ext, size })
  }
  files.sort((a, b) => {
    const byExt = DELIVERABLE_EXTENSIONS.indexOf(a.ext) - DELIVERABLE_EXTENSIONS.indexOf(b.ext)
    return byExt !== 0 ? byExt : a.name.localeCompare(b.name)
  })
  return files
}

/**
 * Copy a finished task's deliverables and working record into a debugging folder.
 *
 * The record is copied whole because the debugging pass refers to it: verdicts explain why
 * a stage was signed off, and the ledgers are what the lessons point back at. Caches and
 * bulk media are skipped — figures stay readable from their own folder, and copying them
 * would multiply the cost of a debug task without adding evidence.
 */
function copyDebugMaterial(fromFolder, toFolder) {
  const copied = { files: 0, paths: [], recordCopied: false }
  if (typeof fromFolder !== 'string' || fromFolder === '' || !existsSync(fromFolder)) return copied
  mkdirSync(toFolder, { recursive: true })

  for (const file of listDeliverables(fromFolder)) {
    const target = join(toFolder, file.name)
    try {
      copyFileSync(file.path, target)
      copied.files += 1
      copied.paths.push(target)
    } catch { /* a locked file must not abort the whole copy */ }
  }

  const recordFrom = join(fromFolder, '.research')
  const recordTo = join(toFolder, '.research')
  if (existsSync(recordFrom)) {
    try {
      cpSync(recordFrom, recordTo, {
        recursive: true,
        force: true,
        filter: source => {
          const normalized = String(source).replace(/\\/g, '/')
          if (normalized.includes('/__pycache__')) return false
          if (normalized.includes('/node_modules')) return false
          if (/(\/raw|\/media|\/images)\//.test(normalized + '/')) return false
          return true
        },
      })
      copied.recordCopied = true
    } catch { /* a partial copy is still useful */ }
  }
  return copied
}

/** Short label for a task status, for messages the Host builds itself. */
/**
 * Map a symbolic mark error onto its dictionary key.
 *
 * Written as an explicit table because building the key by concatenation hides it from
 * the dictionary checker, which then cannot tell a real key from a typo.
 */
function anchorErrorKey(symbol) {
  const table = {
    'mark.blockRequired': 'h.err.markBlockRequired',
    'mark.blockMissing': 'h.err.markBlockMissing',
    'mark.kindInvalid': 'h.err.markKindInvalid',
    'mark.quoteNotInBlock': 'h.err.markQuoteNotInBlock',
    'mark.empty': 'h.err.markEmpty',
    'mark.anchorsTooMany': 'h.err.markAnchorsTooMany',
  }
  return table[symbol] ?? symbol
}
function taskStatusLabel(status) {
  const map = { draft: 'draft', running: 'running', completed: 'completed', failed: 'failed' }
  return map[String(status ?? '')] ?? String(status ?? '')
}

function asString(value, limit = 4000) {
  return String(value ?? '').slice(0, limit)
}

function asStringArray(value) {
  return Array.isArray(value) ? value.map(item => String(item ?? '')).filter(item => item !== '') : []
}

/** Normalise a `{ text, figures, tables }` share object; null when it is not numeric. */
function normalizeVisualRatio(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const text = Number(value.text)
  const figures = Number(value.figures)
  const tables = Number(value.tables)
  if (![text, figures, tables].every(Number.isFinite)) return null
  return { text, figures, tables }
}

/** Overall analysis of an authoritative work, stored on the template. */
function normalizeTemplateAnalysis(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const overallLogic = asString(value.overallLogic, 4000).trim()
  const conclusionPath = asString(value.conclusionPath, 4000).trim()
  if (overallLogic === '' && conclusionPath === '') return null
  return { overallLogic, conclusionPath, visualRatio: normalizeVisualRatio(value.visualRatio) }
}

/** Presentation layer of an authoritative report (封面/摘要/标题/每页结构/图表/建议/来源风格). */
function normalizeTemplateExpression(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const cleanList = field => asStringArray(value[field]).map(item => item.trim()).filter(Boolean)
  return {
    frontMatter: cleanList('frontMatter'),
    hasExecutiveSummary: value.hasExecutiveSummary === true,
    hasChapterSummary: value.hasChapterSummary === true,
    titleStyle: asString(value.titleStyle, 500).trim(),
    pagePattern: asString(value.pagePattern, 1000).trim(),
    chartStyle: cleanList('chartStyle'),
    recommendationStyle: asString(value.recommendationStyle, 1000).trim(),
    sourceStyle: asString(value.sourceStyle, 500).trim(),
  }
}

function slugify(value, fallback) {
  const text = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return text === '' ? fallback : text.slice(0, 60)
}

/**
 * A key that is safe to use as an identifier and never collides.
 *
 * Chinese names slugify to an empty string, so a fixed fallback would make the
 * second save fail with "identifier exists". The base is derived from the name
 * when possible and suffixed until free; a caller-supplied key that collides is
 * still an error, because that is a real conflict the user asked for.
 */
function uniqueKey(base, taken) {
  const stem = base === '' ? 'wf' : base
  if (!taken.has(stem)) return stem
  for (let index = 2; index < 500; index += 1) {
    const candidate = `${stem}-${index}`
    if (!taken.has(candidate)) return candidate
  }
  return `${stem}-${Date.now().toString(36)}`
}

function workflowSignature(workflow) {
  return JSON.stringify({
    skillKeys: Array.isArray(workflow?.skillKeys) ? workflow.skillKeys : [],
    contracts: {
      review: String(workflow?.contracts?.review ?? ''),
      acceptance: String(workflow?.contracts?.acceptance ?? ''),
      exit: String(workflow?.contracts?.exit ?? ''),
    },
  })
}

/** The roles a model can be assigned to. Order matters: it is the page order. */
export const MODEL_ROLE_KEYS = ['default', 'reviewer', 'judge']

export class ResearchService {
  constructor({ store, config, getLlm, getDefaultSelection, version, registrationChanged, getCredentials, getAgentServices, resolveExecutorModel, logger, ctx, runExecutor, runAgent, buildStagePrompt, readBrief }) {
    this.store = store
    this.config = config ?? {}
    this.version = version ?? '0.0.0'
    this.registrationChanged = registrationChanged
    this.getCredentials = getCredentials
    this.getAgentServices = getAgentServices
    this.resolveExecutorModel = resolveExecutorModel
    this.logger = logger
    // Driving a task needs the plugin context plus the executor module; both are
    // optional so a test can construct the service without an agent runtime.
    this.ctx = ctx
    this.runExecutor = runExecutor
    // Reviewers and judges run as agents too, so they share one runner with the executor.
    this.runAgent = runAgent
    this.buildStagePrompt = buildStagePrompt
    this.readBrief = readBrief
    // One agent per task at a time: two drivers on one folder would race.
    this.driving = new Set()
    // Detached autonomous runs, keyed by task id.
    this.runs = new Map()
    // Capability installations, keyed by capability key. In memory: an install is a session
    // fact, not something to remember after a restart.
    this.capabilityInstalls = new Map()
    // True while an executor agent is running: gate actions are refused then, so an
    // agent cannot audit, review or accept its own work. Observed in a real run:
    // the stage-4 agent called review_stage (needs-work), then accept_stage.
    this.executorActing = false
    this.getLlm = getLlm
    this.getDefaultSelection = getDefaultSelection
    this.modelTimeoutMs = Number(config?.modelTimeoutMs) > 0 ? Number(config.modelTimeoutMs) : 300_000
  }

  /**
   * Give forks created before the brief inheritance their parent's answers.
   *
   * Idempotent and conservative: only a task with a parent, an empty entry and a parent
   * that has answers is touched. Runs on construction because the alternative is telling a
   * user to retype the questions on a branch of a task that already answered them.
   */
  migrateForkBriefs() {
    const tasks = Array.isArray(this.db.tasks) ? this.db.tasks : []
    const byId = new Map(tasks.map(task => [task.id, task]))
    let changed = 0
    for (const task of tasks) {
      const parentId = String(task.parentId ?? '')
      if (parentId === '') continue
      const parent = byId.get(parentId)
      if (parent === undefined) continue
      const entryKeys = Object.keys(task.entry ?? {}).filter(key => String(task.entry[key] ?? '').trim() !== '')
      if (entryKeys.length > 0) continue
      const parentKeys = Object.keys(parent.entry ?? {}).filter(key => String(parent.entry[key] ?? '').trim() !== '')
      if (parentKeys.length === 0) continue
      task.entry = JSON.parse(JSON.stringify(parent.entry))
      if (task.retrieval === undefined || task.retrieval === null) {
        task.retrieval = parent.retrieval === undefined || parent.retrieval === null
          ? null
          : JSON.parse(JSON.stringify(parent.retrieval))
      }
      task.events = Array.isArray(task.events) ? task.events : []
      task.events.push({ at: nowIso(), kind: 'fork', text: this.t('h.event.forkBriefInherited', { name: parent.name }) })
      changed += 1
    }
    if (changed > 0) this.save()
    return changed
  }

  get db() { return this.store.db }

  /**
   * Persist to the profile database, then mirror every task into its folder.
   *
   * The database stays authoritative for reads (it is complete and atomic); the
   * `.research/` files are the durable record that travels with the project.
   * Mirroring never throws, so a read-only folder cannot break a mutation.
   */
  save() {
    this.store.save()
    this.mirrorProjects()
  }

  /** Write each task's `.research/` state; called after every mutation. */
  mirrorProjects() {
    if (this.config?.mirrorProjectState === false) return
    for (const task of this.db.tasks) {
      const result = writeProjectState(task, { pluginVersion: this.version })
      if (result.ok !== true) {
        this.mirrorFailures = (this.mirrorFailures ?? 0) + 1
        this.lastMirrorFailure = { taskId: task.id, folder: task.folder, reason: result.reason }
      }
    }
  }

  // ---------------------------------------------------------------- settings

  uiLanguage() {
    return normalizeLang(this.db.settings.uiLanguage)
  }

  outputLanguage() {
    return normalizeLang(this.db.settings.outputLanguage)
  }

  /** How many comparison+rerun cycles W9/W10 may perform (settings page, default 2). */
  loopMaxRounds() {
    const value = Number(this.db.settings?.loopMaxRounds)
    if (!Number.isInteger(value) || value < 1 || value > LOOP_MAX_ROUNDS_LIMIT) return LOOP_DEFAULT_MAX_ROUNDS
    return value
  }

  /**
   * How many candidate works one loop comparison round may try before it has to stop.
   *
   * Getting 3 readable originals is not guaranteed on the first try (paywalls, scanned
   * PDFs), so a miss does not escalate immediately: the agent keeps trying other
   * candidates until it has 3 or reaches this many attempts (successes included).
   */
  loopFullTextAttempts() {
    const value = Number(this.db.settings?.loopFullTextAttempts)
    if (!Number.isInteger(value) || value < 1 || value > LOOP_FULLTEXT_ATTEMPTS_LIMIT) return LOOP_FULLTEXT_ATTEMPTS_DEFAULT
    return value
  }

  /** Translator bound to the current interface language (re-read per call). */
  t(key, params) {
    return makeT(this.uiLanguage())(key, params)
  }

  categoryLabels() {
    const t = makeT(this.uiLanguage())
    const out = {}
    for (const key of CATEGORY_KEYS) out[key] = t(`h.category.${key}`)
    return out
  }

  // ---------------------------------------------------------------- toggles

  /** Toggle values with defaults filled from the current probe. */
  toggles() {
    const probes = this.capabilities()
    const stored = this.db.settings.toggles ?? null
    const normalized = normalizeToggles(stored, probes)
    // A probe toggle cannot stay on after the toolchain disappears.
    for (const toggle of TOGGLES) {
      if (toggle.kind !== 'probe' || toggle.capability === null) continue
      const probe = probes[toggle.capability]
      if (probe === undefined || probe.ok !== true) normalized[toggle.key] = false
    }
    return normalized
  }

  /** Which credential keys the user has filled; the plugin never reads values. */
  /**
   * Which credentials are filled, plus enough detail for the settings page.
   *
   * The reference half of the host credential service is the right seam here:
   * `describe` is documented as the call a configuration surface makes, and
   * `set` is the writable path. The record half is kept as a fallback so a value
   * stored that way still counts as filled.
   */
  async credentialsDetail() {
    const out = {}
    if (typeof this.getCredentials !== 'function') return out
    const credentials = this.getCredentials()
    if (credentials === undefined || credentials === null) return out
    for (const toggle of TOGGLES) {
      const ref = toggle.credentialRef
      if (ref === undefined) continue
      let info = { configured: false, masked: null, source: null, writable: false }
      try {
        if (typeof credentials.describe === 'function') {
          const described = await credentials.describe(ref)
          if (described !== undefined && described !== null) {
            info = {
              configured: described.configured === true,
              masked: described.masked ?? null,
              source: described.source ?? null,
              writable: described.writable === true,
            }
          }
        }
        if (info.configured !== true && typeof credentials.describeRecord === 'function'
          && typeof toggle.credential === 'string') {
          const record = await credentials.describeRecord(toggle.credential)
          if (record !== undefined && record !== null && record.configured === true) {
            info.configured = true
            info.source = 'record'
            info.writable = record.writable === true
          }
        }
      } catch {
        // An unreadable credential is reported as unconfigured, never guessed.
      }
      out[toggle.credential] = info.configured
      out[`${toggle.credential}:info`] = info
    }
    return out
  }

  async filledCredentials() {
    const detail = await this.credentialsDetail()
    const out = {}
    for (const [key, value] of Object.entries(detail)) {
      if (key.endsWith(':info')) continue
      out[key] = value === true
    }
    return out
  }

  /** Store one credential through the host service. */
  async setCredential(toggleKey, value) {
    const t = makeT(this.uiLanguage())
    const toggle = toggleDefinition(String(toggleKey ?? ''))
    if (toggle === null || toggle.credentialRef === undefined) throw new Error(t('h.err.unknownToggle'))
    const text = String(value ?? '').trim()
    if (text === '') throw new Error(t('h.err.credentialEmpty'))
    const credentials = typeof this.getCredentials === 'function' ? this.getCredentials() : undefined
    if (credentials === undefined || credentials === null || typeof credentials.set !== 'function') {
      throw new Error(t('h.err.credentialUnavailable'))
    }
    try {
      await credentials.set(toggle.credentialRef, text)
    } catch (error) {
      throw new Error(t('h.err.credentialWriteFailed', { detail: String(error?.message ?? error) }))
    }
    // No task is involved, so this is a plugin-level note on the console rather
    // than a task event; the credential value itself is never logged.
    this.logger?.info?.(`credential stored for ${toggle.credentialRef}`)
    return { ok: true, key: toggle.key, credentialRef: toggle.credentialRef, rows: await this.toggleViewRows() }
  }

  /** Remove one stored credential. */
  async clearCredential(toggleKey) {
    const t = makeT(this.uiLanguage())
    const toggle = toggleDefinition(String(toggleKey ?? ''))
    if (toggle === null || toggle.credentialRef === undefined) throw new Error(t('h.err.unknownToggle'))
    const credentials = typeof this.getCredentials === 'function' ? this.getCredentials() : undefined
    if (credentials === undefined || credentials === null || typeof credentials.unset !== 'function') {
      throw new Error(t('h.err.credentialUnavailable'))
    }
    try {
      await credentials.unset(toggle.credentialRef)
    } catch (error) {
      throw new Error(t('h.err.credentialWriteFailed', { detail: String(error?.message ?? error) }))
    }
    // A capability that just lost its credential must not stay switched on.
    if (this.toggles()[toggle.key] === true) {
      const toggles = { ...this.toggles(), [toggle.key]: false }
      this.db.settings.toggles = toggles
      this.save()
      this.onRegistrationChanged()
    }
    return { ok: true, rows: await this.toggleViewRows() }
  }

  async toggleViewRows() {
    const probes = this.capabilities()
    const credentials = await this.filledCredentials()
    const detail = await this.credentialsDetail()
    const rows = toggleView(this.toggles(), probes, credentials, makeT(this.uiLanguage()))
    // Attach the live credential detail so the page can show a masked preview
    // and decide whether to offer "clear" next to the field.
    return rows.map(row => ({
      ...row,
      credentialInfo: row.credential === null ? null : (detail[`${row.credential}:info`] ?? null),
    }))
  }

  async updateToggles(changes) {
    const probes = this.capabilities()
    const credentials = await this.filledCredentials()
    const current = this.toggles()
    const applied = applyToggleChanges(current, changes, { probes, credentials })
    if (applied.problems.length > 0) {
      const t = makeT(this.uiLanguage())
      const first = applied.problems[0]
      const message = first.code === 'tool-missing'
        ? t('h.err.toggleToolMissing', { toggle: t(toggleDefinition(first.key)?.labelKey ?? first.key), detail: first.detail ?? '' })
        : (first.code === 'credential-missing'
          ? t('h.err.toggleCredentialMissing', { toggle: t(toggleDefinition(first.key)?.labelKey ?? first.key) })
          : t('h.err.toggleNotProvided', { toggle: t(toggleDefinition(first.key)?.labelKey ?? first.key) }))
      const error = new Error(message)
      error.details = applied.problems
      throw error
    }
    this.db.settings.toggles = applied.toggles
    this.save()
    this.onRegistrationChanged()
    return { ok: true, toggles: applied.toggles, rows: await this.toggleViewRows() }
  }

  /** Groups whose skills are offered to the user right now. */
  enabledGroups() {
    const list = this.db.settings.enabledGroups
    const known = CATEGORY_KEYS
    const clean = Array.isArray(list) ? list.filter(key => known.includes(key)) : []
    return clean.length === 0 ? ['core'] : clean
  }

  /** Group list with counts and the current on/off state, for the settings page. */
  groupView() {
    const t = makeT(this.uiLanguage())
    const counts = new Map()
    const counted = this.db.skills.filter(skill => skill.auxiliary !== true)
    for (const skill of counted) counts.set(skill.category, (counts.get(skill.category) ?? 0) + 1)
    const enabled = new Set(this.enabledGroups())
    return CATEGORY_KEYS.map(key => ({
      key,
      label: t(`h.category.${key}`),
      count: counts.get(key) ?? 0,
      enabled: enabled.has(key),
    }))
  }

  updateSettings(payload = {}) {
    const uiLanguage = payload.uiLanguage === undefined ? this.uiLanguage() : normalizeLang(payload.uiLanguage)
    const outputLanguage = payload.outputLanguage === undefined ? this.outputLanguage() : normalizeLang(payload.outputLanguage)
    this.db.settings.uiLanguage = uiLanguage
    this.db.settings.outputLanguage = outputLanguage
    if (payload.enabledGroups !== undefined) {
      const next = asStringArray(payload.enabledGroups).filter(key => CATEGORY_KEYS.includes(key))
      // An empty selection would leave the picker with nothing to choose from.
      if (next.length === 0) throw new Error(this.t('h.err.noGroupsSelected'))
      this.db.settings.enabledGroups = next
    }
    if (payload.stageMaxAttempts !== undefined) {
      // One to ten: zero would make every stage fail its first reopen, and a hundred is not
      // a budget, it is an excuse to loop.
      const value = Number(payload.stageMaxAttempts)
      if (!Number.isFinite(value) || Math.floor(value) < 1 || Math.floor(value) > 10) {
        throw new Error(this.t('h.err.stageMaxAttemptsRange'))
      }
      this.db.settings.stageMaxAttempts = Math.floor(value)
    }
    if (payload.loopMaxRounds !== undefined) {
      // Each cycle re-runs the whole workflow, so this is a token multiplier rather than
      // a quality knob. One to ten; the page explains the cost next to the control.
      const value = Number(payload.loopMaxRounds)
      if (!Number.isInteger(value) || value < 1 || value > LOOP_MAX_ROUNDS_LIMIT) {
        throw new Error(this.t('h.err.loopMaxRoundsRange', { max: LOOP_MAX_ROUNDS_LIMIT }))
      }
      this.db.settings.loopMaxRounds = value
    }
    if (payload.loopFullTextAttempts !== undefined) {
      // Bounded retry while hunting for readable originals (1-100). Successes and failures
      // both count: three obtained texts plus however many misses fit in this budget.
      const value = Number(payload.loopFullTextAttempts)
      if (!Number.isInteger(value) || value < 1 || value > LOOP_FULLTEXT_ATTEMPTS_LIMIT) {
        throw new Error(this.t('h.err.loopFullTextAttemptsRange', { max: LOOP_FULLTEXT_ATTEMPTS_LIMIT }))
      }
      this.db.settings.loopFullTextAttempts = value
    }
    // Keep every loop task's brief in step with the current limits, so the comparison
    // agent reads the same attempt budget the audit will enforce.
    const attemptLimit = this.loopFullTextAttempts()
    for (const task of this.db.tasks ?? []) {
      if (task.loop !== null && task.loop !== undefined && typeof task.loop === 'object') {
        task.loop.fullTextAttemptLimit = attemptLimit
      }
    }
    this.save()
    this.onRegistrationChanged()
    return { ok: true, settings: this.settingsView(), groups: this.groupView() }
  }

  settingsView() {
    return {
      uiLanguage: this.uiLanguage(),
      outputLanguage: this.outputLanguage(),
      uiLanguageLabel: LANG_LABELS[this.uiLanguage()],
      outputLanguageLabel: OUTPUT_LANGUAGES[this.outputLanguage()] ?? this.outputLanguage(),
      enabledGroups: this.enabledGroups(),
      stageMaxAttempts: Number(this.db.settings?.stageMaxAttempts) > 0 ? Math.floor(Number(this.db.settings.stageMaxAttempts)) : 3,
      loopMaxRounds: this.loopMaxRounds(),
      loopFullTextAttempts: this.loopFullTextAttempts(),
      toggles: this.toggles(),
      modelRoute: this.db.settings.modelRoute ?? { provider: '', model: '' },
      resolvedRoute: this.resolveRoute(),
      // What each role resolves to, plus whether the reviewer is really independent.
      // The settings page shows this so a same-family reviewer is visible, not hidden.
      modelRoles: MODEL_ROLE_KEYS.reduce((acc, role) => {
        acc[role] = this.resolveRoute(role)
        return acc
      }, {}),
      roleIndependence: this.roleIndependence(),
    }
  }

  // ------------------------------------------------------- skill registration

  /**
   * The skills this plugin publishes to DSH's skill registry.
   *
   * Only enabled groups are published, so the catalog the model sees matches the
   * picker in the UI. Every workflow whose groups are all enabled also gets an
   * entry skill (`rh-w1`, `rh-wiki`, …) that explains the step chain and the
   * three contracts, so a user can ask for a whole workflow by name.
   */
  skillsForRegistration() {
    const enabled = new Set(this.enabledGroups())
    const toggles = this.toggles()
    const out = []
    for (const skill of this.db.skills) {
      if (!enabled.has(skill.category)) continue
      // A skill whose toolchain is off is not published: the model must not be
      // able to pick something that cannot run.
      const availability = skillAvailability(skill.key, skill.requires, toggles)
      if (availability.available !== true) continue
      out.push({
        name: skill.key,
        description: String(skill.description ?? '').slice(0, 500),
        whenToUse: String(skill.whenToUse ?? '').slice(0, 400),
        content: String(skill.content ?? ''),
        source: 'runtime',
        metadata: {
          plugin: PACKAGE_NAME,
          kind: 'skill',
          skillId: skill.id,
          category: skill.category,
          rLevel: String(skill.rLevel ?? ''),
          recommended: skill.recommended === true,
          builtin: skill.builtin === true,
          auxiliary: skill.auxiliary === true,
        },
      })
    }
    const skillsByKey = this.skillsByKey()
    const taken = new Set(this.db.skills.map(skill => skill.key))
    for (const workflow of this.db.workflows) {
      const groups = [...new Set((workflow.skillKeys ?? []).map(key => skillsByKey.get(key)?.category).filter(Boolean))]
      if (groups.some(group => !enabled.has(group))) continue
      // An entry skill is published only when every step it chains can run.
      const blocked = (workflow.skillKeys ?? []).some(key => {
        const step = skillsByKey.get(key)
        return step !== undefined && skillAvailability(step.key, step.requires, toggles).available !== true
      })
      if (blocked) continue
      const name = workflow.builtin === true ? `rh-${workflow.key}` : `rh-wf-${workflow.key}`
      if (taken.has(name)) continue
      taken.add(name)
      out.push({
        name,
        description: String(workflow.description ?? '').slice(0, 500) || workflow.name,
        whenToUse: this.t('h.entry.whenToUse', { name: workflow.name }),
        content: this.entrySkillContent(workflow, skillsByKey),
        source: 'runtime',
        metadata: {
          plugin: PACKAGE_NAME,
          kind: 'workflow-entry',
          workflowId: workflow.id,
          workflowKey: workflow.key,
          groups,
          builtin: workflow.builtin === true,
        },
      })
    }
    return out
  }

  /** The body of a workflow entry skill: steps, contracts, and how to drive them. */
  entrySkillContent(workflow, skillsByKey) {
    const t = makeT(this.uiLanguage())
    const steps = (workflow.skillKeys ?? []).map((key, index) => {
      const skill = skillsByKey.get(key)
      return `${index + 1}. ${skill?.name ?? key}（${key}）`
    })
    const contracts = workflow.contracts ?? {}
    return [
      `## 目标`,
      t('h.entry.goal', { name: workflow.name }),
      '',
      `## 步骤链`,
      ...steps,
      '',
      `## 怎么用`,
      t('h.entry.howTo', { key: workflow.key }),
      '',
      `## 评审裁决`,
      String(contracts.review ?? '') || t('h.entry.emptyContract'),
      '',
      `## 约束契约`,
      String(contracts.acceptance ?? '') || t('h.entry.emptyContract'),
      '',
      `## 结束条件`,
      String(contracts.exit ?? '') || t('h.entry.emptyContract'),
      '',
      `## 验收断言`,
      `- ${t('h.entry.assertValidate')}`,
      `- ${t('h.entry.assertArtifacts')}`,
      `- ${t('h.entry.assertAck')}`,
      `- ${t('h.entry.assertExit')}`,
    ].join('\n')
  }

  /** Called by the Host after anything that changes the published set. */
  onRegistrationChanged() {
    try {
      this.registrationChanged?.()
    } catch { /* a listener must not break a mutation */ }
  }

  /**
   * Review one finished stage through the review channel.
   *
   * `single` is one isolated completion; `agent` needs a parent Agent and is
   * probe-guarded. The result is stored on the stage as its verdict source, so
   * `acceptStage` can require a real review rather than a self-declared one.
   */
  async reviewStage(taskId, payload = {}) {
    this.assertNotExecutor('review_stage')
    const task = this.findTask(taskId)
    // Debug knobs: a forced verdict skips the model entirely, and skipReview marks
    // the stage as reviewed by the debug switch. Both are stamped in the trace.
    const forced = String(task.debug?.forceVerdict ?? '').trim()
    if (task.debug?.skipReview === true || forced !== '') {
      const stage = this.stageOf(task, payload.index)
      const verdict = VERDICTS.includes(forced) ? forced : 'ready'
      stage.reviewRounds += 1
      stage.review = {
        at: nowIso(),
        channel: 'debug',
        round: stage.reviewRounds,
        maxRounds: this.stagePolicyOf(task).maxRounds,
        reviewerModel: 'debug-switch',
        reviewerFamily: 'debug',
        score: verdict === 'ready' ? 10 : (verdict === 'almost' ? 7 : 3),
        verdict,
        weaknesses: [],
        tracePath: null,
        independent: false,
        debug: { skipReview: task.debug?.skipReview === true, forcedVerdict: forced !== '' },
      }
      this.event(task, 'review', this.t('h.event.reviewForced', { index: stage.index, verdict }))
      this.gateLog(task, { action: 'review-forced', taskId: task.id, stageIndex: stage.index, verdict })
      this.save()
      return { ok: true, review: stage.review, tracePath: null, debug: true }
    }
    const index = Number(payload.index)
    const stage = this.stageOf(task, index)
    if (stage.status !== 'done' && stage.status !== 'accepted') throw new Error(this.t('h.err.auditNotDone'))

    // The round counter belongs to the plugin, not to the executor's notes. Once
    // the policy is spent, reviewing again is refused and the only way forward is
    // an explicit escalation.
    const policy = this.stagePolicyOf(task)
    if (stage.escalation !== null && stage.escalation !== undefined) {
      throw new Error(this.t('h.err.stageEscalated'))
    }
    if (stage.reviewRounds >= policy.maxRounds) {
      throw new Error(this.t('h.err.reviewRoundsExhausted', {
        count: stage.reviewRounds,
        max: policy.maxRounds,
      }))
    }

    const channel = CHANNELS.includes(payload.channel) ? payload.channel : 'single'
    const t = makeT(this.uiLanguage())
    const outputLanguage = OUTPUT_LANGUAGES[this.outputLanguage()] ?? this.outputLanguage()
    const skillsByKey = this.skillsByKey()
    const skill = skillsByKey.get(stage.skillKey)
    const contracts = task.workflowSnapshot?.contracts ?? {}

    if (channel === 'agent') {
      const availability = agentChannelAvailability(this.getAgentServices?.() ?? {})
      if (availability.ok !== true) {
        throw new Error(t('h.err.agentChannelUnavailable', { reason: t(`h.channel.reason.${availability.reason}`) }))
      }
      // The agent channel needs a parent Agent and a provider spec this build
      // cannot construct without an unverified contract; refuse rather than
      // guess, and say so.
      throw new Error(t('h.err.agentChannelUnavailable', { reason: t('h.channel.reason.not-implemented') }))
    }

    const artifacts = Array.isArray(stage.artifacts) ? stage.artifacts : []
    const judgePolicy = this.stagePolicyOf(task)
    const prompt = buildReviewPrompt({
      stage,
      skill,
      contracts,
      outputLanguage,
      artifacts,
      // Only the plugin knows these. Without them the reviewer files "cannot verify
      // who signed off" and "round counts are only the executor's claim" as blocking
      // defects — both were observed on a real run of stage 5.
      ledger: {
        reviewRounds: Number(stage.reviewRounds ?? 0),
        maxRounds: judgePolicy.maxRounds,
        attempts: Number(stage.attempts ?? 0),
        maxAttempts: judgePolicy.maxAttempts,
        auditOk: stage.audit?.ok ?? null,
        signer: judgePolicy.signers?.[stage.index - 1] ?? 'audit',
        verdictPath: `${task.folder}/.research/verdicts/${String(stage.index).padStart(2, '0')}-${stage.skillKey}.json`,
        gateLogPath: `${task.folder}/.research/gate.log.jsonl`,
      },
    })
    const at = nowIso()
    const route = this.resolveRoute()
    if (route === null) throw new Error(t('h.err.noRoute'))
    // A reasoning model spends tokens before it writes anything, and the budget is
    // shared: measured on this profile, one review spent 15,750 characters of
    // thinking and produced no answer at 4,000 tokens. So the budget grows on that
    // specific failure instead of being a fixed guess.
    let budget = 8000
    let answer = null
    let parseError = null
    let parsed = null
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        answer = await this.callModelViaAgent({
          system: prompt.system,
          user: attempt === 0
            ? prompt.user
            : `${prompt.user}\n\n上次的回答不是合法 JSON。请只输出一个 JSON 对象，字段为 score（数字）、verdict（ready/almost/needs-work/despair/escalate/manual）、weaknesses（数组，每项含 severity/title/detail）。不要任何解释、不要 markdown 代码块、不要在字符串里使用未转义的换行。`,
          purpose: 'research-workbench/review',
          // The reviewer role is what makes a cross-family review possible at all.
          role: 'reviewer',
          maxTokens: budget,
          // A review is a reading task with a longer tail than a single completion: the reviewer
          // inspects the artifacts before writing anything. Its own budget, not the stage's.
          timeoutMs: Number(this.db.settings?.reviewTimeoutMs) > 0
            ? Math.floor(Number(this.db.settings.reviewTimeoutMs))
            : 900_000,
        })
      } catch (error) {
        const message = String(error?.message ?? error)
        // Thinking ran out of budget: raise it and try again; a retry at the same
        // size would fail identically.
        if (/emptyAfterReasoning|推理/.test(message) && budget < 32_000) {
          budget *= 2
          parseError = error
          continue
        }
        throw error
      }
      try {
        parsed = parseVerdict(answer.text)
      } catch (error) {
        parseError = error
      }
      if (parsed !== null) break
    }
    if (parsed === null) {
      // A malformed verdict is a failed review, not a pass.
      throw new Error(t('h.err.verdictUnparsable', { detail: String(parseError?.message ?? parseError) }))
    }
    const trace = {
      kind: 'research-workbench/review',
      schema: 1,
      at,
      taskId: task.id,
      stageIndex: stage.index,
      skillKey: stage.skillKey,
      channel,
      reviewer: { provider: answer.provider, model: answer.model, family: familyOf(answer.model) },
      contracts,
      artifacts: artifacts.map(item => ({ path: item.path, sha256: item.sha256 ?? null })),
      result: parsed,
      raw: String(answer.text).slice(0, 20000),
    }
    const tracePath = writeTrace(task.folder, trace)
    const family = familyOf(answer.model)
    // The plugin owns this counter; the contract's "at most N rounds" is enforced
    // here rather than trusted to whoever is driving the task.
    stage.reviewRounds += 1
    stage.review = {
      at,
      channel,
      round: stage.reviewRounds,
      maxRounds: policy.maxRounds,
      reviewerModel: answer.model,
      reviewerFamily: family,
      score: parsed.score,
      verdict: parsed.verdict,
      weaknesses: parsed.weaknesses,
      tracePath,
      // A different family is what makes the judgement independent. Both sides now
      // come from real assigned routes: the old code compared against a model string
      // that was never supplied, so this flag was silently always true.
      independent: (() => {
        const executor = this.resolveRoute('default')
        if (executor === null) return false
        return family !== familyOf(executor.model)
      })(),
    }
    this.feed(task, {
      kind: 'review',
      title: t('h.feed.reviewed', { index: stage.index, verdict: parsed.verdict }),
      ref: { index: stage.index },
      level: 'info',
    })
    this.event(task, 'review', t('h.event.reviewed', {
      index: stage.index,
      title: stage.title,
      score: parsed.score,
      verdict: parsed.verdict,
    }))
    this.gateLog(task, {
      action: 'review',
      taskId: task.id,
      stageIndex: stage.index,
      channel,
      reviewer: `${answer.provider}/${answer.model}`,
      family,
      score: parsed.score,
      verdict: parsed.verdict,
      trace: tracePath,
    })
    this.save()
    return { ok: true, review: stage.review, tracePath, task: this.fullTask(task) }
  }

  // ------------------------------------------------------------ status panel

  /**
   * Everything the status panel shows, computed from live state.
   *
   * The point of the panel per the design doc is that nothing on it is invented:
   * the reconciliation table is derived from the same records the registry
   * publishes, and the per-task block is read back from the project folder.
   */
  statusPanel() {
    const t = makeT(this.uiLanguage())
    const toggles = this.toggles()
    const enabledGroups = new Set(this.enabledGroups())
    const probes = this.capabilities()

    // --- 81-row reconciliation ------------------------------------------
    // The reconciliation covers the 81 counted skills; auxiliary rows are listed
    // separately so `81 = 27+36+9+9` stays checkable.
    const countedSkills = this.db.skills.filter(skill => skill.auxiliary !== true)
    const auxiliarySkills = this.db.skills.filter(skill => skill.auxiliary === true)
    const rows = countedSkills.map(skill => {
      const availability = skillAvailability(skill.key, skill.requires, toggles)
      return {
        key: skill.key,
        name: skill.name,
        category: skill.category,
        categoryLabel: t(`h.category.${skill.category}`),
        rLevel: String(skill.rLevel ?? ''),
        recommended: skill.recommended === true,
        builtin: skill.builtin === true,
        groupEnabled: enabledGroups.has(skill.category),
        available: availability.available === true,
        blockedBy: availability.reasons.map(reason => reason.toggle),
      }
    })
    const byLevel = { R1: 0, R2: 0, R3: 0, R4: 0, unrated: 0 }
    for (const row of rows) byLevel[row.rLevel in byLevel ? row.rLevel : 'unrated'] += 1
    const byGroup = {}
    for (const row of rows) byGroup[row.category] = (byGroup[row.category] ?? 0) + 1

    const published = this.skillsForRegistration()
    const publishedSkills = published.filter(row => row.metadata.kind === 'skill')
    const publishedEntries = published.filter(row => row.metadata.kind === 'workflow-entry')

    // --- per-task project state -----------------------------------------
    const tasks = (this.db.tasks ?? []).map(task => ({
      id: task.id,
      name: task.name,
      status: task.status,
      folder: task.folder,
      project: projectStateSummary(task.folder),
    }))

    return {
      ok: true,
      at: nowIso(),
      counts: {
        skills: rows.length,
        auxiliary: auxiliarySkills.length,
        publishedSkills: publishedSkills.length,
        publishedEntries: publishedEntries.length,
        workflows: (this.db.workflows ?? []).length,
        tasks: (this.db.tasks ?? []).length,
      },
      byLevel,
      byGroup,
      groups: this.groupView(),
      auxiliaryRows: auxiliarySkills.map(skill => ({
        key: skill.key,
        name: skill.name,
        categoryLabel: t(`h.category.${skill.category}`),
        published: publishedSkills.some(row => row.name === skill.key),
      })),
      toggles: TOGGLES.map(toggle => ({
        key: toggle.key,
        enabled: toggles[toggle.key] === true,
        state: toggle.kind === 'absent'
          ? 'absent'
          : (toggle.capability !== null && probes[toggle.capability]?.ok !== true
            ? 'missing'
            : (toggle.credential !== undefined ? 'opt-in' : 'ready')),
      })),
      rows,
      entries: publishedEntries.map(row => ({ name: row.name, workflowKey: row.metadata.workflowKey })),
      tasks,
    }
  }

  // ------------------------------------------------------------ project files

  /**
   * Is there an earlier retrieval protocol in this folder, and what is in it?
   *
   * The wizard calls this as soon as the user picks a folder, so the choice between
   * "continue that corpus" and "start a new survey" is made by the user, with the
   * earlier run's numbers in front of them, rather than discovered mid-run by an
   * agent that then improvises.
   */
  projectProtocol(folder) {
    const target = this.ensureFolder(folder)
    const reusable = findReusableProtocol(target)
    if (reusable === null) {
      return { ok: true, exists: false }
    }
    return {
      ok: true,
      exists: true,
      path: reusable.path,
      sha256: reusable.sha256,
      queryCount: reusable.queryCount,
      uniqueCount: reusable.uniqueCount,
      topic: reusable.topic,
      timeWindow: reusable.timeWindow,
      lastRun: reusable.lastRun,
    }
  }

  /**
   * Turn the wizard's answer into the plan frozen into the task.
   *
   * Rules, so neither side can cheat the other:
   *   - an earlier corpus exists and the user said nothing → refuse. Silently
   *     starting over throws the earlier data away; silently resuming mixes two
   *     corpora without anyone agreeing to it.
   *   - the user said `reuse` but there is nothing to reuse → refuse, because the run
   *     would report "continued" while actually starting from zero.
   *   - `fresh` over an existing corpus is allowed, and records what it walked away
   *     from so the second report can explain the discontinuity.
   */
  resolveRetrievalPlan(folder, requested) {
    const reusable = findReusableProtocol(folder)
    const raw = requested !== null && typeof requested === 'object' ? requested : {}
    const mode = String(raw.mode ?? '').trim()
    if (reusable === null) {
      if (mode === 'reuse') throw new Error(this.t('h.err.reuseWithoutProtocol'))
      return {
        mode: 'fresh',
        userChoice: mode === 'fresh',
        reusedFrom: null,
        base: null,
        decidedAt: nowIso(),
      }
    }
    if (mode !== 'reuse' && mode !== 'fresh') {
      throw new Error(this.t('h.err.retrievalChoiceRequired', { count: reusable.uniqueCount }))
    }
    if (mode === 'reuse') {
      return {
        mode: 'reuse',
        userChoice: true,
        reusedFrom: reusable.path,
        base: {
          uniqueCount: reusable.uniqueCount,
          protocolSha256: reusable.sha256,
          queryCount: reusable.queryCount,
        },
        decidedAt: nowIso(),
      }
    }
    return {
      mode: 'fresh',
      userChoice: true,
      reusedFrom: null,
      supersedes: reusable.sha256,
      supersedesReason: String(raw.reason ?? '').trim() || this.t('h.retrieval.freshReason'),
      base: { uniqueCount: 0, protocolSha256: null },
      decidedAt: nowIso(),
    }
  }

  /**
   * Workflows the project defines itself, read from `.research/workflows/`.
   *
   * These are read on demand and never written into the database: the file is
   * the source of truth, so editing it in the repository changes the workflow.
   * A file that fails validation is still listed, with its problems, so the user
   * can see why it is not offered.
   */
  projectWorkflows(folder) {
    const target = this.ensureFolder(folder)
    const found = discoverWorkflowFiles(target)
    const skillsByKey = this.skillsByKey()
    return found.map(entry => {
      const doc = entry.doc ?? {}
      const skillKeys = Array.isArray(doc.steps) ? doc.steps.map(step => String(step?.skill ?? '')) : []
      const missing = skillKeys.filter(key => key !== '' && !skillsByKey.has(key))
      const problems = [...entry.problems]
      if (missing.length > 0) {
        problems.push({
          code: 'missing-skills',
          detail: this.t('h.err.missingSkills', { list: missing.join(', ') }),
        })
      }
      const contracts = doc.contracts !== null && typeof doc.contracts === 'object' ? doc.contracts : {}
      return {
        key: String(doc.id ?? entry.file.replace(/\.(ya?ml|json)$/i, '')),
        name: String(doc.name ?? entry.file),
        description: String(doc.description ?? ''),
        source: 'file',
        file: entry.file,
        path: entry.path,
        ok: problems.length === 0,
        problems,
        skillKeys,
        steps: skillKeys.map((key, index) => ({
          index: index + 1,
          skillKey: key,
          title: skillsByKey.get(key)?.name ?? key,
          category: skillsByKey.get(key)?.category ?? 'unknown',
          missing: !skillsByKey.has(key),
          produces: Array.isArray(doc.steps) ? String(doc.steps[index]?.produces ?? '') : '',
        })),
        contracts: {
          review: String(contracts.review ?? ''),
          acceptance: String(contracts.acceptance ?? ''),
          exit: String(contracts.exit ?? ''),
        },
        requires: Array.isArray(doc.requires) ? doc.requires.map(String) : ['none'],
      }
    })
  }

  /** A DSL file by absolute path, validated the same way. */
  projectWorkflowByPath(path) {
    const result = readWorkflowFile(path)
    const doc = result.doc ?? {}
    const skillsByKey = this.skillsByKey()
    const skillKeys = Array.isArray(doc.steps) ? doc.steps.map(step => String(step?.skill ?? '')) : []
    const missing = skillKeys.filter(key => key !== '' && !skillsByKey.has(key))
    const problems = [...result.problems]
    if (missing.length > 0) {
      problems.push({ code: 'missing-skills', detail: this.t('h.err.missingSkills', { list: missing.join(', ') }) })
    }
    const contracts = doc.contracts !== null && typeof doc.contracts === 'object' ? doc.contracts : {}
    return {
      key: String(doc.id ?? 'file'),
      name: String(doc.name ?? path),
      description: String(doc.description ?? ''),
      source: 'file',
      path,
      ok: problems.length === 0,
      problems,
      skillKeys,
      contracts: {
        review: String(contracts.review ?? ''),
        acceptance: String(contracts.acceptance ?? ''),
        exit: String(contracts.exit ?? ''),
      },
      requires: Array.isArray(doc.requires) ? doc.requires.map(String) : ['none'],
    }
  }

  /** What a folder currently holds, so the UI can warn before adopting. */
  inspectProjectFolder(folder) {
    const target = this.ensureFolder(folder)
    const run = loadProjectRun(target)
    return {
      ok: true,
      folder: target,
      hasRun: run !== null,
      run: run === null ? null : {
        id: run.id,
        name: run.name,
        status: run.status,
        workflowName: run.workflow?.name ?? '',
        updatedAt: run.updatedAt,
        stages: (run.stages ?? []).length,
        accepted: (run.stages ?? []).filter(stage => stage.status === 'accepted' || stage.status === 'skipped').length,
      },
      alreadyImported: run === null ? false : this.db.tasks.some(task => task.id === run.id),
    }
  }

  /**
   * Adopt a task from a folder's `.research/run.json`.
   *
   * The imported task keeps the original id when it is free, so re-importing the
   * same folder updates rather than duplicates; otherwise it gets a fresh id and
   * is linked to the original through `importedFrom`.
   */
  importProjectTask(folder, { replace = false } = {}) {
    const target = this.ensureFolder(folder)
    const run = loadProjectRun(target)
    if (run === null) throw new Error(this.t('h.err.noProjectRun'))
    const existing = this.db.tasks.find(task => task.id === run.id)
    if (existing !== undefined && replace !== true) throw new Error(this.t('h.err.projectAlreadyImported'))
    const at = nowIso()
    const id = existing === undefined ? run.id : newId('task')
    const skillsByKey = this.skillsByKey()
    const stages = (run.stages ?? []).map((stage, index) => ({
      id: newId('stage'),
      index: Number.isFinite(Number(stage.index)) ? Number(stage.index) : index + 1,
      skillKey: String(stage.skillKey ?? ''),
      title: String(stage.title ?? skillsByKey.get(stage.skillKey)?.name ?? stage.skillKey ?? ''),
      category: skillsByKey.get(stage.skillKey)?.category ?? 'unknown',
      status: ['pending', 'running', 'done', 'accepted', 'failed', 'skipped'].includes(stage.status) ? stage.status : 'pending',
      summary: String(stage.summary ?? ''),
      artifacts: Array.isArray(stage.artifacts)
        ? stage.artifacts.map(artifact => ({
          id: newId('art'),
          path: String(artifact?.path ?? ''),
          note: String(artifact?.note ?? ''),
          sha256: typeof artifact?.sha256 === 'string' ? artifact.sha256 : undefined,
          at: artifact?.at ?? at,
        }))
        : [],
      startedAt: stage.startedAt ?? null,
      endedAt: stage.endedAt ?? null,
      gate: '',
      inherited: stage.inherited === true,
      verdict: stage.verdict ?? null,
      audit: stage.audit ?? null,
    }))
    const record = {
      id,
      name: String(run.name ?? this.t('h.project.untitled')),
      folder: target,
      workflowId: null,
      workflowKey: String(run.workflow?.key ?? 'imported'),
      workflowName: String(run.workflow?.name ?? this.t('h.project.importedWorkflow')),
      workflowSnapshot: {
        skillKeys: Array.isArray(run.workflow?.skillKeys) ? run.workflow.skillKeys : stages.map(stage => stage.skillKey),
        contracts: run.workflow?.contracts ?? { review: '', acceptance: '', exit: '' },
        signature: String(run.workflow?.signature ?? ''),
      },
      status: ['draft', 'running', 'completed', 'failed'].includes(run.status) ? run.status : 'draft',
      parentId: null,
      rootId: id,
      forkStage: run.forkStage ?? null,
      inheritedFrom: run.inheritedFrom ?? null,
      importedFrom: { originalId: run.id, at },
      createdAt: run.createdAt ?? at,
      updatedAt: at,
      startedAt: run.startedAt ?? null,
      endedAt: run.endedAt ?? null,
      stages,
      validations: [],
      events: [{ at, kind: 'import', text: this.t('h.event.imported', { name: String(run.name ?? '') }) }],
      preflight: null,
    }
    if (existing !== undefined) {
      const position = this.db.tasks.findIndex(task => task.id === existing.id)
      this.db.tasks[position] = record
    } else {
      this.db.tasks.push(record)
    }
    this.save()
    return { ok: true, taskId: id, replaced: existing !== undefined, task: this.fullTask(record) }
  }

  // --------------------------------------------------------------------- model

  /**
   * The routes assigned to each role, as `{ default, reviewer, judge }`.
   *
   * `default` also accepts the older `settings.modelRoute` shape, so a profile that
   * only ever set one model keeps working.
   */
  modelRoles() {
    const stored = this.db.settings?.modelRoles ?? {}
    const legacy = this.db.settings?.modelRoute ?? {}
    const out = {}
    for (const role of MODEL_ROLE_KEYS) {
      const entry = stored[role]
      const provider = typeof entry?.provider === 'string' ? entry.provider.trim() : ''
      const model = typeof entry?.model === 'string' ? entry.model.trim() : ''
      if (provider !== '' && model !== '') out[role] = { provider, model }
    }
    if (out.default === undefined
      && typeof legacy.provider === 'string' && legacy.provider !== ''
      && typeof legacy.model === 'string' && legacy.model !== '') {
      out.default = { provider: legacy.provider, model: legacy.model }
    }
    return out
  }

  /**
   * Make one minimal call to a route and report whether it really works.
   *
   * A provider can advertise a model that the account has not activated — the call
   * then fails with something like `ModelNotOpen`. Without this check the user assigns
   * such a model to a role, and the failure only appears mid-run, hours later. The
   * probe is deliberately tiny: a few tokens, no tools, and the answer is discarded.
   */
  async probeModelRoute(route) {
    const provider = asString(route?.provider, 200).trim()
    const model = asString(route?.model, 200).trim()
    if (provider === '' || model === '') throw new Error(this.t('h.err.modelRoleIncomplete'))
    const llm = this.getLlm?.()
    if (!this.llmAvailable()) return { ok: false, error: this.t('h.err.noLlm') }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error(this.t('h.err.modelTimeout'))), 30_000)
    try {
      let text = ''
      let failure = null
      const stream = llm.stream({
        provider,
        model,
        messages: [{ role: 'user', content: [{ type: 'text', text: '只回复两个字：可以' }] }],
        maxTokens: 16,
        temperature: 0,
        purpose: 'research-workbench/probe',
        signal: controller.signal,
      })
      for await (const chunk of stream) {
        if (chunk.type === 'text-delta') text += chunk.text
        else if (chunk.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted')) {
          failure = chunk.reason.failure
        }
      }
      if (failure !== null && failure !== undefined) {
        const message = String(failure.message ?? this.t('h.err.modelFailed'))
        if (/429|TooManyRequests|RateLimit|TPM/i.test(message)) throw new Error(this.t('h.err.modelRateLimited'))
        throw new Error(message)
      }
      return { ok: true, provider, model, reply: text.trim().slice(0, 40) }
    } catch (error) {
      return { ok: false, provider, model, error: String(error?.message ?? error) }
    } finally {
      clearTimeout(timer)
    }
  }

  /** The route the surrounding profile would use, if it has one. */
  profileDefaultRoute() {
    try {
      const selection = this.getDefaultSelection?.()
      if (selection?.provider && selection?.model) {
        return { provider: selection.provider, model: selection.model, fromProfile: true }
      }
    } catch { /* no default selection */ }
    return null
  }

  /**
   * Resolve the route for one role.
   *
   * An assigned role wins. Otherwise the role falls back to the `default` role, then
   * to the profile's own default — and the reply always names the role it was asked
   * for plus whether that was a fallback, so the caller can tell an assigned
   * reviewer from one that quietly borrowed the executor's model.
   */
  resolveRoute(role = 'default') {
    const roles = this.modelRoles()
    const direct = roles[role]
    if (direct !== undefined) {
      return { provider: direct.provider, model: direct.model, role, fallback: false, fromProfile: false }
    }
    const base = roles.default ?? this.profileDefaultRoute()
    if (base === null || base === undefined) return null
    return {
      provider: base.provider,
      model: base.model,
      role,
      fallback: role !== 'default',
      fromProfile: base.fromProfile === true,
    }
  }

  /**
   * Assign a role, or clear it with `route === null`.
   *
   * Refusing nothing here on purpose: the user may knowingly pick the same model for
   * executor and reviewer. What the plugin must not do is pretend that is a
   * cross-family review, so the independence warning is computed on read.
   */
  setModelRole(role, route) {
    if (!MODEL_ROLE_KEYS.includes(role)) throw new Error(this.t('h.err.unknownModelRole', { role }))
    const settings = this.db.settings ?? {}
    const roles = { ...(settings.modelRoles ?? {}) }
    if (route === null || route === undefined) {
      delete roles[role]
    } else {
      const provider = asString(route.provider, 200).trim()
      const model = asString(route.model, 200).trim()
      if (provider === '' || model === '') throw new Error(this.t('h.err.modelRoleIncomplete'))
      roles[role] = { provider, model }
      // Keep the legacy single-route field in step so older code paths agree.
      if (role === 'default') settings.modelRoute = { provider, model }
    }
    settings.modelRoles = roles
    this.db.settings = settings
    this.save()
    return { ok: true, roles: this.modelRoles() }
  }

  /**
   * Every model this profile can actually call, grouped by provider.
   *
   * `listModels` may talk to the provider, so each provider gets a short deadline and
   * a failure is reported as an empty list rather than stalling the settings page.
   */
  async listModels() {
    const llm = this.getLlm?.()
    const roles = this.modelRoles()
    const resolved = {}
    for (const role of MODEL_ROLE_KEYS) resolved[role] = this.resolveRoute(role)
    if (llm === undefined || llm === null) {
      return { providers: [], models: [], roles: resolved, error: this.t('h.err.noLlm'), defaultSelection: null }
    }
    let providers = []
    try {
      providers = typeof llm.listProviders === 'function' ? (llm.listProviders() ?? []) : []
    } catch { providers = [] }
    const models = []
    for (const provider of providers) {
      const id = typeof provider === 'string' ? provider : String(provider?.id ?? '')
      const name = typeof provider === 'string' ? provider : String(provider?.name ?? id)
      if (id === '') continue
      let list = []
      try {
        list = await Promise.race([
          llm.listModels(id),
          new Promise(resolve => setTimeout(() => resolve([]), 4000)),
        ]) ?? []
      } catch { list = [] }
      for (const model of list) {
        const modelId = String(model?.id ?? model ?? '').trim()
        if (modelId === '') continue
        models.push({
          provider: id,
          providerName: name,
          model: modelId,
          name: String(model?.name ?? modelId),
          description: model?.description === undefined ? '' : String(model.description),
          family: familyOf(modelId),
          contextWindow: Number(model?.context?.contextWindow ?? model?.contextWindow ?? 0) || null,
        })
      }
    }
    // The route the profile itself would use, so the page can offer it when a
    // provider advertises nothing (an adapter may know its models only via config).
    let defaultSelection = null
    try {
      const selection = this.getDefaultSelection?.()
      if (selection?.provider && selection?.model) {
        defaultSelection = { provider: selection.provider, model: selection.model, family: familyOf(selection.model) }
      }
    } catch { defaultSelection = null }
    return {
      providers: providers.map(provider => ({
        id: typeof provider === 'string' ? provider : String(provider?.id ?? ''),
        name: typeof provider === 'string' ? provider : String(provider?.name ?? provider?.id ?? ''),
      })),
      models,
      roles: resolved,
      defaultSelection,
      error: null,
    }
  }

  /**
   * Warn when the reviewer is not actually independent of the executor.
   *
   * This is the check that was missing: the old code compared against a model string
   * that was never supplied, so `independent` was always true. Now both sides come
   * from real routes, and the same-family case is reported instead of assumed away.
   */
  roleIndependence() {
    const executor = this.resolveRoute('default')
    const reviewer = this.resolveRoute('reviewer')
    if (executor === null || reviewer === null) {
      return { independent: null, executorFamily: null, reviewerFamily: null, reason: 'no-route' }
    }
    const executorFamily = familyOf(executor.model)
    const reviewerFamily = familyOf(reviewer.model)
    const sameRoute = executor.provider === reviewer.provider && executor.model === reviewer.model
    return {
      independent: !sameRoute && executorFamily !== reviewerFamily,
      sameRoute,
      executorFamily,
      reviewerFamily,
      executor: { provider: executor.provider, model: executor.model },
      reviewer: { provider: reviewer.provider, model: reviewer.model },
      reason: sameRoute ? 'same-route' : (executorFamily === reviewerFamily ? 'same-family' : 'ok'),
    }
  }

  llmAvailable() {
    const llm = this.getLlm?.()
    return llm !== undefined && llm !== null && typeof llm.stream === 'function'
  }

  /**
   * Ask a model by running an agent, instead of a bare completion.
   *
   * Reviewers and judges were plain completions: no tools, no preset, nothing an agent could
   * do. They now run as agents on PTC, with one hard rule in the prompt — a reviewer that
   * edits the deliverable invalidates its own verdict.
   *
   * Gate actions are refused while this runs (executorActing), so an agent cannot accept its
   * own review or advance the task it is judging.
   */
  async callModelViaAgent({ system, user, role = 'default', purpose = 'research-workbench', presetId = null, timeoutMs = 0 }) {
    if (typeof this.runAgent !== 'function') throw new Error(this.t('h.err.agentRunnerUnavailable'))
    const route = this.resolveRoute(role)
    if (route === null) throw new Error(this.t('h.err.noRoute'))
    const guard = [
      '你这次是以只读身份参与：不要修改、移动或删除任何文件，不要新建交付物。',
      '不要调用 research_workbench 里会改变任务状态的任何动作（accept_stage、complete_stage、audit_stage、review_stage、skip_stage 等）。',
      '只输出要求的结论本身。',
    ].join('\n')
    const previous = this.executorActing
    this.executorActing = true
    try {
      const report = await this.runAgent({
        ctx: this.ctx,
        route,
        presetId: presetId ?? undefined,
        system: guard + '\n\n' + String(system ?? ''),
        prompt: user,
        timeoutMs: timeoutMs > 0 ? timeoutMs : undefined,
        // Carried through so the runner's own diagnostics name the caller, not just 'agent'.
        purpose: String(purpose ?? ''),
        label: String(purpose ?? 'agent').replace(/[^a-z0-9-]/gi, ''),
      })
      if (report?.ok !== true) {
        throw new Error(this.t('h.err.agentTurnFailed', { reason: String(report?.reason ?? 'unknown') }))
      }
      return {
        text: String(report.text ?? ''),
        provider: report.provider ?? route.provider,
        model: report.model ?? route.model,
        viaAgent: true,
        preset: report.preset ?? null,
      }
    } finally {
      this.executorActing = previous
    }
  }

  async callModel({ system, user, maxTokens = 3000, temperature = 0.1, purpose = 'research-workbench', role = 'default' }) {
    const llm = this.getLlm?.()
    if (!this.llmAvailable()) throw new Error(this.t('h.err.noLlm'))
    const route = this.resolveRoute(role)
    if (route === null) throw new Error(this.t('h.err.noRoute'))
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error(this.t('h.err.modelTimeout'))), this.modelTimeoutMs)
    try {
      let text = ''
      let failure = null
      const stream = llm.stream({
        provider: route.provider,
        model: route.model,
        system,
        messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
        temperature,
        maxTokens,
        purpose,
        signal: controller.signal,
      })
      let reasoningChars = 0
      for await (const chunk of stream) {
        if (chunk.type === 'text-delta') text += chunk.text
        // Reasoning deltas count against maxTokens on reasoning models: a budget
        // spent entirely on thinking yields an EMPTY answer, which is otherwise
        // indistinguishable from a dead channel.
        else if (chunk.type === 'reasoning-delta' || chunk.type === 'reasoning') {
          reasoningChars += String(chunk.text ?? chunk.delta ?? '').length
        } else if (chunk.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted')) {
          failure = chunk.reason.failure
        }
      }
      if (failure !== null && failure !== undefined) {
        const message = String(failure.message ?? this.t('h.err.modelFailed'))
        // A provider quota answer is not a bug in this plugin: say what happened
        // and when to retry instead of surfacing the raw provider payload.
        if (/429|TooManyRequests|RateLimit|TPM|Tokens Per Minute/i.test(message)) {
          throw new Error(this.t('h.err.modelRateLimited'))
        }
        throw new Error(message)
      }
      if (text.trim() === '') {
        // Say which failure this is: a model that thought and ran out of budget needs a
        // bigger maxTokens, not a retry; a silent channel needs a retry.
        throw new Error(reasoningChars > 0
          ? this.t('h.err.emptyAfterReasoning', { chars: reasoningChars, maxTokens })
          : this.t('h.err.emptyJudge'))
      }
      return { text, provider: route.provider, model: route.model }
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * One judge round: an isolated model call without tools, then a strict parse.
   *
   * A malformed answer is retried once with an explicit reminder, because the
   * failure mode is almost always "wrapped the JSON in prose", not "the model
   * could not judge". Both failures are reported as `used: false` with the real
   * reason, so the UI never claims a judge verdict it does not have.
   */
  async runJudge({ system, user, purpose, role = 'judge' }) {
    const t = makeT(this.uiLanguage())
    let lastError = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const strict = attempt === 0
          ? user
          : `${user}\n\n${t('h.judge.retryHint')}`
        const answer = await this.callModelViaAgent({ system, user: strict, purpose, role })
        const parsed = parseJudge(answer.text, t)
        return { used: true, model: answer.model, error: null, ...parsed }
      } catch (error) {
        lastError = error
      }
    }
    return { used: false, ok: true, risks: [], notes: [], model: null, error: String(lastError?.message ?? lastError) }
  }

  // -------------------------------------------------------------- capabilities

  capabilities({ force = false } = {}) {
    if (force) resetCapabilityCache()
    const caps = probeCapabilities({ llmAvailable: this.llmAvailable() })
    return caps
  }

  // ------------------------------------------------------ capability installation

  /** What the page may offer to install, cheap first. */
  capabilityInstallCatalog() {
    return INSTALLABLE_KEYS
      .filter(key => isInstallable(key))
      .map(key => ({
        key,
        label: INSTALLABLE_CAPABILITIES[key].label,
        // TeX and Lean pull gigabytes; the page says so before the button is pressed.
        weight: INSTALLABLE_CAPABILITIES[key].weight,
      }))
  }

  /** One install's state, as the page reads it. */
  capabilityInstallView(key) {
    const state = this.capabilityInstalls.get(String(key ?? ''))
    if (state === undefined) return null
    return {
      key: String(key),
      status: state.status,
      startedAt: state.startedAt,
      endedAt: state.endedAt,
      report: state.report,
      // The probe's own words after the run: what the page shows instead of a claim.
      detail: state.detail,
      error: state.error,
      lines: state.lines.slice(-40),
    }
  }

  capabilityInstallViews() {
    const out = {}
    for (const key of this.capabilityInstalls.keys()) out[key] = this.capabilityInstallView(key)
    return out
  }

  /**
   * Start one capability install, driven by an agent.
   *
   * The run is detached: the page gets an id-less "running" state back immediately and polls
   * `capability.installState`. Only one install runs at a time — two package managers racing
   * on one machine is how a half-installed toolchain happens — and the same key is allowed
   * to be retried after it finished, so a failed attempt is not a dead end.
   *
   * Success is NOT the agent's claim: when the turn ends the probe is re-run, and the
   * capability's own `ok` decides the status.
   */
  installCapability(key) {
    const target = String(key ?? '')
    if (!isInstallable(target)) throw new Error(this.t('h.err.installUnknown', { key: target }))
    const busy = [...this.capabilityInstalls.entries()].find(([, state]) => state.status === 'running')
    if (busy !== undefined) throw new Error(this.t('h.err.installBusy', { key: INSTALLABLE_CAPABILITIES[busy[0]]?.label ?? busy[0] }))
    if (typeof this.runAgent !== 'function') throw new Error(this.t('h.err.agentRunnerUnavailable'))
    const availability = executorAvailability(this.ctx ?? {})
    if (availability.ready !== true) {
      throw new Error(this.t('h.err.installUnavailable', { missing: availability.problems.join('、') }))
    }
    const probe = this.capabilities({ force: true })[target] ?? { ok: false, detail: '(没有这一项探测)' }
    if (probe.ok === true) {
      // Nothing to do: report the truth instead of starting an agent to install something
      // that is already there.
      const done = {
        status: 'ok',
        startedAt: nowIso(),
        endedAt: nowIso(),
        report: this.t('h.install.alreadyOk'),
        detail: String(probe.detail ?? ''),
        error: '',
        lines: [],
      }
      this.capabilityInstalls.set(target, done)
      return this.capabilityInstallView(target)
    }
    const recipe = INSTALLABLE_CAPABILITIES[target]
    const state = {
      status: 'running',
      startedAt: nowIso(),
      endedAt: null,
      report: '',
      detail: String(probe.detail ?? ''),
      error: '',
      lines: [],
    }
    this.capabilityInstalls.set(target, state)
    this.logger?.info?.(`research workbench: installing capability ${target} with an agent`)
    // Detached on purpose: the HTTP/action call must return while the agent works.
    this.runCapabilityInstall(target, recipe, probe).catch(error => {
      state.status = 'failed'
      state.endedAt = nowIso()
      state.error = String(error?.message ?? error)
      this.logger?.warn?.(`research workbench: capability ${target} install failed: ${state.error}`)
    })
    return this.capabilityInstallView(target)
  }

  /** The detached half of `installCapability`: run the agent, then let the probe judge it. */
  async runCapabilityInstall(key, recipe, probe) {
    const state = this.capabilityInstalls.get(key)
    if (state === undefined) return
    // Feed lines are what the page shows while it waits; the full transcript stays in the
    // agent's own session, which is where a post-mortem should look.
    const onFeed = entry => {
      try {
        const title = String(entry?.title ?? '').trim()
        if (title === '') return
        state.lines.push({ at: nowIso(), kind: String(entry?.kind ?? ''), title: title.slice(0, 300) })
        if (state.lines.length > 200) state.lines = state.lines.slice(-200)
      } catch { /* the feed must never break an install */ }
    }
    const result = await this.runAgent({
      ctx: this.ctx,
      prompt: installPrompt({ key, recipe, probe }),
      // PTC: the point of this agent is to run commands on the machine.
      presetId: 'ptc',
      timeoutMs: recipe.timeoutMs,
      label: `install-${key}`,
      logger: this.logger,
      onFeed,
    })
    const after = this.capabilities({ force: true })
    const ok = after[key]?.ok === true
    state.endedAt = nowIso()
    state.detail = String(after[key]?.detail ?? '')
    state.report = String(result?.text ?? '').slice(0, 8000)
    state.error = result?.ok === true ? '' : String(result?.detail ?? result?.reason ?? '')
    // Three outcomes, and they are not the same thing: installed, ran-but-still-missing,
    // and the turn itself failed (timeout, no route, rate limit).
    state.status = ok ? 'ok' : (result?.ok === true ? 'unverified' : 'failed')
    this.logger?.info?.(`research workbench: capability ${key} install finished as ${state.status}`)
    return state
  }

  // ------------------------------------------------------------------ snapshot

  skillView(skill, { withContent = true } = {}) {
    const versions = Array.isArray(skill.versions) ? skill.versions : []
    const current = versions[versions.length - 1]
    return {
      id: skill.id,
      key: skill.key,
      name: skill.name,
      description: skill.description,
      whenToUse: skill.whenToUse,
      category: skill.category,
      categoryLabel: this.t(`h.category.${skill.category}`),
      enabled: this.enabledGroups().includes(skill.category),
      requires: Array.isArray(skill.requires) ? skill.requires : ['none'],
      // A skill can be in an enabled group and still be blocked by a toggle.
      availability: skillAvailability(
        skill.key,
        Array.isArray(skill.requires) ? skill.requires : ['none'],
        this.toggles(),
      ),
      recommended: skill.recommended === true,
      rLevel: String(skill.rLevel ?? ''),
      auxiliary: skill.auxiliary === true,
      builtin: skill.builtin === true,
      content: withContent ? String(skill.content ?? '') : undefined,
      version: current?.version ?? 1,
      createdAt: skill.createdAt,
      updatedAt: skill.updatedAt,
      updateCount: Math.max(0, versions.length - 1),
    }
  }

  workflowView(workflow, skillsByKey) {
    const versions = Array.isArray(workflow.versions) ? workflow.versions : []
    const current = versions[versions.length - 1]
    // Display and run the ACTIVE revision, and hand the list along so the library can
    // show what else exists and switch to it.
    const resolved = resolveWorkflow(workflow)
    const effective = { ...workflow, ...resolved.definition }
    const skillKeys = Array.isArray(effective.skillKeys) ? effective.skillKeys : []
    return {
      id: workflow.id,
      key: workflow.key,
      name: effective.name,
      description: effective.description,
      builtin: workflow.builtin === true,
      skillKeys,
      steps: skillKeys.map((key, index) => {
        const skill = skillsByKey.get(key)
        return {
          index: index + 1,
          skillKey: key,
          title: skill?.name ?? key,
          category: skill?.category ?? 'unknown',
          missing: skill === undefined,
        }
      }),
      contracts: {
        review: String(effective.contracts?.review ?? ''),
        acceptance: String(effective.contracts?.acceptance ?? ''),
        exit: String(effective.contracts?.exit ?? ''),
      },
      requires: Array.isArray(effective.requires) ? effective.requires : ['none'],
      // What the user must supply before this workflow can start, and what it
      // usually continues from. Without these the first stage would have to guess.
      entryInputs: Array.isArray(effective.entryInputs)
        ? effective.entryInputs.map(definition => ({
          key: definition.key,
          label: definition.label,
          hint: definition.hint ?? '',
          required: definition.required === true,
          placeholder: definition.placeholder ?? '',
        }))
        : [],
      continuesFrom: String(effective.continuesFrom ?? ''),
      // The counters the contract talks about, exposed so the UI can show the
      // budget before it is spent.
      stagePolicy: {
        maxRounds: Number(effective.stagePolicy?.maxRounds) > 0 ? Number(effective.stagePolicy.maxRounds) : 2,
        maxAttempts: Number(effective.stagePolicy?.maxAttempts) > 0 ? Number(effective.stagePolicy.maxAttempts) : 3,
        backEdges: Array.isArray(effective.stagePolicy?.backEdges) ? effective.stagePolicy.backEdges : [],
        signers: Array.isArray(effective.stagePolicy?.signers) ? effective.stagePolicy.signers : [],
      },
      // Groups this workflow depends on; the picker uses it to warn before start.
      groups: [...new Set(skillKeys.map(key => skillsByKey.get(key)?.category).filter(Boolean))],
      version: current?.version ?? 1,
      // Revision metadata: which version is active, what else exists, and why.
      activeRevisionId: resolved.revisionId,
      versionLabel: resolved.label,
      revisions: revisionsOf(workflow).map(revision => ({
        id: revision.id,
        label: revision.label,
        note: revision.note,
        at: revision.at,
        sourceTaskId: revision.sourceTaskId ?? null,
        changed: revisionSummary(revision),
      })),
      createdAt: workflow.createdAt,
      updatedAt: workflow.updatedAt,
      updateCount: Math.max(0, versions.length - 1),
    }
  }

  taskView(task) {
    const stages = Array.isArray(task.stages) ? task.stages : []
    // Only accepted (or deliberately skipped) stages count as progress: a stage
    // that merely reports itself done has not been verified yet.
    const done = stages.filter(stage => stage.status === 'accepted' || stage.status === 'skipped').length
    const awaiting = stages.filter(stage => stage.status === 'done').length
    const active = stages.find(stage => stage.status === 'running')
    const artifacts = stages.reduce((total, stage) => total + (Array.isArray(stage.artifacts) ? stage.artifacts.length : 0), 0)
    return {
      id: task.id,
      name: task.name,
      folder: task.folder,
      workflowId: task.workflowId,
      workflowName: task.workflowName,
      workflowKey: task.workflowKey,
      workflowSource: task.workflowSource ?? null,
      workflowPath: task.workflowPath ?? null,
      // What the user supplied at start-up, plus the definitions, so any surface
      // can show "this task was started with …" without re-reading the workflow.
      entry: task.entry ?? {},
      entryInputs: task.workflowSnapshot?.entryInputs ?? [],
      status: task.status,
      parentId: task.parentId ?? null,
      rootId: task.rootId ?? task.id,
      forkStage: task.forkStage ?? null,
      inheritedFrom: task.inheritedFrom ?? null,
      importedFrom: task.importedFrom ?? null,
      // Which stage is the debugging one, when this task has one. The Client swaps its
      // two columns for that stage; without this field it could not tell, and rendered
      // the ordinary layout for every stage.
      debugStage: task.workflowSnapshot?.debugStage ?? null,
      // Which skeleton this run follows, plus why — the interface shows both.
      template: this.templateFor(task),
      templateId: task.templateId ?? null,
      templateReason: task.templateReason ?? null,
      loop: this.loopView(task),
      debugOf: task.debugOf ?? null,
      duplicatedFrom: task.duplicatedFrom ?? null,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      startedAt: task.startedAt ?? null,
      endedAt: task.endedAt ?? null,
      progress: { done, total: stages.length, artifacts, awaiting },
      activeStage: active === undefined ? null : { index: active.index, title: active.title },
      awaitingStage: (() => {
        const waiting = stages.find(stage => stage.status === 'done')
        return waiting === undefined ? null : { index: waiting.index, title: waiting.title }
      })(),
      // The stop condition made visible: a parked stage blocks progress and the
      // list view can say why without opening the task.
      escalatedStage: (() => {
        const parked = stages.find(stage => stage.status === 'escalated')
        return parked === undefined
          ? null
          : { index: parked.index, title: parked.title, reason: parked.escalation?.reason ?? '' }
      })(),
      stagePolicy: this.stagePolicyOf(task),
      // What the autonomous runner is doing. `state` is 'running' while a loop is
      // live, so the UI can poll faster and show the stage it is on.
      run: (() => {
        const live = this.runs?.get?.(task.id)
        const record = task.run ?? null
        if (live !== undefined) {
          return {
            state: 'running',
            startedAt: live.startedAt,
            stage: live.stage,
            finishedAt: null,
            stopReason: null,
            stagesDone: record?.stagesDone ?? 0,
            lastEvent: record?.lastEvent ?? null,
          }
        }
        return record
      })(),
      stageCount: stages.length,
      hasPreflight: task.preflight !== undefined && task.preflight !== null,
      lastValidation: task.preflight === undefined || task.preflight === null
        ? null
        : { at: task.preflight.at, ok: task.preflight.ok },
    }
  }

  snapshot() {
    const skillsByKey = new Map(this.db.skills.map(skill => [skill.key, skill]))
    const skills = this.db.skills
      .slice()
      .sort((a, b) => (a.builtin === b.builtin ? String(a.name).localeCompare(String(b.name), 'zh') : (a.builtin ? 1 : -1)))
      .map(skill => this.skillView(skill, { withContent: false }))
    const workflows = this.db.workflows
      .slice()
      .sort((a, b) => (a.builtin === b.builtin ? String(a.name).localeCompare(String(b.name), 'zh') : (a.builtin ? 1 : -1)))
      .map(workflow => this.workflowView(workflow, skillsByKey))
    const tasks = this.db.tasks
      .slice()
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .map(task => this.taskView(task))
    const templates = this.templates()
    return {
      ok: true,
      now: nowIso(),
      version: this.version ?? '0.0.0',
      dataDir: this.store.file,
      settings: this.settingsView(),
      // Templates are part of the state so the wizard can offer them without a second call.
      templates,
      languages: LANGS.map(code => ({ code, label: LANG_LABELS[code] })),
      outputLanguages: Object.entries(OUTPUT_LANGUAGES).map(([code, label]) => ({ code, label })),
      groups: this.groupView(),
      capabilities: this.capabilities(),
      // Which missing capabilities the page may offer to install, plus how far an install
      // has got. Separate from `capabilities`: one is a fact about the machine, the other
      // is a session's progress at changing it.
      capabilityInstall: {
        catalog: this.capabilityInstallCatalog(),
        states: this.capabilityInstallViews(),
      },
      categoryLabels: this.categoryLabels(),
      skills,
      workflows,
      tasks,
      stats: {
        tasks: tasks.length,
        forks: tasks.filter(task => task.parentId !== null).length,
        // `skills` counts the 81-skill ledger only; auxiliary rules are reported
        // separately so the documented total stays exact.
        skills: skills.filter(skill => skill.auxiliary !== true).length,
        auxiliary: skills.filter(skill => skill.auxiliary === true).length,
        customSkills: skills.filter(skill => !skill.builtin).length,
        workflows: workflows.length,
        customWorkflows: workflows.filter(workflow => !workflow.builtin).length,
        templates: templates.length,
        customTemplates: templates.filter(template => template.source !== 'builtin').length,
      },
    }
  }

  detail(taskId) {
    const task = this.findTask(taskId)
    return { ok: true, task: this.fullTask(task) }
  }

  fullTask(task) {
    return {
      ...this.taskView(task),
      stages: (Array.isArray(task.stages) ? task.stages : []).map(stage => ({
        id: stage.id,
        index: stage.index,
        skillKey: stage.skillKey,
        title: stage.title,
        category: stage.category,
        status: stage.status,
        summary: String(stage.summary ?? ''),
        artifacts: Array.isArray(stage.artifacts) ? stage.artifacts : [],
        startedAt: stage.startedAt ?? null,
        endedAt: stage.endedAt ?? null,
        gate: String(stage.gate ?? ''),
        inherited: stage.inherited === true,
        // Marks the debugging stage: its work is done in the page, not by an agent.
        interactive: stage.interactive === true,
        verdict: stage.verdict ?? null,
        audit: stage.audit ?? null,
        review: stage.review ?? null,
        // Counters the contract talks about, so a surface can show "评审 1/2 轮、
        // 重做 0/3 次" instead of leaving the reader to guess.
        reviewRounds: Number(stage.reviewRounds ?? 0),
        attempts: Number(stage.attempts ?? 0),
        escalation: stage.escalation ?? null,
        history: Array.isArray(stage.history) ? stage.history : [],
      })),
      events: Array.isArray(task.events) ? task.events.slice(-200) : [],
      preflight: task.preflight ?? null,
      validations: Array.isArray(task.validations) ? task.validations.slice(-20) : [],
    }
  }

  // --------------------------------------------------------------------- lookup

  findTask(taskId) {
    const task = this.db.tasks.find(item => item.id === taskId)
    if (task === undefined) throw new Error(this.t('h.err.taskNotFound'))
    return task
  }

  findSkill(skillId) {
    const skill = this.db.skills.find(item => item.id === skillId)
    if (skill === undefined) throw new Error(this.t('h.err.skillNotFound'))
    return skill
  }

  findWorkflow(workflowId) {
    const workflow = this.db.workflows.find(item => item.id === workflowId)
    if (workflow === undefined) throw new Error(this.t('h.err.workflowNotFound'))
    return workflow
  }

  /**
   * Skills keyed by key, each resolved to its ACTIVE revision.
   *
   * Resolving here rather than at every call site is what makes revisions work for free:
   * registration, validation, the audit's assertion count and the stage prompt all read
   * content from this map, so an active revision takes effect everywhere at once and no
   * consumer has to know versions exist.
   */
  skillsByKey() {
    return new Map(this.db.skills.map(skill => {
      const resolved = resolveSkill(skill)
      return [skill.key, {
        ...skill,
        ...resolved.definition,
        activeRevisionId: resolved.revisionId,
        revisionLabel: resolved.label,
      }]
    }))
  }

  /**
   * Push one line onto a task's run feed.
   *
   * Wrapped so a feed problem can never surface as a run problem, and so the call sites are
   * readable: they are scattered through the runner.
   */
  feed(task, entry) {
    try {
      return pushFeed(task?.id, task?.folder, entry)
    } catch {
      return null
    }
  }

  /**
   * Read a task's feed, rebuilding it from disk when memory has nothing.
   *
   * After a restart the buffer is empty but the JSONL file is not; opening the column on a
   * task that clearly did work should not show nothing.
   */
  runFeed({ taskId, cursor = 0, reload = false }) {
    const task = this.findTask(taskId)
    let result = readFeed(task.id, cursor)
    if ((result.total === 0 || reload === true) && result.total === 0) {
      result = loadFeedFromDisk(task.id, task.folder)
      if (cursor > 0) {
        result = { ...result, entries: result.entries.filter(entry => entry.seq > cursor) }
      }
    }
    return {
      ok: true,
      taskId: task.id,
      status: task.status,
      running: task.status === 'running',
      ...result,
    }
  }

  /** Drop a task's feed so a fresh run starts with an empty column. */
  clearRunFeed(taskId) {
    resetFeed(this.findTask(taskId).id)
    return { ok: true }
  }

  event(task, kind, text) {
    task.events = Array.isArray(task.events) ? task.events : []
    const entry = { at: nowIso(), kind, text }
    task.events.push(entry)
    if (task.events.length > 500) task.events = task.events.slice(-400)
    task.updatedAt = nowIso()
    // The append-only project log is written here rather than at save time, so
    // the ordering of events survives even when several land in one mutation.
    appendProjectEvent(task, entry)
  }

  /** One decision line in the project's gate log. */
  gateLog(task, entry) {
    appendGateLog(task, entry)
  }

  // ------------------------------------------------------------------- folders

  listDirectory(inputPath) {
    const home = homedir()
    let target = typeof inputPath === 'string' ? inputPath.trim() : ''
    if (target === '') {
      const drives = process.platform === 'win32'
        ? Array.from({ length: 26 }, (_, index) => `${String.fromCharCode(65 + index)}:\\`)
          .filter(drive => existsSync(drive))
        : [home]
      return {
        ok: true,
        path: '',
        parent: null,
        drives,
        dirs: drives.map(drive => ({ name: drive, path: drive })),
      }
    }
    if (!isAbsolute(target)) target = resolve(home, target)
    let stat
    try { stat = statSync(target) } catch { throw new Error(this.t('h.err.pathUnavailable', { path: target })) }
    if (!stat.isDirectory()) throw new Error(this.t('h.err.folderOnly'))
    const parent = dirname(target.replace(/[\\/]+$/, '')) || null
    let dirs = []
    try {
      dirs = readdirSync(target, { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .slice(0, 300)
        .map(entry => ({ name: entry.name, path: join(target, entry.name) }))
        .sort((a, b) => a.name.localeCompare(b.name, 'zh'))
    } catch (error) {
      throw new Error(this.t('h.err.folderUnreadable', { detail: String(error?.message ?? error) }))
    }
    return { ok: true, path: target, parent, drives: [], dirs }
  }

  ensureFolder(folder) {
    if (typeof folder !== 'string' || folder.trim() === '') throw new Error(this.t('h.err.folderRequired'))
    const target = folder.trim()
    if (!isAbsolute(target)) throw new Error(this.t('h.err.folderNotAbsolute'))
    if (!existsSync(target) || !statSync(target).isDirectory()) throw new Error(this.t('h.err.folderMissing', { path: target }))
    return target
  }

  // --------------------------------------------------------------------- tasks

  createTask(payload = {}) {
    const name = asString(payload.name, 120).trim()
    if (name === '') throw new Error(this.t('h.err.taskNameRequired'))
    const folder = this.ensureFolder(payload.folder)
    // Per-task retry budget. Absent means "use the profile setting"; it deliberately does not
    // get baked into the snapshot, so changing the profile default later still applies to tasks
    // that never asked for their own.
    let stagePolicyOverride
    if (payload.maxAttempts !== undefined && payload.maxAttempts !== null && String(payload.maxAttempts) !== '') {
      const value = Number(payload.maxAttempts)
      if (!Number.isFinite(value) || Math.floor(value) < 1 || Math.floor(value) > 10) {
        throw new Error(this.t('h.err.stageMaxAttemptsRange'))
      }
      stagePolicyOverride = { maxAttempts: Math.floor(value) }
    }
    let workflow = null
    let customWorkflow = null
    if (typeof payload.workflowFile === 'string' && payload.workflowFile !== '') {
      // A workflow declared by a DSL file in the project folder.
      const loaded = this.projectWorkflowByPath(payload.workflowFile)
      if (loaded.ok !== true) {
        throw new Error(this.t('h.err.workflowFileInvalid', {
          list: loaded.problems.map(problem => problem.detail).join('; '),
        }))
      }
      customWorkflow = {
        key: loaded.key,
        name: loaded.name,
        description: loaded.description,
        skillKeys: loaded.skillKeys,
        contracts: loaded.contracts,
        source: 'file',
        path: loaded.path,
      }
    } else if (typeof payload.workflowId === 'string' && payload.workflowId !== '') {
      workflow = this.findWorkflow(payload.workflowId)
    } else if (Array.isArray(payload.skillKeys) && payload.skillKeys.length > 0) {
      const skillKeys = asStringArray(payload.skillKeys)
      const skillsByKey = this.skillsByKey()
      const missing = skillKeys.filter(key => !skillsByKey.has(key))
      if (missing.length > 0) throw new Error(this.t('h.err.missingSkills', { list: missing.join(', ') }))
      customWorkflow = {
        key: 'custom',
        name: asString(payload.workflowName, 120).trim() || this.t('h.event.defaultComboName'),
        description: this.t('h.event.defaultComboDescription'),
        skillKeys,
        contracts: {
          review: asString(payload.contracts?.review, CONTRACT_CHAR_LIMIT),
          acceptance: asString(payload.contracts?.acceptance, CONTRACT_CHAR_LIMIT),
          exit: asString(payload.contracts?.exit, CONTRACT_CHAR_LIMIT),
        },
      }
      if (payload.saveWorkflow === true) {
        const saved = this.createWorkflow({
          name: customWorkflow.name,
          description: customWorkflow.description,
          skillKeys,
          contracts: customWorkflow.contracts,
          requires: [],
        })
        workflow = this.findWorkflow(saved.workflowId)
        customWorkflow = null
      }
    }
    if (workflow === null && customWorkflow === null) throw new Error(this.t('h.err.workflowRequired'))
    const effective = workflow ?? customWorkflow
    // A contract override supplied at creation time wins over the workflow's own
    // text, for EVERY source (built-in, DSL file, self-composed). Before this, the
    // wizard's three contract fields were silently dropped for built-in and file
    // workflows: the inputs existed but had no effect.
    //
    // Computed into locals instead of written back onto `effective`: that object is
    // the workflow LIBRARY entry (or a DSL object), so mutating it would rewrite the
    // workflow for every later task.
    let effectiveContracts = {
      review: String(effective.contracts?.review ?? ''),
      acceptance: String(effective.contracts?.acceptance ?? ''),
      exit: String(effective.contracts?.exit ?? ''),
    }
    let contractsEdited = false
    if (payload.contracts !== null && typeof payload.contracts === 'object') {
      const override = {}
      for (const key of ['review', 'acceptance', 'exit']) {
        const value = asString(payload.contracts[key], CONTRACT_CHAR_LIMIT)
        if (value.trim() === '') continue
        override[key] = value
      }
      if (Object.keys(override).length > 0) {
        effectiveContracts = { ...effectiveContracts, ...override }
        // Record that the text is the user's, not the workflow's: the task must be
        // able to explain why its contract differs from the library entry.
        contractsEdited = true
      }
    }
    // Entry inputs are what the user must supply before the first stage can run.
    // The first skill's "input contract" assumes upstream artefacts exist; when a
    // user starts here, they do not, so they are collected and validated now.
    const entryDefinitions = Array.isArray(effective.entryInputs) ? effective.entryInputs : []
    const suppliedEntry = payload.entry !== null && typeof payload.entry === 'object' ? payload.entry : {}
    const entry = {}
    const missing = []
    for (const definition of entryDefinitions) {
      const value = asString(suppliedEntry[definition.key], 8000).trim()
      if (value === '') {
        if (definition.required === true) missing.push(definition.label)
        continue
      }
      entry[definition.key] = value
    }
    if (missing.length > 0) {
      throw new Error(this.t('h.err.entryMissing', { list: missing.join('、') }))
    }
    const skillKeys = Array.isArray(effective.skillKeys) ? effective.skillKeys : []
    const skillsByKey = this.skillsByKey()
    // The retrieval mode is a user decision made before the first query, so it is
    // resolved here and frozen into the task. An earlier corpus in the same folder can
    // only be continued if the user said so.
    const retrievalPlan = this.resolveRetrievalPlan(folder, payload.retrieval)
    const stages = skillKeys.map((key, index) => {
      const skill = skillsByKey.get(key)
      return {
        id: newId('stage'),
        index: index + 1,
        skillKey: key,
        title: skill?.name ?? key,
        category: skill?.category ?? 'unknown',
        status: 'pending',
        summary: '',
        artifacts: [],
        startedAt: null,
        endedAt: null,
        gate: String(effective.contracts?.review ?? '').slice(0, 200),
      }
    })
    const at = nowIso()
    const task = {
      id: newId('task'),
      name,
      folder,
      workflowId: workflow?.id ?? null,
      workflowKey: effective.key ?? 'custom',
      workflowName: effective.name,
      // A DSL file in the project is the workflow's source of truth; record its
      // path so the task is traceable back to the file that produced it.
      workflowSource: effective.source === 'file' ? 'file' : (workflow === null ? 'composed' : 'library'),
      workflowPath: effective.source === 'file' ? String(effective.path ?? '') : null,
      workflowSnapshot: {
        skillKeys,
        contracts: effectiveContracts,
        // True when the user overrode the text at creation time; the task detail and
        // the reviewer both need to know the contract is not the library's.
        contractsEdited,
        signature: workflowSignature(effective),
        // Snapshot the definitions so the task still explains itself after the
        // workflow is edited: the user must see what was asked for.
        stagePolicy: effective.stagePolicy ?? { maxRounds: 2, maxAttempts: 3, signers: [] },
        entryInputs: entryDefinitions.map(definition => ({
          key: definition.key,
          label: definition.label,
          hint: definition.hint ?? '',
          required: definition.required === true,
        })),
      },
      entry,
      // The structure template this run follows (pinned at creation): a review must not
      // change shape halfway, so the resolved skeleton is stored on the task itself.
      template: null,
      templateId: null,
      templateReason: null,
      // Loop comparison ledger for W9/W10 (null for every other workflow).
      loop: null,
      // Per-task retry budget chosen at creation; stagePolicyOf prefers it over the profile
      // setting and the workflow default, and it is deliberately outside the snapshot.
      stagePolicyOverride,
      status: 'draft',
      parentId: null,
      rootId: null,
      forkStage: null,
      inheritedFrom: null,
      // How this run relates to an earlier corpus in the same folder. The user picks
      // this in the wizard; the retrieval stage reads it and may not change it.
      retrieval: retrievalPlan,
      createdAt: at,
      updatedAt: at,
      startedAt: null,
      endedAt: null,
      stages,
      validations: [],
      events: [{ at, kind: 'create', text: this.t('h.event.created', { name: effective.name, count: stages.length }) }],
      preflight: null,
    }
    task.rootId = task.id
    // Attach the template before the task is stored, so the snapshot is complete. A broken
    // template fails the creation rather than silently producing an untemplated review.
    this.attachTemplate(task, { templateId: payload.templateId ?? null, templateFile: payload.templateFile ?? null })
    if (this.loopWorkflow(task)) this.loopStateFor(task)
    this.db.tasks.push(task)
    this.save()
    return { ok: true, taskId: task.id, task: this.fullTask(task) }
  }

  /**
   * Edit the workflow snapshot a task runs on.
   *
   * A task freezes its workflow at creation so a running task cannot change
   * shape under itself. That freeze used to be a trap: validation reported
   * "contract is empty", the only fix lived in the workflow library, and the
   * task kept its old copy forever. This is the missing repair path, and it
   * clears the pre-flight report so the user must re-validate after editing.
   */
  updateTaskSnapshot(taskId, payload = {}) {
    const task = this.findTask(taskId)
    if (task.status === 'running' || task.status === 'completed') {
      throw new Error(this.t('h.err.snapshotLocked'))
    }
    const contracts = {
      review: payload.contracts === undefined ? task.workflowSnapshot.contracts.review : asString(payload.contracts?.review, CONTRACT_CHAR_LIMIT),
      acceptance: payload.contracts === undefined ? task.workflowSnapshot.contracts.acceptance : asString(payload.contracts?.acceptance, CONTRACT_CHAR_LIMIT),
      exit: payload.contracts === undefined ? task.workflowSnapshot.contracts.exit : asString(payload.contracts?.exit, CONTRACT_CHAR_LIMIT),
    }
    const skillsByKey = this.skillsByKey()
    let skillKeys = task.workflowSnapshot.skillKeys
    if (payload.skillKeys !== undefined) {
      const next = asStringArray(payload.skillKeys)
      if (next.length === 0) throw new Error(this.t('h.err.workflowNeedsSkill'))
      const missing = next.filter(key => !skillsByKey.has(key))
      if (missing.length > 0) throw new Error(this.t('h.err.missingSkills', { list: missing.join(', ') }))
      const started = (task.stages ?? []).some(stage => stage.status === 'accepted' || stage.status === 'skipped' || stage.status === 'done')
      if (started) throw new Error(this.t('h.err.chainLocked'))
      skillKeys = next
      task.stages = skillKeys.map((key, index) => {
        const skill = skillsByKey.get(key)
        return {
          id: newId('stage'),
          index: index + 1,
          skillKey: key,
          title: skill?.name ?? key,
          category: skill?.category ?? 'unknown',
          status: 'pending',
          summary: '',
          artifacts: [],
          startedAt: null,
          endedAt: null,
          gate: String(contracts.review).slice(0, 200),
        }
      })
    }
    task.workflowSnapshot = {
      ...task.workflowSnapshot,
      skillKeys,
      contracts,
      signature: workflowSignature({ skillKeys, contracts }),
    }
    task.preflight = null
    this.event(task, 'snapshot', this.t('h.event.snapshot'))
    this.save()
    return { ok: true, task: this.fullTask(task) }
  }

  deleteTasks(taskIds, { force = false } = {}) {
    const ids = asStringArray(taskIds)
    if (ids.length === 0) throw new Error(this.t('h.err.noTasksSelected'))
    const doomed = new Set(ids)
    // Children of a deleted task are deleted too: a fork without its parent
    // would show an orphan branch that cannot be interpreted.
    let grown = true
    while (grown) {
      grown = false
      for (const task of this.db.tasks) {
        if (task.parentId !== null && doomed.has(task.parentId) && !doomed.has(task.id)) {
          doomed.add(task.id)
          grown = true
        }
      }
    }
    const running = this.db.tasks.filter(task => doomed.has(task.id) && task.status === 'running')
    if (running.length > 0 && force !== true) {
      throw new Error(this.t('h.err.deleteRunning', { list: running.map(task => task.name).join(', ') }))
    }
    const before = this.db.tasks.length
    this.db.tasks = this.db.tasks.filter(task => !doomed.has(task.id))
    this.save()
    return {
      ok: true,
      deleted: before - this.db.tasks.length,
      runningDeleted: running.length,
      ids: [...doomed],
    }
  }

  /** How many tasks a delete would touch, so the UI can say it before acting. */
  deletionImpact(taskIds) {
    const ids = asStringArray(taskIds)
    const doomed = new Set(ids)
    let grown = true
    while (grown) {
      grown = false
      for (const task of this.db.tasks) {
        if (task.parentId !== null && doomed.has(task.parentId) && !doomed.has(task.id)) {
          doomed.add(task.id)
          grown = true
        }
      }
    }
    const affected = this.db.tasks.filter(task => doomed.has(task.id))
    return {
      ok: true,
      selected: ids.length,
      total: affected.length,
      children: affected.filter(task => task.parentId !== null && !ids.includes(task.id)).length,
      running: affected.filter(task => task.status === 'running').length,
      names: affected.map(task => ({ id: task.id, name: task.name, status: task.status, isChild: task.parentId !== null })),
    }
  }

  /**
   * Bring a draft task's snapshot up to the current built-in workflow.
   *
   * Only for tasks that have never run, and never when the user edited the contracts for
   * this task: their edits are a decision, not a stale cache. Returns true when something
   * changed, and records it as an event so the change is visible in the task's history.
   */
  syncDraftSnapshot(task) {
    if (task?.contractsEdited === true) return false
    if (String(task?.status ?? '') !== 'draft') return false
    if (task?.startedAt !== null && task?.startedAt !== undefined) return false
    const live = (this.db.workflows ?? []).find(item => item.key === task.workflowKey && item.builtin === true)
    if (live === undefined) return false
    const current = {
      skillKeys: Array.isArray(live.skillKeys) ? [...live.skillKeys] : [],
      contracts: {
        review: String(live.contracts?.review ?? ''),
        acceptance: String(live.contracts?.acceptance ?? ''),
        exit: String(live.contracts?.exit ?? ''),
      },
      signature: workflowSignature(live),
      stagePolicy: JSON.parse(JSON.stringify(live.stagePolicy ?? {})),
      entryInputs: JSON.parse(JSON.stringify(live.entryInputs ?? [])),
    }
    const snapshot = task.workflowSnapshot ?? {}
    const sameSignature = String(snapshot.signature ?? '') === current.signature
    const sameKeys = JSON.stringify(snapshot.skillKeys ?? []) === JSON.stringify(current.skillKeys)
    if (sameSignature && sameKeys) return false
    task.workflowSnapshot = { ...snapshot, ...current }
    task.events = Array.isArray(task.events) ? task.events : []
    task.events.push({
      at: nowIso(),
      kind: 'snapshot',
      text: this.t('h.event.snapshotSynced', { name: String(live.name ?? '') }),
    })
    task.updatedAt = nowIso()
    return true
  }

  taskWorkflow(task) {
    const skillsByKey = this.skillsByKey()
    const skillKeys = task.workflowSnapshot?.skillKeys ?? []
    return {
      key: task.workflowKey,
      name: task.workflowName,
      skillKeys,
      contracts: task.workflowSnapshot?.contracts ?? {},
      signature: task.workflowSnapshot?.signature ?? '',
      skills: skillKeys.map(key => skillsByKey.get(key)).filter(Boolean),
    }
  }

  async validateTaskPreflight(task, { runJudge = true } = {}) {
    // A never-started task should be judged by today's contracts, not by whatever was in the
    // library the day it was created.
    if (this.syncDraftSnapshot(task) === true) this.save()
    const workflow = this.taskWorkflow(task)
    const skillsByKey = this.skillsByKey()
    const caps = this.capabilities()
    const t = makeT(this.uiLanguage())
    const outputLanguage = OUTPUT_LANGUAGES[this.outputLanguage()] ?? this.outputLanguage()
    const checklist = workflowChecklist({
      workflow,
      skillsByKey,
      caps,
      folder: task.folder,
      t,
      enabledGroups: this.enabledGroups(),
      toggles: this.toggles(),
    })
    let judge = { used: false, ok: true, risks: [], notes: [], error: null, model: null }
    if (runJudge) {
      const prompt = workflowJudgePrompt({ workflow, skillsByKey, caps, folder: task.folder, t, outputLanguage })
      judge = await this.runJudge({ system: prompt.system, user: prompt.user, purpose: 'research-workbench/validate' })
    }
    const warnings = [...checklist.warnings]
    if (!judge.used) warnings.push(t('h.warn.judgeUnavailable'))
    // The judge's risks are rendered in their own section; repeating them here
    // would make four findings look like eight.
    const hardFail = checklist.checks.some(check => check.status === 'fail')
    const judgeFail = judge.risks.some(risk => risk.level === 'fail')
    const ok = !hardFail && !judgeFail
    const report = {
      at: nowIso(),
      kind: 'workflow',
      ok,
      hardFail,
      judgeFail,
      checks: checklist.checks,
      warnings: [...new Set(warnings)],
      judge,
      signature: workflow.signature,
      contracts: workflow.contracts,
      skills: workflow.skills.map(skill => ({ key: skill.key, name: skill.name, requires: skill.requires ?? ['none'] })),
      // Which groups this task's workflow needs, and whether each is on. The task page
      // renders them as checkboxes under the failed check so the user can fix it in
      // place instead of being sent to Settings.
      groupNeeds: checklist.groupNeeds ?? null,
      folder: task.folder,
      outputLanguage: this.outputLanguage(),
      outputLanguageLabel: outputLanguage,
      uiLanguage: this.uiLanguage(),
    }
    task.preflight = report
    // Keep the probe snapshot beside the task so `.research/capabilities.json`
    // records what the machine could actually do at validation time.
    task.capabilitiesSnapshot = caps
    task.capabilitiesSnapshotAt = report.at
    task.validations = Array.isArray(task.validations) ? task.validations : []
    task.validations.push({ ...report, judge: { used: judge.used, ok: judge.ok, riskCount: judge.risks.length, error: judge.error } })
    this.event(task, 'validate', ok ? this.t('h.event.validateOk') : this.t('h.event.validateFail'))
    this.gateLog(task, {
      action: 'validate',
      taskId: task.id,
      ok,
      hardFail,
      judgeFail,
      fails: checklist.checks.filter(check => check.status === 'fail').map(check => check.id),
      riskCount: judge.risks.length,
    })
    this.save()
    return { ok: true, report }
  }

  async validateWorkflowDraft(payload = {}) {
    const skillsByKey = this.skillsByKey()
    let workflow
    if (typeof payload.workflowId === 'string' && payload.workflowId !== '') {
      workflow = this.workflowView(this.findWorkflow(payload.workflowId), skillsByKey)
    } else {
      workflow = {
        key: 'draft',
        name: asString(payload.workflowName, 120) || this.t('h.event.draftComboName'),
        skillKeys: asStringArray(payload.skillKeys),
        contracts: {
          review: asString(payload.contracts?.review, CONTRACT_CHAR_LIMIT),
          acceptance: asString(payload.contracts?.acceptance, CONTRACT_CHAR_LIMIT),
          exit: asString(payload.contracts?.exit, CONTRACT_CHAR_LIMIT),
        },
      }
    }
    const caps = this.capabilities()
    const folder = typeof payload.folder === 'string' && payload.folder.trim() !== '' ? payload.folder.trim() : undefined
    const t = makeT(this.uiLanguage())
    const outputLanguage = OUTPUT_LANGUAGES[this.outputLanguage()] ?? this.outputLanguage()
    const checklist = workflowChecklist({ workflow, skillsByKey, caps, folder, t, enabledGroups: this.enabledGroups(), toggles: this.toggles() })
    const prompt = workflowJudgePrompt({ workflow, skillsByKey, caps, folder, t, outputLanguage })
    const judge = await this.runJudge({ system: prompt.system, user: prompt.user, purpose: 'research-workbench/validate-draft' })
    const warnings = [...checklist.warnings]
    if (!judge.used) warnings.push(t('h.warn.judgeUnavailable'))
    for (const risk of judge.risks) warnings.push(`· ${risk.title} — ${risk.detail}`)
    return {
      ok: true,
      report: {
        at: nowIso(),
        kind: 'draft',
        ok: checklist.ok && judge.risks.every(risk => risk.level !== 'fail'),
        hardFail: checklist.checks.some(check => check.status === 'fail'),
        judgeFail: judge.risks.some(risk => risk.level === 'fail'),
        checks: checklist.checks,
        warnings: [...new Set(warnings)],
        judge,
        contracts: workflow.contracts,
        skills: (workflow.skillKeys ?? []).map(key => {
          const skill = skillsByKey.get(key)
          return { key, name: skill?.name ?? key, requires: skill?.requires ?? ['none'] }
        }),
        // Carried as data so the task page can offer the checkboxes next to the failed
        // check rather than sending the user to Settings mid-task.
        groupNeeds: checklist.groupNeeds ?? null,
        folder: folder ?? null,
        outputLanguage: this.outputLanguage(),
        outputLanguageLabel: outputLanguage,
      },
    }
  }

  /** The first stage `resume` would work on: anything not accepted or skipped. */
  nextOpenStage(task) {
    return (task.stages ?? []).find(stage => stage.status !== 'accepted' && stage.status !== 'skipped')
  }

  /**
   * Rebase a not-yet-started task onto its workflow's current definition.
   *
   * Tasks freeze the workflow at creation time, which is right for running work —
   * but a workflow that was fixed later leaves draft tasks stuck on the old chain.
   * This rebuilds the stages only while nothing has started, so no verified work
   * can be lost.
   */
  rebaseTask(taskId) {
    const task = this.findTask(taskId)
    const started = (task.stages ?? []).filter(stage => stage.status !== 'pending')
    if (started.length > 0) {
      throw new Error(this.t('h.err.rebaseStarted', {
        list: started.map(stage => `#${stage.index} ${stage.title}`).join('、'),
      }))
    }
    if (task.workflowId === null || task.workflowId === undefined) {
      throw new Error(this.t('h.err.rebaseNoWorkflow'))
    }
    const workflow = this.findWorkflow(task.workflowId)
    const skillsByKey = this.skillsByKey()
    const skillKeys = Array.isArray(workflow.skillKeys) ? workflow.skillKeys : []
    const before = (task.stages ?? []).map(stage => stage.skillKey)
    task.stages = skillKeys.map((key, index) => {
      const skill = skillsByKey.get(key)
      return {
        id: newId('stage'),
        index: index + 1,
        skillKey: key,
        title: skill?.name ?? key,
        category: skill?.category ?? 'unknown',
        status: 'pending',
        summary: '',
        artifacts: [],
        startedAt: null,
        endedAt: null,
        gate: String(workflow.contracts?.review ?? '').slice(0, 200),
        reviewRounds: 0,
        attempts: 0,
        history: [],
      }
    })
    task.workflowKey = workflow.key
    task.workflowName = workflow.name
    task.workflowSnapshot = {
      skillKeys,
      contracts: workflow.contracts,
      signature: workflowSignature(workflow),
      stagePolicy: {
        maxRounds: Number(workflow.stagePolicy?.maxRounds) > 0 ? Number(workflow.stagePolicy.maxRounds) : 2,
        maxAttempts: Number(workflow.stagePolicy?.maxAttempts) > 0 ? Number(workflow.stagePolicy.maxAttempts) : 3,
        backEdges: Array.isArray(workflow.stagePolicy?.backEdges) ? workflow.stagePolicy.backEdges : [],
        signers: Array.isArray(workflow.stagePolicy?.signers) ? workflow.stagePolicy.signers : [],
      },
      entryInputs: Array.isArray(workflow.entryInputs) ? workflow.entryInputs : [],
    }
    // The preflight was validated against the old chain, so it no longer holds.
    task.preflight = null
    this.event(task, 'rebase', this.t('h.event.rebased', {
      from: before.length,
      to: skillKeys.length,
    }))
    this.gateLog(task, {
      action: 'rebase',
      taskId: task.id,
      from: before.join(','),
      to: skillKeys.join(','),
    })
    this.save()
    return { ok: true, from: before.length, to: skillKeys.length, task: this.fullTask(task) }
  }

  /**
   * Required entry inputs the task is still missing, as human labels.
   *
   * Used both when creating a task and before starting the first stage, so a task
   * created before this feature existed (or imported from a folder) cannot slip
   * through and leave the first stage without a brief.
   */
  missingEntryInputs(task) {
    const definitions = task?.workflowSnapshot?.entryInputs ?? []
    const supplied = task?.entry ?? {}
    return definitions
      .filter(definition => definition.required === true
        && String(supplied[definition.key] ?? '').trim() === '')
      .map(definition => definition.label)
  }

  startTask(taskId) {
    const task = this.findTask(taskId)
    if (task.status === 'running') throw new Error(this.t('h.err.taskRunning'))
    if (task.status === 'completed') throw new Error(this.t('h.err.taskCompleted'))
    const preflight = task.preflight
    if (preflight === null || preflight === undefined) throw new Error(this.t('h.err.validateFirst'))
    if (preflight.hardFail === true) throw new Error(this.t('h.err.hardFail'))
    // Both execution modes sit behind one gate: the checklist must be confirmed.
    if (preflight.confirmed !== true) {
      throw new Error(this.t('h.err.confirmFirst'))
    }
    // Same rule as pre-flight: an unstarted task starts under today's contracts.
    if (this.syncDraftSnapshot(task) === true) this.save()
    const currentSignature = workflowSignature(this.taskWorkflow(task))
    if (preflight.signature !== currentSignature) throw new Error(this.t('h.err.signatureChanged'))
    // A task can predate the entry-input feature, or arrive through import. Before
    // the first stage runs, the required answers must exist — otherwise the stage
    // would read a brief that never told it what to work on.
    const entryMissing = this.missingEntryInputs(task)
    if (entryMissing.length > 0) {
      throw new Error(this.t('h.err.entryMissing', { list: entryMissing.join('、') }))
    }
    // Debug: skip straight to a stage. Earlier stages are marked skipped so the
    // record still shows they were passed over rather than never existing.
    const startIndex = Number(task.debug?.startIndex)
    if (Number.isFinite(startIndex) && startIndex > 1) {
      for (const stage of task.stages ?? []) {
        if (stage.index >= startIndex) break
        if (stage.status === 'pending') {
          stage.status = 'skipped'
          stage.verdict = {
            id: `debug-skip-${stage.index}`,
            reviewer: 'debug-switch',
            at: nowIso(),
            skip: true,
            reason: this.t('h.reason.debugSkip'),
          }
        }
      }
    }
    const next = this.nextOpenStage(task)
    if (next === undefined) throw new Error(this.t('h.err.noPendingStage'))
    // An escalated stage is waiting for a human. Starting work on it again would
    // silently undo the escalation, so the caller has to resolve it first.
    if (next.status === 'escalated') {
      throw new Error(this.t('h.err.stageEscalated'))
    }

    // `done` but never accepted means the previous run stopped before the audit:
    // resume has to re-audit it rather than silently trusting the claim.
    const reaudit = next.status === 'done'
    next.status = 'running'
    next.startedAt = next.startedAt ?? nowIso()
    next.endedAt = null
    task.status = 'running'
    task.startedAt = task.startedAt ?? nowIso()
    task.endedAt = null
    this.event(task, task.startedAt === next.startedAt ? 'start' : 'resume',
      reaudit
        ? this.t('h.event.reaudit', { index: next.index, title: next.title })
        : this.t('h.event.start', { index: next.index, title: next.title }))
    this.save()
    return { ok: true, reaudit, task: this.fullTask(task) }
  }

  /**
   * Start the autonomous runner: stage after stage until the workflow ends.
   *
   * The user's requirement is "I go to sleep and it finishes". So nothing here
   * waits for a click: drive the stage, audit it, review it when its signer says
   * `review`, accept it, move on. Every stop is a real one — escalation, exhausted
   * attempts, a rate limit that outlasts the retries, or an explicit cancel.
   *
   * Detached on purpose: the HTTP/tool call returns immediately with a handle while
   * the loop keeps running, so a long stage never blocks the caller.
   */
  startRun(taskId, payload = {}) {
    const t = makeT(this.uiLanguage())
    if (typeof this.runExecutor !== 'function') {
      return { ok: false, reason: 'executor-unavailable', summary: t('h.err.executorUnavailable') }
    }
    if (this.runs.has(taskId)) {
      return { ok: false, reason: 'already-running', summary: t('h.err.alreadyRunning') }
    }
    const task = this.findTask(taskId)
    if (task.status === 'completed') {
      return { ok: false, reason: 'completed', summary: t('h.err.taskCompleted') }
    }
    // Automatic mode sits behind the same gate as manual mode. Checking it here
    // rather than relying on startTask keeps the refusal explicit instead of surfacing
    // as a confusing intermediate failure inside the loop.
    if (task.preflight?.confirmed !== true) {
      return { ok: false, reason: 'unconfirmed', summary: t('h.err.confirmFirst') }
    }

    const controller = new AbortController()
    const state = {
      taskId,
      startedAt: nowIso(),
      controller,
      stage: null,
      stops: [],
      // A loop workflow re-runs its whole chain once per cycle. The old fixed 40 would
      // stop a two-round W10 run in the middle of the final rerun and call it done.
      maxStages: Math.max(1, Number(payload.maxStages) > 0
        ? Number(payload.maxStages)
        : (this.loopWorkflow(task)
          ? Math.max(40, (task.stages?.length ?? 0) * (1 + this.loopMaxRounds()) + 10)
          : 40)),
      // A research stage legitimately runs long (web collection can take a while).
      // 45 minutes is the default because the whole point is unattended overnight work;
      // the timeout exists to bound a runaway agent, not to rush a real stage.
      stageTimeoutMs: Number(payload.stageTimeoutMs) > 0 ? Number(payload.stageTimeoutMs) : 2_700_000,
      rateLimitRetries: Number(payload.rateLimitRetries) >= 0 ? Number(payload.rateLimitRetries) : 4,
      backoffMs: Number(payload.backoffMs) > 0 ? Number(payload.backoffMs) : 60_000,
      reviewContent: payload.reviewContent !== false,
    }
    this.runs.set(taskId, state)
    task.run = {
      state: 'running',
      startedAt: state.startedAt,
      finishedAt: null,
      stopReason: null,
      stagesDone: 0,
      lastEvent: null,
    }
    this.feed(task, { kind: 'run', title: t('h.feed.runStart'), level: 'info' })
    this.event(task, 'run-start', t('h.event.runStarted'))
    this.save()

    // Detached: the caller gets a handle, the loop keeps going.
    this.loopTask(taskId, state).catch(error => {
      this.runs.delete(taskId)
      try {
        const fresh = this.findTask(taskId)
        fresh.run = {
          ...(fresh.run ?? {}),
          state: 'stopped',
          finishedAt: nowIso(),
          stopReason: `crashed: ${String(error?.message ?? error)}`,
        }
        this.event(fresh, 'run-stop', t('h.event.runStopped', { reason: String(error?.message ?? error) }))
        this.save()
      } catch { /* the store may be gone */ }
      this.logger?.warn?.(`research workbench: runner crashed: ${String(error?.message ?? error)}`)
    })
    return { ok: true, detached: true, summary: t('h.tool.runStarted'), taskId }
  }

  /**
   * Clear run markers left behind by a previous process.
   *
   * A run lives in memory, so a restart silently ends it — but the task still says
   * `state: 'running'`. For an overnight tool that is a lie the user would wake up
   * to, so on startup every `running` marker becomes an honest `stopped`.
   */
  recoverInterruptedRuns() {
    let recovered = 0
    for (const task of this.db.tasks ?? []) {
      if (task.run?.state !== 'running') continue
      task.run = {
        ...task.run,
        state: 'stopped',
        finishedAt: nowIso(),
        stopReason: 'interrupted',
      }
      this.event(task, 'run-stop', this.t('h.event.runInterrupted'))
      recovered += 1
    }
    if (recovered > 0) this.save()
    return recovered
  }

  /** Stop the loop after the current stage finishes. */
  stopRun(taskId) {
    const t = makeT(this.uiLanguage())
    const state = this.runs.get(taskId)
    if (state === undefined) return { ok: false, reason: 'not-running', summary: t('h.err.notRunning2') }
    state.controller.abort(new Error('cancelled'))
    return { ok: true, summary: t('h.tool.runStopping') }
  }

  /** What the runner is doing right now, for the status surface. */
  runStatus(taskId) {
    const state = this.runs.get(taskId)
    const task = this.findTask(taskId)
    return {
      running: state !== undefined,
      stage: state?.stage ?? null,
      startedAt: state?.startedAt ?? null,
      stops: state?.stops ?? [],
      record: task.run ?? null,
    }
  }

  /**
   * The loop itself.
   *
   * Order inside one stage is fixed: drive → audit → (review) → accept. Auditing
   * before reviewing means a broken artifact never burns review tokens, and
   * reviewing before accepting means a content stage still gets its second opinion.
   */
  async loopTask(taskId, state) {
    const t = makeT(this.uiLanguage())
    const signal = state.controller.signal
    let done = 0
    let stop = null

    while (stop === null) {
      if (signal.aborted) { stop = 'cancelled'; break }
      const task = this.findTask(taskId)
      if (task.status === 'completed') { stop = 'completed'; break }
      if (done >= state.maxStages) { stop = 'max-stages'; break }

      const stage = this.nextOpenStage(task)
      if (stage === undefined) { stop = 'no-open-stage'; break }
      if (stage.status === 'escalated') { stop = 'escalated'; break }

      state.stage = { index: stage.index, title: stage.title, at: nowIso() }
      task.run = { ...(task.run ?? {}), lastEvent: `stage ${stage.index}: ${stage.title}`, stagesDone: done }
      this.save()

      try {
        const outcome = await this.runOneStage(taskId, stage.index, state)
        if (outcome.accepted) {
          done += 1
          continue
        }
        stop = outcome.stop ?? 'not-accepted'
      } catch (error) {
        // A throw inside one stage stops the run: guessing past an error is how an
        // overnight run silently produces nothing.
        stop = `error: ${String(error?.message ?? error)}`
      }
    }

    this.runs.delete(taskId)
    try {
      const fresh = this.findTask(taskId)
      fresh.run = {
        ...(fresh.run ?? {}),
        state: 'stopped',
        finishedAt: nowIso(),
        stopReason: stop,
        stagesDone: done,
        lastEvent: fresh.run?.lastEvent ?? null,
      }
      this.feed(fresh, {
      kind: stop === 'completed' ? 'run' : 'stop',
      title: t('h.feed.runStop', { reason: stop }),
      level: stop === 'completed' ? 'ok' : 'warn',
    })
    this.event(fresh, 'run-stop', t('h.event.runStopped', { reason: stop }))
      this.save()
    } catch { /* the store may be gone */ }
    state.stops.push({ at: nowIso(), reason: stop })
  }

  /**
   * One stage, end to end, with no human in it.
   *
   * Returns `{ accepted }` or `{ accepted: false, stop }`; every branch that gives
   * up says why, because the overnight report has to explain what happened.
   */
  async runOneStage(taskId, index, state) {
    const t = makeT(this.uiLanguage())
    const signal = state.controller.signal

    for (let attempt = 0; attempt < 12; attempt += 1) {
      if (signal.aborted) return { accepted: false, stop: 'cancelled' }
      const task = this.findTask(taskId)
      const stage = (task.stages ?? []).find(item => item.index === index)
      if (stage === undefined) return { accepted: false, stop: 'stage-missing' }
      if (stage.status === 'accepted' || stage.status === 'skipped') return { accepted: true }
      if (stage.status === 'escalated') return { accepted: false, stop: 'escalated' }

      // --- 1. produce the work ------------------------------------------
      if (stage.status === 'running' || stage.status === 'pending') {
        const driven = await this.driveTask(taskId, { timeoutMs: state.stageTimeoutMs })
        // A cancel during a long stage must win over whatever the stage reported.
        if (signal.aborted) return { accepted: false, stop: 'cancelled' }
        if (driven.reason === 'escalated') return { accepted: false, stop: 'escalated' }
        // A rate limit is worth waiting out when nobody is watching.
        if (driven.report?.rateLimited === true) {
          if (state.rateLimitRetries <= 0) return { accepted: false, stop: 'rate-limited' }
          state.rateLimitRetries -= 1
          await this.sleepFor(state.backoffMs, signal)
          continue
        }
        if (driven.ok !== true) {
          // A throw inside the executor is a bug to surface, not a stage that
          // quietly retries: stop and name it.
          if (driven.reason === 'executor-threw') {
            return { accepted: false, stop: `error: ${driven.detail ?? 'executor threw'}` }
          }
          // The executor could not start at all: no point looping forever.
          return { accepted: false, stop: `executor: ${driven.reason ?? 'failed'}` }
        }
      }

      if (signal.aborted) return { accepted: false, stop: 'cancelled' }

      // --- 2. did the agent actually finish the stage? -------------------
      const afterDrive = (this.findTask(taskId).stages ?? []).find(item => item.index === index)
      if (afterDrive.status === 'running') {
        // The agent stopped without reporting. Count it as a spent attempt rather
        // than spinning: the same prompt usually fails the same way.
        const retried = this.retryStage(taskId, index, t('h.reopenReason.noReport'))
        if (retried === false) return { accepted: false, stop: 'attempts-exhausted' }
        continue
      }
      if (afterDrive.status === 'escalated') return { accepted: false, stop: 'escalated' }
      if (afterDrive.status === 'accepted') return { accepted: true }

      // --- 3. audit -----------------------------------------------------
      let audit = null
      try {
        audit = this.auditStage(taskId, index)
      } catch (error) {
        audit = { ok: false, report: { ok: false, checks: [{ status: 'fail', label: String(error?.message ?? error) }] } }
      }
      if (audit.report?.ok !== true) {
        const failed = (audit.report?.checks ?? []).filter(item => item.status === 'fail').map(item => item.label)
        const retried = this.retryStage(taskId, index, t('h.reopenReason.auditFailed', { list: failed.join('、') }))
        if (retried === false) return { accepted: false, stop: 'attempts-exhausted' }
        continue
      }

      // --- 4. review, only when the workflow asked for one ---------------
      const policy = this.stagePolicyOf(task)
      const signer = policy.signers[index - 1] ?? 'audit'
      let reviewer = 'audit'
      let verdictId = `audit-${index}`
      if (signer === 'review' && state.reviewContent) {
        const review = await this.autoReview(taskId, index, state)
        if (review.stop !== undefined) return { accepted: false, stop: review.stop }
        if (review.accepted !== true) {
          const retried = this.retryStage(taskId, index, review.reason)
          if (retried === false) return { accepted: false, stop: 'attempts-exhausted' }
          continue
        }
        reviewer = review.reviewer
        verdictId = review.verdictId
      }

      // --- 5. accept ----------------------------------------------------
      try {
        this.acceptStage(taskId, { index, reviewer, verdictId })
        return { accepted: true }
      } catch (error) {
        const retried = this.retryStage(taskId, index, String(error?.message ?? error))
        if (retried === false) return { accepted: false, stop: 'attempts-exhausted' }
        continue
      }
    }
    return { accepted: false, stop: 'too-many-attempts' }
  }

  /**
   * Run the reviewer for one stage and decide from its verdict.
   *
   * `ready` and `almost` pass; `escalate`/`manual` hand the stage to a human;
   * anything else is a rejection that the caller turns into a retry.
   */
  async autoReview(taskId, index, state) {
    const t = makeT(this.uiLanguage())
    let review = null
    try {
      review = await this.reviewStage(taskId, { index })
    } catch (error) {
      const message = String(error?.message ?? error)
      // A spent round budget is a real stop, not a transient error.
      if (/round|轮/.test(message)) {
        // A spent round budget is a real stop, not a transient error — but stopping silently
        // leaves the stage `done` and the user staring at an accept button nobody explained.
        const stage = (this.findTask(taskId).stages ?? []).find(item => item.index === index)
        const verdict = String(stage?.review?.verdict ?? '')
        if (verdict === 'ready' || verdict === 'almost') {
          // The reviewer already approved this work; only the counter ran out afterwards.
          return {
            accepted: true,
            reviewer: String(stage?.review?.reviewerModel ?? 'reviewer'),
            verdictId: 'rounds-spent-' + index + '-' + Date.now().toString(36),
          }
        }
        try {
          this.escalateStage(taskId, {
            index,
            reason: t('h.reason.reviewRoundsSpent', {
              count: Number(stage?.reviewRounds ?? 0),
              max: this.stagePolicyOf(this.findTask(taskId)).maxRounds,
            }),
            by: 'runner',
          })
        } catch { /* already parked */ }
        return { accepted: false, stop: 'escalated' }
      }
      // The reviewer itself failed to answer — a timeout, a dead provider, an agent turn with
      // no conclusion. That is not a verdict on the work, so it must not reopen the stage or
      // spend the executor's retries. Checked before the channel test below, whose pattern
      // would not match "Agent 回合没有产出结论".
      if (/回合没有产出结论|agentTurnFailed|create-failed|mount-failed|followup-failed|timeout|超时/i.test(message)) {
        return { accepted: false, stop: 'review-agent-failed: ' + message.slice(0, 160) }
      }
      // The review CHANNEL failed (empty answer, unparsable verdict, no route). That is
      // not the executor's mistake, so it must not spend one of its retries: the run
      // stops with the channel error and can be resumed without losing the work.
      if (/裁决|JSON|没有返回内容|no route|路由|empty|unparsable/i.test(message)) {
        return { accepted: false, stop: 'review-channel-failed: ' + message.slice(0, 160) }
      }
      return { accepted: false, reason: message }
    }
    const verdict = String(review?.review?.verdict ?? 'needs-work')
    const model = String(review?.review?.reviewerModel ?? 'reviewer')
    if (verdict === 'escalate' || verdict === 'manual') {
      try {
        this.escalateStage(taskId, {
          index,
          reason: t('h.reason.reviewerEscalated', { verdict, model }),
          by: `reviewer:${model}`,
        })
      } catch { /* already parked */ }
      return { accepted: false, stop: 'escalated' }
    }
    const weaknesses = (review?.review?.weaknesses ?? [])
      .filter(item => item?.severity === 'blocking')
      .map(item => String(item?.title ?? ''))
      .filter(Boolean)
    if (verdict === 'ready' || verdict === 'almost') {
      return {
        accepted: true,
        reviewer: `异族评审:${model}`,
        verdictId: String(review?.review?.tracePath ?? '').split(/[\\/]/).pop()?.replace(/\.json$/, '')
          || `review-${Date.now()}`,
      }
    }
    return {
      accepted: false,
      reason: t('h.reopenReason.reviewRejected', {
        verdict,
        list: weaknesses.length > 0 ? weaknesses.join('、') : t('h.reason.noBlockingDetail'),
      }),
    }
  }

  /** Reopen a stage for another attempt; false when the budget is spent. */
  retryStage(taskId, index, reason) {
    const task = this.findTask(taskId)
    const stage = (task.stages ?? []).find(item => item.index === index)
    if (stage === undefined) return false
    const policy = this.stagePolicyOf(task)
    const used = Number(stage.attempts ?? 0)
    if (used >= policy.maxAttempts) {
      // Out of retries is exactly when a human should look, so park it.
      try {
        this.escalateStage(taskId, {
          index,
          reason: this.t('h.reason.attemptsExhausted', { count: used, max: policy.maxAttempts, detail: reason }),
          by: 'runner',
        })
      } catch { /* already parked */ }
      return false
    }
    try {
      this.reopenStage(taskId, { index, reason, force: stage.status === 'accepted' })
      return true
    } catch {
      return false
    }
  }

  /** Wait, but stop waiting as soon as the run is cancelled. */
  sleepFor(ms, signal) {
    return new Promise(resolve => {
      const timer = setTimeout(resolve, ms)
      if (signal !== undefined) {
        signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
      }
    })
  }

  /**
   * Drive the running stage with a real agent.
   *
   * This is what makes a task actually progress instead of sitting at `running`
   * with nobody working. The plugin creates an agent, mounts the host's preset and
   * waits for the turn to end; the agent reports through `complete_stage`, so the
   * normal audit/accept path still decides whether the work counts.
   *
   * One driver per task: a second call while the first is still running is refused
   * rather than spawning a competing agent on the same folder.
   */
  async driveTask(taskId, payload = {}) {
    const t = makeT(this.uiLanguage())
    if (typeof this.runExecutor !== 'function') {
      return { ok: false, reason: 'executor-unavailable', summary: t('h.err.executorUnavailable') }
    }
    if (this.driving.has(taskId)) {
      return { ok: false, reason: 'already-driving', summary: t('h.err.alreadyDriving') }
    }
    const task = this.findTask(taskId)
    const stage = this.nextOpenStage(task)
    if (stage === undefined) {
      return { ok: false, reason: 'no-open-stage', summary: t('h.err.noPendingStage') }
    }
    if (stage.status === 'escalated') {
      return { ok: false, reason: 'escalated', summary: t('h.err.stageEscalated') }
    }
    if (stage.status !== 'running') {
      // Entering a stage is the same transition `startTask` performs; reuse it so
      // the preflight, signature and entry checks are not bypassed.
      this.startTask(taskId)
    }
    const policy = this.stagePolicyOf(task)
    const skill = this.skillsByKey().get(stage.skillKey) ?? null
    const prompt = String(payload.prompt ?? '').trim() !== ''
      ? String(payload.prompt)
      : this.stagePromptFor(task, stage, skill, policy)

    this.driving.add(taskId)
    this.feed(task, {
      kind: 'stage',
      title: t('h.feed.driving', { index: stage.index, title: stage.title }),
      ref: { index: stage.index },
      level: 'info',
    })
    this.event(task, 'drive', t('h.event.driving', { index: stage.index, title: stage.title }))
    this.save()
    let report = null
    // While the agent runs, gate actions are refused: it reports, the runner decides.
    this.executorActing = true
    try {
      report = await this.runExecutor({
        ctx: this.ctx,
        task: this.fullTask(task),
        stage: { index: stage.index, title: stage.title, skillKey: stage.skillKey, attempts: stage.attempts ?? 0 },
        skill,
        policy,
        prompt,
        timeoutMs: Number(payload.timeoutMs) > 0 ? Number(payload.timeoutMs) : undefined,
        // The sink the executor streams the agent's own output into. Without it the run feed
        // shows only the runner's bookkeeping — two rows that never change — which is exactly
        // what happened when this argument was missing.
        onFeed: entry => this.feed(task, entry),
      })
    } catch (error) {
      report = { ok: false, reason: 'executor-threw', detail: String(error?.message ?? error) }
    } finally {
      this.executorActing = false
      this.driving.delete(taskId)
    }

    if (this.runs.get(taskId)?.controller?.signal?.aborted === true) {
      return { ok: false, reason: 'cancelled', report, progressed: false, stageStatus: 'cancelled', task: this.fullTask(this.findTask(taskId)) }
    }

    // Re-read: the agent may have completed the stage through its own tool call.
    const after = this.findTask(taskId)
    const moved = (after.stages ?? []).find(item => item.index === stage.index)
    const progressed = moved !== undefined && moved.status !== 'running'
    this.event(after, 'drive-result', t('h.event.driveResult', {
      index: stage.index,
      stopped: String(report?.stopped ?? report?.reason ?? 'unknown'),
      progressed: progressed ? '1' : '0',
    }))
    this.save()
    return {
      ok: report?.ok === true,
      reason: report?.reason ?? null,
      report,
      progressed,
      stageStatus: moved?.status ?? 'unknown',
      task: this.fullTask(after),
    }
  }

  /** The prompt handed to the executor for one stage. */
  stagePromptFor(task, stage, skill, policy) {
    if (typeof this.buildStagePrompt === 'function') {
      return this.buildStagePrompt({ task, stage, skill, policy, brief: this.readBrief?.(task.folder) ?? null })
    }
    return `执行第 ${stage.index} 环「${stage.title}」，完成后调用 research_workbench action=complete_stage（taskId=${task.id}, index=${stage.index}）。`
  }

  /**
   * Record that a human read the checklist and accepted it.
   *
   * This is the single gate in front of BOTH execution modes: nothing may start
   * until the preflight has been confirmed. It is deliberately separate from
   * `acknowledgeRisks`, which only accepts known judge risks — confirmation means
   * "I read the whole checklist", acknowledgement means "I accept this risk".
   */
  confirmPreflight(taskId) {
    const task = this.findTask(taskId)
    const preflight = task.preflight
    if (preflight === null || preflight === undefined) throw new Error(this.t('h.err.noPreflight'))
    if (preflight.hardFail === true) throw new Error(this.t('h.err.hardFail'))
    const judgeFails = (preflight.judge?.risks ?? []).filter(risk => risk.level === 'fail')
    if (preflight.ok !== true && judgeFails.length > 0 && preflight.acknowledged !== true) {
      throw new Error(this.t('h.err.ackBeforeConfirm'))
    }
    preflight.confirmed = true
    preflight.confirmedAt = nowIso()
    this.event(task, 'confirm', this.t('h.event.preflightConfirmed'))
    this.gateLog(task, {
      action: 'confirm',
      taskId: task.id,
      checks: preflight.checks?.length ?? 0,
      fails: (preflight.checks ?? []).filter(check => check.status === 'fail').length,
      judgeRisks: judgeFails.length,
    })
    this.save()
    return { ok: true, task: this.fullTask(task) }
  }

  /** Undo a confirmation, e.g. after the workflow changed under it. */
  revokeConfirmation(task) {
    if (task?.preflight === null || task?.preflight === undefined) return
    task.preflight.confirmed = false
    task.preflight.confirmedAt = null
  }

  /**
   * Debug knobs for manual runs.
   *
   * Manual mode exists for trying out a new workflow and for exploratory research,
   * so it needs to be able to switch gates off — but a task that ran with gates off
   * must never be mistaken for a clean run. Every applied knob is therefore stamped
   * into the event log and into each gate log entry.
   */
  setDebugOptions(taskId, patch = {}) {
    const task = this.findTask(taskId)
    const current = task.debug ?? {}
    const next = { ...current }
    const bools = ['skipAudit', 'skipReview', 'keepFailedArtifacts', 'dryRun']
    for (const key of bools) {
      if (patch[key] === undefined) continue
      if (patch[key] === null || patch[key] === false) delete next[key]
      else next[key] = true
    }
    const numbers = {
      stageTimeoutMs: [1_000, 7_200_000],
      maxRounds: [1, 20],
      maxAttempts: [1, 20],
      maxTokens: [256, 64_000],
      startIndex: [1, 999],
    }
    for (const [key, [min, max]] of Object.entries(numbers)) {
      if (patch[key] === undefined) continue
      if (patch[key] === null || patch[key] === '') { delete next[key]; continue }
      const value = Number(patch[key])
      if (!Number.isFinite(value)) throw new Error(this.t('h.err.debugBadNumber', { key }))
      next[key] = Math.min(max, Math.max(min, Math.floor(value)))
    }
    for (const key of ['executorModel', 'reviewerModel', 'forceVerdict', 'note']) {
      if (patch[key] === undefined) continue
      const value = String(patch[key] ?? '').trim()
      if (value === '') { delete next[key]; continue }
      next[key] = value.slice(0, 200)
    }
    task.debug = Object.keys(next).length === 0 ? null : next
    this.event(task, 'debug', this.t('h.event.debugOptions', {
      list: Object.keys(next).length === 0 ? this.t('h.event.debugCleared') : Object.keys(next).join(', '),
    }))
    this.gateLog(task, { action: 'debug', taskId: task.id, options: task.debug })
    this.save()
    return { ok: true, debug: task.debug, task: this.fullTask(task) }
  }

  acknowledgeRisks(taskId) {
    const task = this.findTask(taskId)
    if (task.preflight === null || task.preflight === undefined) throw new Error(this.t('h.err.noPreflight'))
    task.preflight.acknowledged = true
    task.preflight.acknowledgedAt = nowIso()
    this.event(task, 'acknowledge', this.t('h.event.acknowledge'))
    this.save()
    return { ok: true, task: this.fullTask(task) }
  }

  /**
   * Finish the running stage: running → done.
   *
   * Deliberately does NOT advance. `done` means "the executor says it is
   * finished"; only `acceptStage` moves the task forward, and only after the
   * deterministic audit passes.
   */
  completeStage(taskId, payload = {}) {
    const task = this.findTask(taskId)
    if (task.status !== 'running') throw new Error(this.t('h.err.notRunning'))
    const index = Number(payload.index)
    const stage = (task.stages ?? []).find(item => item.index === index)
    if (stage === undefined) throw new Error(this.t('h.err.stageMissing'))
    if (stage.status !== 'running') throw new Error(this.t('h.err.stageNotRunning'))
    stage.status = payload.failed === true ? 'failed' : 'done'
    stage.summary = asString(payload.summary, 4000).trim()
    for (const artifact of Array.isArray(payload.artifacts) ? payload.artifacts : []) {
      const path = asString(artifact?.path, 500).trim()
      if (path === '') continue
      stage.artifacts.push({ id: newId('art'), path, note: asString(artifact?.note, 500), at: nowIso() })
    }
    stage.endedAt = nowIso()
    this.feed(task, {
      kind: 'stage',
      title: stage.status === 'done'
        ? this.t('h.feed.stageDone', { index: stage.index, title: stage.title })
        : this.t('h.feed.stageRunning', { index: stage.index, title: stage.title }),
      detail: String(stage.summary ?? ''),
      ref: { index: stage.index },
      level: 'info',
    })
    this.event(task, 'stage', stage.status === 'done'
      ? this.t('h.event.stageDone', { title: stage.title, summary: stage.summary })
      : this.t('h.event.stageFailed', { title: stage.title }))
    if (stage.status === 'failed') {
      task.status = 'failed'
      this.save()
      return { ok: true, task: this.fullTask(task) }
    }
    this.event(task, 'awaitAccept', this.t('h.event.awaitAccept', { title: stage.title }))
    this.save()
    return { ok: true, awaitingAccept: true, task: this.fullTask(task) }
  }

  /** Deterministic audit of one stage; stores the report on the stage. */
  auditStage(taskId, index) {
    this.assertNotExecutor('audit_stage')
    const task = this.findTask(taskId)
    if (task.debug?.skipAudit === true) {
      // Debug escape hatch: record that the audit was skipped so the ledger never
      // pretends a check ran when it did not.
      const stage = this.stageOf(task, index)
      stage.audit = { at: nowIso(), ok: true, skipped: true, checks: [], warnings: [], stale: [], declaredAssertions: [] }
      this.gateLog(task, { action: 'audit-skipped', taskId: task.id, stageIndex: Number(index) })
      this.save()
      return { ok: true, report: stage.audit, task: this.fullTask(task) }
    }
    const stage = (task.stages ?? []).find(item => item.index === Number(index))
    if (stage === undefined) throw new Error(this.t('h.err.stageMissing'))
    if (stage.status !== 'done' && stage.status !== 'accepted') {
      throw new Error(this.t('h.err.auditNotDone'))
    }
    const skillsByKey = this.skillsByKey()
    const report = auditStage({
      stage,
      skill: skillsByKey.get(stage.skillKey),
      t: makeT(this.uiLanguage()),
      previous: stage.audit ?? null,
      // The brief decides whether this stage owed a patent scan, so the audit has to see it.
      entry: task.entry ?? null,
      // The pinned structure template decides whether the draft has the right shape, and the
      // review flag decides whether the review-grade floors (equations, references, timeline)
      // are hard requirements or advisory.
      template: this.templateFor(task),
      reviewShaped: this.isReviewTask(task),
      // Loop comparison checks need the round ledger (which authorities were already
      // used) and the library rows (the stored template must really exist).
      loop: this.loopWorkflow(task) ? this.loopStateFor(task) : null,
      templateKind: this.templateKindOfTask(task),
      templateLibrary: this.db.templates ?? [],
      folder: task.folder,
    })
    // Persist the hashes only when the audit runs, so a later change is visible
    // as STALE instead of being silently accepted.
    for (const artifact of stage.artifacts ?? []) {
      const hash = report.hashes[artifact.path]
      if (typeof hash === 'string') artifact.sha256 = hash
    }
    stage.audit = {
      at: nowIso(),
      ok: report.ok,
      checks: report.checks,
      warnings: report.warnings,
      stale: report.stale,
      declaredAssertions: report.declaredAssertions,
    }
    this.feed(task, {
      kind: report.ok ? 'audit' : 'error',
      title: report.ok
        ? this.t('h.feed.auditOk', { index })
        : this.t('h.feed.auditFail', { index, list: (report.checks ?? []).filter(item => item.status === 'fail').map(item => item.label).join('、') }),
      detail: (report.checks ?? []).map(item => `${item.status === 'pass' ? '✓' : item.status === 'fail' ? '✗' : '!'} ${item.label}`).join('\n'),
      ref: { index },
      level: report.ok ? 'ok' : 'error',
    })
    this.event(task, 'audit', report.ok
      ? this.t('h.event.auditOk', { index: stage.index, title: stage.title })
      : this.t('h.event.auditFail', { index: stage.index, title: stage.title }))
    this.gateLog(task, {
      action: 'audit',
      taskId: task.id,
      stageIndex: stage.index,
      skillKey: stage.skillKey,
      ok: report.ok,
      fails: report.checks.filter(item => item.status === 'fail').map(item => item.id),
      stale: report.stale.map(item => item.path),
    })
    this.save()
    return { ok: true, report: stage.audit, task: this.fullTask(task) }
  }

  /**
   * Accept a finished stage: done → accepted.
   *
   * Requires an explicit verdict handle (`verdictId` + `reviewer`) and a passing
   * audit. This is the only path that moves a task forward, which is what keeps
   * "self-reported done" from being mistaken for progress.
   */
  acceptStage(taskId, payload = {}) {
    this.assertNotExecutor('accept_stage')
    const task = this.findTask(taskId)
    const index = Number(payload.index)
    const stage = this.stageOf(task, index)
    const reviewer = asString(payload.reviewer, 200).trim()
    const verdictId = asString(payload.verdictId, 200).trim()
    const skip = payload.skip === true

    // The loop stages are the mechanism that lets a workflow learn a better structure.
    // Skipping them would silently turn W9/W10 back into the fixed-template flow, so the
    // action is refused outright; a genuinely impossible loop must escalate to a human.
    if (skip && LOOP_SKILLS.has(String(stage.skillKey ?? ''))) {
      throw new Error(this.t('h.err.loopStageCannotSkip'))
    }

    if (skip) {
      // A workflow can forbid skipping outright. Saying so in a contract is not enough: the
      // action must fail, otherwise "不允许 skipped" and "skipped counts as done" both hold
      // and the completion gate cannot decide anything.
      // `taskWorkflow` carries contracts, not stage policy: the policy is taken from the
      // task snapshot (what this run pinned), falling back to the built-in workflow.
      const policy = task.workflowSnapshot?.stagePolicy
        ?? (this.db.workflows ?? []).find(item => item.key === task.workflowKey)?.stagePolicy
        ?? {}
      if (String(policy.skipPolicy ?? 'counts') === 'escalates') {
        throw new Error(this.t('h.err.skipNotAllowed'))
      }
      const reason = asString(payload.reason, 1000).trim()
      if (reason.length < 10) throw new Error(this.t('h.err.skipReasonRequired'))
      if (reviewer === '' || verdictId === '') throw new Error(this.t('h.err.acceptNeedsHandle'))
      stage.status = 'skipped'
      stage.verdict = { id: verdictId, reviewer, at: nowIso(), skip: true, reason }
      this.event(task, 'skip', this.t('h.event.stageSkipped', { index, title: stage.title, reason }))
      this.gateLog(task, { action: 'skip', taskId: task.id, stageIndex: index, reviewer, verdictId, reason })
      return this.advanceAfterStage(task)
    }

    if (stage.status !== 'done') throw new Error(this.t('h.err.acceptNeedsDone'))
    if (reviewer === '' || verdictId === '') throw new Error(this.t('h.err.acceptNeedsHandle'))
    // An escalated stage is parked for a human: accepting it without going through
    // resolveEscalation would let the stop condition be bypassed.
    if (stage.escalation !== null && stage.escalation !== undefined) {
      throw new Error(this.t('h.err.stageEscalated'))
    }
    // A verdict id that names a review trace must point at a real one.
    if (String(verdictId).startsWith('review-') && (stage.review === null || stage.review === undefined)) {
      throw new Error(this.t('h.err.reviewFirst'))
    }

    // The audit runs inside accept, so a caller cannot accept a stage whose
    // artifacts vanished or changed after the last check.
    const audit = this.auditStage(taskId, index)
    if (audit.report.ok !== true) {
      throw new Error(this.t('h.err.auditFailed', {
        list: audit.report.checks.filter(item => item.status === 'fail').map(item => item.label).join(', '),
      }))
    }
    const fresh = this.findTask(taskId)
    const target = (fresh.stages ?? []).find(item => item.index === index)
    target.status = 'accepted'
    target.verdict = { id: verdictId, reviewer, at: nowIso(), skip: false, auditOk: true }
    // The authority list of this comparison becomes the "already used" set for the next
    // cycle; recording it here (not at store time) means a failed auto-store can retry
    // without the same works suddenly counting as repeats.
    this.observeAcceptedStage(fresh, target)
    this.feed(fresh, {
      kind: 'accept',
      title: this.t('h.feed.accepted', { index, title: target.title, reviewer }),
      ref: { index },
      level: 'ok',
    })
    this.event(fresh, 'accept', this.t('h.event.stageAccepted', { index, title: target.title, reviewer }))
    this.gateLog(fresh, { action: 'accept', taskId: fresh.id, stageIndex: index, reviewer, verdictId, auditOk: true })
    return this.advanceAfterStage(fresh)
  }

  /**
   * Round/attempt policy for a task's stages.
   *
   * The plugin owns the counters: a workflow cannot claim "at most 2 rounds" and
   * then rely on the executor to remember. Defaults follow the design doc.
   */
  stagePolicyOf(task) {
    const policy = task?.workflowSnapshot?.stagePolicy ?? {}
    const debug = task?.debug ?? {}
    const settings = this.db.settings ?? {}
    const maxRounds = Number(policy.maxRounds) > 0 ? Math.floor(Number(policy.maxRounds)) : 2
    // Attempt budget, most specific wins: the task's own choice, then the profile setting,
    // then what the workflow declares, then 3. A per-task value is what makes "this task gets
    // five tries" possible without changing everyone else's runs.
    const taskAttempts = Number(task?.stagePolicyOverride?.maxAttempts)
    const settingsAttempts = Number(settings.stageMaxAttempts)
    const declaredAttempts = Number(policy.maxAttempts)
    const maxAttempts = taskAttempts > 0
      ? Math.floor(taskAttempts)
      : (settingsAttempts > 0 ? Math.floor(settingsAttempts) : (declaredAttempts > 0 ? Math.floor(declaredAttempts) : 3))
    // Every stage defaults to the deterministic audit: autonomous acceptance must
    // never invent a review that nobody paid for.
    const count = (task?.stages ?? []).length
    const declared = Array.isArray(policy.signers) ? policy.signers : []
    const signers = Array.from({ length: count }, (_, i) =>
      declared[i] === 'review' ? 'review' : 'audit')
    // Debug knobs may widen or narrow the budgets; the run records that they did.
    const rounds = Number(debug.maxRounds) > 0 ? Math.floor(Number(debug.maxRounds)) : maxRounds
    const attempts = Number(debug.maxAttempts) > 0 ? Math.floor(Number(debug.maxAttempts)) : maxAttempts
    return { maxRounds: rounds, maxAttempts: attempts, signers }
  }

  // ------------------------------------------------------- loop comparison

  /** Which of the two loop skills this task's chain contains (order preserved). */
  loopStageKeysOf(task) {
    const keys = Array.isArray(task?.workflowSnapshot?.skillKeys) ? task.workflowSnapshot.skillKeys : []
    return keys.filter(key => LOOP_SKILLS.has(key))
  }

  /**
   * True only when the frozen chain carries BOTH loop stages at its tail. A custom
   * chain with just one of them is an ordinary chain, not a loop workflow.
   */
  loopWorkflow(task) {
    const all = Array.isArray(task?.workflowSnapshot?.skillKeys) ? task.workflowSnapshot.skillKeys : []
    // The pair must be the tail of the chain, in order: compare then store. Only then
    // can a reset re-run the original stages and come back to a fresh comparison.
    return all.length >= 2
      && all[all.length - 2] === LOOP_COMPARE_SKILL
      && all[all.length - 1] === LOOP_STORE_SKILL
  }

  /** Create/normalise the loop ledger on a task. */
  loopStateFor(task) {
    if (task.loop === undefined || task.loop === null || typeof task.loop !== 'object') {
      task.loop = {
        round: 0,
        maxRounds: this.loopMaxRounds(),
        fullTextAttemptLimit: this.loopFullTextAttempts(),
        usedReferences: [],
        storedTemplates: [],
        cycles: [],
        pendingTemplateId: null,
      }
    }
    const loop = task.loop
    if (!Number.isFinite(Number(loop.round)) || Number(loop.round) < 0) loop.round = 0
    if (!Number.isFinite(Number(loop.maxRounds)) || Number(loop.maxRounds) < 1) loop.maxRounds = this.loopMaxRounds()
    if (!Number.isFinite(Number(loop.fullTextAttemptLimit)) || Number(loop.fullTextAttemptLimit) < 1) {
      loop.fullTextAttemptLimit = this.loopFullTextAttempts()
    }
    if (!Array.isArray(loop.usedReferences)) loop.usedReferences = []
    if (!Array.isArray(loop.storedTemplates)) loop.storedTemplates = []
    if (!Array.isArray(loop.cycles)) loop.cycles = []
    if (loop.pendingTemplateId === undefined) loop.pendingTemplateId = null
    return loop
  }

  /** A compact loop view for the task list / detail surface. */
  loopView(task) {
    if (!this.loopWorkflow(task)) return null
    const loop = task.loop ?? {}
    return {
      enabled: true,
      round: Number(loop.round ?? 0),
      maxRounds: this.loopMaxRounds(),
      fullTextAttemptLimit: Number(loop.fullTextAttemptLimit) > 0 ? Number(loop.fullTextAttemptLimit) : this.loopFullTextAttempts(),
      usedReferences: Array.isArray(loop.usedReferences) ? loop.usedReferences.length : 0,
      cycles: Array.isArray(loop.cycles) ? loop.cycles.length : 0,
      templateId: loop.pendingTemplateId ?? null,
    }
  }

  /** All templates (built-in + user + loop-generated) by id, raw records for cloning. */
  templateRecordById(templateId) {
    const id = String(templateId ?? '')
    if (id === '') return null
    return this.templateRecords().find(template => String(template.id) === id) ?? null
  }

  /** Read a JSON file, returning null instead of throwing when it is missing or broken. */
  readJsonFile(path) {
    try {
      if (!existsSync(path)) return null
      return JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      return null
    }
  }

  /** Locate the machine-readable comparison record of the current round. */
  readLoopCompareRecord(task, round) {
    const dir = join(task.folder, '.research', 'loop', `round-${round}`)
    return this.readJsonFile(join(dir, 'LOOP_COMPARE.json'))
  }

  /**
   * Record the authority list of an accepted comparison so the next round cannot
   * reuse the same works. Called after acceptance, before the auto-store stage.
   */
  observeAcceptedStage(task, stage) {
    if (stage?.skillKey !== LOOP_COMPARE_SKILL) return
    const loop = this.loopStateFor(task)
    const round = Number(loop.round ?? 0) + 1
    const record = this.readLoopCompareRecord(task, round)
    if (record === null) return
    loop.usedReferences = Array.isArray(loop.usedReferences) ? loop.usedReferences : []
    const known = new Set(loop.usedReferences.map(item => String(item?.key ?? '')))
    for (const work of Array.isArray(record.authoritativeWorks) ? record.authoritativeWorks : []) {
      const key = loopReferenceKey(work)
      if (key === '' || known.has(key)) continue
      known.add(key)
      loop.usedReferences.push({
        key,
        title: String(work?.title ?? ''),
        year: Number.isFinite(Number(work?.year)) ? Number(work.year) : null,
        venue: String(work?.venue ?? work?.source ?? ''),
        url: String(work?.url ?? work?.link ?? ''),
        doi: String(work?.doi ?? ''),
        round,
        at: nowIso(),
      })
    }
    const dir = join(task.folder, '.research', 'loop', `round-${round}`)
    loop.lastComparison = {
      round,
      at: nowIso(),
      comparePath: join(dir, 'LOOP_COMPARE.json'),
      comparisonPath: join(dir, 'COMPARISON.md'),
      directivePath: join(dir, 'RE_RUN_DIRECTIVE.md'),
    }
    this.writeLoopStateFile(task)
  }

  /** Persist the loop ledger inside the project so an agent (and a human) can read it. */
  writeLoopStateFile(task) {
    try {
      const loop = this.loopStateFor(task)
      const dir = join(task.folder, '.research', 'loop')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'LOOP_STATE.json'), `${JSON.stringify({
        kind: 'research-workbench/loop-state',
        schema: 1,
        taskId: task.id,
        workflowKey: task.workflowKey,
        round: Number(loop.round ?? 0),
        maxRounds: this.loopMaxRounds(),
        fullTextAttemptLimit: Number(loop.fullTextAttemptLimit) > 0 ? Number(loop.fullTextAttemptLimit) : this.loopFullTextAttempts(),
        updatedAt: nowIso(),
        usedReferences: loop.usedReferences ?? [],
        storedTemplates: (loop.storedTemplates ?? []).map(item => ({
          id: item.id,
          name: item.name,
          round: item.round,
          at: item.at,
          topics: item.topics ?? [],
          keywords: item.keywords ?? [],
          tags: item.tags ?? [],
        })),
        cycles: (loop.cycles ?? []).map(cycle => ({
          round: cycle.round,
          at: cycle.at,
          templateId: cycle.templateId ?? null,
          templateName: cycle.templateName ?? '',
          archivedDir: cycle.archivedDir ?? '',
          stages: (cycle.stages ?? []).map(stage => ({
            index: stage.index,
            skillKey: stage.skillKey,
            status: stage.status,
            summary: stage.summary ?? '',
            artifacts: (stage.artifacts ?? []).map(artifact => artifact.archivedPath ?? artifact.path),
          })),
        })),
      }, null, 2)}\n`, 'utf8')
    } catch { /* the ledger is a mirror; the database stays authoritative */ }
  }

  /**
   * Archive one finished cycle and reset the stages for the next pass.
   *
   * Order in the ledger: the source files are copied first, the template is attached to
   * the task, then stages are reset. A crash before the reset leaves the task frozen with
   * the already-accepted cycle; a crash after it resumes from stage 1 with the new template.
   */
  advanceLoopIfComplete(task) {
    if (!this.loopWorkflow(task)) return false
    const stages = Array.isArray(task.stages) ? task.stages : []
    const last = stages[stages.length - 1]
    if (last === undefined || last.skillKey !== LOOP_STORE_SKILL || last.status !== 'accepted') return false
    // Only a cycle whose every stage is settled counts; a manual acceptance out of order
    // must not start a rerun while earlier work is still open.
    if (!stages.every(stage => stage.status === 'accepted' || stage.status === 'skipped')) return false
    const loop = this.loopStateFor(task)
    const completed = Math.floor(Number(loop.round ?? 0)) + 1
    const maxRounds = this.loopMaxRounds()
    const stored = (loop.storedTemplates ?? []).filter(item => Number(item.round) === completed)
    const entry = stored[stored.length - 1]
    const templateRecord = entry?.record ?? this.templateRecordById(entry?.id)
    if (entry === undefined || templateRecord === null || templateRecord === undefined) {
      // No template was stored for this pass. That is the final rerun after the last
      // comparison cycle: its stages end accepted and the task may complete. An
      // accepted store stage without a template is already rejected by the audit gate.
      return false
    }
    // Apply the newly stored template before the original stages are re-run.
    task.template = JSON.parse(JSON.stringify(templateRecord))
    task.template.source = 'loop'
    task.templateId = templateRecord.id
    task.templateReason = `loop-cycle:${completed}`
    loop.maxRounds = maxRounds
    loop.round = completed
    loop.pendingTemplateId = null
    const cycle = this.archiveLoopCycle(task, completed, entry)
    loop.cycles = Array.isArray(loop.cycles) ? loop.cycles : []
    loop.cycles.push(cycle)
    // Always rerun the original chain with the new template. While another comparison
    // cycle remains, reset the loop stages too; after the last cycle they stay accepted
    // so the task completes when the rerun ends.
    for (const stage of task.stages ?? []) {
      if (LOOP_SKILLS.has(stage.skillKey)) {
        if (completed < maxRounds) this.resetStageForLoop(stage)
        continue
      }
      this.resetStageForLoop(stage)
    }
    if (completed >= maxRounds) loop.finalRerun = true
    this.event(task, 'loop', this.t('h.event.loopCycle', { round: completed, max: maxRounds }))
    this.writeLoopStateFile(task)
    return true
  }

  /** Snapshot the just-finished cycle and copy its deliverable files into .research/loop. */
  archiveLoopCycle(task, round, templateEntry) {
    const loop = this.loopStateFor(task)
    const dir = join(task.folder, '.research', 'loop', `round-${round}`)
    const artifactDir = join(dir, 'artifacts')
    const stagesSnapshot = []
    try { mkdirSync(artifactDir, { recursive: true }) } catch { /* mirror failure is not fatal */ }
    for (const stage of task.stages ?? []) {
      const artifacts = []
      for (const artifact of stage.artifacts ?? []) {
        const path = String(artifact?.path ?? '')
        if (path === '') continue
        let archivedPath = path
        const normalized = path.replace(/\\/g, '/')
        // Files already under .research/loop/round-<round> are their own archive.
        if (!normalized.includes(`/.research/loop/round-${round}/`) && existsSync(path)) {
          try {
            if (statSync(path).isFile()) {
              const safeName = path.split(/[\\/]/).pop().replace(/[^A-Za-z0-9._\-一-龥]/g, '_').slice(-100)
              const target = join(artifactDir, `${String(stage.index).padStart(2, '0')}-${safeName}`)
              copyFileSync(path, target)
              archivedPath = target
            }
          } catch { archivedPath = path }
        }
        artifacts.push({ path, archivedPath, note: String(artifact?.note ?? '') })
      }
      stagesSnapshot.push({
        index: stage.index,
        skillKey: stage.skillKey,
        title: stage.title,
        status: stage.status,
        summary: String(stage.summary ?? ''),
        artifacts,
        verdict: stage.verdict ?? null,
        reviewRounds: Number(stage.reviewRounds ?? 0),
        attempts: Number(stage.attempts ?? 0),
        history: Array.isArray(stage.history) ? JSON.parse(JSON.stringify(stage.history.slice(-20))) : [],
      })
    }
    const compare = stagesSnapshot.find(stage => stage.skillKey === LOOP_COMPARE_SKILL)
    return {
      round,
      at: nowIso(),
      templateId: templateEntry?.id ?? null,
      templateName: templateEntry?.name ?? '',
      archivedDir: dir,
      comparisonPath: compare?.artifacts.find(artifact => /LOOP_COMPARE\.json$/i.test(artifact.path))?.archivedPath ?? '',
      directivePath: compare?.artifacts.find(artifact => /RE_RUN_DIRECTIVE\.md$/i.test(artifact.path))?.archivedPath ?? '',
      stages: stagesSnapshot,
      usedReferences: (loop.usedReferences ?? []).map(item => ({ key: item.key, title: item.title, round: item.round })),
    }
  }

  /** Return one stage to a clean pending state for a new loop cycle. */
  resetStageForLoop(stage) {
    stage.status = 'pending'
    stage.summary = ''
    stage.artifacts = []
    stage.startedAt = null
    stage.endedAt = null
    stage.verdict = null
    stage.audit = null
    stage.review = null
    stage.escalation = null
    stage.reviewRounds = 0
    stage.attempts = 0
    stage.history = []
  }

  /**
   * Give tasks created before this feature the two loop stages at the end of W9/W10.
   *
   * The workflow library was updated, but a task freezes its chain at creation. A task
   * that is already running is left alone (never insert stages under a live agent). A
   * completed task gets the stages appended and is put back to `draft` so the user can
   * start the comparison without recreating the whole research run.
   */
  migrateLoopStages() {
    const skillsByKey = this.skillsByKey()
    if (!skillsByKey.has(LOOP_COMPARE_SKILL) || !skillsByKey.has(LOOP_STORE_SKILL)) return 0
    let changed = 0
    for (const task of this.db.tasks ?? []) {
      if (!['survey', 'litreview'].includes(String(task.workflowKey ?? ''))) continue
      if (String(task.status ?? '') === 'running') continue
      const keys = Array.isArray(task.workflowSnapshot?.skillKeys) ? task.workflowSnapshot.skillKeys : []
      const contract = task.workflowSnapshot?.contracts ?? {}
      const live = (this.db.workflows ?? []).find(workflow => workflow.key === task.workflowKey && workflow.builtin === true)
      if (keys.includes(LOOP_COMPARE_SKILL) && keys.includes(LOOP_STORE_SKILL)) {
        // Old loop ledgers predate newer budget fields; fill them in so the brief and
        // the audit use the same numbers.
        const beforeLimit = task.loop !== null && task.loop !== undefined && typeof task.loop === 'object'
          ? task.loop.fullTextAttemptLimit
          : undefined
        this.loopStateFor(task)
        if (Number(beforeLimit) !== Number(task.loop.fullTextAttemptLimit)) changed += 1
        // The task already carries the loop stages. Its frozen contract can still hold an
        // older wording of the comparison criteria (a task migrated before the
        // original-fulltext requirement existed). While no loop round has completed and
        // the user did not edit the contract, bring the pending stages' contract text up
        // to date; otherwise leave the task exactly as the user last saw it.
        const loopRound = Number(task.loop?.round ?? 0)
        if (loopRound === 0 && task.workflowSnapshot.contractsEdited !== true && live !== undefined
          && workflowSignature({ skillKeys: keys, contracts: live.contracts })
            !== workflowSignature({ skillKeys: keys, contracts: task.workflowSnapshot.contracts })) {
          task.workflowSnapshot.contracts = {
            review: String(live.contracts?.review ?? ''),
            acceptance: String(live.contracts?.acceptance ?? ''),
            exit: String(live.contracts?.exit ?? ''),
          }
          const signature = workflowSignature(this.taskWorkflow(task))
          task.workflowSnapshot.signature = signature
          if (task.preflight !== null && task.preflight !== undefined) task.preflight.signature = signature
          this.event(task, 'loop', this.t('h.event.loopContractRefreshed'))
          changed += 1
        }
        continue
      }
      for (const key of LOOP_STAGE_KEYS) {
        if (keys.includes(key)) continue
        const skill = skillsByKey.get(key)
        const index = (task.stages ?? []).length + 1
        task.stages = Array.isArray(task.stages) ? task.stages : []
        task.stages.push({
          id: newId('stage'),
          index,
          skillKey: key,
          title: skill?.name ?? key,
          category: skill?.category ?? 'unknown',
          status: 'pending',
          summary: '',
          artifacts: [],
          startedAt: null,
          endedAt: null,
          gate: String(contract.review ?? '').slice(0, 200),
        })
        keys.push(key)
        const signers = Array.isArray(task.workflowSnapshot?.stagePolicy?.signers)
          ? [...task.workflowSnapshot.stagePolicy.signers]
          : []
        signers.push(key === LOOP_COMPARE_SKILL ? 'review' : 'audit')
        task.workflowSnapshot.stagePolicy = { ...(task.workflowSnapshot.stagePolicy ?? {}), signers }
      }
      task.workflowSnapshot.skillKeys = keys
      // The old contract ends at the old last stage; without the refreshed text the
      // executor would never be told what the loop stages must produce.
      if (task.workflowSnapshot.contractsEdited !== true && live !== undefined) {
        task.workflowSnapshot.contracts = {
          review: String(live.contracts?.review ?? contract.review ?? ''),
          acceptance: String(live.contracts?.acceptance ?? contract.acceptance ?? ''),
          exit: String(live.contracts?.exit ?? contract.exit ?? ''),
        }
      }
      const signature = workflowSignature(this.taskWorkflow(task))
      task.workflowSnapshot.signature = signature
      if (task.preflight !== null && task.preflight !== undefined) {
        task.preflight.signature = signature
      }
      this.loopStateFor(task)
      if (task.status === 'completed') {
        task.status = 'draft'
        task.endedAt = null
      } else if (task.status === 'failed') {
        task.status = 'draft'
      }
      this.event(task, 'loop', this.t('h.event.loopMigrated'))
      changed += 1
    }
    if (changed > 0) this.save()
    return changed
  }

  // ------------------------------------------------------------- templates

  /** Every template the user can pick: the built-ins plus their own. */
  templates() {
    const builtin = BUILTIN_TEMPLATES.map(template => describeTemplate(template))
    const user = (this.db.templates ?? []).map(template => describeTemplate(template))
    return [...builtin, ...user]
  }

  /** Raw template records, for selection (descriptions lose the section intents). */
  templateRecords() {
    return [
      ...BUILTIN_TEMPLATES.map(template => JSON.parse(JSON.stringify(template))),
      ...(this.db.templates ?? []).map(template => JSON.parse(JSON.stringify(template))),
    ]
  }

  /** One template's full record, for the library's detail dialog. */
  templateDetail(templateId) {
    const record = this.templateRecordById(String(templateId ?? ''))
    if (record === null) throw new Error(this.t('h.err.templateMissing'))
    return record
  }

  /** Everything a search may match in one template, including the deep parse. */
  templateSearchText(template) {
    const parts = []
    const add = value => { if (typeof value === 'string' && value.trim() !== '') parts.push(value) }
    const addList = value => { if (Array.isArray(value)) value.forEach(add) }
    add(template?.name)
    add(template?.kind)
    add(template?.notes)
    add(template?.createdBy)
    add(template?.sourceWorkflowKey)
    add(template?.sourceTaskId)
    for (const field of ['topics', 'sourceReports', 'applicableProblems', 'keywords', 'tags', 'genres']) {
      addList(template?.[field])
    }
    const analysis = template?.analysis
    if (analysis !== null && typeof analysis === 'object') {
      add(analysis.overallLogic)
      add(analysis.conclusionPath)
    }
    const expression = template?.expression
    if (expression !== null && typeof expression === 'object') {
      addList(expression.frontMatter)
      addList(expression.chartStyle)
      add(expression.titleStyle)
      add(expression.pagePattern)
      add(expression.recommendationStyle)
      add(expression.sourceStyle)
    }
    for (const section of Array.isArray(template?.sections) ? template.sections : []) {
      add(section?.title)
      add(section?.intent)
      add(section?.argumentPath)
      add(section?.argumentResult)
      addList(section?.dataSources)
    }
    return parts.join('\n').toLowerCase()
  }

  /**
   * Search / filter / sort / page the template library.
   *
   * Runs on the Host rather than filtering `state.templates` in the page: auto-generated
   * templates will keep accumulating, and a page should ask for one slice, not download
   * every deep parse. `genres` and `tags` comes back as facet counts over all templates.
   */
  queryTemplates(payload = {}) {
    const records = this.templateRecords()
    const totalAll = records.length
    const rawQuery = String(payload.query ?? '')
    const terms = rawQuery.trim().toLowerCase().split(/\s+/).filter(term => term !== '')
    const allowedKind = ['review', 'survey', 'both']
    const allowedSource = ['builtin', 'user', 'loop']
    const kind = allowedKind.includes(String(payload.kind ?? '')) ? String(payload.kind) : 'all'
    const source = allowedSource.includes(String(payload.source ?? '')) ? String(payload.source) : 'all'
    const genre = String(payload.genre ?? '').trim()
    const tag = String(payload.tag ?? '').trim()
    const sort = ['updated', 'name', 'sections'].includes(String(payload.sort ?? '')) ? String(payload.sort) : 'updated'
    const rawLimit = Number(payload.limit)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.floor(rawLimit)) : 24
    const rawOffset = Number(payload.offset)
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0
    const genreCounts = new Map()
    const tagCounts = new Map()
    const sourceCounts = { builtin: 0, user: 0, loop: 0 }
    for (const record of records) {
      const recordSource = String(record.source ?? 'builtin')
      sourceCounts[recordSource === 'loop' ? 'loop' : recordSource === 'builtin' ? 'builtin' : 'user'] += 1
      for (const item of new Set(asStringArray(record.genres))) genreCounts.set(item, (genreCounts.get(item) ?? 0) + 1)
      for (const item of new Set(asStringArray(record.tags))) tagCounts.set(item, (tagCounts.get(item) ?? 0) + 1)
    }
    const matched = records.filter(record => {
      const recordSource = String(record.source ?? 'builtin')
      if (source === 'builtin' && recordSource !== 'builtin') return false
      if (source === 'loop' && recordSource !== 'loop') return false
      if (source === 'user' && (recordSource === 'builtin' || recordSource === 'loop')) return false
      if (kind !== 'all' && String(record.kind ?? 'both') !== kind) return false
      if (genre !== '' && !asStringArray(record.genres).includes(genre)) return false
      if (tag !== '' && !asStringArray(record.tags).includes(tag)) return false
      if (terms.length === 0) return true
      const haystack = this.templateSearchText(record)
      return terms.every(term => haystack.includes(term))
    })
    const timeOf = record => {
      const stamp = Date.parse(String(record.updatedAt ?? record.createdAt ?? ''))
      return Number.isFinite(stamp) ? stamp : 0
    }
    matched.sort((a, b) => {
      const byName = String(a.name ?? '').localeCompare(String(b.name ?? ''), 'zh') || String(a.id).localeCompare(String(b.id))
      if (sort === 'name') return byName
      if (sort === 'sections') {
        return (b.sections?.length ?? 0) - (a.sections?.length ?? 0) || timeOf(b) - timeOf(a) || byName
      }
      return timeOf(b) - timeOf(a) || byName
    })
    const toFacet = map => [...map.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh'))
      .map(([value, count]) => ({ value, count }))
    return {
      ok: true,
      items: matched.slice(offset, offset + limit).map(record => describeTemplate(record)),
      total: matched.length,
      offset,
      limit,
      totalAll,
      bySource: sourceCounts,
      genres: toFacet(genreCounts),
      tags: toFacet(tagCounts),
      filters: { query: rawQuery, kind, source, genre, tag, sort },
    }
  }

  /**
   * Store a user template.
   *
   * Sections are normalised rather than trusted: a template with an empty title is useless, and
   * one with fewer than three sections cannot organise anything.
   */
  saveTemplate(payload = {}) {
    const name = asString(payload.name, 120).trim()
    if (name === '') throw new Error(this.t('h.err.templateNameRequired'))
    const requestedKind = String(payload.kind ?? 'both')
    const kind = TEMPLATE_KINDS.includes(requestedKind) ? requestedKind : 'both'
    const source = String(payload.source ?? 'user') === 'loop' ? 'loop' : 'user'
    const sections = (Array.isArray(payload.sections) ? payload.sections : [])
      .map(section => ({
        title: asString(section?.title, 120).trim(),
        intent: asString(section?.intent, 400).trim(),
        minWords: Number(section?.minWords) > 0 ? Math.floor(Number(section.minWords)) : 0,
        required: section?.required !== false,
        // Deep parse of the authoritative text behind this section. Optional for a
        // hand-written or outline-imported template, required for loop-generated ones
        // (autoStoreTemplate validates that before calling here).
        argumentPath: asString(section?.argumentPath, 4000).trim(),
        dataSources: asStringArray(section?.dataSources).map(item => item.trim()).filter(Boolean),
        argumentResult: asString(section?.argumentResult, 4000).trim(),
        visualRatio: normalizeVisualRatio(section?.visualRatio),
      }))
      .filter(section => section.title !== '')
    if (sections.length < 3) throw new Error(this.t('h.err.templateTooThin'))
    const template = {
      id: newId('tpl'),
      name,
      source,
      kind,
      // Report categories this template suits (industry research, public-opinion
      // monitoring, user personas, …); the taxonomy is open-ended by design.
      genres: asStringArray(payload.genres).map(item => item.trim()).filter(Boolean),
      // Overall analytical logic and the argument path of the whole conclusion.
      analysis: normalizeTemplateAnalysis(payload.analysis),
      // Reader-facing presentation learned from the originals (cover/report notes/TOC,
      // executive summary, action titles, chapter summaries, chart and source style).
      expression: normalizeTemplateExpression(payload.expression),
      topics: asStringArray(payload.topics).map(item => String(item).trim()).filter(Boolean),
      // Required marks on a loop-generated template: which topics it suits, which
      // reports produced it, what problems it applies to, plus free-form keywords/tags.
      sourceReports: asStringArray(payload.sourceReports).map(item => String(item).trim()).filter(Boolean),
      applicableProblems: asStringArray(payload.applicableProblems).map(item => String(item).trim()).filter(Boolean),
      keywords: asStringArray(payload.keywords).map(item => String(item).trim()).filter(Boolean),
      tags: asStringArray(payload.tags).map(item => String(item).trim()).filter(Boolean),
      notes: asString(payload.notes, 500).trim(),
      createdBy: asString(payload.createdBy, 80).trim(),
      sourceTaskId: asString(payload.sourceTaskId, 80).trim() || null,
      sourceWorkflowKey: asString(payload.sourceWorkflowKey, 80).trim() || null,
      sourceRound: Number.isFinite(Number(payload.sourceRound)) && Number(payload.sourceRound) > 0
        ? Math.floor(Number(payload.sourceRound))
        : null,
      sections,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    }
    this.db.templates = Array.isArray(this.db.templates) ? this.db.templates : []
    this.db.templates.push(template)
    this.save()
    return { ok: true, template: describeTemplate(template), record: template, templates: this.templates() }
  }

  /**
   * Store a template produced by the loop comparison stage, with its required marks.
   *
   * This is the only write path for "自动存储模板agent". It demands the five metadata
   * arrays the user asked for, records provenance (task/workflow/round), writes a
   * receipt inside the project and marks the template as pending for the next rerun.
   * A malformed proposal fails loudly instead of entering the library unlabelled.
   */
  autoStoreTemplate(payload = {}) {
    const task = this.findTask(asString(payload.taskId, 80).trim())
    if (this.loopStageKeysOf(task).length === 0) throw new Error(this.t('h.err.loopNotSupported'))
    if (task.status !== 'running') throw new Error(this.t('h.err.loopNotRunning'))
    const active = (task.stages ?? []).find(stage => stage.status === 'running')
    if (active === undefined || active.skillKey !== LOOP_STORE_SKILL) {
      throw new Error(this.t('h.err.templateStoreOutsideStage'))
    }
    const kind = this.templateKindOfTask(task)
    const suppliedKind = String(payload.kind ?? kind ?? '')
    if (suppliedKind !== '' && suppliedKind !== kind) {
      throw new Error(this.t('h.err.templateKindMismatch', { kind: suppliedKind, expected: String(kind ?? '') }))
    }
    for (const field of ['topics', 'sourceReports', 'applicableProblems', 'keywords', 'tags']) {
      const values = asStringArray(payload[field]).map(item => String(item).trim()).filter(Boolean)
      if (values.length === 0) throw new Error(this.t('h.err.templateMetadataRequired', { field }))
    }
    // Beyond the five marks, a loop-generated template must carry the deep parse of the
    // authoritative text: genres, overall analysis and per-section argumentation.
    const proposalProblems = validateTemplateProposal({
      name: asString(payload.name, 120).trim(),
      kind,
      notes: asString(payload.notes, 500).trim(),
      genres: asStringArray(payload.genres),
      sections: Array.isArray(payload.sections) ? payload.sections : [],
      analysis: payload.analysis,
      expression: payload.expression,
      metadata: {
        topics: asStringArray(payload.topics),
        sourceReports: asStringArray(payload.sourceReports),
        applicableProblems: asStringArray(payload.applicableProblems),
        keywords: asStringArray(payload.keywords),
        tags: asStringArray(payload.tags),
      },
    }, { expectedKind: kind })
    if (proposalProblems.length > 0) {
      throw new Error(this.t('h.err.templateDeepRequired', { list: proposalProblems.slice(0, 8).join('; ') }))
    }
    const loop = this.loopStateFor(task)
    const currentRound = Number(loop.round ?? 0) + 1
    const requestedRound = payload.round === undefined || payload.round === null || payload.round === ''
      ? currentRound
      : Number(payload.round)
    if (!Number.isInteger(requestedRound) || requestedRound !== currentRound) {
      throw new Error(this.t('h.err.templateRoundMismatch', { round: String(payload.round), expected: currentRound }))
    }
    // Idempotent per round: a reopened store stage that calls the tool again must not
    // leave two copies of the same round's template in the library.
    const alreadyStored = (loop.storedTemplates ?? []).find(item => Number(item.round) === currentRound)
    if (alreadyStored !== undefined) {
      const record = this.templateRecordById(alreadyStored.id)
      if (record !== null) {
        const dir = join(task.folder, '.research', 'loop', `round-${currentRound}`)
        mkdirSync(dir, { recursive: true })
        const recordPath = join(dir, 'TEMPLATE_STORED.json')
        if (!existsSync(recordPath)) {
          writeFileSync(recordPath, `${JSON.stringify({
            kind: 'research-workbench/template-stored',
            schema: 1,
            taskId: task.id,
            workflowKey: task.workflowKey,
            round: currentRound,
            at: nowIso(),
            template: record,
          }, null, 2)}\n`, 'utf8')
        }
        loop.pendingTemplateId = alreadyStored.id
        this.save()
        return {
          ok: true,
          templateId: alreadyStored.id,
          template: describeTemplate(record),
          path: recordPath,
          round: currentRound,
        }
      }
    }
    const saved = this.saveTemplate({
      ...payload,
      kind,
      source: 'loop',
      createdBy: '自动存储模板agent',
      sourceTaskId: task.id,
      sourceWorkflowKey: task.workflowKey,
      sourceRound: currentRound,
    })
    loop.storedTemplates = Array.isArray(loop.storedTemplates) ? loop.storedTemplates : []
    loop.storedTemplates.push({
      id: saved.template.id,
      name: saved.template.name,
      round: currentRound,
      at: nowIso(),
      kind,
      genres: saved.template.genres,
      sourceReports: saved.template.sourceReports,
      applicableProblems: saved.template.applicableProblems,
      keywords: saved.template.keywords,
      tags: saved.template.tags,
      topics: saved.template.topics,
      // A full copy so the rerun can attach the template even if the library row is
      // later deleted by the user. The ledger is the task's own frozen record.
      record: JSON.parse(JSON.stringify(saved.record)),
    })
    loop.pendingTemplateId = saved.template.id
    const dir = join(task.folder, '.research', 'loop', `round-${currentRound}`)
    mkdirSync(dir, { recursive: true })
    const recordPath = join(dir, 'TEMPLATE_STORED.json')
    writeFileSync(recordPath, `${JSON.stringify({
      kind: 'research-workbench/template-stored',
      schema: 1,
      taskId: task.id,
      workflowKey: task.workflowKey,
      round: currentRound,
      at: nowIso(),
      template: saved.record,
    }, null, 2)}\n`, 'utf8')
    this.save()
    return {
      ok: true,
      templateId: saved.template.id,
      template: saved.template,
      path: recordPath,
      round: currentRound,
    }
  }

  /**
   * Read a finished review (or a written skeleton) and keep its outline as a template.
   *
   * The file goes through the same renderer the debugging pane uses, so .docx, .pdf, .md and
   * .tex work. Only the outline survives: copying body text would produce a template that is
   * really a source document.
   */
  importTemplate({ path: file, name = '', topics = [], notes = '' } = {}) {
    const target = String(file ?? '').trim()
    if (target === '') throw new Error(this.t('h.err.templateFileRequired'))
    const rendered = renderDocument(target)
    if (rendered.ok !== true) {
      throw new Error(this.t('h.err.templateUnreadable', { reason: String(rendered.warning ?? '') }))
    }
    const sections = parseTemplateFromText(rendered.text)
    if (sections === null) throw new Error(this.t('h.err.templateNoHeadings'))
    const derived = String(name ?? '').trim() !== ''
      ? String(name).trim()
      : String(target).split(/[\\/]/).pop().replace(/\.[^.]+$/, '').slice(0, 80)
    return this.saveTemplate({
      name: derived,
      topics: Array.isArray(topics) ? topics : asStringArray(topics),
      notes: String(notes ?? '').trim() === '' ? this.t('h.template.importedNote', { file: target }) : notes,
      sections,
    })
  }

  /**
   * Stage a file the user picked in the browser's file dialog.
   *
   * The page gets bytes from a file dialog, never a path — the browser does not
   * disclose where the file lives. So the bytes come here, are written to one
   * staging directory inside this plugin's own data folder, and the caller is
   * handed the path it can pass to `importTemplate`.
   *
   * Deliberately NOT written into the research folder: the user has not created
   * the task yet, and a cancelled wizard must not leave anything behind in their
   * project. Once imported, only the outline is kept on the task; the staged copy
   * is a transient artefact.
   */
  saveUpload({ name = '', data = '' } = {}) {
    const taken = String(name ?? '').split(/[\\/]/).pop() ?? ''
    // Keep the extension (it decides the reader) but nothing that could escape the
    // directory or upset the filesystem.
    const safe = taken.replace(/[\u0000-\u001f\\/:*?"<>|]/g, '_').trim().slice(-120)
    if (safe === '' || safe === '.' || safe === '..') throw new Error(this.t('h.err.uploadEmpty'))
    const dot = safe.lastIndexOf('.')
    const extension = dot > 0 ? safe.slice(dot + 1).toLowerCase() : ''
    if (!UPLOAD_EXTENSIONS.includes(extension)) {
      throw new Error(this.t('h.err.uploadKind', { ext: extension === '' ? this.t('h.err.uploadNoExtension') : `.${extension}` }))
    }
    const encoded = String(data ?? '').replace(/^data:[^,]*,/, '')
    const bytes = Buffer.from(encoded, 'base64')
    if (bytes.length === 0) throw new Error(this.t('h.err.uploadEmpty'))
    if (bytes.length > MAX_UPLOAD_BYTES) {
      throw new Error(this.t('h.err.uploadTooLarge', { limit: Math.floor(MAX_UPLOAD_BYTES / (1024 * 1024)) }))
    }
    // One directory per upload, so two picks of the same file name never overwrite each
    // other AND the file keeps its own name: the imported template is named after that
    // file, and a timestamp glued to the front would end up in the template list.
    const stamp = nowIso().replace(/[-:.TZ]/g, '').slice(0, 14)
    const dir = join(dirname(this.store.file), 'uploads', stamp)
    mkdirSync(dir, { recursive: true })
    const target = join(dir, safe)
    writeFileSync(target, bytes)
    return { ok: true, path: target, name: safe, bytes: bytes.length, extension }
  }

  deleteTemplate(templateId) {
    const id = String(templateId ?? '')
    const before = (this.db.templates ?? []).length
    this.db.templates = (this.db.templates ?? []).filter(template => String(template.id) !== id)
    if (this.db.templates.length === before) throw new Error(this.t('h.err.templateMissing'))
    this.save()
    return { ok: true, templates: this.templates() }
  }

  /**
   * Which template this task follows.
   *
   * The task's own pinned copy wins — a run must not change shape halfway. Only when the task
   * carries none does the service choose, and the choice records why.
   */
  templateFor(task) {
    const pinned = task?.template
    if (pinned !== undefined && pinned !== null && Array.isArray(pinned.sections) && pinned.sections.length > 0) {
      return pinned
    }
    // Only workflows that write a review or a survey report have a structure template.
    // Returning a fallback skeleton for a paper pipeline would audit those deliverables
    // against review sections.
    const kind = this.templateKindOfTask(task)
    if (kind === null) return null
    // W9 did not have a review-style skeleton before the loop stages. Only an explicitly
    // chosen or loop-generated template may shape a survey report; auto-picking a built-in
    // survey skeleton at creation would make an unchanged run fail its template audit.
    if (kind === 'survey') return null
    const topicText = [task?.name, task?.entry?.topic, task?.entry?.question, task?.entry?.purpose]
      .filter(Boolean).join(' ')
    return selectTemplate({
      templates: this.templateRecords(),
      topicText,
      preferredId: task?.templateId ?? null,
      kind,
      fallbackId: kind === 'survey' ? 'general-survey' : 'general-review',
    }).template
  }

  /** True when this task's chain produces a review (it contains the review-writing skill). */
  isReviewTask(task) {
    const keys = Array.isArray(task?.workflowSnapshot?.skillKeys) ? task.workflowSnapshot.skillKeys : []
    return keys.includes('rh-review-write')
  }

  /** True when the task's chain writes a survey report (W9 and custom chains with the skill). */
  isSurveyTask(task) {
    const keys = Array.isArray(task?.workflowSnapshot?.skillKeys) ? task.workflowSnapshot.skillKeys : []
    return keys.includes('rh-survey-write')
  }

  /** Which template flavour (and template audit) a task uses: review, survey, or none. */
  templateKindOfTask(task) {
    if (this.isReviewTask(task)) return 'review'
    if (this.isSurveyTask(task)) return 'survey'
    return null
  }

  /**
   * Resolve a template reference by id or by name.
   *
   * The entry question is free text, so "超导 BCS–BEC 跨越式综述" has to find the same record as
   * its id does. Returns null when nothing matches, and the caller says so rather than silently
   * falling back to a guess.
   */
  templateByReference(reference) {
    const wanted = String(reference ?? '').trim()
    if (wanted === '') return null
    const records = this.templateRecords()
    return records.find(item => String(item.id) === wanted)
      ?? records.find(item => String(item.name).trim() === wanted)
      ?? records.find(item => String(item.name).toLowerCase().includes(wanted.toLowerCase()))
      ?? null
  }

  /** Pin a template onto a task, recording where the choice came from. */
  attachTemplate(task, { templateId = null, templateFile = null } = {}) {
    // The entry answers are the documented interface; the wizard's own fields are a shortcut on
    // top of them. Reading only the shortcut left the two entry questions dead.
    const fromEntry = task?.entry ?? {}
    const entryTemplate = String(fromEntry.template ?? '').trim()
    const entryFile = String(fromEntry.templateFile ?? '').trim()
    const file = String(templateFile ?? '').trim() !== '' ? String(templateFile).trim() : entryFile
    let chosenId = templateId === null || templateId === undefined || String(templateId).trim() === ''
      ? null
      : String(templateId).trim()
    if (chosenId === null && entryTemplate !== '') {
      const matched = this.templateByReference(entryTemplate)
      // A reference that matches nothing must not be ignored: the user named a template.
      if (matched === null) throw new Error(this.t('h.err.templateUnknown', { name: entryTemplate }))
      chosenId = String(matched.id)
    }

    // A structure template shapes a review or a survey report. Attaching one to a paper
    // pipeline would audit that deliverable against report sections — but saying so is
    // required, because the user may have asked for one explicitly.
    const kind = this.templateKindOfTask(task)
    if (kind === null) {
      if (chosenId !== null || file !== '') throw new Error(this.t('h.err.templateNotReview'))
      return null
    }
    // A survey has no default auto-selected skeleton: only an explicit choice (or a
    // template generated by the loop comparison) shapes it. See templateFor().
    if (kind === 'survey' && chosenId === null && file === '') return null
    if (file !== '') {
      const imported = this.importTemplate({ path: file })
      const chosen = this.templateRecords().find(item => String(item.id) === String(imported.template.id))
      task.template = { ...JSON.parse(JSON.stringify(chosen)), source: 'imported' }
      task.templateId = chosen.id
      task.templateReason = 'imported'
      return task.template
    }
    const topicText = [task?.name, task?.entry?.topic, task?.entry?.question].filter(Boolean).join(' ')
    const picked = selectTemplate({
      templates: this.templateRecords(),
      topicText,
      preferredId: chosenId,
      // An explicit user choice is honoured as-is; only auto-selection is narrowed to
      // templates that suit this kind of deliverable.
      kind: chosenId === null ? kind : null,
      fallbackId: kind === 'survey' ? 'general-survey' : 'general-review',
    })
    if (picked.template === null) return null
    task.template = JSON.parse(JSON.stringify(picked.template))
    task.templateId = picked.template.id
    task.templateReason = picked.reason
    return task.template
  }

  /** How closely a finished draft follows its template. */
  templateCheck(task, text) {
    const template = this.templateFor(task)
    if (template === null) return { ok: true, matched: 0, total: 0, missing: [], ratio: 1 }
    return templateAdherence({ text, template })
  }

  // ------------------------------------------------------------- benchmark

  /**
   * Compare this task's deliverable with a human-written review of the same topic.
   *
   * Read-only apart from one report file. The numbers are the point — "our review is thin"
   * becomes "1/5 the length, 3 vs 34 equations, 68 vs 331 references, two clusters absent".
   */
  benchmarkTask({ taskId, referencePath, writeFile = true } = {}) {
    const task = this.findTask(taskId)
    const reference = String(referencePath ?? '').trim()
    if (reference === '') throw new Error(this.t('h.err.benchmarkFileRequired'))
    const ours = this.deliverableText(task)
    const refRendered = renderDocument(reference)
    if (refRendered.ok !== true) {
      throw new Error(this.t('h.err.benchmarkUnreadable', { reason: String(refRendered.warning ?? '') }))
    }
    const files = listDeliverables(task.folder)
    let references = 0
    const bib = files.find(file => file.ext === 'bib')
    const list = files.find(file => /^REFERENCES?\.md$/i.test(file.name))
    if (bib !== undefined) {
      try { references = countReferenceEntries(readFileSync(bib.path, 'utf8')) } catch { references = 0 }
    } else if (list !== undefined) {
      try { references = countReferenceEntries(readFileSync(list.path, 'utf8')) } catch { references = 0 }
    }
    const result = benchmarkReview({
      ours: { text: ours.text, references, figures: ours.figures, equations: ours.equations },
      reference: {
        text: refRendered.text,
        references: countReferenceEntries(refRendered.text),
        figures: new Set((refRendered.text.match(/\b(?:FIG\.|Figure)\s*(\d{1,2})/gi) ?? [])
          .map(match => match.replace(/[^0-9]/g, ''))).size,
        // A PDF has no LaTeX: its equations cannot be counted from the text layer, so the
        // comparison says "unavailable" rather than a confident zero.
        equations: /\.tex$/i.test(reference) ? countEquations(refRendered.text) : null,
      },
      taskName: task.name,
    })
    const markdown = benchmarkMarkdown(result, { language: this.outputLanguage() })
    let path = null
    if (writeFile === true) {
      path = join(task.folder, 'BENCHMARK.md')
      writeFileSync(path, markdown, 'utf8')
    }
    return { ok: true, report: result, markdown, path }
  }

  /** The best available prose deliverable, so the benchmark measures the report not a draft. */
  deliverableText(task) {
    const files = listDeliverables(task.folder)
    const preferred = files.find(file => /^REPORT_HUMAN\.md$/i.test(file.name))
      ?? files.find(file => /^REPORT.*\.md$/i.test(file.name))
      ?? files.find(file => file.ext === 'md')
    if (preferred === undefined) return { text: '', figures: 0, equations: { display: 0, inline: 0 } }
    let text = ''
    try { text = readFileSync(preferred.path, 'utf8') } catch { text = '' }
    const figures = (text.match(/!\[[^\]]*\]\([^)]+\)/g) ?? []).length
    // LaTeX carries the display equations; the Markdown may show them as plain text.
    let texEquations = { display: 0, inline: 0 }
    const tex = files.find(file => file.ext === 'tex')
    if (tex !== undefined) {
      try { texEquations = countEquations(readFileSync(tex.path, 'utf8')) } catch { /* ignore */ }
    }
    const mdEquations = countEquations(text)
    return {
      text,
      figures,
      equations: {
        display: Math.max(mdEquations.display, texEquations.display),
        inline: Math.max(mdEquations.inline, texEquations.inline),
      },
    }
  }

  /** One stage, with the counters the policy needs. */
  stageOf(task, index) {
    const stage = (task.stages ?? []).find(item => item.index === Number(index))
    if (stage === undefined) throw new Error(this.t('h.err.stageMissing'))
    // Older tasks predate these counters; treat a missing value as zero.
    if (!Number.isFinite(stage.reviewRounds)) stage.reviewRounds = 0
    if (!Number.isFinite(stage.attempts)) stage.attempts = 0
    if (!Array.isArray(stage.history)) stage.history = []
    return stage
  }

  /**
   * Send a stage back so it can be redone. This is the explicit back edge.
   *
   * A workflow that says "go back to collection when the material is thin" must
   * have an action that does it and a counter that limits it — otherwise the rule
   * is either dead prose or an unbounded rewrite loop.
   */
  reopenStage(taskId, payload = {}) {
    this.assertNotExecutor('reopen_stage')
    const task = this.findTask(taskId)
    const stage = this.stageOf(task, payload.index)
    const reason = asString(payload.reason, 1000).trim()
    if (reason.length < 10) throw new Error(this.t('h.err.reopenReasonRequired'))
    const policy = this.stagePolicyOf(task)
    if (stage.escalation !== null && stage.escalation !== undefined) {
      throw new Error(this.t('h.err.stageEscalated'))
    }
    if (stage.status === 'skipped') throw new Error(this.t('h.err.stageSkippedReopen'))
    if (stage.status === 'accepted' && payload.force !== true) {
      throw new Error(this.t('h.err.reopenAcceptedNeedsForce'))
    }
    if (stage.attempts >= policy.maxAttempts) {
      throw new Error(this.t('h.err.reopenAttemptsExhausted', {
        count: stage.attempts,
        max: policy.maxAttempts,
      }))
    }
    const from = stage.status
    // The review budget belongs to the same decision: without it a content stage could never
    stage.history.push({
      at: nowIso(),
      from,
      reason,
      verdict: stage.verdict ?? null,
      auditOk: stage.audit?.ok ?? null,
      reviewScore: stage.review?.score ?? null,
    })
    stage.attempts += 1
    stage.status = 'running'
    stage.verdict = null
    stage.audit = null
    stage.summary = ''
    stage.artifacts = []
    stage.startedAt = nowIso()
    stage.endedAt = null
    this.event(task, 'reopen', this.t('h.event.stageReopened', {
      index: stage.index,
      title: stage.title,
      count: stage.attempts,
      max: policy.maxAttempts,
      reason,
    }))
    this.gateLog(task, {
      action: 'reopen',
      taskId: task.id,
      stageIndex: stage.index,
      skillKey: stage.skillKey,
      from,
      attempts: stage.attempts,
      maxAttempts: policy.maxAttempts,
      reason,
    })
    this.save()
    return { ok: true, stage: { index: stage.index, attempts: stage.attempts }, task: this.fullTask(task) }
  }

  /**
   * Park a stage for a human. The task is not failed: it is waiting.
   *
   * Every "escalate to manual" clause in the contracts needs an action, otherwise
   * the stop condition can never actually fire.
   */
  escalateStage(taskId, payload = {}) {
    const task = this.findTask(taskId)
    const stage = this.stageOf(task, payload.index)
    const reason = asString(payload.reason, 1000).trim()
    if (reason.length < 10) throw new Error(this.t('h.err.escalateReasonRequired'))
    if (stage.status === 'accepted' || stage.status === 'skipped') {
      throw new Error(this.t('h.err.escalateSettled'))
    }
    const by = asString(payload.by, 200).trim() || 'executor'
    stage.status = 'escalated'
    stage.escalation = { at: nowIso(), reason, by }
    stage.endedAt = nowIso()
    this.event(task, 'escalate', this.t('h.event.stageEscalated', {
      index: stage.index,
      title: stage.title,
      reason,
    }))
    this.gateLog(task, {
      action: 'escalate',
      taskId: task.id,
      stageIndex: stage.index,
      skillKey: stage.skillKey,
      reason,
      by,
    })
    this.save()
    return { ok: true, stage: { index: stage.index, status: stage.status }, task: this.fullTask(task) }
  }

  /** Clear an escalation after a human dealt with it, returning the stage to a
   * workable state (running) without spending an attempt. */
  /**
   * Clear an open escalation and put the stage back to work — then decide who works.
   *
   * `reopen: false` retries the same stage without spending an attempt: the agent stopped for
   * an environmental reason (a timeout, a rate limit), not because the work was wrong.
   * `reopen: true` counts this as another attempt and records why, which is what "退回本环节
   * 重做" means. Both then restart the automatic run, because clearing a flag without a worker
   * is what left the task frozen.
   */
  retryAfterEscalation(taskId, payload = {}) {
    this.assertNotExecutor('retry_after_escalation')
    const t = makeT(this.uiLanguage())
    const task = this.findTask(taskId)
    const stage = this.stageOf(task, payload.index)
    // An escalation is the usual reason to be here, but not the only one: a task can also sit
    // at `running` with no worker (a crashed loop, a stopped run, an older recovery attempt).
    // Both cases need the same button, so both are accepted and the differences are recorded.
    const hadEscalation = stage.escalation !== null && stage.escalation !== undefined
    const reason = asString(payload.reason, 1000).trim()
    if (reason.length < 10) throw new Error(this.t('h.err.retryReasonRequired'))
    const reopen = payload.reopen === true
    const policy = this.stagePolicyOf(task)
    const from = stage.status
    let previousAttempts = 0

    stage.escalation = null
    // `running`, not `pending`: the runner's drive step calls startTask() for a pending stage,
    // and startTask refuses a task that is already `running` — which this task is. Marking the
    // stage as already running sends the loop straight to driving it.
    stage.status = 'running'
    stage.endedAt = null
    if (reopen) {
      // Reopening through this button grants a fresh budget: the count is cleared rather
      // than incremented, which is the difference between "one more attempt" (refused at the
      // limit) and "start counting again" (a deliberate decision the user just made).
      previousAttempts = Number(stage.attempts ?? 0)
      stage.attempts = 0
    }
    // Retrying grants a fresh REVIEW budget as well. Without this a content stage whose rounds
    // were spent could never be reviewed again: the runner stopped with
    // "review-rounds-exhausted", left the stage `done`, and the interface looked like it was
    // asking for a manual acceptance.
    const previousReviewRounds = Number(stage.reviewRounds ?? 0)
    stage.reviewRounds = 0
    stage.history = Array.isArray(stage.history) ? stage.history : []
    stage.history.push({
      at: nowIso(),
      from,
      reason,
      verdict: stage.verdict ?? null,
      retry: true,
      reopen,
      hadEscalation,
      reviewRoundsResetFrom: previousReviewRounds,
      // What the counter was before the reset, so the ledger still shows the history.
      attemptsResetFrom: reopen === true ? previousAttempts : undefined,
      attemptsLimit: policy.maxAttempts,
    })
    task.status = 'running'
    this.event(task, 'retry', this.t(reopen ? 'h.event.escalationRetriedReopen' : 'h.event.escalationRetried', {
      index: stage.index,
      title: stage.title,
      reason,
    }))
    this.gateLog(task, {
      action: reopen ? 'retry-reopen' : 'retry',
      taskId: task.id,
      stageIndex: stage.index,
      reason,
      attempts: stage.attempts ?? 0,
    })

    // A task that already produced accepted work has been confirmed once; asking again here
    // would be the second dead end. A never-started task still needs its confirmation.
    if (task.preflight?.confirmed !== true && this.canResumeWithoutConfirm(task) === true) {
      task.preflight = {
        ...(task.preflight ?? {}),
        confirmed: true,
        confirmedAt: nowIso(),
        confirmedBy: 'reused-after-escalation',
      }
    }
    this.save()

    const run = this.startRun(taskId, {})
    return {
      ok: run.ok !== false,
      resumed: run.ok === true,
      summary: run.ok === true ? t('h.tool.runStarted') : String(run.summary ?? ''),
      run,
      task: this.fullTask(this.findTask(taskId)),
    }
  }

  /** A task that has real accepted progress was confirmed before, so it may resume. */
  canResumeWithoutConfirm(task) {
    const started = task?.startedAt !== null && task?.startedAt !== undefined
    const progress = (task?.stages ?? []).some(stage => stage.status === 'accepted' || stage.status === 'skipped')
    return started === true && progress === true
  }

  /**
   * Hand the escalated stage to the user: clear the escalation, leave the stage open, and do
   * NOT start a worker. The point is to make manual work possible — drive one stage by hand,
   * edit the files yourself, then complete and accept as usual.
   */
  handleEscalationManually(taskId, payload = {}) {
    this.assertNotExecutor('handle_escalation_manually')
    const task = this.findTask(taskId)
    const stage = this.stageOf(task, payload.index)
    if (stage.escalation === null || stage.escalation === undefined) {
      throw new Error(this.t('h.err.stageNotEscalated'))
    }
    const note = asString(payload.reason, 1000).trim()
    if (note.length < 10) throw new Error(this.t('h.err.resolveReasonRequired'))
    stage.escalation = null
    stage.status = 'running'
    stage.endedAt = null
    stage.history = Array.isArray(stage.history) ? stage.history : []
    stage.history.push({ at: nowIso(), from: 'escalated', reason: note, verdict: stage.verdict ?? null, manual: true })
    task.status = 'running'
    this.event(task, 'resolve', this.t('h.event.escalationManual', { index: stage.index, title: stage.title, note }))
    this.gateLog(task, { action: 'resolve-manual', taskId: task.id, stageIndex: stage.index, note })
    this.save()
    return { ok: true, task: this.fullTask(task) }
  }

  resolveEscalation(taskId, payload = {}) {
    this.assertNotExecutor('resolve_escalation')
    const task = this.findTask(taskId)
    const stage = this.stageOf(task, payload.index)
    if (stage.escalation === null || stage.escalation === undefined) {
      throw new Error(this.t('h.err.stageNotEscalated'))
    }
    const note = asString(payload.reason, 1000).trim()
    if (note.length < 10) throw new Error(this.t('h.err.resolveReasonRequired'))
    const nextStatus = payload.status === 'done' ? 'done' : 'running'
    stage.status = nextStatus
    stage.escalation = null
    if (nextStatus === 'running') stage.endedAt = null
    this.event(task, 'resolve', this.t('h.event.stageResolved', {
      index: stage.index,
      title: stage.title,
      note,
    }))
    this.gateLog(task, {
      action: 'resolve',
      taskId: task.id,
      stageIndex: stage.index,
      note,
      to: nextStatus,
    })
    this.save()
    return { ok: true, task: this.fullTask(task) }
  }

  /**
   * Refuse gate actions while an executor agent is the caller.
   *
   * The executor may report (`complete_stage`) or give up (`escalate_stage`), but it
   * may never audit, review, reopen or accept: that would let a stage sign off its
   * own work. The runner itself calls these methods with the flag cleared.
   */
  assertNotExecutor(action) {
    if (this.executorActing !== true) return
    throw new Error(this.t('h.err.executorCannotGate', { action }))
  }

  /** Move to the next open stage, or complete the task. */
  advanceAfterStage(task) {
    // W9/W10: a finished comparison cycle rewrites the task shape (new template) and
    // resets the chain for a rerun. This runs before nextOpenStage so the reset stages
    // are what the caller advances into.
    this.advanceLoopIfComplete(task)
    const next = this.nextOpenStage(task)
    if (next === undefined) {
      task.status = 'completed'
      task.endedAt = nowIso()
      this.event(task, 'complete', this.t('h.event.complete'))
    } else if (next.status === 'escalated') {
      // `next` is parked for a human. Flipping it back to `running` here would
      // silently erase the escalation, so the task stays open but stopped — that
      // is what makes the stop condition real rather than decorative.
      task.status = 'running'
      this.event(task, 'blocked', this.t('h.event.blockedByEscalation', {
        index: next.index,
        title: next.title,
      }))
    } else {
      next.status = 'running'
      next.startedAt = next.startedAt ?? nowIso()
      next.endedAt = null
      task.status = 'running'
      this.event(task, 'advance', this.t('h.event.advance', { index: next.index, title: next.title }))
    }
    this.save()
    return { ok: true, task: this.fullTask(task) }
  }

  /**
   * Resume after an interruption: re-audit every done-but-unaccepted stage.
   *
   * A stage whose audit fails is put back to `running` — the claim did not hold,
   * so the work is not finished. A stage whose audit passes stays `done` and
   * still needs a human or reviewer to accept it.
   */
  resumeTask(taskId) {
    const task = this.findTask(taskId)
    const pendingAccept = (task.stages ?? []).filter(stage => stage.status === 'done')
    const reports = []
    let reopened = 0
    for (const stage of pendingAccept) {
      const result = this.auditStage(taskId, stage.index)
      const target = (this.findTask(taskId).stages ?? []).find(item => item.index === stage.index)
      if (result.report.ok !== true) {
        target.status = 'running'
        target.startedAt = target.startedAt ?? nowIso()
        target.endedAt = null
        reopened += 1
      }
      reports.push({ index: stage.index, ok: result.report.ok, reopened: result.report.ok !== true })
    }
    if (reopened > 0) {
      const fresh = this.findTask(taskId)
      fresh.status = 'running'
      fresh.endedAt = null
      this.event(fresh, 'resume', this.t('h.event.resumeReopened', { count: reopened }))
      this.save()
    }
    const next = this.nextOpenStage(this.findTask(taskId))
    return {
      ok: true,
      reaudited: reports.length,
      reopened,
      reports,
      nextStage: next === undefined ? null : { index: next.index, title: next.title, status: next.status },
      task: this.fullTask(this.findTask(taskId)),
    }
  }

  /**
   * Start a second task from the same brief.
   *
   * A duplicate is a PEER, not a child: `parentId` stays null and `rootId` points at
   * itself, so it does not appear under the original in the tree and forking either
   * one never mentions the other. The link is kept only as `duplicatedFrom` for
   * traceability.
   *
   * What is copied is the brief, not the work: the same entry answers and the same
   * frozen workflow snapshot, but every stage starts pending with no artifacts. Copying
   * progress would be a fork, which is the opposite of this operation.
   *
   * The folder must not be one another task already owns. `.research/` holds one run's
   * record per folder — `run.json`, `BRIEF.md` and `verdicts/` are named by stage, not
   * by task — and `save()` re-mirrors every task, so two tasks in one folder would
   * overwrite each other's record immediately, before either is even started. The
   * folder is created when it does not exist, because a copy starting in a fresh
   * directory is the normal case.
   */
  duplicateTask(taskId, payload = {}) {
    const parent = this.findTask(taskId)
    const at = nowIso()

    const name = asString(payload.name, 120).trim() || this.t('h.duplicate.defaultName', { name: parent.name })
    const folder = this.ensureCopyFolder(payload.folder ?? parent.folder)
    // The original counts as an occupant too: copying a task back into its own folder is
    // exactly the overwrite this guard exists to prevent.
    const occupant = this.db.tasks.find(task => sameFolderPath(task.folder, folder))
    if (occupant !== undefined) {
      throw new Error(this.t('h.err.duplicateFolderBusy', {
        folder,
        name: occupant.name,
      }))
    }
    // Same rule as creation: an earlier retrieval plan in this folder makes the choice
    // the user's, not the run's.
    const retrieval = this.resolveRetrievalPlan(folder, payload.retrieval)

    const skillKeys = Array.isArray(parent.workflowSnapshot?.skillKeys) ? parent.workflowSnapshot.skillKeys : []
    if (skillKeys.length === 0) throw new Error(this.t('h.err.duplicateNoWorkflow', { name: parent.name }))
    const skillsByKey = this.skillsByKey()

    // Every stage is rebuilt from the frozen snapshot, so the duplicate runs the same
    // chain the original was created against even if the library has since changed.
    const stages = skillKeys.map((key, index) => {
      const skill = skillsByKey.get(key)
      const original = (parent.stages ?? [])[index]
      return {
        id: newId('stage'),
        index: index + 1,
        skillKey: key,
        title: skill?.name ?? original?.title ?? key,
        category: skill?.category ?? original?.category ?? 'unknown',
        status: 'pending',
        summary: '',
        artifacts: [],
        startedAt: null,
        endedAt: null,
        gate: String(parent.workflowSnapshot?.contracts?.review ?? original?.gate ?? '').slice(0, 200),
      }
    })

    const child = {
      id: newId('task'),
      name,
      folder,
      workflowId: parent.workflowId,
      workflowKey: parent.workflowKey,
      workflowName: parent.workflowName,
      workflowSource: parent.workflowSource,
      workflowPath: parent.workflowPath,
      workflowSnapshot: JSON.parse(JSON.stringify(parent.workflowSnapshot ?? {})),
      // A branch of a review is the same document shape.
      template: parent.template === undefined || parent.template === null ? null : JSON.parse(JSON.stringify(parent.template)),
      templateId: parent.templateId ?? null,
      templateReason: parent.templateReason ?? null,
      // The brief, verbatim: that is what "same entry parameters" means.
      entry: JSON.parse(JSON.stringify(parent.entry ?? {})),
      // Forked work should not silently inherit a different budget than its parent.
      stagePolicyOverride: parent.stagePolicyOverride === undefined || parent.stagePolicyOverride === null
        ? undefined
        : JSON.parse(JSON.stringify(parent.stagePolicyOverride)),
      status: 'draft',
      // A peer, not a fork.
      parentId: null,
      rootId: null,
      forkStage: null,
      inheritedFrom: null,
      duplicatedFrom: { taskId: parent.id, name: parent.name, at },
      retrieval,
      createdAt: at,
      updatedAt: at,
      startedAt: null,
      endedAt: null,
      stages,
      validations: [],
      events: [{
        at,
        kind: 'duplicate',
        text: this.t('h.event.duplicatedFrom', { name: parent.name }),
      }],
      preflight: null,
    }
    child.rootId = child.id
    if (this.loopWorkflow(child)) this.loopStateFor(child)

    this.db.tasks.push(child)
    this.event(parent, 'duplicate', this.t('h.event.duplicatedTo', { name: child.name }))
    this.save()
    return { ok: true, taskId: child.id, task: this.fullTask(child) }
  }

  /**
   * Resolve a folder for a copy, creating it when absent.
   *
   * Unlike `ensureFolder`, which refuses a missing path, a duplicate legitimately lands
   * in a directory that does not exist yet — that is what "a copy beside the original"
   * means. The path still has to be absolute and must not be a file.
   */
  ensureCopyFolder(folder) {
    if (typeof folder !== 'string' || folder.trim() === '') throw new Error(this.t('h.err.folderRequired'))
    const target = folder.trim()
    if (!isAbsolute(target)) throw new Error(this.t('h.err.folderNotAbsolute'))
    try {
      if (existsSync(target)) {
        if (!statSync(target).isDirectory()) throw new Error(this.t('h.err.folderMissing', { path: target }))
      } else {
        mkdirSync(target, { recursive: true })
      }
    } catch (error) {
      throw new Error(this.t('h.err.folderMissing', { path: target }))
    }
    return target
  }

  async forkTask(taskId, payload = {}) {
    const parent = this.findTask(taskId)
    const stageIndex = Number(payload.stageIndex)
    const stages = Array.isArray(parent.stages) ? parent.stages : []
    if (!Number.isInteger(stageIndex) || stageIndex < 1 || stageIndex > stages.length) {
      throw new Error(this.t('h.err.forkStageRequired'))
    }
    const inherited = stages.slice(0, stageIndex)
    const notDone = inherited.filter(stage => stage.status !== 'accepted' && stage.status !== 'skipped')
    const at = nowIso()
    const childStages = stages.map((stage, index) => {
      const keep = index < stageIndex
      return {
        id: newId('stage'),
        index: stage.index,
        skillKey: stage.skillKey,
        title: stage.title,
        category: stage.category,
        status: keep ? stage.status : 'pending',
        summary: keep ? String(stage.summary ?? '') : '',
        artifacts: keep ? (stage.artifacts ?? []).map(artifact => ({ ...artifact, id: newId('art') })) : [],
        startedAt: keep ? (stage.startedAt ?? at) : null,
        endedAt: keep ? (stage.endedAt ?? at) : null,
        gate: String(stage.gate ?? ''),
        inherited: keep,
      }
    })
    const child = {
      id: newId('task'),
      name: `${parent.name} · 分叉@${stageIndex}`,
      folder: parent.folder,
      workflowId: parent.workflowId,
      workflowKey: parent.workflowKey,
      workflowName: parent.workflowName,
      workflowSnapshot: JSON.parse(JSON.stringify(parent.workflowSnapshot ?? {})),
      // A branch of a review is the same document shape.
      template: parent.template === undefined || parent.template === null ? null : JSON.parse(JSON.stringify(parent.template)),
      templateId: parent.templateId ?? null,
      templateReason: parent.templateReason ?? null,
      // The brief travels with the fork: the parent already answered every entry question,
      // and the branch runs from a later stage, not from a fresh start.
      entry: JSON.parse(JSON.stringify(parent.entry ?? {})),
      // Same for the frozen retrieval plan, which stage 2 would otherwise have to re-decide.
      retrieval: parent.retrieval === undefined || parent.retrieval === null
        ? null
        : JSON.parse(JSON.stringify(parent.retrieval)),
      status: 'draft',
      parentId: parent.id,
      rootId: parent.rootId ?? parent.id,
      forkStage: stageIndex,
      inheritedFrom: { taskId: parent.id, stageIndex },
      createdAt: at,
      updatedAt: at,
      startedAt: null,
      endedAt: null,
      stages: childStages,
      validations: [],
      events: [{
        at,
        kind: 'fork',
        text: this.t('h.event.forkedFrom', { name: parent.name, index: stageIndex }),
      }],
      preflight: null,
    }
    if (this.loopWorkflow(child)) this.loopStateFor(child)

    // Deterministic fork checks: the inherited stages must actually be finished
    // and carry evidence, otherwise skipping them would lose the work.
    const t = makeT(this.uiLanguage())
    const checks = [
      {
        id: 'fork-stages-done',
        label: t('h.check.forkStagesDone'),
        status: notDone.length === 0 ? 'pass' : 'fail',
        detail: notDone.length === 0
          ? t('h.detail.forkStagesOk', { count: stageIndex })
          : t('h.detail.forkStagesBad', { list: notDone.map(stage => stage.title).join(', ') }),
      },
      {
        id: 'fork-evidence',
        label: t('h.check.forkEvidence'),
        status: inherited.every(stage => String(stage.summary ?? '').trim() !== '' || (stage.artifacts ?? []).length > 0)
          ? 'pass'
          : 'warn',
        detail: inherited
          .map(stage => t('h.detail.forkEvidenceLine', {
            title: stage.title,
            summary: String(stage.summary ?? '').trim() === '' ? t('h.detail.noSummary') : t('h.detail.hasSummary'),
            artifacts: (stage.artifacts ?? []).length,
          }))
          .join('; '),
      },
      {
        id: 'fork-folder',
        label: t('h.check.forkFolder'),
        status: existsSync(child.folder) ? 'pass' : 'fail',
        detail: child.folder,
      },
    ]
    const workflow = this.taskWorkflow(child)
    const skillsByKey = this.skillsByKey()
    const caps = this.capabilities()
    const outputLanguage = OUTPUT_LANGUAGES[this.outputLanguage()] ?? this.outputLanguage()
    const workflowcheck = workflowChecklist({ workflow, skillsByKey, caps, folder: child.folder, t, enabledGroups: this.enabledGroups(), toggles: this.toggles() })
    checks.push(...workflowcheck.checks)
    let judge = { used: false, ok: true, risks: [], notes: [], error: null, model: null }
    {
      const prompt = forkJudgePrompt({ parent, stageIndex, caps, workflow, t, outputLanguage })
      judge = await this.runJudge({ system: prompt.system, user: prompt.user, purpose: 'research-workbench/fork' })
    }
    const warnings = [...workflowcheck.warnings]
    if (!judge.used) warnings.push(t('h.warn.judgeUnavailableFork'))
    const hardFail = checks.some(check => check.status === 'fail')
    const judgeFail = judge.risks.some(risk => risk.level === 'fail')
    const ok = !hardFail && !judgeFail
    child.preflight = {
      at: nowIso(),
      kind: 'fork',
      ok,
      hardFail,
      judgeFail,
      checks,
      warnings: [...new Set(warnings)],
      judge,
      signature: workflowSignature(workflow),
      contracts: workflow.contracts,
      inheritedStages: stageIndex,
      folder: child.folder,
    }
    child.validations.push({ ...child.preflight, judge: { used: judge.used, ok: judge.ok, riskCount: judge.risks.length, error: judge.error } })

    // A fork built on missing evidence is refused outright: there is nothing to
    // inherit, so creating the child would only produce a task that cannot run.
    // A judge objection is different — it is advisory, so the child is created
    // and the user decides whether to carry the risk.
    if (hardFail) {
      this.event(parent, 'fork-blocked', this.t('h.event.forkBlocked', { index: stageIndex }))
      this.save()
      return { ok: true, created: false, taskId: null, task: null, report: child.preflight }
    }

    this.db.tasks.push(child)
    this.event(parent, 'fork', this.t('h.event.forked', { name: child.name }))
    this.save()
    return { ok: true, created: true, taskId: child.id, task: this.fullTask(child), report: child.preflight }
  }

  // ---------------------------------------------------------------- revisions

  /**
   * How many tasks carry a revision snapshot, so the UI can say whether switching a
   * version touches anything already running. Tasks pin their definition at creation,
   * so the answer is always no — this makes that visible instead of implicit.
   */
  revisionUsage(record) {
    const related = this.db.tasks.filter(task => String(task.workflowSnapshot?.revisionOfWorkflowId ?? '') === String(record.id ?? ''))
    return {
      tasksWithRevision: related.filter(task => task.workflowSnapshot?.revisionId !== null
        && task.workflowSnapshot?.revisionId !== undefined).length,
      tasksTotal: related.length,
    }
  }

  /** The revision list for one workflow or skill, with the active one marked. */
  listRevisions({ kind, id }) {
    const record = kind === 'skill' ? this.findSkill(id) : this.findWorkflow(id)
    const activeId = record.activeRevisionId ?? null
    return {
      ok: true,
      kind,
      id: record.id,
      name: record.name,
      activeRevisionId: activeId,
      versionLabel: activeRevisionOf(record)?.label ?? '',
      revisions: revisionsOf(record).map(revision => ({
        id: revision.id,
        label: revision.label,
        note: revision.note,
        at: revision.at,
        sourceTaskId: revision.sourceTaskId ?? null,
        changed: revisionSummary(revision),
        active: String(activeId ?? '') === String(revision.id),
      })),
      usage: this.revisionUsage(record),
    }
  }

  /**
   * Switch which revision a workflow or skill uses, or go back to the base definition.
   *
   * A missing revisionId means the shipped definition. This is the only way the active
   * version changes, and it is an explicit call from the library page.
   */
  setActiveRevision({ kind, id, revisionId }) {
    const record = kind === 'skill' ? this.findSkill(id) : this.findWorkflow(id)
    const target = revisionId === null || revisionId === undefined || revisionId === ''
      ? null
      : String(revisionId)
    if (target !== null) {
      const found = revisionsOf(record).find(revision => String(revision.id) === target)
      if (found === undefined) throw new Error(this.t('h.err.revisionMissing', { id: target }))
    }
    record.activeRevisionId = target
    record.updatedAt = nowIso()
    this.save()
    return {
      ok: true,
      kind,
      id: record.id,
      activeRevisionId: target,
      versionLabel: target === null ? '' : String(activeRevisionOf(record)?.label ?? ''),
    }
  }

  /**
   * Drop a revision. Refused while it is active: removing the definition a task is
   * resolved to would leave the record pointing at nothing, so the user switches away
   * first and then deletes. A version list that can only grow would keep a bad
   * improvement in the library forever.
   */
  deleteRevision({ kind, id, revisionId }) {
    const record = kind === 'skill' ? this.findSkill(id) : this.findWorkflow(id)
    const target = String(revisionId ?? '')
    if (target === '') throw new Error(this.t('h.err.revisionMissing', { id: '' }))
    if (String(record.activeRevisionId ?? '') === target) {
      throw new Error(this.t('h.err.revisionActive'))
    }
    const before = revisionsOf(record)
    const kept = before.filter(revision => String(revision.id) !== target)
    if (kept.length === before.length) throw new Error(this.t('h.err.revisionMissing', { id: target }))
    record.revisions = kept
    record.updatedAt = nowIso()
    this.save()
    return { ok: true, kind, id: record.id, removed: target, remaining: kept.length }
  }
  /**
   * Record an improved definition as a new revision. Never touches the base fields.
   *
   * Only the overridden fields are stored, so a revision reads like a diff and a stale
   * copy of an unchanged field cannot travel with it.
   */
  addRevision({ kind, id, overrides, note, sourceTaskId = null, label = null, activate = false }) {
    const record = kind === 'skill' ? this.findSkill(id) : this.findWorkflow(id)
    const fields = kind === 'skill' ? SKILL_REVISION_FIELDS : WORKFLOW_REVISION_FIELDS
    const accepted = {}
    for (const field of fields) {
      if (overrides?.[field] !== undefined) accepted[field] = overrides[field]
    }
    if (Object.keys(accepted).length === 0) throw new Error(this.t('h.err.revisionEmpty'))
    if (String(note ?? '').trim() === '') throw new Error(this.t('h.err.revisionNoteRequired'))
    const versionLabel = String(label ?? '').trim() || nextVersionLabel(record, { kind })
    const revision = buildRevision({
      id: newId('rev'),
      label: versionLabel,
      note,
      at: nowIso(),
      sourceTaskId,
      overrides: accepted,
      fields,
      derivedFrom: record.activeRevisionId ?? null,
    })
    record.revisions = [...revisionsOf(record), revision]
    if (activate === true) record.activeRevisionId = revision.id
    record.updatedAt = nowIso()
    this.save()
    return {
      ok: true,
      kind,
      id: record.id,
      revision: {
        id: revision.id,
        label: revision.label,
        note: revision.note,
        changed: revisionSummary(revision),
        active: String(record.activeRevisionId ?? '') === String(revision.id),
      },
    }
  }


  // ---------------------------------------------------------------- debugging

  /** Where a debug task keeps its marks. Working record, so it lives in .research/. */
  debugMarksPath(task) {
    return join(task.folder, '.research', 'DEBUG_MARKS.json')
  }

  /**
   * Create a debugging task from a completed one.
   *
   * "Same data and results" means a copy, not a reference: the debug task gets its own
   * folder holding the deliverables and the .research record, so marking it up cannot
   * touch the finished original, and the original's owner is not surprised by edits in
   * their folder. The copy is a peer (no parent link) and gains exactly one extra final
   * stage: the debugging and review stage.
   *
   * Refused unless the source is completed: a debugging pass over half-finished work
   * would produce lessons about defects the remaining stages are about to fix anyway.
   */
  createDebugTask(taskId, payload = {}) {
    const source = this.findTask(taskId)
    if (source.status !== 'completed') {
      throw new Error(this.t('h.err.debugNeedsCompleted', { name: source.name, status: taskStatusLabel(source.status) }))
    }
    const at = nowIso()
    const targetFolder = this.ensureCopyFolder(payload.folder ?? this.debugFolderFor(source.folder))
    const occupant = this.db.tasks.find(task => sameFolderPath(task.folder, targetFolder))
    if (occupant !== undefined) {
      throw new Error(this.t('h.err.duplicateFolderBusy', { folder: targetFolder, name: occupant.name }))
    }

    const copied = copyDebugMaterial(source.folder, targetFolder)
    if (copied.files === 0) {
      throw new Error(this.t('h.err.debugNoDeliverable', { name: source.name }))
    }

    const snapshot = JSON.parse(JSON.stringify(source.workflowSnapshot ?? {}))
    const skillKeys = Array.isArray(snapshot.skillKeys) ? [...snapshot.skillKeys] : []
    const debugSkillKey = 'rh-debug-review'
    const baseStages = Array.isArray(source.stages) ? source.stages : []
    const stages = baseStages.map(stage => ({
      id: newId('stage'),
      index: stage.index,
      skillKey: stage.skillKey,
      title: stage.title,
      category: stage.category,
      // The source finished these; the copy carries the same results.
      status: stage.status === 'skipped' ? 'skipped' : 'accepted',
      summary: String(stage.summary ?? ''),
      artifacts: (stage.artifacts ?? []).map(artifact => ({ ...artifact, id: newId('art') })),
      startedAt: stage.startedAt ?? at,
      endedAt: stage.endedAt ?? at,
      gate: String(stage.gate ?? ''),
      verdict: stage.verdict === undefined || stage.verdict === null ? undefined : { ...stage.verdict },
    }))
    skillKeys.push(debugSkillKey)
    const debugIndex = stages.length + 1
    const skill = this.skillsByKey().get(debugSkillKey)
    stages.push({
      id: newId('stage'),
      index: debugIndex,
      skillKey: debugSkillKey,
      title: skill?.name ?? 'Debug and review',
      category: skill?.category ?? 'meta',
      status: 'pending',
      summary: '',
      artifacts: [],
      startedAt: null,
      endedAt: null,
      gate: '',
      // The task page swaps its two columns for this stage: the render pane on the
      // right, the review column on the left.
      interactive: true,
    })
    snapshot.skillKeys = skillKeys
    snapshot.debugStage = { index: debugIndex, ofTaskId: source.id, ofTaskName: source.name }

    const task = {
      id: newId('task'),
      name: asString(payload.name, 120).trim() || this.t('h.debug.defaultName', { name: source.name }),
      folder: targetFolder,
      workflowId: source.workflowId,
      workflowKey: source.workflowKey,
      workflowName: source.workflowName,
      workflowSource: source.workflowSource,
      workflowPath: source.workflowPath,
      workflowSnapshot: snapshot,
      entry: JSON.parse(JSON.stringify(source.entry ?? {})),
      status: 'draft',
      // A peer again: no parent, own root.
      parentId: null,
      rootId: null,
      forkStage: null,
      inheritedFrom: null,
      duplicatedFrom: null,
      debugOf: {
        taskId: source.id,
        name: source.name,
        at,
        deliverables: copied.paths,
        copiedFiles: copied.files,
      },
      retrieval: null,
      createdAt: at,
      updatedAt: at,
      startedAt: null,
      endedAt: null,
      stages,
      validations: [],
      events: [{
        at,
        kind: 'debug',
        text: this.t('h.event.debugCreated', {
          name: source.name,
          files: copied.files,
          index: debugIndex,
        }),
      }],
      preflight: null,
    }
    task.rootId = task.id

    this.db.tasks.push(task)
    // Seed the mark file so the pane has a definite answer before the first mark.
    try {
      writeFileSync(this.debugMarksPath(task), JSON.stringify({
        taskId: task.id,
        sourceTaskId: source.id,
        deliverable: copied.paths[0] ?? '',
        marks: [],
        updatedAt: at,
      }, null, 2), 'utf8')
    } catch { /* a read-only folder must not block task creation */ }
    this.event(source, 'debug-of', this.t('h.event.debugOf', { name: task.name }))
    this.save()
    return { ok: true, taskId: task.id, task: this.fullTask(task), copied }
  }

  /** Sibling folder name for a debug task: next to the original, never inside it. */
  debugFolderFor(folder) {
    const base = String(folder ?? '').trim().replace(/[\\/]+$/, '')
    if (base === '') return ''
    return base + ' - debug'
  }

  /** Read the mark record, tolerating a missing or corrupt file. */
  readDebugMarks(task) {
    const file = this.debugMarksPath(task)
    if (!existsSync(file)) return { taskId: task.id, deliverable: '', marks: [], updatedAt: null }
    try {
      const doc = JSON.parse(readFileSync(file, 'utf8'))
      return {
        taskId: task.id,
        deliverable: String(doc.deliverable ?? ''),
        marks: Array.isArray(doc.marks) ? doc.marks : [],
        updatedAt: doc.updatedAt ?? null,
        improvement: doc.improvement ?? null,
      }
    } catch {
      return { taskId: task.id, deliverable: '', marks: [], updatedAt: null, corrupt: true }
    }
  }

  writeDebugMarks(task, doc) {
    const file = this.debugMarksPath(task)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ ...doc, taskId: task.id, updatedAt: nowIso() }, null, 2), 'utf8')
  }

  /**
   * Render the deliverable and return it with the marks already on it.
   *
   * The file may be omitted: the pane then uses the deliverable recorded in the mark
   * file, else the first docx in the task folder. Block ids come from docx-render, so the
   * ids the UI marks against are the ids a later render produces again.
   */
  debugRender({ taskId, file = null }) {
    const task = this.requireDebugTask(taskId)
    const files = listDeliverables(task.folder)
    const record = this.readDebugMarks(task)
    const chosen = String(file ?? '').trim() || record.deliverable || (files.find(item => item.ext === 'docx')?.path ?? '')
    if (chosen === '') {
      return {
        ok: true,
        taskId: task.id,
        files,
        file: null,
        marks: record.marks,
        stats: markStats(record.marks),
        blocks: [],
        warning: this.t('h.debug.noDeliverable'),
      }
    }
    const rendered = renderDocument(chosen)
    if (record.deliverable !== chosen) {
      this.writeDebugMarks(task, { ...record, deliverable: chosen })
    }
    return {
      ok: true,
      taskId: task.id,
      files,
      file: chosen,
      kind: rendered.kind,
      marks: record.marks,
      stats: markStats(record.marks),
      blocks: rendered.blocks,
      // Spreadsheets carry their cells in sheets rather than blocks.
      sheets: rendered.sheets ?? [],
      text: rendered.text,
      warning: rendered.warning,
      truncated: rendered.blocksTruncated === true,
    }
  }

  /** Add a mark. The quote must exist in the block, so a mark cannot invent its target. */
  debugMarkAdd({ taskId, mark, file = null }) {
    const task = this.requireDebugTask(taskId)
    const record = this.readDebugMarks(task)
    // Validate against the file the mark was made in, so switching the previewed document
    // cannot make an old id accidentally valid in a new one.
    const target = String(file ?? '').trim() || record.deliverable
    const rendered = renderDocument(target)
    if (rendered.ok !== true) throw new Error(this.t('h.err.debugRender', { reason: String(rendered.warning ?? '') }))
    // A mark may point at a paragraph block or at a spreadsheet cell; both are real
    // positions in the rendered file, so both are acceptable.
    const positions = new Map([...blockIndex(rendered.blocks), ...sheetIndex(rendered.sheets)])
    let normalized
    try {
      normalized = normalizeMark({ ...mark, file: target }, { blocks: positions, now: nowIso() })
    } catch (error) {
      // `normalizeMark` reports by symbolic name so it can stay free of translations.
      // Map each one explicitly: building a key by concatenation hides it from the
      // dictionary checker, which then cannot tell a real key from a typo.
      throw new Error(this.t(anchorErrorKey(String(error?.message ?? ''))))
    }
    const marks = [...record.marks, normalized]
    this.writeDebugMarks(task, { ...record, marks })
    return { ok: true, mark: normalized, stats: markStats(marks) }
  }

  debugMarkUpdate({ taskId, markId, patch = {} }) {
    const task = this.requireDebugTask(taskId)
    const record = this.readDebugMarks(task)
    const index = record.marks.findIndex(item => String(item.id) === String(markId))
    if (index === -1) throw new Error(this.t('h.err.markMissing', { id: String(markId) }))
    const current = record.marks[index]
    const next = {
      ...current,
      note: patch.note === undefined ? current.note : String(patch.note).slice(0, 2000),
      kind: MARK_KINDS.includes(patch.kind) ? patch.kind : current.kind,
      status: patch.status === 'resolved' ? 'resolved' : (patch.status === 'open' ? 'open' : current.status),
      updatedAt: nowIso(),
    }
    const marks = [...record.marks]
    marks[index] = next
    this.writeDebugMarks(task, { ...record, marks })
    return { ok: true, mark: next, stats: markStats(marks) }
  }

  /**
   * Add positions to an existing mark.
   *
   * This is what keeps "the same error in nine paragraphs" as one lesson: the user marks
   * the first occurrence, then keeps feeding the same mark. Each incoming anchor is
   * validated against the document, and a duplicate position is ignored rather than stored
   * twice.
   */
  debugMarkExtend({ taskId, markId, anchors, file = null }) {
    const task = this.requireDebugTask(taskId)
    const record = this.readDebugMarks(task)
    const index = record.marks.findIndex(item => String(item.id) === String(markId))
    if (index === -1) throw new Error(this.t('h.err.markMissing', { id: String(markId) }))
    const target = String(file ?? '').trim() || record.deliverable
    const rendered = renderDocument(target)
    if (rendered.ok !== true) throw new Error(this.t('h.err.debugRender', { reason: String(rendered.warning ?? '') }))
    const positions = new Map([...blockIndex(rendered.blocks), ...sheetIndex(rendered.sheets)])

    let incoming
    try {
      incoming = normalizeAnchors({ anchors }, positions)
    } catch (error) {
      throw new Error(this.t(anchorErrorKey(String(error?.message ?? ''))))
    }
    const current = record.marks[index]
    const existing = anchorsOf(current)
    const seen = new Set(existing.map(anchor => `${anchor.blockId}|${anchor.quote}`))
    const added = incoming.filter(anchor => !seen.has(`${anchor.blockId}|${anchor.quote}`))
    if (added.length === 0) {
      // Nothing new: report it instead of silently rewriting the record.
      throw new Error(this.t('h.err.markNoNewAnchor'))
    }
    const all = [...existing, ...added]
    if (all.length > MAX_ANCHORS) throw new Error(this.t('h.err.markAnchorsTooMany'))
    const first = all[0]
    const next = {
      ...current,
      file: String(current.file ?? '') === '' ? target : current.file,
      anchors: all,
      anchorCount: all.length,
      blockId: first.blockId,
      blockType: first.blockType,
      quote: first.quote,
      updatedAt: nowIso(),
    }
    const marks = [...record.marks]
    marks[index] = next
    this.writeDebugMarks(task, { ...record, marks })
    return { ok: true, mark: next, added: added.length, stats: markStats(marks) }
  }

  debugMarkDelete({ taskId, markId }) {
    const task = this.requireDebugTask(taskId)
    const record = this.readDebugMarks(task)
    const marks = record.marks.filter(item => String(item.id) !== String(markId))
    if (marks.length === record.marks.length) throw new Error(this.t('h.err.markMissing', { id: String(markId) }))
    this.writeDebugMarks(task, { ...record, marks })
    return { ok: true, stats: markStats(marks) }
  }

  /** Compiled lessons for the review column and for the self-improvement entry. */
  debugLessons({ taskId }) {
    const task = this.requireDebugTask(taskId)
    const record = this.readDebugMarks(task)
    const sourceId = task.debugOf?.taskId
    const source = sourceId === undefined ? undefined : this.db.tasks.find(item => item.id === sourceId)
    const compiled = compileLessons({
      marks: record.marks,
      target: {
        taskId: sourceId ?? null,
        taskName: task.debugOf?.name ?? '',
        workflowId: task.workflowId,
        workflowKey: task.workflowKey,
        workflowName: task.workflowName,
        workflowVersion: String(source?.workflowSnapshot?.revisionLabel ?? ''),
        skillKeys: (task.workflowSnapshot?.skillKeys ?? []).filter(key => key !== 'rh-debug-review'),
        deliverable: record.deliverable,
      },
    })
    compiled.entry = lessonsToEntry(compiled, { language: this.outputLanguage() })
    compiled.improvement = record.improvement ?? null
    return { ok: true, ...compiled }
  }

  /**
   * Turn the marks into a self-improvement run.
   *
   * Two phases on purpose. Without confirm this only returns what would be handed over, so
   * the user reads their own complaints turned into lessons before any model call
   * happens. With confirm true it creates the WM task and returns its id; the WM workflow
   * then writes improved versions back through addRevision, which never touches the
   * original definition.
   */
  async debugImprove({ taskId, confirm = false }) {
    const task = this.requireDebugTask(taskId)
    const lessons = this.debugLessons({ taskId })
    if (lessons.stats.total === 0) throw new Error(this.t('h.err.debugNoMarks'))
    if (confirm !== true) {
      return { ok: true, phase: 'preview', entry: lessons.entry, lessons }
    }
    const workflow = this.db.workflows.find(item => item.key === 'wm')
    if (workflow === undefined) throw new Error(this.t('h.err.workflowMissing', { key: 'wm' }))
    const view = this.workflowView(workflow, this.skillsByKey())
    const folder = this.ensureCopyFolder(task.folder + ' - improve')
    const created = this.createTask({
      name: this.t('h.debug.improveName', { name: task.debugOf?.name ?? task.name }),
      folder,
      workflowId: workflow.id,
      entry: {
        lessons: lessons.entry,
        targets: [task.workflowKey, ...(task.workflowSnapshot?.skillKeys ?? [])]
          .filter(key => key !== 'rh-debug-review')
          .join(','),
      },
      retrieval: { mode: 'fresh' },
    })
    const record = this.readDebugMarks(task)
    this.writeDebugMarks(task, {
      ...record,
      improvement: {
        at: nowIso(),
        taskId: created.taskId,
        workflowKey: 'wm',
        workflowName: view.name,
        lessonCount: lessons.stats.total,
        lessonAreas: lessons.lessons.map(item => item.area),
      },
    })
    this.event(task, 'debug-improve', this.t('h.event.debugImproveStarted', { count: lessons.stats.total }))
    this.save()
    return { ok: true, phase: 'started', taskId: created.taskId, lessons }
  }

  /** A debug task, or a clear refusal. */
  requireDebugTask(taskId) {
    const task = this.findTask(taskId)
    const debugIndex = task.workflowSnapshot?.debugStage?.index
    if (debugIndex === undefined || debugIndex === null) {
      throw new Error(this.t('h.err.notADebugTask', { name: task.name }))
    }
    return task
  }

  // -------------------------------------------------------------------- skills

  createSkill(payload = {}) {
    const name = asString(payload.name, 120).trim()
    if (name === '') throw new Error(this.t('h.err.skillNameRequired'))
    const content = asString(payload.content, 40_000)
    if (content.trim() === '') throw new Error(this.t('h.err.skillContentRequired'))
    let key = asString(payload.key, 80).trim()
    if (key === '') key = `rh-${slugify(name, 'custom')}`
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key)) throw new Error(this.t('h.err.skillKeyShape'))
    if (this.db.skills.some(skill => skill.key === key)) throw new Error(this.t('h.err.skillKeyTaken', { key }))
    const at = nowIso()
    const skill = {
      id: newId('skill'),
      key,
      name,
      description: asString(payload.description, 1000),
      whenToUse: asString(payload.whenToUse, 1000),
      category: CATEGORY_KEYS.includes(payload.category) ? payload.category : 'core',
      requires: asStringArray(payload.requires).length === 0 ? ['none'] : asStringArray(payload.requires),
      recommended: payload.recommended === true,
      builtin: false,
      content,
      createdAt: at,
      updatedAt: at,
      versions: [{ version: 1, content, at, note: this.t('h.event.noteNew') }],
    }
    this.db.skills.push(skill)
    this.save()
    this.onRegistrationChanged()
    return { ok: true, skillId: skill.id }
  }

  updateSkill(payload = {}) {
    const skill = this.findSkill(asString(payload.skillId))
    if (skill.builtin === true) throw new Error(this.t('h.err.skillBuiltinEdit'))
    const content = payload.content === undefined ? skill.content : asString(payload.content, 40_000)
    skill.name = payload.name === undefined ? skill.name : asString(payload.name, 120).trim()
    skill.description = payload.description === undefined ? skill.description : asString(payload.description, 1000)
    skill.whenToUse = payload.whenToUse === undefined ? skill.whenToUse : asString(payload.whenToUse, 1000)
    if (payload.category !== undefined && CATEGORY_KEYS.includes(payload.category)) skill.category = payload.category
    if (payload.requires !== undefined) {
      const requires = asStringArray(payload.requires)
      skill.requires = requires.length === 0 ? ['none'] : requires
    }
    const changed = content !== skill.content
    skill.content = content
    skill.updatedAt = nowIso()
    if (changed) {
      const last = skill.versions[skill.versions.length - 1]
      skill.versions.push({
        version: (last?.version ?? 0) + 1,
        content,
        at: skill.updatedAt,
        note: asString(payload.note, 200) || this.t('h.event.noteEdit'),
      })
    }
    this.save()
    this.onRegistrationChanged()
    return { ok: true, skillId: skill.id, changed }
  }

  deleteSkill(skillId) {
    const skill = this.findSkill(skillId)
    if (skill.builtin === true) throw new Error(this.t('h.err.skillBuiltinDelete'))
    const usedBy = this.db.workflows.filter(workflow => (workflow.skillKeys ?? []).includes(skill.key))
    if (usedBy.length > 0) throw new Error(this.t('h.err.skillInUse', { list: usedBy.map(item => item.name).join(', ') }))
    const running = this.db.tasks.filter(task => task.status === 'running' && (task.workflowSnapshot?.skillKeys ?? []).includes(skill.key))
    if (running.length > 0) throw new Error(this.t('h.err.skillRunning', { list: running.map(item => item.name).join(', ') }))
    this.db.skills = this.db.skills.filter(item => item.id !== skill.id)
    this.save()
    this.onRegistrationChanged()
    return { ok: true }
  }

  copySkill(skillId) {
    const source = this.findSkill(skillId)
    const at = nowIso()
    let key = `${source.key}-copy`
    let counter = 2
    while (this.db.skills.some(skill => skill.key === key)) {
      key = `${source.key}-copy${counter}`
      counter += 1
    }
    const copy = {
      ...JSON.parse(JSON.stringify(source)),
      id: newId('skill'),
      key,
      name: `${source.name}（副本）`,
      builtin: false,
      recommended: false,
      createdAt: at,
      updatedAt: at,
      versions: [{ version: 1, content: source.content, at, note: `复制自 ${source.key}` }],
    }
    this.db.skills.push(copy)
    this.save()
    this.onRegistrationChanged()
    return { ok: true, skillId: copy.id, key }
  }

  restoreSkillVersion(skillId, version) {
    const skill = this.findSkill(skillId)
    if (skill.builtin === true) throw new Error(this.t('h.err.skillBuiltinEdit'))
    const target = skill.versions.find(item => Number(item.version) === Number(version))
    if (target === undefined) throw new Error(this.t('h.err.versionMissing'))
    skill.content = target.content
    skill.updatedAt = nowIso()
    const last = skill.versions[skill.versions.length - 1]
    skill.versions.push({
      version: (last?.version ?? 0) + 1,
      content: target.content,
      at: skill.updatedAt,
      note: `恢复自 v${target.version}`,
    })
    this.save()
    this.onRegistrationChanged()
    return { ok: true, version: (last?.version ?? 0) + 1 }
  }

  // ----------------------------------------------------------------- workflows

  createWorkflow(payload = {}) {
    const name = asString(payload.name, 120).trim()
    if (name === '') throw new Error(this.t('h.err.workflowNameRequired'))
    const skillKeys = asStringArray(payload.skillKeys)
    if (skillKeys.length === 0) throw new Error(this.t('h.err.workflowNeedsSkill'))
    const skillsByKey = this.skillsByKey()
    const missing = skillKeys.filter(key => !skillsByKey.has(key))
    if (missing.length > 0) throw new Error(this.t('h.err.missingSkills', { list: missing.join(', ') }))
    let key = asString(payload.key, 80).trim()
    const taken = new Set(this.db.workflows.map(workflow => workflow.key))
    if (key === '') {
      key = uniqueKey(slugify(name, ''), taken)
    } else if (taken.has(key)) {
      throw new Error(this.t('h.err.workflowKeyTaken', { key }))
    }
    const at = nowIso()
    const contracts = {
      review: asString(payload.contracts?.review, CONTRACT_CHAR_LIMIT),
      acceptance: asString(payload.contracts?.acceptance, CONTRACT_CHAR_LIMIT),
      exit: asString(payload.contracts?.exit, CONTRACT_CHAR_LIMIT),
    }
    const workflow = {
      id: newId('wf'),
      key,
      name,
      description: asString(payload.description, 1000),
      builtin: false,
      skillKeys,
      contracts,
      requires: asStringArray(payload.requires),
      createdAt: at,
      updatedAt: at,
      versions: [{ version: 1, at, note: this.t('h.event.noteNew'), snapshot: { name, description: payload.description ?? '', skillKeys, contracts } }],
    }
    this.db.workflows.push(workflow)
    this.save()
    this.onRegistrationChanged()
    return { ok: true, workflowId: workflow.id, name: workflow.name }
  }

  updateWorkflow(payload = {}) {
    const workflow = this.findWorkflow(asString(payload.workflowId))
    const skillKeys = payload.skillKeys === undefined ? workflow.skillKeys : asStringArray(payload.skillKeys)
    if (skillKeys.length === 0) throw new Error(this.t('h.err.workflowNeedsSkill'))
    const skillsByKey = this.skillsByKey()
    const missing = skillKeys.filter(key => !skillsByKey.has(key))
    if (missing.length > 0) throw new Error(this.t('h.err.missingSkills', { list: missing.join(', ') }))
    const contracts = payload.contracts === undefined
      ? workflow.contracts
      : {
        review: asString(payload.contracts?.review, CONTRACT_CHAR_LIMIT),
        acceptance: asString(payload.contracts?.acceptance, CONTRACT_CHAR_LIMIT),
        exit: asString(payload.contracts?.exit, CONTRACT_CHAR_LIMIT),
      }
    // A built-in row is immutable: saving edits forks it into a user workflow.
    if (workflow.builtin === true) {
      const created = this.createWorkflow({
        name: asString(payload.name, 120).trim() || `${workflow.name}（自定义）`,
        description: payload.description === undefined ? workflow.description : payload.description,
        skillKeys,
        contracts,
        requires: payload.requires === undefined ? workflow.requires : asStringArray(payload.requires),
      })
      return { ok: true, created: true, workflowId: created.workflowId, name: created.name }
    }
    workflow.name = payload.name === undefined ? workflow.name : (asString(payload.name, 120).trim() || workflow.name)
    workflow.description = payload.description === undefined ? workflow.description : asString(payload.description, 1000)
    workflow.skillKeys = skillKeys
    workflow.contracts = contracts
    if (payload.requires !== undefined) workflow.requires = asStringArray(payload.requires)
    workflow.updatedAt = nowIso()
    const last = workflow.versions[workflow.versions.length - 1]
    workflow.versions.push({
      version: (last?.version ?? 0) + 1,
      at: workflow.updatedAt,
      note: asString(payload.note, 200) || this.t('h.event.noteEdit'),
      snapshot: {
        name: workflow.name,
        description: workflow.description,
        skillKeys: workflow.skillKeys,
        contracts: workflow.contracts,
      },
    })
    this.save()
    return { ok: true, created: false, workflowId: workflow.id, version: (last?.version ?? 0) + 1 }
  }

  deleteWorkflow(workflowId) {
    const workflow = this.findWorkflow(workflowId)
    if (workflow.builtin === true) throw new Error(this.t('h.err.workflowBuiltinDelete'))
    const usedBy = this.db.tasks.filter(task => task.workflowId === workflow.id && task.status === 'running')
    if (usedBy.length > 0) throw new Error(this.t('h.err.workflowRunning', { list: usedBy.map(item => item.name).join(', ') }))
    this.db.workflows = this.db.workflows.filter(item => item.id !== workflow.id)
    this.save()
    this.onRegistrationChanged()
    return { ok: true }
  }

  copyWorkflow(workflowId) {
    const source = this.findWorkflow(workflowId)
    const created = this.createWorkflow({
      name: `${source.name}（副本）`,
      description: source.description,
      skillKeys: source.skillKeys,
      contracts: source.contracts,
      requires: source.requires,
    })
    return { ...created, name: `${source.name}（副本）` }
  }

  restoreWorkflowVersion(workflowId, version) {
    const workflow = this.findWorkflow(workflowId)
    if (workflow.builtin === true) throw new Error(this.t('h.err.workflowBuiltinEdit'))
    const target = workflow.versions.find(item => Number(item.version) === Number(version))
    if (target === undefined || target.snapshot === undefined) throw new Error(this.t('h.err.versionMissing'))
    workflow.name = target.snapshot.name
    workflow.description = target.snapshot.description
    workflow.skillKeys = target.snapshot.skillKeys
    workflow.contracts = target.snapshot.contracts
    workflow.updatedAt = nowIso()
    const last = workflow.versions[workflow.versions.length - 1]
    workflow.versions.push({
      version: (last?.version ?? 0) + 1,
      at: workflow.updatedAt,
      note: `恢复自 v${target.version}`,
      snapshot: { ...target.snapshot },
    })
    this.save()
    this.onRegistrationChanged()
    return { ok: true, version: (last?.version ?? 0) + 1 }
  }

  // -------------------------------------------------------------------- detail

  skillDetail(skillId) {
    const skill = this.findSkill(skillId)
    return {
      ok: true,
      skill: {
        ...this.skillView(skill),
        versions: (skill.versions ?? []).map(item => ({
          version: item.version,
          at: item.at,
          note: item.note,
          chars: String(item.content ?? '').length,
        })),
        content: skill.content,
      },
    }
  }

  workflowDetail(workflowId) {
    const workflow = this.findWorkflow(workflowId)
    const skillsByKey = this.skillsByKey()
    return {
      ok: true,
      workflow: {
        ...this.workflowView(workflow, skillsByKey),
        versions: (workflow.versions ?? []).map(item => ({ version: item.version, at: item.at, note: item.note })),
      },
    }
  }

  // ---------------------------------------------------------------------- tool

  toolOverview() {
    const snapshot = this.snapshot()
    return snapshot
  }
}
