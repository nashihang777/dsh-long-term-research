/**
 * Pre-flight validation for a research workflow.
 *
 * Two layers, deliberately separated:
 *
 * 1. Deterministic checks run in the Host and never depend on a model: every
 *    step resolves to a skill, the skill body carries acceptance assertions,
 *    the capability a skill declares is actually present on this machine, and
 *    the workflow's three contracts (review / acceptance / exit) are non-empty
 *    and specific enough to be judged.
 * 2. A judge sub-agent (one isolated model call with no tools) reviews the
 *    contracts for vacuity. Its result is advisory: a failed deterministic
 *    check blocks the start, a judge warning does not.
 *
 * Labels and details go through the shared dictionary, so the report follows
 * the interface language the user picked in Settings.
 */
import { spawnSync } from 'node:child_process'
import { statSync } from 'node:fs'
import { skillAvailability } from './toggles.js'

const PROBE_TIMEOUT_MS = 4000

/** Human labels for the capabilities a skill may declare. */
const CAPABILITY_KEYS = {
  node: 'requires.node',
  git: 'requires.git',
  python: 'requires.python',
  tex: 'requires.tex',
  docx: 'requires.docx',
  lean: 'requires.lean',
  web: 'requires.web',
  llm: 'requires.llm',
  filesystem: 'requires.filesystem',
}

function probe(command, args) {
  try {
    const result = spawnSync(command, args, {
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
      encoding: 'utf8',
    })
    if (result.error !== undefined) return { ok: false, detail: String(result.error.message ?? result.error) }
    const text = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().split(/\r?\n/)[0] ?? ''
    if (result.status === 0) return { ok: true, detail: text.slice(0, 120) }
    return { ok: false, detail: text.slice(0, 120) || `exit ${result.status}` }
  } catch (error) {
    return { ok: false, detail: String(error?.message ?? error) }
  }
}

let cache = null
let cacheAt = 0

export function probeCapabilities({ llmAvailable = false } = {}) {
  const now = Date.now()
  if (cache !== null && now - cacheAt < 60_000) return cache
  const caps = {
    node: { ok: true, detail: process.version },
    git: probe('git', ['--version']),
    python: probe('python', ['--version']),
    tex: probe('latexmk', ['-v']),
    lean: probe('lean', ['--version']),
    matplotlib: probePythonModule('matplotlib'),
    // Word export is its own capability: TeX being present says nothing about
    // python-docx, and a report stage that promises .docx must be able to check it.
    docx: probePythonModule('docx', 'python-docx'),
    web: { ok: true, detail: 'web_search / web_fetch' },
    llm: llmAvailable ? { ok: true, detail: 'llm service connected' } : { ok: false, detail: 'llm service missing in this profile' },
    filesystem: { ok: true, detail: 'local file system' },
  }
  if (!caps.python.ok) {
    const alt = probe('python3', ['--version'])
    if (alt.ok) caps.python = alt
  }
  if (!caps.tex.ok) {
    const alt = probe('pdflatex', ['--version'])
    if (alt.ok) caps.tex = alt
  }
  cache = caps
  cacheAt = now
  return caps
}

/**
 * Check one Python module through the interpreter that is actually present.
 *
 * `distribution` exists because the import name and the PyPI name differ for some
 * packages: `python-docx` imports as `docx`, so looking up metadata by the module
 * name raised PackageNotFoundError and reported a working install as missing.
 */
function probePythonModule(name, distribution = name) {
  for (const command of ['python', 'python3']) {
    try {
      const result = spawnSync(command, ['-c', `import ${name}, importlib.metadata as m; print(m.version(${JSON.stringify(distribution)}))`], {
        timeout: PROBE_TIMEOUT_MS,
        windowsHide: true,
        encoding: 'utf8',
      })
      if (result.error !== undefined) continue
      if (result.status === 0) {
        const version = `${result.stdout ?? ''}`.trim().split(/\r?\n/)[0] ?? ''
        return { ok: true, detail: `${distribution} ${version}`.trim() }
      }
    } catch {
      // try the next interpreter
    }
  }
  return { ok: false, detail: `python module ${name} not importable` }
}

