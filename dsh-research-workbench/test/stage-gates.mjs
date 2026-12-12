/**
 * Stage governance test: the contract's stop conditions must be enforceable.
 *
 *   node test/stage-gates.mjs
 *
 * Two defects this locks down, both found by reading a real task's contracts:
 *   1. "every stage accepted" was undecidable for stages that had no reviewer and
 *      no criteria — acceptance must always mean audit + a review record.
 *   2. "at most 2 rounds" and "go back to collection" had no owner: no counter, no
 *      action, no record. Now the plugin counts rounds and attempts, reopen is an
 *      explicit action, and escalation parks the stage.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../lib/db.js'
import { ResearchService } from '../lib/service.js'
import * as seed from '../lib/seed/index.js'
import { WORKFLOWS } from '../lib/seed/workflows.js'

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

// --- 1. every workflow now states the decision protocol --------------------
check('每个工作流都声明了 stagePolicy',
  WORKFLOWS.every(workflow => workflow.stagePolicy !== undefined))
check('stagePolicy 的轮次上限是正整数',
  WORKFLOWS.every(workflow => Number(workflow.stagePolicy?.maxRounds) > 0
    && Number(workflow.stagePolicy?.maxAttempts) > 0),
  JSON.stringify(WORKFLOWS.filter(w => !(Number(w.stagePolicy?.maxRounds) > 0)).map(w => w.key)))

for (const workflow of WORKFLOWS) {
  const all = `${workflow.contracts.review}\n${workflow.contracts.acceptance}\n${workflow.contracts.exit}`
  check(`${workflow.key} 契约写明评审计数由插件持有`, all.includes('reviewRounds'))
  check(`${workflow.key} 契约写明重做次数上限`, all.includes('maxAttempts'))
  check(`${workflow.key} 契约写明回退是显式动作`, all.includes('reopen'))
  check(`${workflow.key} 契约写明升级是显式动作`, all.includes('escalate'))
  check(`${workflow.key} 契约写明判定记录落盘位置`, all.includes('verdicts'))
}

// The two workflows the user tested must judge every stage, not just the last one.
for (const key of ['survey', 'litreview']) {
  const workflow = WORKFLOWS.find(item => item.key === key)
  const stages = workflow.skillKeys.length
  // Count distinct verdict paths instead of prose mentions: each stage must say
  // where its own decision record lands.
  const judged = new Set(workflow.contracts.acceptance.match(/verdicts\/\d\d-/g) ?? [])
  check(`${key} 的每个环节都有独立判据与落盘路径`, judged.size === stages,
    `${judged.size} 条 vs ${stages} 环`)
  check(`${key} 的回退边预算与契约一致`,
    Array.isArray(workflow.stagePolicy.backEdges) && workflow.stagePolicy.backEdges.length >= 1,
    JSON.stringify(workflow.stagePolicy.backEdges))
  // A review that produces blocking findings needs someone responsible for turning
  // them into edits; without a revise stage the flow either deadlocks or loops.
  const reviewAt = workflow.skillKeys.indexOf('rh-research-review')
  const reviseAt = workflow.skillKeys.indexOf('rh-doc-revise')
  check(`${key} 在评审之后有修订环节`, reviseAt > reviewAt && reviseAt !== -1,
    `评审@${reviewAt} 修订@${reviseAt}`)
  // The audit target must be the survey's own material ledger, not a paper .bib.
  if (key === 'survey') {
    check('W9 的数字对账用的是台账对账技能而不是论文引文技能',
      workflow.skillKeys.includes('rh-survey-cite')
      && !workflow.skillKeys.includes('rh-citation-audit'),
      workflow.skillKeys.join(','))
    check('W9 的采集环节要求台账有编号（对账的前提）',
      /编号/.test(workflow.contracts.acceptance))
  }

  // Every stage must name WHO signs it off: the accept call requires a reviewer
  // and a verdict id, so a stage with criteria but no adjudicator cannot pass.
  const signers = (workflow.contracts.acceptance.match(/签收人：/g) ?? []).length
  check(`${key} 每个环节都标注了签收人`, signers === stages, `${signers}/${stages}`)
  // Mechanical products (outlines, ledgers, audit tables) must be signed by the
  // audit, not by a model review — otherwise a model has to grade a checklist.
  check(`${key} 机械产物环节由确定性审计签收`,
    /reviewer=audit/.test(workflow.contracts.acceptance),
    '缺少 reviewer=audit 的环节')
  check(`${key} 内容产物环节由异族评审签收`,
    /reviewer=异族评审/.test(workflow.contracts.acceptance))
  // The two-round loop must be an executable sequence, not a sentence.
  check(`${key} 契约写明两轮闭环的具体操作序列`,
    /reviewRounds=1/.test(workflow.contracts.exit) && /reviewRounds=2/.test(workflow.contracts.exit),
    workflow.contracts.exit.slice(-200))
  check(`${key} 契约写明轮次用尽后必须升级`,
    /escalate/.test(workflow.contracts.exit))
}

// --- 2. the service enforces rounds, reopen and escalation ---------------
const dir = mkdtempSync(join(tmpdir(), 'rw-gates-'))
const folder = mkdtempSync(join(tmpdir(), 'rw-gates-proj-'))
const store = openStore(dir, seed)
const stubLlm = {
  // One deterministic completion is enough: the reviewer only parses JSON.
  stream: () => (async function* stream() {
    yield { type: 'text-delta', text: '{"score":7,"verdict":"almost","weaknesses":[],"notes":[]}' }
    yield { type: 'finish', reason: { kind: 'completed' } }
  })(),
}
const service = new ResearchService({
  store,
  config: {},
  version: 'test',
  getLlm: () => stubLlm,
  getDefaultSelection: () => ({ provider: 'stub', model: 'stub-reviewer' }),
  getCredentials: () => undefined,
  // Reviews now run as agent turns; this stub answers once with a parseable verdict.
  runAgent: async ({ route, presetId }) => ({
    ok: true,
    text: '{"score":7,"verdict":"almost","weaknesses":[],"notes":[]}',
    provider: route.provider,
    model: route.model,
    preset: presetId ?? 'ptc',
  }),
})

function entryFor(workflow) {
  const entry = {}
  for (const input of workflow.entryInputs ?? []) {
    if (input.required === true) entry[input.key] = `占位-${input.key}`
  }
  return entry
}

try {
  // W9 spans the search and writing groups, so enable them before validating.
  service.updateSettings({ enabledGroups: ['core', 'search', 'writing', 'audit'] })
  const workflow = service.snapshot().workflows.find(item => item.key === 'survey')
  check('W9 的阶段策略进入任务快照', workflow !== undefined)
  const created = service.createTask({
    name: '门禁测试',
    folder,
    workflowId: workflow.id,
    entry: entryFor(workflow),
  })
  const taskId = created.taskId
  const task = service.findTask(taskId)
  check('任务的 stagePolicy 有默认 2 轮 / 3 次',
    task.workflowSnapshot.stagePolicy.maxRounds === 2
    && task.workflowSnapshot.stagePolicy.maxAttempts === 3,
    JSON.stringify(task.workflowSnapshot.stagePolicy))

  await service.validateTaskPreflight(task)
  const preflight = service.findTask(taskId).preflight
  if (preflight.ok !== true) service.acknowledgeRisks(taskId)
  service.confirmPreflight(taskId)
  service.startTask(taskId)

  // Finish stage 1 with a real artifact so the audit can pass.
  const artifact = join(folder, 'SURVEY_DESIGN.md')
  const { writeFileSync } = await import('node:fs')
  writeFileSync(artifact, '# 调研方案\n\n目标 1；目标 2\n', 'utf8')
  service.completeStage(taskId, {
    index: 1,
    summary: '产出调研方案：调研目标逐条编号为 1-3，四条原则各自的落地做法已写清，分节证据清单覆盖六个分节，调研设想标注为待验证假设。',
    artifacts: [{ path: artifact }],
  })

  // --- rounds are counted and capped by the plugin ---------------------
  const first = await service.reviewStage(taskId, { index: 1 })
  check('第 1 轮评审成功并计数为 1', first.review.round === 1,
    String(first.review.round))
  const second = await service.reviewStage(taskId, { index: 1 })
  check('第 2 轮评审成功并计数为 2', second.review.round === 2)
  const third = await (async () => {
    try {
      await service.reviewStage(taskId, { index: 1 })
      return { ok: true }
    } catch (error) {
      return { ok: false, message: String(error.message) }
    }
  })()
  check('第 3 轮被拒（上限 2）', third.ok === false)
  check('拒绝信息说明轮次上限并指向升级', third.ok === false && /升级/.test(third.message), third.message)

  // --- acceptance needs both the audit and a review ---------------------
  const accepted = service.acceptStage(taskId, {
    index: 1,
    reviewer: 'test-reviewer',
    verdictId: 'manual-gate-01',
  })
  check('审计 + 评审都在时可以验收', accepted.ok === true)
  check('验收后 reviewRounds 保留在环节上',
    service.findTask(taskId).stages[0].reviewRounds === 2)

  // --- reopen is explicit and counted ----------------------------------
  const reopened = service.reopenStage(taskId, {
    index: 1,
    reason: '目标编号与结论对不上，需要重写提纲',
    force: true,
  })
  check('已验收的环节需要 force 才能退回', reopened.ok === true)
  check('退回后 attempts 为 1', service.findTask(taskId).stages[0].attempts === 1)
  check('退回后环节回到 running', service.findTask(taskId).stages[0].status === 'running')
  check('退回后清空了上一轮的验收与评审', service.findTask(taskId).stages[0].verdict === null
    && service.findTask(taskId).stages[0].audit === null)
  check('退回没有消耗评审轮次（轮次仍是 2）',
    service.findTask(taskId).stages[0].reviewRounds === 2)
  check('退回记录了历史', (service.findTask(taskId).stages[0].history ?? []).length === 1)

  // Reopening without a reason is refused.
  const noReason = (() => {
    try {
      service.reopenStage(taskId, { index: 1, reason: '短' })
      return { ok: true }
    } catch (error) {
      return { ok: false, message: String(error.message) }
    }
  })()
  check('退回必须写明理由', noReason.ok === false && /理由/.test(noReason.message), noReason.message)

  // --- escalation parks the stage and blocks progress ------------------
  const escalated = service.escalateStage(taskId, {
    index: 1,
    reason: '四条原则里有一条无法落到提纲，需要人来定口径',
  })
  check('升级成功', escalated.ok === true)
  check('环节状态变为 escalated',
    service.findTask(taskId).stages[0].status === 'escalated')
  const startBlocked = (() => {
    try {
      service.startTask(taskId)
      return { ok: true }
    } catch (error) {
      return { ok: false, message: String(error.message) }
    }
  })()
  check('升级后不能再开工', startBlocked.ok === false)
  const acceptBlocked = (() => {
    try {
      service.acceptStage(taskId, { index: 1, reviewer: 'x', verdictId: 'manual-02' })
      return { ok: true }
    } catch (error) {
      return { ok: false, message: String(error.message) }
    }
  })()
  check('升级后不能直接验收', acceptBlocked.ok === false)
  const reviewBlocked = await (async () => {
    try {
      await service.reviewStage(taskId, { index: 1 })
      return { ok: true }
    } catch (error) {
      return { ok: false, message: String(error.message) }
    }
  })()
  check('升级后不能继续评审', reviewBlocked.ok === false)
  check('任务视图暴露升级信息',
    service.taskView(service.findTask(taskId)).escalatedStage?.index === 1)

  // Advance must not silently un-park an escalated stage: that was a real bug —
  // accepting the previous stage flipped the escalated one back to `running`.
  service.resolveEscalation(taskId, { index: 1, reason: '先恢复，用于验证推进不会撤销升级' })
  service.escalateStage(taskId, { index: 2, reason: '第 2 环材料来源存疑，需要人工确认是否可用' })
  check('第 2 环已升级',
    service.findTask(taskId).stages[1].status === 'escalated')
  service.completeStage(taskId, {
    index: 1,
    summary: '重写后的调研方案：目标编号 1-3 与四条原则落地做法齐全，证据清单覆盖六个分节。',
    artifacts: [{ path: artifact }],
  })
  const advanced = service.acceptStage(taskId, {
    index: 1,
    reviewer: 'test-reviewer',
    verdictId: 'manual-gate-02',
  })
  check('推进时不会把已升级的环节改回 running',
    advanced.task.stages[1].status === 'escalated',
    advanced.task.stages[1].status)
  check('推进被升级挡住时记下 blocked 事件',
    (service.findTask(taskId).events ?? []).some(entry => entry.kind === 'blocked'))

  // --- resolving returns the stage to work -----------------------------
  // (stage 1 was already resolved above; this checks stage 2's escalation.)
  service.resolveEscalation(taskId, {
    index: 2,
    reason: '人工确认材料来源可用，继续采集',
  })
  check('处理升级后回到 running',
    service.findTask(taskId).stages[1].status === 'running')
  check('处理升级后清空升级标记',
    service.findTask(taskId).stages[1].escalation === null)
  check('处理升级不额外消耗重做次数',
    service.findTask(taskId).stages[1].attempts === 0,
    String(service.findTask(taskId).stages[1].attempts))

  // --- attempts are capped too ----------------------------------------
  // Stage 1 is currently `accepted` with attempts=1, so each round must reopen
  // (force, because it is accepted) before it can be completed again.
  for (let round = 0; round < 2; round += 1) {
    service.reopenStage(taskId, {
      index: 1,
      reason: `第 ${round + 2} 次重做：目标编号与结论仍然对不上`,
      force: true,
    })
    service.completeStage(taskId, {
      index: 1,
      summary: `第 ${round + 2} 次产出：重写调研目标编号与四条原则的落地做法，证据清单同步更新到六节。`,
      artifacts: [{ path: artifact }],
    })
  }
  const attemptsNow = service.findTask(taskId).stages[0].attempts
  check('重做次数累计到上限 3', attemptsNow === 3, String(attemptsNow))
  const overLimit = (() => {
    try {
      service.reopenStage(taskId, { index: 1, reason: '第四次重做，理由同样要给够十个字' })
      return { ok: true }
    } catch (error) {
      return { ok: false, message: String(error.message) }
    }
  })()
  check('超过重做上限被拒', overLimit.ok === false && /升级/.test(overLimit.message), overLimit.message)

  // --- the gate log records every decision ------------------------------
  const gateLog = (() => {
    try {
      return readFileSync(join(folder, '.research', 'gate.log.jsonl'), 'utf8')
        .split('\n').filter(Boolean).map(line => JSON.parse(line))
    } catch {
      return []
    }
  })()
  const actions = new Set(gateLog.map(entry => entry.action))
  check('门禁日志记下了 review', actions.has('review'), [...actions].join(','))
  check('门禁日志记下了 accept', actions.has('accept'))
  check('门禁日志记下了 reopen', actions.has('reopen'))
  check('门禁日志记下了 escalate', actions.has('escalate'))
  check('门禁日志记下了 resolve', actions.has('resolve'))
} finally {
  rmSync(dir, { recursive: true, force: true })
  rmSync(folder, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nSTAGE GATES OK' : `\nSTAGE GATES FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
