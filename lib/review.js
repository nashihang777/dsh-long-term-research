/**
 * The review channel: one isolated model call that produces a verdict, plus a
 * trace on disk so the judgement can be audited later.
 *
 * Two channels exist per the design doc:
 *
 *   single — one `llm.stream` completion with a reviewer prompt. No tools, no
 *            context bleed, cheap enough to run on every stage. Works from the
 *            panel and from the tool.
 *   agent  — a sub-agent that reads the repository itself. It needs a parent
 *            Agent (`subagents.startActivation` takes one), and only a tool call
 *            carries that; the panel has no initiator. The channel probes for it
 *            and reports exactly why it is unavailable instead of pretending.
 *
 * A verdict is `{ score, verdict, weaknesses, reviewer, family, trace }`, where
 * `verdict` is one of the six states the gate understands.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const VERDICTS = ['ready', 'almost', 'needs-work', 'despair', 'escalate', 'manual']
export const CHANNELS = ['single', 'agent']

/** Families a reviewer can belong to; the gate refuses same-family sign-off. */
export const FAMILIES = ['deepseek', 'glm', 'doubao', 'minimax', 'human', 'unknown']

export function familyOf(model) {
  const text = String(model ?? '').toLowerCase()
  if (text.includes('deepseek')) return 'deepseek'
  if (text.includes('glm')) return 'glm'
  if (text.includes('doubao') || text.includes('seed')) return 'doubao'
  if (text.includes('minimax')) return 'minimax'
  if (text.includes('human')) return 'human'
  return 'unknown'
}

export function buildReviewPrompt({ stage, skill, contracts, outputLanguage, artifacts, ledger }) {
  const system = [
    '你是独立评审者，负责对一个已完成的研究环节打分并裁决。你没有工具，只能读下面的材料。',
    '判据只有三条：产物是否支撑结论、摘要里的数字是否可回溯、验收断言是否真的满足。',
    '不要因为「看起来努力」给分，也不要因为风格偏好扣分。',
    '评分标准：10 分制，6 分是「可以进入下一步」的及格线。',
    '裁决只能是 ready / almost / needs-work / despair / escalate / manual 之一：',
    'ready 与 almost 表示可以进下一步，needs-work 表示要修，despair 表示方向有问题，escalate 表示需要人来定，manual 表示材料不足以下判断。',
    '只输出一个 JSON 对象，不要 markdown 代码块：',
    '{"score":number,"verdict":"...","weaknesses":[{"severity":"blocking"|"important"|"minor","title":"...","detail":"..."}],"notes":["..."]}',
    `用${outputLanguage ?? '中文'}写 weaknesses 的 title 与 detail。`,
    // Without this the reviewer keeps filing "cannot verify who signed off" as a
    // blocking defect, because it only sees the artifact and cannot see the gate.
    '「门禁事实」一节由插件自己记录，是可信的客观事实：凡在那里已给出的事项，不要再判为「无法核验」。',
  ].join('\n')
  const artifactLines = artifacts.length === 0
    ? '（没有登记产物）'
    : artifacts.map(item => `- ${item.path}${item.note ? `（${item.note}）` : ''}`).join('\n')
  const user = [
    `环节：第 ${stage.index} 步「${stage.title}」（技能 ${skill?.key ?? stage.skillKey}）`,
    `技能职责：${skill?.description ?? '（未知技能）'}`,
    '',
    '该环节声明的验收断言：',
    String(skill?.content ?? '').split('## 验收断言')[1]?.split('\n## ')[0]?.trim() || '（没有声明）',
    '',
    '环节摘要：',
    String(stage.summary ?? '').trim() || '（空）',
    '',
    '登记的产物：',
    artifactLines,
    '',
    '工作流契约：',
    `评审裁决：${contracts.review || '（空）'}`,
    `约束契约：${contracts.acceptance || '（空）'}`,
    `结束条件：${contracts.exit || '（空）'}`,
    '',
    // Facts only the plugin knows. Handing them over is what lets the reviewer
    // judge the work instead of judging whether the work is verifiable.
    '门禁事实（插件记录，可信）：',
    `- 环节序号：${stage.index}`,
    `- 评审轮次：${Number(ledger?.reviewRounds ?? 0)} / 上限 ${Number(ledger?.maxRounds ?? 2)}`,
    `- 重做次数：${Number(ledger?.attempts ?? 0)} / 上限 ${Number(ledger?.maxAttempts ?? 3)}`,
    `- 确定性审计：${ledger?.auditOk === true ? '已通过' : (ledger?.auditOk === false ? '未通过' : '尚未运行')}`,
    `- 签收主体（本环节由谁判 accepted）：${ledger?.signer === 'review' ? '异族评审（即你）' : '确定性审计'}`,
    `- 判定记录位置：${ledger?.verdictPath || '.research/verdicts/<环节序号>-<技能key>.json'}`,
    `- 门禁日志：${ledger?.gateLogPath || '.research/gate.log.jsonl'}`,
    `- 产物数：${Array.isArray(artifacts) ? artifacts.length : 0}`,
    '',
    '请按上面的 JSON 格式给出裁决。',
  ].join('\n')
  return { system, user }
}

/** Parse a reviewer answer; tolerant of a code fence, strict about the fields. */
export function parseVerdict(text) {
  const raw = String(text ?? '')
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start === -1 || end <= start) throw new Error('reviewer returned no JSON')
  const parsed = JSON.parse(raw.slice(start, end + 1))
  const score = Number(parsed.score)
  if (!Number.isFinite(score) || score < 0 || score > 10) {
    throw new Error(`reviewer score out of range: ${parsed.score}`)
  }
  const verdict = VERDICTS.includes(parsed.verdict) ? parsed.verdict : 'needs-work'
  const weaknesses = Array.isArray(parsed.weaknesses)
    ? parsed.weaknesses.slice(0, 20).map(item => ({
      severity: ['blocking', 'important', 'minor'].includes(item?.severity) ? item.severity : 'important',
      title: String(item?.title ?? ''),
      detail: String(item?.detail ?? ''),
    }))
    : []
  return {
    score,
    verdict,
    weaknesses,
    notes: Array.isArray(parsed.notes) ? parsed.notes.slice(0, 20).map(String) : [],
  }
}

/** Write the trace file that makes a review auditable. */
export function writeTrace(folder, trace) {
  try {
    const dir = join(folder, '.research', 'traces')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `review-${String(trace.at).replace(/[:.]/g, '-')}.json`)
    writeFileSync(file, `${JSON.stringify(trace, null, 2)}\n`, 'utf8')
    return file
  } catch {
    return null
  }
}

/**
 * Whether the `agent` channel can run here, with the exact reason when it cannot.
 *
 * `agents.currentInitiator()` only answers inside a tool call chain, so a review
 * started from the panel always reports `no-initiator`.
 */
export function agentChannelAvailability({ agents, subagents }) {
  if (agents === undefined || agents === null) return { ok: false, reason: 'no-agents-service' }
  if (subagents === undefined || subagents === null) return { ok: false, reason: 'no-subagents-service' }
  if (typeof subagents.startActivation !== 'function') return { ok: false, reason: 'no-start-activation' }
  if (typeof agents.currentInitiator !== 'function') return { ok: false, reason: 'no-current-initiator' }
  let agent = null
  try {
    agent = agents.currentInitiator()
  } catch {
    return { ok: false, reason: 'initiator-unreadable' }
  }
  if (agent === undefined || agent === null) return { ok: false, reason: 'no-initiator' }
  return { ok: true, reason: null, agent }
}
