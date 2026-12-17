/**
 * Autonomous runner test: stage after stage with no human in the loop.
 *
 *   node test/runner.mjs
 *
 * The whole point of this feature is "I go to sleep and it finishes", so the loop
 * must be proven against fakes rather than by watching it once: every path below
 * either advances or stops with a named reason. Nothing may silently pass.
 *
 * No model calls happen here: `runExecutor` and `reviewStage` are stubbed, so these
 * assertions are about the loop's decisions, not about the model's answers.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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

const dir = mkdtempSync(join(tmpdir(), 'rw-run-'))
const folders = []

/** Build a service whose executor writes a real artifact and reports completion. */
function makeService({ script = [], reviewVerdicts = [], onReview = null } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'rw-run-proj-'))
  folders.push(folder)
  const store = openStore(dir, seed)
  const service = new ResearchService({
    store,
    config: {},
    version: 'test',
    getLlm: () => ({ stream: () => (async function* empty() {})() }),
    getDefaultSelection: () => ({ provider: 'stub', model: 'stub-model' }),
    getCredentials: () => undefined,
  })
  service.updateSettings({ enabledGroups: ['core', 'search', 'writing', 'audit'] })

  let driveCalls = 0
  // The stub does what a well-behaved agent does: writes the artifact the audit
  // wants, then reports through the real service methods.
  service.runExecutor = async ({ task, stage }) => {
    driveCalls += 1
    const plan = script[driveCalls - 1] ?? { kind: 'complete' }
    if (plan.kind === 'rate-limited') {
      return { ok: true, stopped: 'idle', rateLimited: true, tookMs: 1 }
    }
    if (plan.kind === 'no-report') {
      return { ok: true, stopped: 'idle', rateLimited: false, tookMs: 1 }
    }
    if (plan.kind === 'executor-fail') {
      return { ok: false, reason: 'mount-failed', tookMs: 1 }
    }
    if (plan.kind === 'throw') throw new Error('executor exploded')
    const file = join(task.folder, `STAGE_${stage.index}.md`)
    writeFileSync(file, `# ${stage.title}\n\n本环节产物，说明做了什么与依据。数字 42 来自台账 A-01。\n`, 'utf8')
    service.completeStage(task.id, {
      index: stage.index,
      summary: `完成第 ${stage.index} 环「${stage.title}」：按技能要求产出文件，写明依据与口径，产物为 STAGE_${stage.index}.md。`,
      artifacts: [{ path: file, note: '本环节产物' }],
    })
    return { ok: true, stopped: 'idle', rateLimited: false, tookMs: 1 }
  }
  let reviewCalls = 0
  service.reviewStage = async (taskId, payload) => {
    reviewCalls += 1
    const verdict = reviewVerdicts[reviewCalls - 1] ?? 'ready'
    if (typeof onReview === 'function') onReview({ taskId, payload, verdict })
    const task = service.findTask(taskId)
    const stage = (task.stages ?? []).find(item => item.index === payload.index)
    stage.reviewRounds = (stage.reviewRounds ?? 0) + 1
    stage.review = {
      at: new Date().toISOString(),
      channel: 'single',
      round: stage.reviewRounds,
      reviewerModel: 'stub-reviewer',
      verdict,
      score: verdict === 'ready' ? 9 : 4,
      weaknesses: verdict === 'ready' ? [] : [{ severity: 'blocking', title: '分析不到位', detail: '缺少规律归纳' }],
      tracePath: `C:\\tmp\\reviews\\review-${reviewCalls}.json`,
    }
    return { review: stage.review, tracePath: stage.review.tracePath }
  }
  service.driveCallCount = () => driveCalls
  service.reviewCallCount = () => reviewCalls
  return service
}

function entryFor(workflow) {
  const entry = {}
  for (const input of workflow.entryInputs ?? []) {
    if (input.required === true) entry[input.key] = `占位-${input.key}`
  }
  return entry
}

/**
 * These runner tests exercise the scheduler, not the loop comparison. Keep their
 * chain identical to the pre-loop W9 so a fake executor that writes one generic
 * artifact per stage is enough. The loop itself is covered by test/loop-compare.mjs.
 */
