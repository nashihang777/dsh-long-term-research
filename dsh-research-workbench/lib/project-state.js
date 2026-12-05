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
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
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
export function writeProjectState(task, { pluginVersion } = {}) {
  const dir = ensureProjectDir(task?.folder)
  if (dir === null) return { ok: false, dir: null, reason: 'folder-unavailable' }
  try {
    writeJsonAtomic(join(dir, 'run.json'), projectRunRecord(task, { pluginVersion }))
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
