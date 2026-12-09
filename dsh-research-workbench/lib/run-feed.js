/**
 * The live run feed: what the agent is doing, in the order it does it.
 *
 * Why this exists. Once the pre-flight report has been confirmed it stops being useful —
 * the user is now waiting on the run. So that column shows the run itself: which stage
 * started, which command or tool ran, how long it took, what failed, what got accepted.
 *
 * Two design rules, both about not harming the thing being observed:
 *
 *   1. **Passive.** Every producer pushes into an in-memory ring buffer and appends to a
 *      JSONL file; nothing awaits the feed, and a feed error can never fail a run. The
 *      run must not slow down because a browser is watching.
 *   2. **Collapsed by default.** The interface shows one line per event with the outcome;
 *      the full detail (command text, tool arguments, reasoning) is attached but folded.
 *      That is the same shape as a session transcript: the reader sees what happened,
 *      not the transcript of every token.
 *
 * Entries are plain data: `{ seq, at, kind, title, detail, level, ref }`.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Kinds, with the level that decides how loudly the row reads. */
export const FEED_KINDS = {
  run: 'info',        // the run started or stopped
  stage: 'info',      // a stage began, finished or was retried
  tool: 'info',       // one tool call
  command: 'info',    // a shell command the agent ran
  write: 'info',      // a file was written
  thought: 'muted',   // reasoning, folded away by default
  analysis: 'info',   // assistant text
  context: 'muted',   // context injected into the prompt
  audit: 'info',      // the deterministic audit result
  review: 'info',     // a reviewer verdict
  accept: 'ok',       // a stage was accepted
  error: 'error',     // something failed
  stop: 'warn',       // the run stopped early
}

/** Cap per task: a long run must not grow the buffer without bound. */
const MAX_ENTRIES = 600
const MAX_DETAIL = 4000

function nowIso() {
  return new Date().toISOString()
}

/**
 * One feed per task, in memory.
 *
 * A Map keyed by task id survives between stages of the same run, so the column keeps its
 * history as the run walks down the chain, and disappears when the process restarts.
 */
const buffers = new Map()

function bufferFor(taskId) {
  const key = String(taskId ?? '')
  let buffer = buffers.get(key)
  if (buffer === undefined) {
    buffer = { entries: [], seq: 0 }
    buffers.set(key, buffer)
  }
  return buffer
}

/** Where a task's feed is mirrored, for a run that outlives the process. */
export function feedPath(folder) {
  if (typeof folder !== 'string' || folder === '') return null
  return join(folder, '.research', 'run-feed.jsonl')
}

/**
 * Append one entry. Never throws: the caller is inside a run, and a logging failure must
 * not become a run failure.
 */
export function pushFeed(taskId, folder, entry) {
  try {
    const buffer = bufferFor(taskId)
    buffer.seq += 1
    const kind = String(entry?.kind ?? 'info')
    const item = {
      seq: buffer.seq,
      at: String(entry?.at ?? nowIso()),
      kind: Object.prototype.hasOwnProperty.call(FEED_KINDS, kind) ? kind : 'info',
      level: String(entry?.level ?? FEED_KINDS[kind] ?? 'info'),
      title: String(entry?.title ?? '').slice(0, 300),
      detail: String(entry?.detail ?? '').slice(0, MAX_DETAIL),
      ref: entry?.ref === undefined || entry?.ref === null ? null : entry.ref,
    }
    buffer.entries.push(item)
    if (buffer.entries.length > MAX_ENTRIES) buffer.entries = buffer.entries.slice(-MAX_ENTRIES)

    const file = feedPath(folder)
    if (file !== null) {
      try {
        mkdirSync(dirname(file), { recursive: true })
        appendFileSync(file, `${JSON.stringify(item)}\n`, 'utf8')
      } catch { /* an unwritable folder still gets the in-memory feed */ }
    }
    return item
  } catch {
    return null
  }
}

