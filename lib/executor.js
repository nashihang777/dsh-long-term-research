/**
 * The workflow executor: the plugin runs the work instead of only recording it.
 *
 * The route, established by probing the live host rather than by guessing:
 *
 *   1. `agentLoop.create(id, route, { cwd })` — needs no parent Agent, so a plugin
 *      can call it. Without `provider`/`model` the turn dies immediately with
 *      "has no provider/model", so the profile's default selection is passed in.
 *   2. `agentPresets.mount(agent.ctx, 'ptc')` — a preset is meant to be mounted
 *      onto a blank Agent ("Rebind a blank Agent; the caller owns the blank-session
 *      check"). This is what supplies tools and the system prompt, so this module
 *      never copies them. PTC, because every agent here is doing batch tool work.
 *   3. `agent.followup(message)` — the only call that actually wakes the driver.
 *      Seeded events and `session.append` do not; both were measured to produce no
 *      turn at all.
 *   4. `agent.whenIdle()` — waits for the turn to finish.
 *
 * `subagents.startActivation` is not used: this profile registers no subagent
 * provider, and its contract additionally wants a live parent Agent.
 */

import { existsSync, readFileSync } from 'node:fs'
import { createStreamFold, entryFromTool } from './run-feed.js'

const DEFAULT_PRESET = 'ptc'
const POLL_MS = 500