export function resetCapabilityCache() {
  cache = null
  cacheAt = 0
}

function needOf(skill) {
  const list = Array.isArray(skill?.requires) ? skill.requires : []
  return list.length === 0 ? ['none'] : list
}

function statusOfCheck(id, label, status, detail) {
  return { id, label, status, detail }
}

function mentions(text, pattern) {
  return pattern.test(String(text ?? ''))
}

function isDirectory(target) {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

/**
 * Deterministic checklist for one workflow.
 * Returns `ok === false` when at least one check fails.
 */
export function workflowChecklist({ workflow, skillsByKey, caps, folder, t, enabledGroups, toggles = null }) {
  const checks = []
  const warnings = []
  const skillKeys = Array.isArray(workflow?.skillKeys) ? workflow.skillKeys : []
  const steps = skillKeys.map(key => skillsByKey.get(key)).filter(Boolean)
  const missing = skillKeys.filter(key => !skillsByKey.has(key))

  // Capability gate: a skill whose toolchain toggle is off cannot run.
  if (toggles !== null) {
    const off = []
    for (const skill of steps) {
      const availability = skillAvailability(skill.key, skill.requires, toggles)
      if (availability.available !== true) {
        for (const reason of availability.reasons) {
          off.push(t('h.detail.toggleBlocked', { skill: skill.name, toggle: reason.toggle }))
        }
      }
    }
    checks.push(statusOfCheck(
      'toggles-on',
      t('h.check.togglesOn'),
      off.length === 0 ? 'pass' : 'fail',
      off.length === 0 ? t('h.detail.togglesOk') : off.join('; '),
    ))
    if (off.length > 0) warnings.push(t('h.warn.togglesOff'))
  }

  checks.push(statusOfCheck(
    'steps-exist',
    t('h.check.stepsExist'),
    missing.length === 0 && skillKeys.length > 0 ? 'pass' : 'fail',
    missing.length === 0
      ? t('h.detail.stepsExist', { count: skillKeys.length })
      : t('h.detail.stepsMissing', { list: missing.join(', ') }),
  ))

  checks.push(statusOfCheck(
    'steps-count',
    t('h.check.stepsCount'),
    skillKeys.length > 0 && skillKeys.length <= 20 ? 'pass' : 'fail',
    t('h.detail.stepsCount', { count: skillKeys.length }),
  ))

  // Group gate: a workflow that leans on a switched-off group cannot run, and
  // silently enabling groups for the user is exactly what the design forbids.
  //
  // The report carries the whole decision as data (`groupNeeds`), not only as a failed
  // check line: the task page renders those groups as checkboxes so the user can switch
  // them on right where the failure is reported, instead of being sent to Settings and
  // losing their place. Enabling still happens through an explicit click — the plugin
  // never turns a group on for the user.
  let groupNeeds = null
  if (Array.isArray(enabledGroups)) {
    const enabled = new Set(enabledGroups)
    const counts = new Map()
    for (const skill of steps) {
      const category = String(skill.category ?? '')
      if (category === '') continue
      counts.set(category, (counts.get(category) ?? 0) + 1)
    }
    const needed = [...counts.keys()]
    const off = needed.filter(category => !enabled.has(category))
    groupNeeds = needed.map(category => ({
      key: category,
      label: t(`h.category.${category}`),
      skillCount: counts.get(category) ?? 0,
      enabled: enabled.has(category),
      // Which steps this group covers, so the checkbox can say what turning it on buys.
      skills: steps.filter(skill => skill.category === category).map(skill => skill.name ?? skill.key),
    }))
    checks.push(statusOfCheck(
      'groups-enabled',
      t('h.check.groupsEnabled'),
      off.length === 0 ? 'pass' : 'fail',
      off.length === 0
        ? t('h.detail.groupsOk')
        : t('h.detail.groupsOff', { list: off.map(key => t(`h.category.${key}`)).join(', ') }),
    ))
    if (off.length > 0) warnings.push(t('h.warn.groupsOff'))
  }

  const duplicates = skillKeys.filter((key, index) => index > 0 && key === skillKeys[index - 1])
  checks.push(statusOfCheck(
    'steps-duplicate',
    t('h.check.stepsDuplicate'),
    duplicates.length === 0 ? 'pass' : 'warn',
    duplicates.length === 0
      ? t('h.detail.stepsDuplicateOk')
      : t('h.detail.stepsDuplicateBad', { list: duplicates.join(', ') }),
  ))

  const shortContent = steps.filter(skill => String(skill.content ?? '').length < 120)
  checks.push(statusOfCheck(
    'skill-content',
    t('h.check.skillContent'),
    shortContent.length === 0 ? 'pass' : 'warn',
    shortContent.length === 0
      ? t('h.detail.skillContentOk')
      : t('h.detail.skillContentShort', { list: shortContent.map(skill => skill.name).join(', ') }),
  ))

  const noAssertions = steps.filter(skill => !mentions(skill.content, /断言|验收|acceptance/i))
  checks.push(statusOfCheck(
    'skill-assertions',
    t('h.check.skillAssertions'),
    noAssertions.length === 0 ? 'pass' : 'warn',
    noAssertions.length === 0
      ? t('h.detail.skillAssertionsOk')
      : t('h.detail.skillAssertionsMissing', { list: noAssertions.map(skill => skill.name).join(', ') }),
  ))

  const needProblems = []
  for (const skill of steps) {
    for (const need of needOf(skill)) {
      if (need === 'none') continue
      const cap = caps[need]
      if (cap === undefined) {
        needProblems.push(t('h.detail.toolProblem', { skill: skill.name, tool: need, detail: t('h.detail.toolUnknown', { tool: need }) }))
        continue
      }
      if (!cap.ok) {
        needProblems.push(t('h.detail.toolProblem', {
          skill: skill.name,
          tool: t(CAPABILITY_KEYS[need] ?? need),
          detail: cap.detail,
        }))
      }
    }
  }
  checks.push(statusOfCheck(
    'skill-tools',
    t('h.check.skillTools'),
    needProblems.length === 0 ? 'pass' : 'fail',
    needProblems.length === 0 ? t('h.detail.skillToolsOk') : t('h.detail.skillToolsBad', { list: needProblems.join('; ') }),
  ))

  const contracts = workflow?.contracts ?? {}
  const contractFields = [
    ['contracts-review', 'h.check.contractReview', contracts.review, /评审|裁决|裁判|review/i],
    ['contracts-acceptance', 'h.check.contractAcceptance', contracts.acceptance, /产物|断言|契约|acceptance/i],
    ['contracts-exit', 'h.check.contractExit', contracts.exit, /停止|结束|上限|轮次|完成|失败|escalat|stop|exit|round/i],
  ]
  for (const [id, labelKey, value, shape] of contractFields) {
    const text = String(value ?? '').trim()
    const missingShape = text.length >= 10 && !shape.test(text)
    const status = text.length < 10 ? 'fail' : (missingShape ? 'warn' : 'pass')
    checks.push(statusOfCheck(
      id,
      t(labelKey),
      status,
      text.length < 10
        ? t('h.detail.contractMissing')
        : (missingShape ? t('h.detail.contractVague') : text.slice(0, 120)),
    ))
  }

  const hasAuditSkill = steps.some(skill => skill.category === 'audit')
  const reviewMentioned = mentions(contracts.review, /评审|裁决|裁判|review/i)
  checks.push(statusOfCheck(
    'review-coverage',
    t('h.check.reviewCoverage'),
    hasAuditSkill && reviewMentioned ? 'pass' : 'warn',
    hasAuditSkill && reviewMentioned ? t('h.detail.reviewCoverageOk') : t('h.detail.reviewCoverageBad'),
  ))

  if (skillKeys.length === 1) warnings.push(t('h.warn.singleStep'))
  if (missing.length > 0) warnings.push(t('h.warn.missingSkills'))
  if (needProblems.length > 0) warnings.push(t('h.warn.toolsMissing'))
  const weakContracts = checks.filter(check => check.id.startsWith('contracts-') && check.status !== 'pass')
  if (weakContracts.length > 0) warnings.push(t('h.warn.contractsWeak'))

  if (typeof folder === 'string' && folder.trim() !== '') {
    const ok = isDirectory(folder)
    checks.push(statusOfCheck(
      'workspace-folder',
      t('h.check.workspaceFolder'),
      ok ? 'pass' : 'fail',
      ok ? t('h.detail.folderOk', { path: folder }) : t('h.detail.folderBad', { path: folder }),
    ))
  }

  const ok = checks.every(check => check.status !== 'fail')
  return { ok, checks, warnings: [...new Set(warnings)], missing, groupNeeds }
}

const JUDGE_SYSTEM_BASE = [
  '你是研究工作流的完整性校验子智能体。你没有工具，只能阅读给定材料并做判断。',
  '你的任务是审查一个由技能串联而成的研究工作流，重点不是代码，而是三件事：',
  '1. 评审裁决：谁在什么证据上有权说“通过”？是否写明了评审者、判据、轮次上限、同族/异族要求；',
  '2. 约束契约：每一步的产物是什么、验收断言是否可机械判定；',
  '3. 结束条件：什么情况算完成、什么情况必须停轮或升级给人，是否存在无限循环。',
  '若契约空洞（例如只写“认真评审”），或结束条件无法判定，或步骤之间没有产物衔接，必须给出 warn/fail。',
  '只输出一个 JSON 对象，不要 markdown 代码块，不要解释：',
  '{"ok":boolean,"risks":[{"level":"warn"|"fail","title":string,"detail":string}],"notes":[string]}',
  'ok 为 false 仅在存在 fail 级风险时。',
]

export function workflowJudgePrompt({ workflow, skillsByKey, caps, folder, t, outputLanguage }) {
  const skillKeys = Array.isArray(workflow?.skillKeys) ? workflow.skillKeys : []
  const steps = skillKeys.map((key, index) => {
    const skill = skillsByKey.get(key)
    if (skill === undefined) return `${index + 1}. ${key} (missing)`
    return [
      `${index + 1}. ${skill.name} (${skill.key}, category ${skill.category}, requires ${needOf(skill).join('/')})`,
      `   purpose: ${skill.description}`,
      `   body excerpt: ${String(skill.content ?? '').replace(/\s+/g, ' ').slice(0, 220)}`,
    ].join('\n')
  })
  const capLines = Object.entries(caps)
    .map(([key, value]) => `- ${key}: ${value.ok ? 'ok' : 'missing'} (${value.detail})`)
    .join('\n')
  const system = [
    ...JUDGE_SYSTEM_BASE,
    t('h.warn.judgeLanguage', { lang: outputLanguage ?? 'Chinese' }),
  ].join('\n')
  const user = [
    `Workflow: ${workflow?.name ?? ''} (${workflow?.key ?? ''})`,
    `Description: ${workflow?.description ?? ''}`,
    '',
    'Steps:',
    ...steps,
    '',
    'Contracts:',
    `Review verdicts: ${workflow?.contracts?.review || '(empty)'}`,
    `Acceptance: ${workflow?.contracts?.acceptance || '(empty)'}`,
    `Exit condition: ${workflow?.contracts?.exit || '(empty)'}`,
    '',
    `Research folder: ${folder ?? '(none)'}`,
    '',
    'Local capabilities:',
    capLines,
    '',
    'Decide whether this workflow can really run and stop. Output JSON only.',
  ].join('\n')
  return { system, user }
}

export function forkJudgePrompt({ parent, stageIndex, caps, workflow, t, outputLanguage }) {
  const stages = (parent?.stages ?? []).slice(0, stageIndex)
  const lines = stages.map((stage, index) => [
    `${index + 1}. ${stage.title} (${stage.skillKey}) status ${stage.status}`,
    `   summary: ${stage.summary === '' ? '(none)' : stage.summary}`,
    `   artifacts: ${(stage.artifacts ?? []).length === 0 ? '(none)' : stage.artifacts.map(item => item.path).join(', ')}`,
  ].join('\n'))
  const contracts = workflow?.contracts ?? parent?.workflowSnapshot?.contracts ?? {}
  const system = [
    ...JUDGE_SYSTEM_BASE,
    t('h.warn.judgeLanguage', { lang: outputLanguage ?? 'Chinese' }),
  ].join('\n')
  const user = [
    `Parent task: ${parent?.name ?? ''} (workflow ${parent?.workflowName ?? ''})`,
    `Fork point: after stage ${stageIndex}, so the first ${stageIndex} stages must be inherited whole.`,
    '',
    'Workflow contracts (still binding for later stages; do not report the whole flow as lacking an exit condition because of them):',
    `Review verdicts: ${String(contracts.review ?? '').trim() || '(empty)'}`,
    `Acceptance: ${String(contracts.acceptance ?? '').trim() || '(empty)'}`,
    `Exit condition: ${String(contracts.exit ?? '').trim() || '(empty)'}`,
    '',
    'Inherited stages:',
    ...lines,
    '',
    `Parent folder: ${parent?.folder ?? '(none)'}`,
    '',
    'Decide whether this process and result data is enough to skip the finished stages and continue with the rest.',
    'If the summary and artifacts cannot support the conclusion (no artifact paths, no conclusion), return warn or fail.',
    'Judge the inheritance only; contract quality is the start-up validation\'s job, do not repeat it.',
    'Output JSON only: {"ok":boolean,"risks":[{"level":"warn"|"fail","title":string,"detail":string}],"notes":[string]}',
  ].join('\n')
  return { system, user }
}

/**
 * Pull every top-level `{...}` block out of a model answer.
 *
 * A judge answer often arrives wrapped in prose or a code fence, and the slice
 * between the first `{` and the last `}` can span two separate objects. This
 * walks the text once, tracks string state and escaping, and returns each
 * balanced object so parseJudge can try them in order.
 */
function balancedObjects(text) {
  const out = []
  const source = String(text ?? '')
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') { inString = true; continue }
    if (char === '{') {
      if (depth === 0) start = index
      depth += 1
      continue
    }
    if (char === '}') {
      if (depth === 0) continue
      depth -= 1
      if (depth === 0 && start !== -1) {
        out.push(source.slice(start, index + 1))
        start = -1
      }
    }
  }
  return out
}

