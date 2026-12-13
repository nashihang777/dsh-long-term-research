/**
 * Project-side persistence: the task's state also lives inside the research
 * folder, so a project can be copied to another machine or committed to git and
 * still carry its own history.
 *
 * Layout (design doc §6), under `<research folder>/.research/`:
 *
 *   run.json              the task record (stages, verdicts, audits, preflight)
 *   traces/events.jsonl   append-only event log, one JSON object per line
 *   verdicts/<n>.json     one file per accepted / skipped stage
 *   gate.log.jsonl        every validation, audit and acceptance decision
 *   capabilities.json     the capability snapshot taken at validation time
 *
 * The profile database stays the working index: it is authoritative for reads
 * (it is complete and cannot be half-written), while these files are the
 * durable, human-readable record. `loadProjectRun` lets a task be adopted from a
 * folder when the database does not have it.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const RESEARCH_DIR = '.research'

function researchDir(folder) {
  return join(folder, RESEARCH_DIR)
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true })
}

/** Write `value` to `path` atomically, so a crash never leaves half a JSON file. */
function writeJsonAtomic(path, value) {
  const temp = `${path}.tmp`
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(temp, path)
}

function appendJsonLine(path, value) {
  appendFileSync(path, `${JSON.stringify(value)}\n`, 'utf8')
}

/** Make sure the tree exists; returns the directory path or null on failure. */
export function ensureProjectDir(folder) {
  if (typeof folder !== 'string' || folder.trim() === '') return null
  try {
    const dir = researchDir(folder)
    ensureDir(dir)
    ensureDir(join(dir, 'traces'))
    ensureDir(join(dir, 'verdicts'))
    return dir
  } catch {
    return null
  }
}

/** The task shape written to disk: enough to rebuild it, no absolute noise. */
export function projectRunRecord(task, { pluginVersion } = {}) {
  return {
    kind: 'research-workbench/run',
    schema: 1,
    pluginVersion: pluginVersion ?? null,
    id: task.id,
    name: task.name,
    folder: task.folder,
    workflow: {
      id: task.workflowId,
      key: task.workflowKey,
      name: task.workflowName,
      skillKeys: task.workflowSnapshot?.skillKeys ?? [],
      contracts: task.workflowSnapshot?.contracts ?? {},
      signature: task.workflowSnapshot?.signature ?? '',
    },
    status: task.status,
    parentId: task.parentId ?? null,
    rootId: task.rootId ?? task.id,
    forkStage: task.forkStage ?? null,
    inheritedFrom: task.inheritedFrom ?? null,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    startedAt: task.startedAt ?? null,
    endedAt: task.endedAt ?? null,
    stages: (task.stages ?? []).map(stage => ({
      index: stage.index,
      skillKey: stage.skillKey,
      title: stage.title,
      status: stage.status,
      summary: stage.summary ?? '',
      artifacts: (stage.artifacts ?? []).map(artifact => ({
        path: artifact.path,
        note: artifact.note ?? '',
        sha256: artifact.sha256 ?? null,
        at: artifact.at ?? null,
      })),
      verdict: stage.verdict ?? null,
      audit: stage.audit ?? null,
      inherited: stage.inherited === true,
      startedAt: stage.startedAt ?? null,
      endedAt: stage.endedAt ?? null,
    })),
    preflight: task.preflight === null || task.preflight === undefined
      ? null
      : {
        at: task.preflight.at,
        ok: task.preflight.ok,
        hardFail: task.preflight.hardFail === true,
        judgeFail: task.preflight.judgeFail === true,
        acknowledged: task.preflight.acknowledged === true,
        contracts: task.preflight.contracts ?? {},
        checks: (task.preflight.checks ?? []).map(check => ({
          id: check.id,
          label: check.label,
          status: check.status,
          detail: check.detail,
        })),
        warnings: task.preflight.warnings ?? [],
      },
  }
}

/**
 * Mirror one task into its folder. Never throws: a read-only or missing folder
 * must not break a mutation that already succeeded in the database.
 */
/**
 * Write the entry brief the first stage reads.
 *
 * A stage skill's "input contract" names upstream artefacts; when a workflow is
 * started from scratch those do not exist. The brief is where the user's answers
 * become a real file, so the first stage has something concrete to read instead
 * of guessing what the user meant.
 */
