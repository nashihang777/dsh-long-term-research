/**
 * Local JSON database for the research workbench.
 *
 * Everything this plugin owns lives under one data directory in the DSH
 * profile, so no research task, skill or workflow ever leaves the machine
 * unless the user explicitly drives the model:
 *
 *   db.json   tasks (with fork relations and stage history), skills (with
 *             version history), workflows (with version history), settings
 *
 * Writes are atomic (temporary file + rename) so a crash never truncates the
 * database. Built-in skills and workflows are seeded from the package: they are
 * plugin-owned and regenerated on upgrade, while user copies keep their own ids.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

export const DB_VERSION = 1

export function newId(prefix) {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`
}

export function nowIso() {
  return new Date().toISOString()
}

function emptyDb() {
  const at = nowIso()
  return {
    version: DB_VERSION,
    createdAt: at,
    updatedAt: at,
    settings: {
      modelRoute: { provider: '', model: '' },
      // Interface language for the page, its reports and host messages; the
      // output language is what workflows write their tables and reports in.
      uiLanguage: 'zh',
      outputLanguage: 'zh',
      // Default retry budget per stage. A task can override it at creation; this is the
      // value new tasks inherit and existing tasks fall back to when they never set one.
      stageMaxAttempts: 3,
      // Skills are registered in groups; only these groups are offered unless
      // the user turns more on (design doc §5.7: core only by default).
      enabledGroups: ['core'],
      // Capability toggles (§11.3). Missing keys are filled from the probe.
      toggles: {},
      judgeNotes: '',
    },
    skills: [],
    workflows: [],
    tasks: [],
    // Structure templates the user added (written here, or parsed from an uploaded review).
    // Built-ins live in the seed; this array holds only what the user owns.
    templates: [],
  }
}

function asArray(value) {
  return Array.isArray(value) ? value : []
}

function normalize(raw) {
  const db = emptyDb()
  if (raw === null || typeof raw !== 'object') return db
  db.version = Number.isFinite(raw.version) ? raw.version : DB_VERSION
  db.createdAt = typeof raw.createdAt === 'string' ? raw.createdAt : db.createdAt
  db.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : db.updatedAt
  db.skills = asArray(raw.skills)
  db.workflows = asArray(raw.workflows)
  db.tasks = asArray(raw.tasks)
  if (raw.settings !== null && typeof raw.settings === 'object') {
    db.settings = { ...db.settings, ...raw.settings }
    if (db.settings.modelRoute === null || typeof db.settings.modelRoute !== 'object') {
      db.settings.modelRoute = { provider: '', model: '' }
    }
    db.settings.modelRoute.provider = String(db.settings.modelRoute.provider ?? '')
    db.settings.modelRoute.model = String(db.settings.modelRoute.model ?? '')
    if (typeof db.settings.uiLanguage !== 'string' || db.settings.uiLanguage === '') db.settings.uiLanguage = 'zh'
    if (typeof db.settings.outputLanguage !== 'string' || db.settings.outputLanguage === '') db.settings.outputLanguage = 'zh'
    if (db.settings.toggles === null || typeof db.settings.toggles !== 'object' || Array.isArray(db.settings.toggles)) {
      db.settings.toggles = {}
    }
    if (!Array.isArray(db.settings.enabledGroups) || db.settings.enabledGroups.length === 0) {
      db.settings.enabledGroups = ['core']
    } else {
      db.settings.enabledGroups = db.settings.enabledGroups.map(item => String(item ?? '')).filter(item => item !== '')
    }
  }
  for (const task of db.tasks) {
    task.stages = asArray(task.stages)
    task.events = asArray(task.events)
    task.validations = asArray(task.validations)
  }
  for (const skill of db.skills) skill.versions = asArray(skill.versions)
  for (const workflow of db.workflows) workflow.versions = asArray(workflow.versions)
  return db
}

function seedSkill(seed) {
  const at = nowIso()
  return {
    id: newId('skill'),
    key: seed.key,
    name: seed.name,
    description: seed.description,
    whenToUse: seed.whenToUse,
    category: seed.category,
    requires: asArray(seed.requires),
    recommended: seed.recommended === true,
    rLevel: String(seed.rLevel ?? ''),
    // Auxiliary skills are published but excluded from the 81-skill ledger.
    auxiliary: seed.auxiliary === true,
    // Revisions created by the debugging pass. The base fields above stay untouched, so
    // an improvement lives beside the original instead of replacing it.
    revisions: [],
    activeRevisionId: null,
    builtin: true,
    content: seed.content,
    createdAt: at,
    updatedAt: at,
    versions: [{ version: 1, content: seed.content, at, note: '内置种子' }],
  }
}

function seedWorkflow(seed) {
  const at = nowIso()
  return {
    id: newId('wf'),
    key: seed.key,
    name: seed.name,
    description: seed.description,
    builtin: true,
    skillKeys: asArray(seed.skillKeys),
    contracts: {
      review: String(seed.contracts?.review ?? ''),
      acceptance: String(seed.contracts?.acceptance ?? ''),
      exit: String(seed.contracts?.exit ?? ''),
    },
    requires: asArray(seed.requires),
    // What the user must supply before the first stage can run, plus a hint about
    // what this workflow usually continues from.
    entryInputs: asArray(seed.entryInputs).map(input => ({
      key: String(input?.key ?? ''),
      label: String(input?.label ?? ''),
      hint: String(input?.hint ?? ''),
      required: input?.required === true,
      placeholder: String(input?.placeholder ?? ''),
    })).filter(input => input.key !== ''),
    continuesFrom: String(seed.continuesFrom ?? ''),
    stagePolicy: {
      maxRounds: Number(seed.stagePolicy?.maxRounds) > 0 ? Number(seed.stagePolicy.maxRounds) : 2,
      maxAttempts: Number(seed.stagePolicy?.maxAttempts) > 0 ? Number(seed.stagePolicy.maxAttempts) : 3,
      backEdges: asArray(seed.stagePolicy?.backEdges),
      signers: asArray(seed.stagePolicy?.signers),
      // 'counts' lets a skipped stage count as done; 'escalates' forbids the skip action.
      skipPolicy: seed.stagePolicy?.skipPolicy === 'escalates' ? 'escalates' : 'counts',
    },
    // Same revision model as skills: base definition above, improvements beside it.
    revisions: [],
    activeRevisionId: null,
    createdAt: at,
    updatedAt: at,
    versions: [{
      version: 1,
      at,
      note: '内置种子',
      snapshot: {
        name: seed.name,
        description: seed.description,
        skillKeys: asArray(seed.skillKeys),
        contracts: seed.contracts,
      },
    }],
  }
}

/** Keep built-in rows in sync with the package, never touching user rows. */
function applySeeds(db, seed) {
  // Auxiliary skills are seeded the same way but stay out of the 81-skill ledger.
  const skills = [...asArray(seed?.BUILTIN_SKILLS), ...asArray(seed?.AUXILIARY_SKILLS)]
  const workflows = asArray(seed?.BUILTIN_WORKFLOWS)
  const byKey = new Map(db.skills.map(skill => [skill.key, skill]))
  for (const entry of skills) {
    const existing = byKey.get(entry.key)
    if (existing === undefined) {
      db.skills.push(seedSkill(entry))
      continue
    }
    if (existing.builtin !== true) continue
    existing.name = entry.name
    existing.description = entry.description
    existing.whenToUse = entry.whenToUse
    existing.category = entry.category
    existing.requires = asArray(entry.requires)
    existing.recommended = entry.recommended === true
    existing.rLevel = String(entry.rLevel ?? '')
    existing.auxiliary = entry.auxiliary === true
    existing.content = entry.content
    const current = existing.versions[existing.versions.length - 1]
    if (current === undefined || current.content !== entry.content) {
      existing.versions.push({
        version: (current?.version ?? 0) + 1,
        content: entry.content,
        at: nowIso(),
        note: '插件升级同步',
      })
    }
    existing.updatedAt = nowIso()
  }
  const workflowByKey = new Map(db.workflows.map(workflow => [workflow.key, workflow]))
  for (const entry of workflows) {
    const existing = workflowByKey.get(entry.key)
    if (existing === undefined) {
      db.workflows.push(seedWorkflow(entry))
      continue
    }
    if (existing.builtin !== true) continue
    existing.name = entry.name
    existing.description = entry.description
    existing.skillKeys = asArray(entry.skillKeys)
    existing.contracts = {
      review: String(entry.contracts?.review ?? ''),
      acceptance: String(entry.contracts?.acceptance ?? ''),
      exit: String(entry.contracts?.exit ?? ''),
    }
    existing.requires = asArray(entry.requires)
    // Keep entry inputs in step with the seed, so an upgraded plugin asks the
    // right questions without the user having to recreate the workflow.
    existing.entryInputs = asArray(entry.entryInputs).map(input => ({
      key: String(input?.key ?? ''),
      label: String(input?.label ?? ''),
      hint: String(input?.hint ?? ''),
      required: input?.required === true,
      placeholder: String(input?.placeholder ?? ''),
    })).filter(input => input.key !== '')
    existing.continuesFrom = String(entry.continuesFrom ?? '')
    existing.stagePolicy = {
      maxRounds: Number(entry.stagePolicy?.maxRounds) > 0 ? Number(entry.stagePolicy.maxRounds) : 2,
      maxAttempts: Number(entry.stagePolicy?.maxAttempts) > 0 ? Number(entry.stagePolicy.maxAttempts) : 3,
      backEdges: asArray(entry.stagePolicy?.backEdges),
      signers: asArray(entry.stagePolicy?.signers),
      skipPolicy: entry.stagePolicy?.skipPolicy === 'escalates' ? 'escalates' : 'counts',
    }
    existing.updatedAt = nowIso()
  }
}

export function openStore(dataDir, seed) {
  mkdirSync(dataDir, { recursive: true })
  const file = join(dataDir, 'db.json')
  let db = emptyDb()
  if (existsSync(file)) {
    try {
      db = normalize(JSON.parse(readFileSync(file, 'utf8')))
    } catch {
      // A corrupt database must not take the plugin down: keep the broken file
      // beside the fresh one so nothing is silently destroyed.
      try { renameSync(file, `${file}.corrupt-${Date.now()}`) } catch { /* ignore */ }
      db = emptyDb()
    }
  }
  // A row written before revisions existed must read as "no revisions, use the base"
  // rather than as undefined, so every resolver can stay simple.
  for (const row of [...db.skills, ...db.workflows]) {
    if (!Array.isArray(row.revisions)) row.revisions = []
    if (row.activeRevisionId === undefined) row.activeRevisionId = null
  }
  applySeeds(db, seed)
  const store = {
    get db() { return db },
    file,
    save() {
      db.updatedAt = nowIso()
      const text = JSON.stringify(db)
      const temp = `${file}.tmp`
      writeFileSync(temp, text, 'utf8')
      renameSync(temp, file)
    },
  }
  store.save()
  return store
}
