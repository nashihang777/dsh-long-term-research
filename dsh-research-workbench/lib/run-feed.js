/**
 * The live run feed: what the agent is doing, in the order it does it.
 *
 * Why this exists. Once the pre-flight report has been confirmed it stops being useful —
 * the user is now waiting on the run. So that column shows the run itself: which stage
 * started, which tool ran with which arguments, what the model said, what failed, what got
 * accepted.
 *
 * Two design rules, both about not harming the thing being observed:
 *
 *   1. **Passive.** Every producer pushes into an in-memory ring buffer and appends to a
 *      JSONL file; nothing awaits the feed, and a feed error can never fail a run.
 *   2. **Folded, not hidden.** One line per event with the outcome; the full detail
 *      (command text, tool arguments, reasoning) is attached but folded in the UI. Nothing
 *      is dropped silently — an unrecognised frame is recorded as `other` rather than
 *      discarded, because a feed that quietly omits things looks identical to a run that
 *      did nothing.
 *
 * Entries are plain data: `{ seq, at, kind, title, detail, level, ref }`.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Kinds, with the level that decides how loudly the row reads. */
export const FEED_KINDS = {
  run: 'info',        // the run started or stopped
  stage: 'info',      // a stage began, finished or was retried
  tool: 'info',       // one tool call, with its arguments
  command: 'info',    // a shell command
  write: 'info',      // a file was written or edited
  read: 'muted',      // a file was read
  search: 'muted',    // a web search or fetch
  thought: 'muted',   // reasoning, folded away by default
  analysis: 'info',   // assistant text
  context: 'muted',   // context injected into the prompt
  audit: 'info',      // the deterministic audit result
  review: 'info',     // a reviewer verdict
  accept: 'ok',       // a stage was accepted
  error: 'error',     // something failed
  stop: 'warn',       // the run stopped early
  other: 'info',      // anything else worth one line
}