/** Read the entry brief, if the project has one. */
export function readBrief(folder) {
  if (typeof folder !== 'string' || folder === '') return null
  const file = `${folder}\\.research\\BRIEF.md`
  if (!existsSync(file)) return null
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

/** The prompt that tells the agent which stage to do and how to report it. */
export function stagePrompt({ task, stage, skill, policy, brief }) {
  const lines = [
    `你在执行研究工作台的一个工作流环节。任务：「${task.name}」。`,
    `当前环节：第 ${stage.index}/${(task.stages ?? []).length} 步「${stage.title}」（技能 ${stage.skillKey}）。`,
    '',
    `研究文件夹（一切产物都写在这里或其子目录）：${task.folder}`,
  ]
  if (brief !== null) {
    lines.push('', '启动简报（用户填写的入口信息，见 .research/BRIEF.md）：', '', brief)
  }
  if (skill !== null) {
    lines.push('', `本环节技能正文（${skill.name}）：`, '', String(skill.content ?? ''))
  }
  lines.push(
    '',
    '## 你必须遵守的判定规则',
    `1. 只做「${stage.title}」这一件事，不要提前执行后面的环节。`,
    '2. 产物必须是真实落盘的文件，路径要能用绝对路径打开；审计会检查文件是否存在、是否在完成后被改动。',
    '3. 摘要要写清楚做了什么、产出了哪些文件——审计会检查摘要是否足以说明发生了什么。',
    '4. 正文里出现的每个数字都要能在你自己产出的材料里找到出处，否则审计的 numbers-traceable 会失败。',
    '',
    '## 完成后必须调用工具',
    '调用 research_workbench，action=complete_stage，参数：',
    `- taskId: ${task.id}`,
    `- index: ${stage.index}`,
    '- summary: 一段完整的中文说明（至少 30 字，写清做了什么、产物在哪）',
    '- artifacts: 数组，每项 { path: "<绝对路径>", note: "<这个文件是什么>" }',
    '',
    '只有这次工具调用成功，任务才会推进到下一环节。在此之前不要结束本次工作。',
    '',
    `本轮重做次数：${stage.attempts ?? 0}/${policy.maxAttempts}。如果你判断这一环确实无法完成，调用 research_workbench action=escalate_stage 并写明原因，不要假装完成。`,
  )
  return lines.join('\n')
}

function userMessage(text) {
  return {
    role: 'user',
    id: `msg-${Math.random().toString(36).slice(2, 12)}`,
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

/** The profile's default route, or null when none is recorded. */
export function resolveExecutorRoute(ctx) {
  try {
    const defaults = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : undefined
    if (defaults === undefined || defaults === null || typeof defaults.currentSelection !== 'function') return null
    const current = defaults.currentSelection()
    if (current === null || current === undefined) return null
    const provider = typeof current.provider === 'string' ? current.provider.trim() : ''
    const model = typeof current.model === 'string' ? current.model.trim() : ''
    if (provider === '' || model === '') return null
    return { provider, model }
  } catch {
    return null
  }
}

/** Presets the host will accept, for the settings surface and diagnostics. */
export async function listPresets(ctx) {
  const presets = typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined
  if (presets === undefined || presets === null || typeof presets.list !== 'function') return []
  try {
    const rows = await presets.list()
    return (rows ?? []).map(row => ({
      id: String(row?.id ?? ''),
      name: row?.name === undefined ? null : String(row.name),
      broken: row?.broken === undefined ? null : String(row.broken),
    }))
  } catch {
    return []
  }
}

/** Everything the caller needs to know about the environment before driving. */
export function executorAvailability(ctx) {
  const get = name => (typeof ctx.get === 'function' ? ctx.get(name) : undefined)
  const agentLoop = get('agentLoop')
  const presets = get('agentPresets')
  const route = resolveExecutorRoute(ctx)
  const problems = []
  if (agentLoop === undefined || agentLoop === null || typeof agentLoop.create !== 'function') {
    problems.push('no-agent-loop')
  }
  if (presets === undefined || presets === null || typeof presets.mount !== 'function') {
    problems.push('no-agent-presets')
  }
  if (route === null) problems.push('no-model-route')
  return { ready: problems.length === 0, problems, route, preset: DEFAULT_PRESET }
}

/**
 * Run one agent turn and return its text.
 *
 * Reviewers and judges used to call the model directly, which meant no tools, no preset and
 * nothing an agent could do. They now run as agents like everything else — same route
 * resolution (so a reviewer can still be a different family), same preset, same transcript
 * collection.
 *
 * `readOnly` is a prompt-level instruction, and it is deliberately blunt: the caller is a
 * reviewer, and a reviewer that edits a deliverable invalidates its own verdict.
 */
export async function runAgentTurn({
  ctx,
  route = null,
  presetId = DEFAULT_PRESET,
  prompt,
  system = '',
  cwd = undefined,
  timeoutMs = 300_000,
  logger,
  onFeed = null,
  label = 'agent',
}) {
  const get = name => (typeof ctx.get === 'function' ? ctx.get(name) : undefined)
  const agentLoop = get('agentLoop')
  const presets = get('agentPresets')
  const resolved = route ?? resolveExecutorRoute(ctx)
  if (agentLoop === undefined || agentLoop === null || typeof agentLoop.create !== 'function') {
    return { ok: false, reason: 'no-agent-loop', detail: 'agentLoop.create is unavailable' }
  }
  if (presets === undefined || presets === null || typeof presets.mount !== 'function') {
    return { ok: false, reason: 'no-agent-presets', detail: 'agentPresets.mount is unavailable' }
  }
  if (resolved === null || resolved === undefined) {
    return { ok: false, reason: 'no-model-route', detail: 'no provider/model resolved for this role' }
  }

  const started = Date.now()
  const sessionId = `rw-${String(label).replace(/[^a-z0-9-]/gi, '')}-${Date.now().toString(36)}`
  let agent = null
  try {
    agent = await agentLoop.create(sessionId, resolved, cwd === undefined ? {} : { cwd })
  } catch (error) {
    return { ok: false, reason: 'create-failed', detail: String(error?.message ?? error) }
  }
  try {
    await presets.mount(agent.ctx, presetId)
  } catch (error) {
    try { agent.cancel?.({ kind: 'legacy' }) } catch { /* best effort */ }
    return { ok: false, reason: 'mount-failed', detail: String(error?.message ?? error) }
  }

  const detach = []
  let streamFoldFlush = null
  if (typeof onFeed === 'function' && typeof agent.ctx?.on === 'function') {
    try {
      const stream = createStreamFold({ onEntry: entry => onFeed(entry) })
      streamFoldFlush = () => stream.flush()
      const onFrame = payload => {
        try {
          const subject = payload?.agent
          if (subject !== undefined && subject !== agent) return
          stream.push(payload?.frame)
        } catch { /* never disturb the turn */ }
      }
      agent.ctx.on('agent/assistant-stream', onFrame)
      detach.push(() => { try { agent.ctx.off?.('agent/assistant-stream', onFrame) } catch { /* gone */ } })
      const onTool = exec => {
        try {
          if (exec?.agent !== undefined && exec.agent !== agent) return
          onFeed(entryFromTool({ name: exec?.name, arguments: exec?.arguments }))
        } catch { /* never disturb the turn */ }
      }
      agent.ctx.on('tools/result', onTool)
      detach.push(() => { try { agent.ctx.off?.('tools/result', onTool) } catch { /* gone */ } })
    } catch { /* observability is optional */ }
  }

  const composed = system === '' ? String(prompt ?? '') : `${system}\n\n${String(prompt ?? '')}`
  try {
    agent.followup(userMessage(composed))
  } catch (error) {
    try { agent.cancel?.({ kind: 'legacy' }) } catch { /* best effort */ }
    for (const off of detach) { try { off() } catch { /* gone */ } }
    return { ok: false, reason: 'followup-failed', detail: String(error?.message ?? error) }
  }

  let stopped = 'timeout'
  try {
    await Promise.race([
      agent.whenIdle().then(() => { stopped = 'idle' }),
      new Promise(resolve => setTimeout(resolve, timeoutMs)),
    ])
  } catch {
    stopped = 'error'
  } finally {
    try { streamFoldFlush?.() } catch { /* nothing left to say */ }
    for (const off of detach) { try { off() } catch { /* already gone */ } }
  }

  let text = ''
  let turnEnd = null
  try {
    const events = agent.session?.snapshotEvents ? agent.session.snapshotEvents() : []
    for (const event of events) {
      if (event.type === 'assistant/message') {
        for (const block of event.data?.message?.content ?? []) {
          if (block?.type === 'text') text += String(block.text ?? '')
        }
      } else if (event.type === 'turn/end') {
        turnEnd = event.data ?? null
      }
    }
  } catch { /* the report still carries what is known */ }

  try {
    if (stopped === 'timeout') agent.cancel?.({ kind: 'legacy' })
  } catch { /* best effort */ }

  if (stopped === 'timeout' || (text.trim() === '' && stopped !== 'idle')) {
    const reason = stopped === 'timeout' ? 'timeout' : 'empty-answer'
    logger?.warn?.( `research workbench: ${label} agent produced no text (${reason})`)
    return {
      ok: false,
      reason,
      detail: turnEnd === null ? String(reason) : JSON.stringify(turnEnd).slice(0, 400),
      tookMs: Date.now() - started,
      preset: presetId,
      model: resolved.model,
      provider: resolved.provider,
      text,
    }
  }

  return {
    ok: true,
    text,
    stopped,
    tookMs: Date.now() - started,
    preset: presetId,
    model: resolved.model,
    provider: resolved.provider,
    rateLimited: isRateLimited(turnEnd),
    turnEnd,
  }
}

/** True when a turn ended because the provider refused for quota reasons. */
function isRateLimited(turnEnd) {
  const message = String(turnEnd?.reason?.error?.message ?? '')
  return turnEnd?.reason?.error?.code === 'RATE_LIMIT'
    || /429|TooManyRequests|RateLimit|TPM|Tokens Per Minute/i.test(message)
}

/**
 * Run one stage: create an agent, mount the preset, wake it, wait for idle.
 *
 * Returns a report instead of throwing: a rate limit or a timeout is information
 * the caller has to show, not a crash inside the plugin.
 */
export async function runStageExecutor({
  ctx,
  task,
  stage,
  skill,
  policy,
  prompt,
  presetId = DEFAULT_PRESET,
  timeoutMs = 1_500_000,
  logger,
  onFeed = null,
}) {
  const get = name => (typeof ctx.get === 'function' ? ctx.get(name) : undefined)
  const availability = executorAvailability(ctx)
  if (availability.ready !== true) {
    return { ok: false, reason: availability.problems.join(','), availability }
  }
  const agentLoop = get('agentLoop')
  const presets = get('agentPresets')
  const started = Date.now()
  const sessionId = `rw-exec-${task.id}-${stage.index}-${Date.now().toString(36)}`

  let agent = null
  try {
    agent = await agentLoop.create(sessionId, availability.route, { cwd: task.folder })
  } catch (error) {
    return { ok: false, reason: 'create-failed', detail: String(error?.message ?? error) }
  }

  try {
    await presets.mount(agent.ctx, presetId)
  } catch (error) {
    try { agent.cancel?.({ kind: 'legacy' }) } catch { /* best effort */ }
    return { ok: false, reason: 'mount-failed', detail: String(error?.message ?? error) }
  }

  try {
    agent.followup(userMessage(prompt))
  } catch (error) {
    try { agent.cancel?.({ kind: 'legacy' }) } catch { /* best effort */ }
    return { ok: false, reason: 'followup-failed', detail: String(error?.message ?? error) }
  }

  // Stream the agent's own work into the run feed while it runs.
  //
  // Subscribed on the AGENT's own context, not the plugin's. The previous version listened on
  // the plugin context with `{ global: true }` and received nothing at all: the feed showed the
  // runner's bookkeeping and none of the model's output, which is exactly what "two rows that
  // never change" looks like. A listener inside the agent's scope is the one that certainly
  // sees its own events.
  //
  // The plugin context is kept as a second attempt for `tools/result`, which is emitted by the
  // tools service rather than by the agent. Every attempt records its own outcome, so a
  // subscription failure shows up as a line instead of as an empty feed.
  const detach = []
  let streamFoldFlush = null
  const subscribe = (target, event, handler, label) => {
    try {
      if (target === null || target === undefined || typeof target.on !== 'function') {
        onFeed?.({ kind: 'stop', level: 'warn', title: `无法订阅${label}：${event}（该上下文没有 on）`, detail: '' })
        return false
      }
      target.on(event, handler)
      detach.push(() => { try { target.off?.(event, handler) } catch { /* already gone */ } })
      return true
    } catch (error) {
      onFeed?.({ kind: 'stop', level: 'warn', title: `订阅${label}失败：${event}`, detail: String(error?.message ?? error) })
      return false
    }
  }

  if (typeof onFeed !== 'function') {
    // Silence here cost two rounds of debugging: the run looked healthy and the feed looked
    // stalled. Say it loudly instead.
    logger?.warn?.('research workbench: run feed not wired (onFeed missing)')
  }

  if (typeof onFeed === 'function') {
    const stream = createStreamFold({ onEntry: entry => onFeed(entry) })
    streamFoldFlush = () => stream.flush()

    // The frame carries `agent` (injected by the loop's dispatcher); match it when present,
    // and accept when absent, because a namespace mismatch is worse than a stray row.
    const onFrame = payload => {
      try {
        const subject = payload?.agent
        if (subject !== undefined && subject !== agent) return
        stream.push(payload?.frame)
      } catch { /* a malformed frame must never disturb the run */ }
    }
    const onFrameBound = payload => onFrame(payload)

    // Try the agent's own scope first; fall back to the plugin context.
    const viaAgent = subscribe(agent.ctx, 'agent/assistant-stream', onFrameBound, '助手流')
    if (viaAgent !== true) subscribe(ctx, 'agent/assistant-stream', onFrameBound, '助手流（插件作用域）')

    const onTool = (exec) => {
      try {
        // Attribute by agent when the dispatch carries one; otherwise accept, because a tool
        // row with no attribution is better than a run that shows no tools at all.
        if (exec?.agent !== undefined && exec.agent !== agent) return
        onFeed(entryFromTool({ name: exec?.name, arguments: exec?.arguments }))
      } catch { /* one bad call must not disturb the run */ }
    }
    const viaAgentTools = subscribe(agent.ctx, 'tools/result', onTool, '工具结果')
    if (viaAgentTools !== true) subscribe(ctx, 'tools/result', onTool, '工具结果（插件作用域）')

    onFeed({ kind: 'stage', level: 'muted', title: '已开始接收 Agent 输出', detail: '' })
  }


  let stopped = 'timeout'
  try {
    await Promise.race([
      agent.whenIdle().then(() => { stopped = 'idle' }),
      new Promise(resolve => setTimeout(resolve, timeoutMs)),
    ])
  } catch (error) {
    stopped = 'error'
  } finally {
    try { streamFoldFlush?.() } catch { /* nothing left to say */ }
    for (const off of detach) { try { off() } catch { /* already gone */ } }
  }

  // Collect the transcript and the terminal reason from the session it wrote to.
  let assistantText = ''
  let toolCalls = 0
  let turnEnd = null
  const eventTypes = {}
  try {
    const events = agent.session?.snapshotEvents ? agent.session.snapshotEvents() : []
    for (const event of events) {
      eventTypes[event.type] = (eventTypes[event.type] ?? 0) + 1
      if (event.type === 'assistant/message') {
        for (const block of event.data?.message?.content ?? []) {
          if (block?.type === 'text') assistantText += String(block.text ?? '')
        }
      } else if (event.type === 'tool/call') {
        toolCalls += 1
      } else if (event.type === 'turn/end') {
        turnEnd = event.data ?? null
      }
    }
  } catch { /* the report still carries timing and the stop reason */ }

  try {
    if (stopped === 'timeout') agent.cancel?.({ kind: 'legacy' })
  } catch { /* best effort */ }

  const report = {
    ok: true,
    sessionId,
    stopped,
    tookMs: Date.now() - started,
    toolCalls,
    eventTypes,
    assistantText: assistantText.slice(0, 4000),
    turnEnd,
    rateLimited: isRateLimited(turnEnd),
    route: availability.route,
    preset: presetId,
  }
  if (report.rateLimited) {
    // Say what happened and what to do, not the raw provider payload.
    report.reason = 'rate-limited'
    logger?.warn?.('research workbench: executor stopped by provider rate limit')
  }
  return report
}