/** Entries after `cursor`, so the client can poll cheaply. */
export function readFeed(taskId, cursor = 0) {
  const buffer = buffers.get(String(taskId ?? ''))
  if (buffer === undefined) return { entries: [], cursor: 0, total: 0 }
  const from = Math.max(0, Number(cursor) || 0)
  const entries = buffer.entries.filter(entry => entry.seq > from)
  return {
    entries,
    cursor: buffer.entries.length === 0 ? from : buffer.entries[buffer.entries.length - 1].seq,
    total: buffer.entries.length,
  }
}

/**
 * Rebuild a feed from disk after a restart.
 *
 * A run interrupted by a restart has its lines on disk but nothing in memory; the column
 * would otherwise open empty on a task that clearly did work.
 */
export function loadFeedFromDisk(taskId, folder) {
  const file = feedPath(folder)
  if (file === null || !existsSync(file)) return { entries: [], cursor: 0, total: 0 }
  try {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter(line => line.trim() !== '')
    const buffer = bufferFor(taskId)
    const entries = []
    for (const line of lines.slice(-MAX_ENTRIES)) {
      try {
        const item = JSON.parse(line)
        if (item === null || typeof item !== 'object') continue
        entries.push(item)
      } catch { /* one broken line must not lose the rest */ }
    }
    // Sequence numbers are re-based so a rebuilt buffer behaves like a fresh one.
    buffer.entries = entries.map((entry, index) => ({ ...entry, seq: index + 1 }))
    buffer.seq = buffer.entries.length
    return {
      entries: buffer.entries,
      cursor: buffer.seq,
      total: buffer.entries.length,
    }
  } catch {
    return { entries: [], cursor: 0, total: 0 }
  }
}

/** Forget a task's feed, so a re-run starts from an empty column. */
export function resetFeed(taskId) {
  buffers.delete(String(taskId ?? ''))
}

/** Test seam: how many tasks hold a buffer. */
export function feedBufferCount() {
  return buffers.size
}

/**
 * Turn one assistant-stream frame into feed entries.
 *
 * DSH publishes frames whose exact shape is internal, so this reads the fields it can
 * recognise and ignores the rest — an unfamiliar frame yields nothing rather than a
 * garbage row. Recognised: a text delta (analysis), a reasoning delta (thought), a tool
 * call (tool), and a tool result (tool, with its outcome).
 */
export function entriesFromFrame(frame, { at = null } = {}) {
  const out = []
  if (frame === null || typeof frame !== 'object') return out
  const stamp = at ?? nowIso()
  const push = (kind, title, detail, ref = null) => out.push({ at: stamp, kind, title, detail, ref })

  const type = String(frame.type ?? frame.kind ?? '')
  const delta = frame.delta ?? frame.text ?? frame.content ?? null

  if (type === 'text-delta' || type === 'text' || type === 'assistant-delta') {
    const text = typeof delta === 'string' ? delta : String(delta?.text ?? '')
    if (text.trim() !== '') push('analysis', text.trim().slice(0, 160), text.trim())
    return out
  }
  if (type === 'reasoning-delta' || type === 'reasoning' || type === 'thinking') {
    const text = typeof delta === 'string' ? delta : String(delta?.text ?? '')
    if (text.trim() !== '') push('thought', '思考', text.trim())
    return out
  }
  if (type === 'tool-call' || type === 'tool-call-delta' || type === 'tool_call') {
    const name = String(frame.toolName ?? frame.name ?? frame.tool?.name ?? '')
    const input = frame.input ?? frame.args ?? frame.tool?.input ?? null
    if (name !== '') push('tool', `工具：${name}`, input === null ? '' : JSON.stringify(input).slice(0, MAX_DETAIL))
    return out
  }
  if (type === 'tool-result' || type === 'tool-result-delta') {
    const name = String(frame.toolName ?? frame.name ?? '')
    const failed = frame.isError === true || frame.ok === false
    push(failed ? 'error' : 'tool', `${failed ? '工具失败' : '工具完成'}：${name || '工具'}`, '')
    return out
  }
  return out
}