export function writeBrief(task, dir) {
  const target = dir ?? ensureProjectDir(task?.folder)
  if (target === null) return null
  const entries = task?.workflowSnapshot?.entryInputs ?? []
  const supplied = task?.entry ?? {}
  const lines = [
    `# 研究简报 · ${String(task?.name ?? '')}`,
    '',
    `工作流：${String(task?.workflowName ?? '')}`,
    `任务 id：${String(task?.id ?? '')}`,
    '',
    '## 用户提供的入口信息',
    '',
  ]
  let written = 0
  for (const definition of entries) {
    const value = String(supplied[definition.key] ?? '').trim()
    if (value === '') continue
    lines.push(`### ${definition.label}（${definition.key}）`, '', value, '')
    written += 1
  }
  if (written === 0) {
    lines.push('（本次启动没有需要用户填写的入口信息。）', '')
  }
  const blank = entries.filter(definition => String(supplied[definition.key] ?? '').trim() === '')
  if (blank.length > 0) {
    lines.push('## 未提供的可选项', '')
    for (const definition of blank) {
      lines.push(`- ${definition.label}（${definition.key}）：未提供${definition.hint === '' ? '' : `——${definition.hint}`}`)
    }
    lines.push('')
  }
  // The retrieval mode is a user decision, so the first stage reads it here rather
  // than deciding for itself whether to continue an earlier corpus.
  const retrieval = task?.retrieval
  if (retrieval !== null && typeof retrieval === 'object') {
    const mode = String(retrieval.mode ?? 'fresh')
    lines.push('## 检索运行模式（用户选定，不得更改）', '')
    if (mode === 'reuse') {
      lines.push(
        `- 模式：**沿用并补充**（reuse）`,
        `- 沿用的方案：\`${String(retrieval.reusedFrom ?? '')}\``,
        `- 已有语料：${Number(retrieval.base?.uniqueCount ?? 0)} 条；旧方案 sha256：\`${String(retrieval.base?.protocolSha256 ?? '')}\``,
        '',
        '本轮**原样保留**已有检索式与 `.research/EVIDENCE.json`，只把时间窗 `to` 推到今天并追加新的补充检索式；',
        '去重后的总量不得小于上一轮的条数（只能涨不能跌），并在方案里记 `mode: "reuse"`、`userChoice: true`、`reusedFrom` 与 `base`。',
        '',
      )
    } else {
      lines.push(
        '- 模式：**新建调研**（fresh）',
        '',
        '本轮从头开始，不并入项目里已有的旧语料；',
      )
      if (String(retrieval.supersedes ?? '') !== '') {
        lines.push(
          `旧方案 sha256：\`${String(retrieval.supersedes)}\`，用 \`supersedes\` 记下并以 \`supersedesReason\` 写明「${String(retrieval.supersedesReason ?? '')}」。`,
        )
      }
      lines.push('', '方案里记 `mode: "fresh"`、`userChoice: true`。', '')
    }
  }
  const template = task?.template
  if (template !== null && template !== undefined && Array.isArray(template.sections) && template.sections.length > 0) {
    lines.push(
      '## 本次的结构模板',
      '',
      `模板：**${String(template.name ?? '')}**（来源：${String(template.source ?? 'builtin')}）`,
      '',
    )
    if (String(template.notes ?? '') !== '') lines.push(String(template.notes), '')
    lines.push('| # | 章节 | 这一节要做什么 | 最少字数 | 必需 |', '|---|---|---|---|---|')
    template.sections.forEach((section, index) => {
      lines.push(`| ${index + 1} | ${String(section.title ?? '')} | ${String(section.intent ?? '')} | ${Number(section.minWords) > 0 ? Number(section.minWords) : '—'} | ${section.required === false ? '可选' : '必需'} |`)
    })
    lines.push(
      '',
      '成文要求：**模板里必需的每一节都要有对应内容**；章节名可以与模板不同，但模板要求的主题不能缺席。',
      '确有必要省略某节时，在 GAPS.md 记明缺哪一节、为什么；审计会核对模板命中率（不低于 70%）。',
      '',
    )
  }

  lines.push(
    '## 给第一个环节的要求',
    '',
    '1. 先读这份简报，把它当作本环节的输入契约；',
    '2. 简报里缺失的必填信息，先向用户确认，不要凭空假设或自行补全；',
    '3. 中间产物写到 `.research/`；**最终交付物（报告正文与导出成品）写到项目根目录，即 `.research/` 外面**，并在摘要里写明写到了哪里；',
    '4. 不要因为缺少某个可选信息就降低验收标准。',
    '',
  )
  const file = join(target, 'BRIEF.md')
  try {
    writeFileSync(file, lines.join('\n'), 'utf8')
    return file
  } catch {
    return null
  }
}