function stripLoopStages(service, taskId) {
  const task = service.findTask(taskId)
  const loopKeys = new Set(['rh-loop-compare', 'rh-template-autostore'])
  const kept = task.stages.filter(stage => !loopKeys.has(stage.skillKey))
  task.stages = kept.map((stage, index) => ({ ...stage, index: index + 1 }))
  task.workflowSnapshot.skillKeys = task.workflowSnapshot.skillKeys.filter(key => !loopKeys.has(key))
  const signers = task.workflowSnapshot.stagePolicy?.signers
  if (Array.isArray(signers)) task.workflowSnapshot.stagePolicy.signers = signers.slice(0, kept.length)
  // validateTaskPreflight records the snapshot signature as the preflight handle.
  task.workflowSnapshot.signature = JSON.stringify({
    skillKeys: task.workflowSnapshot.skillKeys,
    contracts: {
      review: String(task.workflowSnapshot.contracts.review ?? ''),
      acceptance: String(task.workflowSnapshot.contracts.acceptance ?? ''),
      exit: String(task.workflowSnapshot.contracts.exit ?? ''),
    },
  })
  // Stop syncDraftSnapshot from re-appending the loop stages to the fixture.
  task.contractsEdited = true
  task.loop = null
  return task
}

/** Create, validate and start a task; returns { service, taskId }. */
async function prepare(service, workflowKey = 'survey') {
  const workflow = service.snapshot().workflows.find(item => item.key === workflowKey)
  const folder = folders[folders.length - 1]
  const created = service.createTask({
    name: `runner-${workflowKey}`,
    folder,
    workflowId: workflow.id,
    entry: entryFor(workflow),
  })
  stripLoopStages(service, created.taskId)
  // `validateTaskPreflight` mutates the task it is given and records the report on
  // it, so pass the live object. `runJudge: false` keeps this off the network.
  await service.validateTaskPreflight(service.findTask(created.taskId), { runJudge: false })
  const pre = service.findTask(created.taskId).preflight
  if (pre === null || pre === undefined) throw new Error('preflight was not recorded')
  if (pre.ok !== true) service.acknowledgeRisks(created.taskId)
  service.confirmPreflight(created.taskId)
  service.startTask(created.taskId)
  return { service, taskId: created.taskId }
}

/** Wait for a detached run to finish. */
async function settle(service, taskId, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (service.runStatus(taskId).running === false) return true
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  return false
}

// --- 1. the whole workflow completes with nobody clicking ------------------
{
  const service = makeService()
  const { taskId } = await prepare(service)
  const started = service.startRun(taskId)
  check('startRun 立即返回（不阻塞调用方）', started.ok === true && started.detached === true)
  check('返回时任务已在运行', service.runStatus(taskId).running === true)
  const finished = await settle(service, taskId)
  check('循环在超时前自行结束', finished === true)
  const task = service.findTask(taskId)
  check('六个环节全部 accepted', task.stages.every(stage => stage.status === 'accepted'),
    task.stages.map(stage => stage.status).join(','))
  check('任务状态变为 completed', task.status === 'completed', task.status)
  check('运行记录写明 completed', task.run?.stopReason === 'completed', task.run?.stopReason)
  check('记录完成的环节数等于总环节数',
    task.run?.stagesDone === task.stages.length, String(task.run?.stagesDone))
  // W9 declares audit,audit,review,review,review,audit → three reviews.
  const reviewStages = task.workflowSnapshot.stagePolicy.signers.filter(signer => signer === 'review').length
  check(`只对声明的 ${reviewStages} 个内容环节做评审（不给机械产物花评审额度）`,
    service.reviewCallCount() === reviewStages, String(service.reviewCallCount()))
  check('每个环节都被驱动了一次',
    service.driveCallCount() === task.stages.length, String(service.driveCallCount()))
}

