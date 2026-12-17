/**
 * Two execution modes behind one gate, plus the manual debug knobs.
 *
 *   node test/execution-modes.mjs
 *
 * The rule the user asked for: nothing runs until the preflight is confirmed, and
 * after that there are exactly two ways to run — automatic (the plugin drives every
 * stage) or manual (a human accepts each stage, with debug options that let a new
 * workflow be tried out quickly).
 *
 * The debug knobs deliberately defeat gates, so the assertions here are mostly
 * about NOT lying afterwards: a skipped audit, a forced verdict and a skipped stage
 * all have to be visible in the record.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../lib/db.js'
import { ResearchService } from '../lib/service.js'
import * as seed from '../lib/seed/index.js'

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const dir = mkdtempSync(join(tmpdir(), 'rw-modes-'))
const folders = []

function makeService({ stubReview = true } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'rw-modes-proj-'))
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
  service.runExecutor = async ({ task, stage }) => {
    const file = join(task.folder, `S_${stage.index}.md`)
    writeFileSync(file, `# ${stage.title}\n\n本环节产物，写明依据与口径。数字 42 来自台账 A-01。\n`, 'utf8')
    service.completeStage(task.id, {
      index: stage.index,
      summary: `完成第 ${stage.index} 环「${stage.title}」：按技能要求产出文件并写明依据与口径，产物为 S_${stage.index}.md。`,
      artifacts: [{ path: file, note: '产物' }],
    })
    return { ok: true, stopped: 'idle', rateLimited: false, tookMs: 1 }
  }
  if (stubReview) service.reviewStage = async (taskId, payload) => {
    const task = service.findTask(taskId)
    const stage = (task.stages ?? []).find(item => item.index === payload.index)
    stage.reviewRounds = (stage.reviewRounds ?? 0) + 1
    stage.review = {
      at: new Date().toISOString(), channel: 'single', round: stage.reviewRounds,
      reviewerModel: 'stub-reviewer', verdict: 'ready', score: 9, weaknesses: [],
      tracePath: `C:\\tmp\\review-${stage.reviewRounds}.json`,
    }
    return { review: stage.review, tracePath: stage.review.tracePath }
  }
  return { service, folder }
}

async function createTask(service, folder) {
  const workflow = service.snapshot().workflows.find(item => item.key === 'survey')
  const entry = {}
  for (const input of workflow.entryInputs ?? []) {
    if (input.required === true) entry[input.key] = `占位-${input.key}`
  }
  const created = service.createTask({ name: 'modes', folder, workflowId: workflow.id, entry })
  // Strip the W9 loop stages for the manual/auto gate tests: their fake executor
  // writes one generic artifact, which cannot satisfy the loop comparison audit.
  // The loop engine has its own suite (test/loop-compare.mjs).
  const task = service.findTask(created.taskId)
  const loopKeys = new Set(['rh-loop-compare', 'rh-template-autostore'])
  const kept = task.stages.filter(stage => !loopKeys.has(stage.skillKey))
  task.stages = kept.map((stage, index) => ({ ...stage, index: index + 1 }))
  task.workflowSnapshot.skillKeys = task.workflowSnapshot.skillKeys.filter(key => !loopKeys.has(key))
  const signers = task.workflowSnapshot.stagePolicy?.signers
  if (Array.isArray(signers)) task.workflowSnapshot.stagePolicy.signers = signers.slice(0, kept.length)
  task.workflowSnapshot.signature = JSON.stringify({
    skillKeys: task.workflowSnapshot.skillKeys,
    contracts: {
      review: String(task.workflowSnapshot.contracts.review ?? ''),
      acceptance: String(task.workflowSnapshot.contracts.acceptance ?? ''),
      exit: String(task.workflowSnapshot.contracts.exit ?? ''),
    },
  })
  task.contractsEdited = true
  task.loop = null
  await service.validateTaskPreflight(service.findTask(created.taskId), { runJudge: false })
  return created.taskId
}

// --- 1. nothing runs before the preflight is confirmed -------------------
{
  const { service, folder } = makeService()
  const taskId = await createTask(service, folder)
  const pre = service.findTask(taskId).preflight
  check('校验已产生', pre !== null && pre !== undefined)
  check('校验后默认未确认', pre.confirmed !== true)

  const startBlocked = (() => {
    try { service.startTask(taskId); return { ok: true } } catch (error) { return { ok: false, message: String(error.message) } }
  })()
  check('未确认时手动执行被拒', startBlocked.ok === false, startBlocked.message)
  check('拒绝信息要求先确认', /确认/.test(startBlocked.message), startBlocked.message)

  // Automatic mode must refuse at the entry point, not three calls later.
  const runBlocked = service.startRun(taskId)
  check('未确认时自动执行被直接拒绝', runBlocked.ok === false, String(runBlocked.ok))
  check('拒绝原因指明确认这件事', runBlocked.reason === 'unconfirmed', runBlocked.reason)
  check('未确认时没有任何环节开始',
    service.findTask(taskId).stages.every(stage => stage.status === 'pending'),
    service.findTask(taskId).stages.map(stage => stage.status).join(','))
  check('被拒绝后没有留下运行标记',
    service.runStatus(taskId).running === false)
}

// --- 2. confirming unlocks both modes -----------------------------------
{
  const { service, folder } = makeService()
  const taskId = await createTask(service, folder)
  const confirmed = service.confirmPreflight(taskId)
  check('确认成功', confirmed.ok === true)
  check('确认标记落库', service.findTask(taskId).preflight.confirmed === true)
  check('确认写入门禁日志',
    readFileSync(join(folder, '.research', 'gate.log.jsonl'), 'utf8').includes('"confirm"'),
    'gate.log 无 confirm 记录')
  // Manual mode: start one stage by hand.
  const started = service.startTask(taskId)
  check('确认后手动执行可以开始', started.ok === true)
  check('手动模式只启动第一环',
    service.findTask(taskId).stages[0].status === 'running'
    && service.findTask(taskId).stages[1].status === 'pending')
}

// --- 3. automatic mode runs to the end without help --------------------
{
  const { service, folder } = makeService()
  const taskId = await createTask(service, folder)
  service.confirmPreflight(taskId)
  const run = service.startRun(taskId)
  check('确认后自动执行启动', run.ok === true && run.detached === true)
  const deadline = Date.now() + 8000
  while (Date.now() < deadline && service.runStatus(taskId).running === true) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  const task = service.findTask(taskId)
  check('自动模式跑完整个工作流', task.status === 'completed', `${task.status} / ${task.run?.stopReason}`)
  check('六环全部 accepted', task.stages.every(stage => stage.status === 'accepted'),
    task.stages.map(stage => stage.status).join(','))
}

// --- 4. debug options are stored, clamped and stamped ------------------
{
  const { service, folder } = makeService()
  const taskId = await createTask(service, folder)
  service.confirmPreflight(taskId)
  service.setDebugOptions(taskId, { skipAudit: true, maxRounds: 99, maxAttempts: 0, stageTimeoutMs: 5, note: '试新工作流' })
  const debug = service.findTask(taskId).debug
  check('布尔开关被保存', debug.skipAudit === true)
  check('数值被夹到合法区间', debug.maxRounds === 20 && debug.maxAttempts === 1 && debug.stageTimeoutMs === 1000,
    JSON.stringify(debug))
  check('备注被保存', debug.note === '试新工作流')
  check('调试参数写入事件',
    (service.findTask(taskId).events ?? []).some(entry => entry.kind === 'debug'))
  const cleared = service.setDebugOptions(taskId, { skipAudit: null, maxRounds: null, maxAttempts: null, stageTimeoutMs: null, note: null })
  check('清空后 debug 为 null', cleared.debug === null, JSON.stringify(cleared.debug))
  const bad = (() => {
    try { service.setDebugOptions(taskId, { maxRounds: 'abc' }); return { ok: true } } catch (error) { return { ok: false, message: String(error.message) } }
  })()
  check('非数字被拒绝', bad.ok === false, bad.message)
}

// --- 5. a skipped audit is visible, not silent ------------------------
{
  const { service, folder } = makeService()
  const taskId = await createTask(service, folder)
  service.confirmPreflight(taskId)
  service.setDebugOptions(taskId, { skipAudit: true })
  service.startTask(taskId)
  // Report a stage that has no artifacts at all: normally the audit fails.
  service.completeStage(taskId, { index: 1, summary: '调试用：声称完成但没有登记任何产物，也没有写文件。', artifacts: [] })
  const audit = service.auditStage(taskId, 1)
  check('跳过审计时审计记为 skipped', audit.report.skipped === true, JSON.stringify(audit.report))
  check('跳过审计仍写入门禁日志',
    readFileSync(join(folder, '.research', 'gate.log.jsonl'), 'utf8').includes('audit-skipped'))
  check('跳过的审计不会冒充真实检查', (audit.report.checks ?? []).length === 0)
}

// --- 6. a forced verdict is labelled, never sold as a real review ------
{
  // Real reviewStage: the debug branch lives there, so stubbing it would skip it.
  const { service, folder } = makeService({ stubReview: false })
  const taskId = await createTask(service, folder)
  service.confirmPreflight(taskId)
  service.setDebugOptions(taskId, { forceVerdict: 'ready' })
  service.startTask(taskId)
  service.completeStage(taskId, {
    index: 1,
    summary: '调试用：写一份简要方案，含目标编号与四条原则的落地做法，以及分节证据清单。',
    artifacts: [],
  })
  const forced = await service.reviewStage(taskId, { index: 1 })
  check('强制裁决生效', forced.review.verdict === 'ready', forced.review?.verdict)
  check('强制裁决标注为 debug 通道', forced.review.channel === 'debug', forced.review.channel)
  check('强制裁决标注 debug 来源',
    forced.review.debug?.forcedVerdict === true, JSON.stringify(forced.review.debug))
  check('强制裁决不声称独立',
    forced.review.independent === false)
}

// --- 7. startIndex skips earlier stages as skipped, not as done -------
{
  const { service, folder } = makeService()
  const taskId = await createTask(service, folder)
  service.confirmPreflight(taskId)
  service.setDebugOptions(taskId, { startIndex: 3 })
  service.startTask(taskId)
  const task = service.findTask(taskId)
  check('前面的环节被标为 skipped',
    task.stages[0].status === 'skipped' && task.stages[1].status === 'skipped',
    task.stages.map(stage => stage.status).join(','))
  check('跳过的环节写明是调试开关',
    task.stages[0].verdict?.reviewer === 'debug-switch', JSON.stringify(task.stages[0].verdict))
  check('从指定环节开始运行', task.stages[2].status === 'running', task.stages[2].status)
}

// --- 8. the workflow changing revokes confirmation --------------------
{
  const { service, folder } = makeService()
  const taskId = await createTask(service, folder)
  service.confirmPreflight(taskId)
  check('确认已生效', service.findTask(taskId).preflight.confirmed === true)
  const task = service.findTask(taskId)
  service.revokeConfirmation(task)
  service.save()
  check('撤销后回到未确认', service.findTask(taskId).preflight.confirmed === false)
  const blocked = (() => {
    try { service.startTask(taskId); return { ok: true } } catch { return { ok: false } }
  })()
  check('撤销后两种模式都进不去', blocked.ok === false)
}

for (const folder of folders) rmSync(folder, { recursive: true, force: true })
rmSync(dir, { recursive: true, force: true })

console.log(failures === 0 ? '\nEXECUTION MODES OK' : `\nEXECUTION MODES FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