export function parseJudge(text, t) {
  const say = typeof t === 'function' ? t : (key, params) => (params === undefined ? key : `${key} ${JSON.stringify(params)}`)
  const raw = String(text ?? '')
  const candidates = balancedObjects(raw)
  if (candidates.length === 0) {
    throw new Error(say('h.err.judgeNoJson', { excerpt: raw.replace(/\s+/g, ' ').slice(0, 160) }))
  }
  let parsed = null
  let lastError = null
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate)
      if (value !== null && typeof value === 'object') {
        parsed = value
        break
      }
    } catch (error) {
      lastError = error
    }
  }
  if (parsed === null) {
    throw new Error(say('h.err.judgeBadJson', {
      detail: String(lastError?.message ?? ''),
      excerpt: candidates[0].slice(0, 160),
    }))
  }
  const risks = Array.isArray(parsed.risks) ? parsed.risks.slice(0, 12).map(risk => ({
    level: risk?.level === 'fail' ? 'fail' : 'warn',
    title: String(risk?.title ?? ''),
    detail: String(risk?.detail ?? ''),
  })) : []
  const ok = parsed.ok === true && !risks.some(risk => risk.level === 'fail')
  return {
    ok,
    risks,
    notes: Array.isArray(parsed.notes) ? parsed.notes.slice(0, 12).map(String) : [],
  }
}