// --- 2. a rejecting review causes a rewrite, then passes ------------------
{
  // Stage 3 is the first content stage; reject once, then accept.
  const service = makeService({ reviewVerdicts: ['needs-work', 'ready', 'ready', 'ready'] })
  const { taskId } = await prepare(service)
  service.startRun(taskId)
  await settle(service, taskId)
  const task = service.findTask(taskId)
  check('评审不过后重做并最终完成', task.status === 'completed', task.status)
  check('重做被记在被退回的环节上',
    task.stages.some(stage => (stage.attempts ?? 0) > 0),
    task.stages.map(stage => stage.attempts).join(','))
  check('重做历史写明了评审理由',
    task.stages.some(stage => (stage.history ?? []).some(entry => /评审/.test(String(entry.reason)))))
}

// --- 3. escalate verdict parks the stage and stops the run ---------------
{
  const service = makeService({ reviewVerdicts: ['escalate'] })
  const { taskId } = await prepare(service)
  service.startRun(taskId)
  await settle(service, taskId)
  const task = service.findTask(taskId)
  const parked = task.stages.find(stage => stage.status === 'escalated')
  check('评审要求人工时环节被升级', parked !== undefined,
    task.stages.map(stage => stage.status).join(','))
  check('升级即停止整轮执行', task.run?.stopReason === 'escalated', task.run?.stopReason)
  check('停止后不是完成状态', task.status !== 'completed', task.status)
  check('升级原因写明了评审裁决', /verdict|escalate|人工/.test(String(parked?.escalation?.reason ?? '')),
    parked?.escalation?.reason)
}

// --- 4. an agent that never reports burns attempts, then parks -----------
{
  const service = makeService({ script: Array.from({ length: 12 }, () => ({ kind: 'no-report' })) })
  const { taskId } = await prepare(service)
  service.startRun(taskId)
  await settle(service, taskId, 15000)
  const task = service.findTask(taskId)
  const first = task.stages[0]
  check('不回报的环节被反复重做直到用尽', (first.attempts ?? 0) >= 1, String(first.attempts))
  check('用尽后升级人工而不是无限重试', first.status === 'escalated' || task.run?.stopReason === 'attempts-exhausted',
    `${first.status} / ${task.run?.stopReason}`)
  check('重试次数有上限（没有跑满 maxStages）', service.driveCallCount() <= 6, String(service.driveCallCount()))
}

// --- 5. a rate limit backs off instead of failing the run ---------------
{
  const service = makeService({
    script: [{ kind: 'rate-limited' }, { kind: 'complete' }, { kind: 'complete' }, { kind: 'complete' },
      { kind: 'complete' }, { kind: 'complete' }, { kind: 'complete' }],
  })
  const { taskId } = await prepare(service)
  const runs = service.startRun(taskId, { backoffMs: 20 })
  check('限流时仍然启动成功', runs.ok === true)
  await settle(service, taskId, 15000)
  const task = service.findTask(taskId)
  check('限流后重试并完成工作流', task.status === 'completed', `${task.status} / ${task.run?.stopReason}`)
  check('限流没有被当作失败', task.run?.stopReason !== 'rate-limited', task.run?.stopReason)
}

// --- 6. executor failure stops the run with a named reason --------------
{
  const service = makeService({ script: [{ kind: 'executor-fail' }] })
  const { taskId } = await prepare(service)
  service.startRun(taskId)
  await settle(service, taskId)
  const task = service.findTask(taskId)
  check('执行器起不来时停止并写明原因',
    String(task.run?.stopReason ?? '').startsWith('executor:'), task.run?.stopReason)
  check('没有把没做过的环节标成 accepted',
    task.stages.every(stage => stage.status !== 'accepted'),
    task.stages.map(stage => stage.status).join(','))
}

// --- 7. an executor that throws stops the run ---------------------------
{
  const service = makeService({ script: [{ kind: 'throw' }] })
  const { taskId } = await prepare(service)
  service.startRun(taskId)
  await settle(service, taskId)
  const task = service.findTask(taskId)
  check('执行器抛错时停止并记录错误',
    /error/i.test(String(task.run?.stopReason ?? '')), task.run?.stopReason)
}