export function writeProjectState(task, { pluginVersion } = {}) {
  const dir = ensureProjectDir(task?.folder)
  if (dir === null) return { ok: false, dir: null, reason: 'folder-unavailable' }
  try {
    writeJsonAtomic(join(dir, 'run.json'), projectRunRecord(task, { pluginVersion }))
    writeBrief(task, dir)
    for (const stage of task.stages ?? []) {
      if (stage.status !== 'accepted' && stage.status !== 'skipped') continue
      writeJsonAtomic(join(dir, 'verdicts', `${String(stage.index).padStart(2, '0')}-${stage.skillKey}.json`), {
        kind: 'research-workbench/verdict',
        schema: 1,
        taskId: task.id,
        stageIndex: stage.index,
        skillKey: stage.skillKey,
        title: stage.title,
        status: stage.status,
        summary: stage.summary ?? '',
        artifacts: stage.artifacts ?? [],
        verdict: stage.verdict ?? null,
        audit: stage.audit ?? null,
      })
    }
    if (task.capabilitiesSnapshot !== undefined && task.capabilitiesSnapshot !== null) {
      writeJsonAtomic(join(dir, 'capabilities.json'), {
        at: task.capabilitiesSnapshotAt ?? task.updatedAt,
        capabilities: task.capabilitiesSnapshot,
      })
    }
    return { ok: true, dir, reason: null }
  } catch (error) {
    return { ok: false, dir, reason: String(error?.message ?? error) }
  }
}

/** Append one event to `traces/events.jsonl`; never throws. */
export function appendProjectEvent(task, event) {
  const dir = ensureProjectDir(task?.folder)
  if (dir === null) return false
  try {
    appendJsonLine(join(dir, 'traces', 'events.jsonl'), {
      at: event?.at ?? new Date().toISOString(),
      kind: event?.kind ?? 'event',
      text: event?.text ?? '',
    })
    return true
  } catch {
    return false
  }
}

/** Append one decision to `gate.log.jsonl`; never throws. */
export function appendGateLog(task, entry) {
  const dir = ensureProjectDir(task?.folder)
  if (dir === null) return false
  try {
    appendJsonLine(join(dir, 'gate.log.jsonl'), { at: new Date().toISOString(), ...entry })
    return true
  } catch {
    return false
  }
}

/** Read a run.json back, or null when the folder has none. */
export function loadProjectRun(folder) {
  if (typeof folder !== 'string' || folder.trim() === '') return null
  const file = join(folder, RESEARCH_DIR, 'run.json')
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return null
    if (parsed.kind !== 'research-workbench/run') return null
    return parsed
  } catch {
    return null
  }
}

/** Whether a folder already holds a run (used to warn before overwriting). */
export function projectHasRun(folder) {
  return loadProjectRun(folder) !== null
}

/** The last `limit` lines of one append-only file, or an empty array. */
export function readJsonLines(folder, name, limit = 20) {
  if (typeof folder !== 'string' || folder.trim() === '') return []
  const file = join(folder, RESEARCH_DIR, name)
  if (!existsSync(file)) return []
  try {
    const lines = readFileSync(file, 'utf8').split('\n').filter(line => line.trim() !== '')
    const tail = lines.slice(-limit)
    return tail.map(line => {
      try {
        return JSON.parse(line)
      } catch {
        return { raw: line }
      }
    })
  } catch {
    return []
  }
}

/** A compact view of what a project's `.research/` directory currently holds. */
export function projectStateSummary(folder) {
  const dir = typeof folder === 'string' ? join(folder, RESEARCH_DIR) : null
  if (dir === null || !existsSync(dir)) return { present: false, dir, files: [], gateLog: [], events: 0 }
  const files = []
  for (const name of ['run.json', 'capabilities.json', 'gate.log.jsonl', join('traces', 'events.jsonl')]) {
    const path = join(dir, name)
    if (!existsSync(path)) continue
    try {
      files.push({ name, bytes: statSync(path).size, at: statSync(path).mtime.toISOString() })
    } catch {
      // A file that vanished between the checks is simply not reported.
    }
  }
  let verdictFiles = 0
  try {
    verdictFiles = readdirSync(join(dir, 'verdicts')).filter(name => name.endsWith('.json')).length
  } catch {
    verdictFiles = 0
  }
  const events = (() => {
    try {
      return readFileSync(join(dir, 'traces', 'events.jsonl'), 'utf8').split('\n').filter(line => line.trim() !== '').length
    } catch {
      return 0
    }
  })()
  return {
    present: true,
    dir,
    files,
    verdicts: verdictFiles,
    events,
    gateLog: readJsonLines(folder, 'gate.log.jsonl', 10),
  }
}
