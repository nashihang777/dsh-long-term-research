/**
 * Who is allowed to skip a stage.
 *
 *   node test/skip-policy.mjs
 *
 * A judge found the completion rule defined two ways: "十个环节全部 accepted 才结束" and, in the
 * protocol appended to every workflow, "accepted 或 skipped 才算完成". The second one was also
 * what the code did, so W10's "不允许 skipped" was documentation only.
 *
 * The fix is a machine-readable policy: `stagePolicy.skipPolicy`.
 *   - 'counts' (default): a skipped stage counts as done — the historical behaviour;
 *   - 'escalates': the skip action itself fails, so a skipped stage cannot exist.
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

const dir = mkdtempSync(join(tmpdir(), 'rw-skip-'))
const service = new ResearchService({
  store: openStore(mkdtempSync(join(dir, 'store-')), seed),
  config: {},
  version: 'test',
  getLlm: () => undefined,
  getDefaultSelection: () => undefined,
  getCredentials: () => undefined,
})
service.updateSettings({ enabledGroups: seed.GROUPS.map(group => group.key) })

function makeTask(workflowKey, name) {
  const folder = mkdtempSync(join(dir, name + '-'))
  const workflow = service.db.workflows.find(item => item.key === workflowKey)
  const entry = {}
  for (const input of workflow.entryInputs ?? []) {
    if (input.required === true) entry[input.key] = `占位-${input.key}`
  }
  const created = service.createTask({ name, folder, workflowId: workflow.id, entry, retrieval: { mode: 'fresh' } })
  return service.findTask(created.taskId)
}

/** Put stage 1 in `done` so the accept gate is reachable at all. */
function finishStage(task, index = 1) {
  const stage = task.stages.find(item => item.index === index)
  stage.status = 'done'
  stage.summary = '完成第 1 环：占位摘要足够长以便通过摘要长度检查。'
  service.save()
  return stage
}

try {
  // --- the strict workflow refuses the action -----------------------
  {
    const task = makeTask('litreview', '综述任务')
    finishStage(task)
    const error = (() => {
      try {
        service.acceptStage(task.id, { index: 1, reviewer: 'audit', verdictId: 'audit-1', skip: true, reason: '这一环先跳过，理由写够十个字以上' })
        return null
      } catch (err) { return String(err.message ?? err) }
    })()
    check('skipPolicy=escalates 的工作流拒绝 skip', error !== null, String(error))
    check('拒绝后环节仍是 done，不会被改成 skipped',
      service.findTask(task.id).stages[0].status === 'done',
      service.findTask(task.id).stages[0].status)
  }

  // --- the default workflow still allows it -------------------------
  {
    const task = makeTask('w1', '想法任务')
    finishStage(task)
    const result = (() => {
      try {
        service.acceptStage(task.id, { index: 1, reviewer: 'audit', verdictId: 'audit-1', skip: true, reason: '这一环先跳过，理由写够十个字以上' })
        return null
      } catch (err) { return String(err.message ?? err) }
    })()
    check('默认工作流仍允许 skip', result === null, String(result))
    check('默认工作流里 skipped 记为通过',
      service.findTask(task.id).stages[0].status === 'skipped',
      service.findTask(task.id).stages[0].status)
  }

  // --- the contracts themselves must not contradict each other -------
  {
    const read = workflow => String(workflow.contracts?.exit ?? '')
    const lit = read(service.db.workflows.find(item => item.key === 'litreview'))
    check('通用协议不再无条件把 skipped 当成完成',
      lit.includes('完成态只有一种') && lit.includes('skipPolicy') && lit.includes('取 counts（默认）时 skipped 视同通过'),
      lit.slice(0, 120))
    check('W10 的 exit 指向策略而不是口头约定',
      lit.includes("skipPolicy 为 escalates") && lit.includes('skip 动作会被插件直接拒绝'),
      'W10 仍在用 SKILL_LOG 之类的人工约定')
    check('W10 的 stagePolicy 里确实声明了 escalates',
      service.db.workflows.find(item => item.key === 'litreview')?.stagePolicy?.skipPolicy === 'escalates')
    check('W1 保持默认策略（counts 或未声明）',
      ['counts', undefined].includes(service.db.workflows.find(item => item.key === 'w1')?.stagePolicy?.skipPolicy))
  }

  // --- completion still follows the policy ---------------------------
  {
    // A strict task with one skipped stage cannot exist through the gate, so the only way to
    // reach `completed` is every stage accepted. Prove the task stays open after a refusal.
    const task = makeTask('litreview', '综述任务二')
    finishStage(task)
    try { service.acceptStage(task.id, { index: 1, reviewer: 'audit', verdictId: 'audit-1', skip: true, reason: '这一环先跳过，理由写够十个字以上' }) } catch { /* expected */ }
    check('被拒的跳过不会推进任务', service.findTask(task.id).status !== 'completed',
      service.findTask(task.id).status)
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nSKIP POLICY OK' : `\nSKIP POLICY FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