// --- 8. stopRun halts it ------------------------------------------------
{
  // A slow stage keeps the run alive long enough to be cancelled.
  const service = makeService()
  let release = null
  service.runExecutor = async ({ task, stage }) => {
    await new Promise(resolve => { release = resolve })
    return { ok: true, stopped: 'idle', rateLimited: false, tookMs: 1 }
  }
  const { taskId } = await prepare(service)
  service.startRun(taskId, { backoffMs: 10 })
  await new Promise(resolve => setTimeout(resolve, 40))
  check('停止前任务确实在跑', service.runStatus(taskId).running === true)
  const stopped = service.stopRun(taskId)
  check('stopRun 接受请求', stopped.ok === true, stopped.reason)
  if (typeof release === 'function') release()
  await settle(service, taskId, 10000)
  const task = service.findTask(taskId)
  check('停止原因记为 cancelled', task.run?.stopReason === 'cancelled', task.run?.stopReason)
  check('停止后没有环节被误标为 accepted',
    task.stages.every(stage => stage.status !== 'accepted'),
    task.stages.map(stage => stage.status).join(','))
}

// --- 9. a second start is refused --------------------------------------
{
  const service = makeService({ script: Array.from({ length: 12 }, () => ({ kind: 'no-report' })) })
  const { taskId } = await prepare(service)
  service.startRun(taskId, { backoffMs: 10 })
  const second = service.startRun(taskId, { backoffMs: 10 })
  check('同一任务不能并发起两轮', second.ok === false && second.reason === 'already-running', second.reason)
  service.stopRun(taskId)
  await settle(service, taskId, 10000)
}

// --- 10. the runner never accepts without an audit ----------------------
{
  // An executor that reports completion but writes no file: the audit must fail,
  // so the stage may not reach accepted.
  const service = makeService()
  service.runExecutor = async ({ task, stage }) => {
    service.completeStage(task.id, {
      index: stage.index,
      summary: '声称完成，但没有写任何文件，也没有可核对的产物路径。',
      artifacts: [],
    })
    return { ok: true, stopped: 'idle', rateLimited: false, tookMs: 1 }
  }
  const { taskId } = await prepare(service)
  service.startRun(taskId, { rateLimited: 0 })
  await settle(service, taskId, 15000)
  const task = service.findTask(taskId)
  check('没有产物的环节不会被 accepted',
    task.stages.every(stage => stage.status !== 'accepted'),
    task.stages.map(stage => `${stage.index}:${stage.status}`).join(','))
  check('审计失败会重做或升级，不会前进到下一环',
    task.stages[1]?.status === 'pending' || task.stages[1]?.status === undefined,
    String(task.stages[1]?.status))
}

// --- 11. a restart clears the stale running marker ----------------------
{
  // Simulate a process restart: the marker says running, but no loop exists.
  const service = makeService()
  const { taskId } = await prepare(service)
  const task = service.findTask(taskId)
  task.run = { state: 'running', startedAt: new Date().toISOString(), finishedAt: null, stopReason: null, stagesDone: 0 }
  service.save()
  check('恢复前标记是 running', service.findTask(taskId).run?.state === 'running')
  const recovered = service.recoverInterruptedRuns()
  check('重启后清理了残留标记', recovered === 1, String(recovered))
  const after = service.findTask(taskId)
  check('残留标记被改为 stopped', after.run?.state === 'stopped', after.run?.state)
  check('停止原因写明是中断', after.run?.stopReason === 'interrupted', after.run?.stopReason)
  check('再次恢复时无事可做', service.recoverInterruptedRuns() === 0)
}

// --- 12. the runner refuses to accept a stage its own review rejected ------
{
  // Reproduces a real failure: an executor agent called review_stage, got
  // `needs-work`, then called accept_stage itself. The runner must never let a
  // rejected content stage reach accepted.
  const service = makeService({ reviewVerdicts: Array.from({ length: 12 }, () => 'needs-work') })
  const { taskId } = await prepare(service)
  service.startRun(taskId, { backoffMs: 10 })
  await settle(service, taskId, 20000)
  const task = service.findTask(taskId)
  const contentStage = task.stages[2]
  check('评审一直是 needs-work 时第 3 环不会 accepted',
    contentStage.status !== 'accepted', contentStage.status)
  check('用尽重做后升级人工', contentStage.status === 'escalated', contentStage.status)
  check('未被评审通过就通过的内容环节数为零',
    task.stages.filter(stage => stage.status === 'accepted' && stage.review?.verdict === 'needs-work').length === 0,
    task.stages.map(stage => `${stage.index}:${stage.status}/${stage.review?.verdict ?? '-'}`).join(' '))
}

