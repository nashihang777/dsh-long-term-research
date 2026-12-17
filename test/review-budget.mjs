/**
 * What happens when the review budget runs out.
 *
 *   node test/review-budget.mjs
 *
 * A real W10 task stopped with `review-rounds-exhausted`: stage 4 was `done`, its audit had
 * passed, and `reviewRounds` was already at the cap. The retry buttons only reset `attempts`,
 * so the reviewer refused, the runner stopped, and the stage sat at `done` — which looks
 * exactly like "the run finished and now you accept by hand".
 *
 * Three behaviours are pinned here:
 *   1. a retry clears the review counter (otherwise the retry is a no-op);
 *   2. spent rounds + a passing verdict → accept, using the verdict already on record;
 *   3. spent rounds + no passing verdict → escalate, so the recovery buttons apply instead of
 *      leaving a silent dead end.
 */
import { mkdtempSync, rmSync } from 'node:fs'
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

const dir = mkdtempSync(join(tmpdir(), 'rw-rounds-'))
const service = new ResearchService({
  store: openStore(mkdtempSync(join(dir, 'store-')), seed),
  config: {},
  version: 'test',
  getLlm: () => undefined,
  getDefaultSelection: () => ({ provider: 'stub', model: 'stub-model' }),
  getCredentials: () => undefined,
  runExecutor: async () => ({ ok: true, stopped: 'idle', tookMs: 1, assistantText: '' }),
})
service.updateSettings({ enabledGroups: seed.GROUPS.map(group => group.key) })

function makeTask(name) {
  const folder = mkdtempSync(join(dir, name + '-'))
  const workflow = service.db.workflows.find(item => item.key === 'w1')
  const entry = {}
  for (const input of workflow.entryInputs ?? []) {
    if (input.required === true) entry[input.key] = `占位-${input.key}`
  }
  const created = service.createTask({ name, folder, workflowId: workflow.id, entry, retrieval: { mode: 'fresh' } })
  return service.findTask(created.taskId)
}

/** Stage 1 done, audit passed, review rounds spent, with whatever verdict is given. */
function spentStage(name, verdict) {
  const task = makeTask(name)
  const stage = task.stages[0]
  stage.status = 'done'
  stage.summary = '完成第 1 环：占位摘要足够长以便通过摘要检查。'
  stage.endedAt = new Date().toISOString()
  stage.audit = { at: new Date().toISOString(), ok: true, checks: [], warnings: [], stale: [], declaredAssertions: [] }
  stage.reviewRounds = service.stagePolicyOf(task).maxRounds
  stage.review = {
    at: new Date().toISOString(),
    round: stage.reviewRounds,
    verdict,
    reviewerModel: 'stub-reviewer',
    score: verdict === 'ready' ? 9 : 4,
    weaknesses: [],
  }
  task.status = 'running'
  task.startedAt = new Date().toISOString()
  task.preflight = { at: new Date().toISOString(), ok: true, confirmed: true, checks: [] }
  service.save()
  return task
}

try {
  // --- 1. a retry clears the review counter ---------------------------
  {
    const task = spentStage('清零轮次', 'needs-work')
    task.stages[0].status = 'escalated'
    task.stages[0].escalation = { at: new Date().toISOString(), reason: '轮次用尽', by: 'runner' }
    service.save()
    const before = task.stages[0].reviewRounds
    service.retryAfterEscalation(task.id, { index: 1, reopen: false, reason: '重新给这一环评审轮次，再试一次' })
    const after = service.findTask(task.id)
    check('重试清零评审轮次', after.stages[0].reviewRounds === 0, String(after.stages[0].reviewRounds))
    check('清零前的轮次留在历史里',
      (after.stages[0].history ?? []).some(item => item.reviewRoundsResetFrom === before),
      JSON.stringify((after.stages[0].history ?? []).slice(-1)))
    try { service.stopRun(task.id) } catch { /* nothing running */ }
    await new Promise(resolve => setTimeout(resolve, 80))
  }

  // --- 1b. a reviewer that never answers is an infrastructure fault ----
  //
  // Observed on a real task: the audit passed, the reviewer timed out, and the runner
  // reopened the stage three times with the reason "Agent 回合没有产出结论：timeout",
  // spending the executor's retries on a problem the executor did not cause.
  {
    const task = makeTask('评审超时')
    task.stages[0].status = 'done'
    task.stages[0].summary = '完成第 1 环：占位摘要足够长。'
    task.stages[0].audit = { at: new Date().toISOString(), ok: true, checks: [], warnings: [], stale: [], declaredAssertions: [] }
    task.status = 'running'
    task.startedAt = new Date().toISOString()
    service.save()

    const before = Number(task.stages[0].attempts ?? 0)
    // The reviewer fails the way the real one did.
    const original = service.reviewStage
    service.reviewStage = async () => {
      throw new Error('Agent 回合没有产出结论：timeout')
    }
    let result = null
    try {
      result = await service.autoReview(task.id, 1, {})
    } finally {
      service.reviewStage = original
    }
    const after = service.findTask(task.id)
    check('评审超时按基础设施故障处理，不重开环节',
      String(result?.stop ?? '').startsWith('review-agent-failed'), JSON.stringify(result))
    check('评审超时不消耗工作重做次数',
      Number(after.stages[0].attempts ?? 0) === before, String(after.stages[0].attempts))
    check('评审超时不会把环节打回重做',
      after.stages[0].status === 'done', after.stages[0].status)
    check('环节历史里没有新增的退回记录',
      (after.stages[0].history ?? []).every(item => item.reopen !== true),
      JSON.stringify((after.stages[0].history ?? []).slice(-2)))
  }

  // --- 1c. the review has its own deadline ---------------------------
  {
    const { readFileSync: readSource } = await import('node:fs')
    const text = readSource(new URL('../lib/service.js', import.meta.url), 'utf8')
    check('评审调用带自己的超时预算',
      text.includes("purpose: 'research-workbench/review'") && text.includes('timeoutMs: Number(this.db.settings?.reviewTimeoutMs)'),
      '评审仍用执行的默认超时')
    check('评审默认预算不少于十分钟',
      /reviewTimeoutMs\) > 0[\s\S]{0,120}900_000/.test(text), '默认值偏小')
    check('界面解释「审计已过但评审无结论」',
      readSource(new URL('../client.js', import.meta.url), 'utf8').includes('taskDetail.awaitingReview'))
  }

  // --- 2. spent rounds + passing verdict → accepted -------------------
  {
    const task = spentStage('已通过', 'almost')
    const result = await service.autoReview(task.id, 1, {})
    check('轮次用尽但评审已通过时直接接受', result.accepted === true, JSON.stringify(result))
    check('接受时用的是已有裁决的评审者',
      String(result.reviewer ?? '').includes('stub-reviewer'), String(result.reviewer))
  }

  // --- 3. spent rounds + no passing verdict → escalated ---------------
  {
    const task = spentStage('未通过', 'needs-work')
    const result = await service.autoReview(task.id, 1, {})
    const after = service.findTask(task.id)
    check('轮次用尽且评审未通过时升级，而不是静默停下',
      result.stop === 'escalated', JSON.stringify(result))
    check('环节确实被置为 escalated', after.stages[0].status === 'escalated', after.stages[0].status)
    check('升级理由写明轮次用尽',
      String(after.stages[0].escalation?.reason ?? '').length > 0,
      String(after.stages[0].escalation?.reason))
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nREVIEW BUDGET OK' : `\nREVIEW BUDGET FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
