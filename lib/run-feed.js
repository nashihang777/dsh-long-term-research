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
// Raw streaming means roughly 1,500 rows per minute, so the cap has to be generous; the UI
// keeps a smaller window than this and says how much it dropped.
const MAX_ENTRIES = 5000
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
    // Narration is markdown the user reads, so it keeps its line breaks and may be longer
    // than the one-line limit for bookkeeping rows (tool calls, events).
    const title = String(entry?.title ?? '').slice(0, kind === 'analysis' ? MAX_DETAIL : 300)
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
  const entries = buffer.entries.filter(entry => entry.seq > from).map(trimStreamDetail)
  return {
    entries,
    cursor: buffer.entries.length === 0 ? from : buffer.entries[buffer.entries.length - 1].seq,
    total: buffer.entries.length,
  }
}

/**
 * How much of a streaming row's `detail` travels to the page.
 *
 * `detail` duplicates the title for text and reasoning rows and repeats a tool call's whole
 * argument object; at one row per sentence that was most of a multi-megabyte poll for text
 * the page prints from the title anyway. The head still shows what a debugger wants, and
 * `.research/run-feed.jsonl` keeps every byte — the trim is on the wire copy only.
 */
const STREAM_DETAIL_BUDGET = 400

/** Kinds whose detail the feed draws as a strip line, never as a detail box. */
const STREAM_DETAIL_KINDS = new Set(['analysis', 'thought', 'tool', 'read', 'write', 'command', 'search', 'other', 'context'])