// --- 13. an executor cannot sign off its own stage -----------------------
{
  // The real incident: the stage-4 agent called review_stage (needs-work) and then
  // accept_stage, bypassing the runner. The service must refuse gate actions while
  // the executor is acting; only complete_stage / escalate_stage are its business.
  const service = makeService()
  const { taskId } = await prepare(service)
  const attempted = []
  service.runExecutor = async ({ task, stage }) => {
    const file = join(task.folder, `GATE_${stage.index}.md`)
    writeFileSync(file, `# ${stage.title}\n\n内容内容内容内容内容内容内容内容内容。数字 42 来自台账 A-01。\n`, 'utf8')
    service.completeStage(task.id, {
      index: stage.index,
      summary: `完成第 ${stage.index} 环：产出文件并写明依据与口径，产物为 GATE_${stage.index}.md。`,
      artifacts: [{ path: file }],
    })
    // Now try to sign itself off, the way the real agent did. reviewStage is
    // stubbed in this harness, so its guard is checked through the shared method
    // below; the other four are the real service methods.
    for (const action of ['audit_stage', 'review_stage', 'accept_stage', 'reopen_stage', 'resolve_escalation']) {
      try {
        if (action === 'audit_stage') service.auditStage(task.id, stage.index)
        else if (action === 'review_stage') service.assertNotExecutor('review_stage')
        else if (action === 'accept_stage') service.acceptStage(task.id, { index: stage.index, reviewer: 'self', verdictId: 'self-1' })
        else if (action === 'reopen_stage') service.reopenStage(task.id, { index: stage.index, reason: '自我放行尝试，理由足够长' })
        else service.resolveEscalation(task.id, { index: stage.index, reason: '自我放行尝试，理由足够长' })
        attempted.push(`${action}:allowed`)
      } catch (error) {
        attempted.push(`${action}:refused`)
      }
    }
    return { ok: true, stopped: 'idle', rateLimited: false, tookMs: 1 }
  }
  service.startRun(taskId)
  await settle(service, taskId, 20000)
  const refused = attempted.filter(item => item.endsWith(':refused')).length
  check('执行期间自签的动作全部被拒', refused === attempted.length && attempted.length > 0,
    attempted.join(' '))
  const task = service.findTask(taskId)
  check('执行者没有把自己签成 accepted（self 签收不存在）',
    task.stages.every(stage => stage.verdict?.reviewer !== 'self'),
    task.stages.map(stage => stage.verdict?.reviewer ?? '-').join(','))
  check('工作流仍由插件正常跑完', task.status === 'completed', `${task.status} / ${task.run?.stopReason}`)
}

// --- 14. a broken review channel must not spend the stage's retries -------
{
  // Real incident: a stray comma in the reviewer's JSON reopened stage 5 for the
  // third and last time. Formatting noise is the channel's fault, not the worker's.
  const service = makeService()
  service.reviewStage = async () => {
    throw new Error('校验子智能体返回的 JSON 无法解析（Expected , or ] after array element）')
  }
  const { taskId } = await prepare(service)
  service.startRun(taskId)
  await settle(service, taskId, 20000)
  const task = service.findTask(taskId)
  const contentStage = task.stages[2]
  check('评审通道坏了就停下并写明原因',
    String(task.run?.stopReason ?? '').startsWith('review-channel-failed'), task.run?.stopReason)
  check('评审通道故障不消耗执行者的重做次数',
    (contentStage.attempts ?? 0) === 0, String(contentStage.attempts))
  check('环节的成果没有被丢弃',
    contentStage.status === 'done' || contentStage.status === 'accepted', contentStage.status)
}

for (const folder of folders) rmSync(folder, { recursive: true, force: true })
rmSync(dir, { recursive: true, force: true })

console.log(failures === 0 ? '\nRUNNER OK' : `\nRUNNER FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