/** Cap per task: a long run must not grow the buffer without bound. */
const MAX_ENTRIES = 600
const MAX_DETAIL = 4000
/** Two identical rows this close together are the same event recorded twice. */
const DEDUPE_MS = 3000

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
    const kind = String(entry?.kind ?? 'info')
    const title = String(entry?.title ?? '').slice(0, 300)
    const detail = String(entry?.detail ?? '').slice(0, MAX_DETAIL)
    const at = String(entry?.at ?? nowIso())

    // The same event can reach here twice when two layers record it (an audit emits from
    // the stage that produced it and from the runner that consumed it). Seeing it twice in
    // the column reads as two audits.
    const last = buffer.entries[buffer.entries.length - 1]
    if (last !== undefined && last.kind === kind && last.title === title) {
      const gap = Date.parse(at) - Date.parse(last.at)
      if (Number.isFinite(gap) && gap < DEDUPE_MS && last.detail === detail) return last
    }

    buffer.seq += 1
    const item = {
      seq: buffer.seq,
      at,
      kind: Object.prototype.hasOwnProperty.call(FEED_KINDS, kind) ? kind : 'other',
      level: String(entry?.level ?? FEED_KINDS[kind] ?? 'info'),
      title,
      detail,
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

// ---------------------------------------------------------------- frames

/**
 * Which feed kind a tool's arguments imply.
 *
 * The tool NAME says what family it belongs to; the arguments supply the line's subject.
 * Split out so the classification is testable without an agent.
 */
export function classifyTool(name) {
  const key = String(name ?? '').toLowerCase()
  if (key === 'pwsh' || key === 'bash' || key === 'shell' || key === 'terminal') return 'command'
  if (key === 'write' || key === 'edit' || key === 'multiedit' || key === 'notebookedit') return 'write'
  if (key === 'read' || key === 'glob' || key === 'grep' || key === 'ls') return 'read'
  if (key.includes('search') || key.includes('fetch')) return 'search'
  return 'tool'
}

/** A short, single-line subject for a tool call: the command, or the path it touched. */
function toolSubject(name, args) {
  const value = args === null || typeof args !== 'object' ? null : args
  const pick = keys => {
    for (const key of keys) {
      const found = value?.[key]
      if (typeof found === 'string' && found.trim() !== '') return found.trim()
    }
    return ''
  }
  const kind = classifyTool(name)
  if (kind === 'command') return pick(['command', 'cmd', 'script']) || JSON.stringify(args ?? {}).slice(0, 200)
  if (kind === 'write' || kind === 'read') return pick(['path', 'file', 'file_path', 'target'])
  if (kind === 'search') return pick(['query', 'q', 'url']) || ''
  return pick(['path', 'file', 'query', 'command', 'name']) || ''
}

/**
 * One tool call, as a feed entry.
 *
 * `ok` is deliberately tri-state: `undefined` means the caller does not know the outcome,
 * and the row then says nothing rather than claiming success.
 */
export function entryFromTool({ name, arguments: args, ok } = {}) {
  const kind = classifyTool(name)
  const subject = toolSubject(name, args)
  let title
  if (kind === 'command') title = `执行命令：${subject || String(name)}`
  else if (kind === 'write') title = `写入文件：${subject || String(name)}`
  else if (kind === 'read') title = `读取：${subject || String(name)}`
  else if (kind === 'search') title = `检索：${subject || String(name)}`
  else title = `工具：${String(name ?? '')}${subject === '' ? '' : ` ${subject}`}`

  let detail = ''
  try {
    detail = args === undefined ? '' : JSON.stringify(args, null, 2).slice(0, MAX_DETAIL)
  } catch {
    detail = String(args).slice(0, MAX_DETAIL)
  }
  return {
    kind,
    title,
    detail,
    level: ok === false ? 'error' : FEED_KINDS[kind],
  }
}

/**
 * Fold assistant-stream frames into feed entries.
 *
 * The frame DSH publishes is `{ type: 'start' | 'chunk' | 'end', chunk }`, and the deltas
 * live in `chunk` (`text-delta`, `reasoning-delta`, `tool-call-delta`, `block-end`, …).
 * The first version of this file guessed at `frame.type === 'text-delta'`, which never
 * matched — so the feed showed the runner's bookkeeping and none of the agent's work.
 *
 * Text and reasoning arrive one token at a time, so they are accumulated and emitted on
 * `block-end`, or once the buffer is long enough that waiting would look frozen.
 */
export function createStreamFold({ onEntry, now = () => nowIso(), flushAt = 400 } = {}) {
  let text = ''
  let reasoning = ''
  // Whether the current block delivered its text as deltas. If it did, `block-end` must not
  // emit the assembled text again — the same paragraph would appear twice.
  let sawTextDelta = false
  const emit = entry => {
    if (typeof onEntry === 'function' && entry !== null) onEntry({ at: now(), ...entry })
  }
  const flushText = () => {
    const value = text.trim()
    text = ''
    if (value === '') return
    emit({ kind: 'analysis', title: value.split('\n')[0].slice(0, 160), detail: value })
  }
  const flushReasoning = () => {
    const value = reasoning.trim()
    reasoning = ''
    if (value === '') return
    emit({ kind: 'thought', title: '思考', detail: value })
  }
  return {
    /** Feed one published frame. Unknown shapes are recorded, never dropped. */
    push(frame) {
      if (frame === null || typeof frame !== 'object') return
      const type = String(frame.type ?? '')
      if (type === 'start') { emit({ kind: 'other', title: '模型开始生成', level: 'muted' }); return }
      if (type === 'end') { flushText(); flushReasoning(); return }
      if (type !== 'chunk') {
        emit({ kind: 'other', title: `未识别的帧：${type || '(无类型)'}`, level: 'muted' })
        return
      }
      const chunk = frame.chunk ?? {}
      const chunkType = String(chunk.type ?? '')
      if (chunkType === 'text-delta') {
        sawTextDelta = true
        text += String(chunk.text ?? '')
        if (text.length >= flushAt) flushText()
        return
      }
      if (chunkType === 'reasoning-delta') {
        reasoning += String(chunk.text ?? '')
        if (reasoning.length >= flushAt) flushReasoning()
        return
      }
      if (chunkType === 'tool-call-delta') {
        // The arguments are still streaming; `tools/result` reports the finished call.
        return
      }
      if (chunkType === 'block-end') {
        flushText()
        flushReasoning()
        const block = chunk.block ?? {}
        const blockType = String(block.type ?? '')
        const delivered = sawTextDelta
        sawTextDelta = false
        if (blockType === 'text' && delivered !== true && typeof block.text === 'string' && block.text.trim() !== '') {
          // A text block whose deltas were not delivered still has its final text.
          const value = block.text.trim()
          if (value !== '') emit({ kind: 'analysis', title: value.split('\n')[0].slice(0, 160), detail: value })
        } else if (blockType !== '' && blockType !== 'text') {
          emit({ kind: 'other', title: `内容块：${blockType}`, level: 'muted' })
        }
        return
      }
      if (chunkType === 'finish') {
        flushText()
        flushReasoning()
        const reason = chunk.reason?.kind ?? chunk.reason ?? ''
        emit({ kind: 'other', title: `模型结束：${String(reason)}`, level: 'muted' })
        return
      }
      if (chunkType === 'block-start' || chunkType === 'usage') return
      emit({ kind: 'other', title: `未识别的增量：${chunkType || '(无类型)'}`, level: 'muted' })
    },
    /** Called when the turn ends, so a trailing buffer is not lost. */
    flush() {
      flushText()
      flushReasoning()
    },
  }
}

/** Backwards-compatible single-frame helper, kept for callers that only need one entry. */
export function entriesFromFrame(frame, options = {}) {
  const out = []
  const fold = createStreamFold({ onEntry: entry => out.push(entry), now: () => options.at ?? nowIso() })
  fold.push(frame)
  fold.flush()
  return out
}