function trimStreamDetail(entry) {
  if (!STREAM_DETAIL_KINDS.has(entry?.kind)) return entry
  const detail = String(entry.detail ?? '')
  return detail.length <= STREAM_DETAIL_BUDGET ? entry : { ...entry, detail: detail.slice(0, STREAM_DETAIL_BUDGET) }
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
 * One frame in, zero or more rows out — no accumulation.
 *
 * The first version folded the deltas (one row per paragraph) on the theory that a token per
 * row is noise. Two things were wrong with that: it hid the streaming, and it made an empty
 * feed indistinguishable from a stalled one. The user asked to see the stream, so every
 * delta becomes its own row, verbatim.
 */
export function rawEntriesFromFrame(frame, { at = null } = {}) {
  const stamp = at ?? nowIso()
  if (frame === null || typeof frame !== 'object') return []
  const type = String(frame.type ?? '')

  if (type === 'start') {
    return [{ at: stamp, kind: 'other', level: 'muted', title: '模型开始生成', detail: '' }]
  }
  if (type === 'end') {
    return [{ at: stamp, kind: 'other', level: 'muted', title: '模型结束本次生成', detail: '' }]
  }
  if (type !== 'chunk') {
    // Recorded, not dropped: an unfamiliar shape must look different from "nothing happened".
    return [{
      at: stamp,
      kind: 'other',
      level: 'muted',
      title: `未识别的帧：${type || '(无类型)'}`,
      detail: safeJson(frame),
    }]
  }

  const chunk = frame.chunk ?? {}
  const chunkType = String(chunk.type ?? '')
  if (chunkType === 'text-delta') {
    const text = String(chunk.text ?? '')
    return [{ at: stamp, kind: 'analysis', level: 'info', title: text === '' ? '(空文本增量)' : text, detail: text }]
  }
  if (chunkType === 'reasoning-delta') {
    const text = String(chunk.text ?? '')
    return [{ at: stamp, kind: 'thought', level: 'muted', title: text === '' ? '(空思考增量)' : text, detail: text }]
  }
  if (chunkType === 'tool-call-delta') {
    const name = String(chunk.name ?? '')
    const partial = String(chunk.argumentsDelta ?? '')
    return [{
      at: stamp,
      kind: 'tool',
      level: 'info',
      title: `工具参数流入：${name === '' ? String(chunk.id ?? '工具') : name} ${partial.slice(0, 120)}`,
      detail: partial,
    }]
  }
  if (chunkType === 'block-start') {
    return [{ at: stamp, kind: 'other', level: 'muted', title: `内容块开始：${String(chunk.blockType ?? '')}`, detail: '' }]
  }
  if (chunkType === 'block-end') {
    const block = chunk.block ?? {}
    const blockType = String(block.type ?? '')
    const text = typeof block.text === 'string' ? block.text : ''
    return [{
      at: stamp,
      kind: blockType === 'text' && text !== '' ? 'analysis' : 'other',
      level: 'muted',
      title: `内容块结束：${blockType}${text === '' ? '' : ` · ${text.slice(0, 160)}`}`,
      detail: text === '' ? safeJson(block) : text,
    }]
  }
  if (chunkType === 'usage') {
    return [{ at: stamp, kind: 'other', level: 'muted', title: '用量', detail: safeJson(chunk.usage ?? {}) }]
  }
  if (chunkType === 'finish') {
    const reason = chunk.reason?.kind ?? chunk.reason ?? ''
    return [{ at: stamp, kind: 'other', level: 'muted', title: `生成结束：${String(reason)}`, detail: safeJson(chunk.reason ?? {}) }]
  }
  return [{ at: stamp, kind: 'other', level: 'muted', title: `未识别的增量：${chunkType || '(无类型)'}`, detail: safeJson(chunk) }]
}

function safeJson(value) {
  try {
    return JSON.stringify(value, null, 2).slice(0, MAX_DETAIL)
  } catch {
    return String(value).slice(0, MAX_DETAIL)
  }
}

/**
 * Keep the old entry point, but with the new behaviour: each frame is forwarded immediately.
 *
 * `createStreamFold` is still the name the executor uses, so the call site does not have to
 * know whether the feed folds or streams — and a future change of mind happens in one place.
 */
/**
 * Fold the agent's frame stream into rows worth reading.
 *
 * The feed is for a person watching a run, not for a wire log. Measured on a real stage:
 * verbatim output is ~1,500 rows a minute, and almost none of it is a decision — it is
 * tokens, partial JSON and protocol markers. So everything is aggregated:
 *
 *   text-delta       -> one row per sentence (or per `maxBuffered` chars without punctuation)
 *   reasoning-delta  -> the same, labelled 思考 (the Client folds these rows by default)
 *   tool-call-delta  -> accumulated per call id, one row when the call is complete
 *   block-start/-end -> not rows: a boundary says nothing the row above it lacks
 *   usage, finish    -> not rows on their own: they are the words of ONE summary row
 *   start / end      -> not rows: every step would otherwise add two lines of noise
 *   unknown shapes   -> ONE row for the whole run, counting them by type
 *
 * The last line matters: an unrecognised frame used to become its own row, so a protocol the
 * plugin does not model could flood the feed with hundreds of identical lines. A single
 * counted row says the same thing once.
 */
export function createStreamFold({ onEntry, maxBuffered = 240 } = {}) {
  const TERMINATORS = /[。！？!?；;\n]/
  let pendingText = ''
  let pendingThought = ''
  // Arguments arrive as JSON fragments keyed by call id; each call becomes one row.
  const pendingCalls = new Map()
  // Unrecognised frames, counted by type. Flushed as one row.
  const pendingUnknown = new Map()
  let usage = null
  let finishReason = ''
  let emittedInStep = 0
  // Blank lines spent between narration pieces (streamed char by char, an empty line is
  // its own delta). Held and prefixed to the next piece so paragraphs stay separated.
  let carriedBreaks = ''

  const emitRaw = entry => {
    if (typeof onEntry !== 'function') return
    emittedInStep += 1
    onEntry(entry)
  }

  /** One row for every unrecognised frame seen since the last real row. */
  const flushUnknown = () => {
    if (pendingUnknown.size === 0) return
    const parts = [...pendingUnknown.entries()].map(([type, count]) => `${type} × ${count}`)
    const total = [...pendingUnknown.values()].reduce((sum, count) => sum + count, 0)
    pendingUnknown.clear()
    emitRaw({
      kind: 'other',
      level: 'muted',
      title: `未识别的帧 ${total} 条：${parts.join('，')}`,
      detail: '',
    })
  }

  const emit = entry => {
    flushUnknown()
    emitRaw(entry)
  }

  /**
   * Split a buffer at its last terminator, keeping the remainder for next time.
   *
   * `force` releases the remainder: at a block boundary or at the end of the turn nothing
   * more will arrive, and a sentence that simply had no full stop must not vanish.
   */
  const drain = (buffer, kind, label, force = false) => {
    let rest = buffer
    // Narration keeps its newlines: the Client renders it as markdown, and a table row
    // or a paragraph is only recognizable when the line structure survives. Trimming
    // everything (as before) glued `## 标题` onto the following sentence and turned a
    // pipe table into one long line. Reasoning stays one sentence per row.
    const keepLines = kind === 'analysis'
    const trimPiece = value => (keepLines
      ? value.replace(/^[ \t\r]+/, '').replace(/[ \t\r]+$/, '')
      : value.trim())
    // A piece that is only line breaks carries no content of its own.
    const isEmptyPiece = value => value.trim() === ''
    const push = value => {
      const payload = keepLines ? carriedBreaks + value : value
      carriedBreaks = ''
      emit({
        kind,
        level: kind === 'thought' ? 'muted' : 'info',
        title: label === null ? payload : label + '：' + value,
        detail: payload,
      })
    }
    while (rest !== '') {
      if (rest.length >= maxBuffered) {
        const value = trimPiece(rest)
        rest = ''
        if (!isEmptyPiece(value)) push(value)
        else if (keepLines) carriedBreaks += value
        continue
      }
      let cut = -1
      for (let index = 0; index < rest.length; index += 1) {
        if (TERMINATORS.test(rest[index])) cut = index
      }
      if (cut < 0) {
        if (force !== true) break
        const value = trimPiece(rest)
        rest = ''
        if (!isEmptyPiece(value)) push(value)
        else if (keepLines) carriedBreaks += value
        break
      }
      const value = trimPiece(rest.slice(0, cut + 1))
      rest = rest.slice(cut + 1)
      if (!isEmptyPiece(value)) push(value)
      else if (keepLines) carriedBreaks += value
    }
    return rest
  }

  const flushText = (force = false) => {
    pendingText = drain(pendingText, 'analysis', null, force)
  }
  const flushThought = (force = false) => {
    pendingThought = drain(pendingThought, 'thought', '思考', force)
  }
  const flushCalls = () => {
    for (const [id, call] of pendingCalls) {
      const args = call.arguments
      emit({
        kind: 'tool',
        level: 'info',
        title: '发起工具调用：' + (call.name === '' ? id : call.name) + (args === '' ? '' : ' ' + args.slice(0, 160)),
        detail: args,
      })
    }
    pendingCalls.clear()
  }

  /** One line per model step, carrying what start/usage/finish would have said separately. */
  const flushStep = () => {
    if (emittedInStep === 0 && finishReason === '' && usage === null && pendingUnknown.size === 0) return
    const parts = []
    if (finishReason !== '') parts.push('结束原因：' + finishReason)
    if (usage !== null) {
      const input = usage.inputTokens ?? usage.promptTokens ?? null
      const output = usage.outputTokens ?? usage.completionTokens ?? null
      if (input !== null || output !== null) {
        parts.push('输入 ' + (input ?? '?') + ' / 输出 ' + (output ?? '?') + ' tokens')
      }
    }
    flushUnknown()
    if (parts.length > 0) {
      emitRaw({ kind: 'other', level: 'muted', title: '模型回合：' + parts.join('；'), detail: '' })
    }
    emittedInStep = 0
    finishReason = ''
    usage = null
  }

  const flushAll = (force = false) => {
    flushText(force)
    flushThought(force)
    flushCalls()
  }

  return {
    push(frame) {
      if (frame === null || typeof frame !== 'object') return
      const type = String(frame.type ?? '')
      if (type === 'start' || type === 'end') return
      if (type !== 'chunk') {
        flushAll(true)
        pendingUnknown.set(type || '(无类型)', (pendingUnknown.get(type || '(无类型)') ?? 0) + 1)
        return
      }

      const chunk = frame.chunk ?? {}
      const chunkType = String(chunk.type ?? '')

      if (chunkType === 'text-delta') {
        pendingText += String(chunk.text ?? '')
        // The answer has begun, so the reasoning is finished.
        flushThought(true)
        flushText()
        return
      }
      if (chunkType === 'reasoning-delta') {
        pendingThought += String(chunk.text ?? '')
        flushThought()
        return
      }
      if (chunkType === 'tool-call-delta') {
        const id = String(chunk.id ?? '')
        const current = pendingCalls.get(id) ?? { name: '', arguments: '' }
        if (String(chunk.name ?? '') !== '') current.name = String(chunk.name)
        current.arguments += String(chunk.argumentsDelta ?? '')
        pendingCalls.set(id, current)
        return
      }
      if (chunkType === 'block-start') return
      if (chunkType === 'block-end') {
        const blockValue = chunk.block ?? {}
        const blockType = String(blockValue.type ?? '')
        if (blockType === 'text') {
          // Text already arrived as deltas; only take the block's text when none did.
          if (pendingText === '' && typeof blockValue.text === 'string') pendingText = blockValue.text
          flushText(true)
          flushThought(true)
          return
        }
        if (blockType === 'tool-call' || blockType === 'tool_use' || blockType === 'toolUse') {
          // The fragments are complete; the tool result reports the call itself.
          flushCalls()
          return
        }
        if (blockType === 'reasoning' || blockType === 'thinking') {
          flushThought(true)
          return
        }
        return
      }
      if (chunkType === 'usage') {
        usage = chunk.usage ?? chunk
        return
      }
      if (chunkType === 'finish') {
        flushAll(true)
        finishReason = String(chunk.reason?.kind ?? chunk.reason ?? '')
        flushStep()
        return
      }

      flushAll(true)
      const key = chunkType || '(无类型)'
      pendingUnknown.set(key, (pendingUnknown.get(key) ?? 0) + 1)
    },
    /** Called when the turn ends, so buffered text, the count and the summary are not lost. */
    flush() {
      flushAll(true)
      flushStep()
    },
  }
}

/** Which feed kind a tool's arguments imply. */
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
 * One finished tool call, as a feed entry.
 *
 * `ok` is tri-state: `undefined` means the caller does not know the outcome, and the row
 * then says nothing rather than claiming success.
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

  return {
    kind,
    title,
    detail: args === undefined ? '' : safeJson(args),
    level: ok === false ? 'error' : FEED_KINDS[kind],
  }
}

/** Every frame yields at least one row, so an empty feed really means no frames. */
export function entriesFromFrame(frame, options = {}) {
  return rawEntriesFromFrame(frame, options)
}
