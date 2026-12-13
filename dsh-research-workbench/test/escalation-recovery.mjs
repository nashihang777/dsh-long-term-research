/**
 * Recovering a task that escalated.
 *
 *   node test/escalation-recovery.mjs
 *
 * A real task froze at stage 4: it had escalated, and neither button helped. "退回重做" was
 * refused by the service whenever an escalation was open; "处理升级" cleared the flag but
 * started no worker, so the task sat at `running` with nothing running. Each of the three
 * buttons is tested by its effect on the task and on the run, not by its label.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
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

const dir = mkdtempSync(join(tmpdir(), 'rw-esc-'))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let driveCalls = 0

const service = new ResearchService({
  store: openStore(mkdtempSync(join(dir, 'store-')), seed),
  config: {},
  version: 'test',
  getLlm: () => undefined,
  getDefaultSelection: () => ({ provider: 'stub', model: 'stub-model' }),
  getCredentials: () => undefined,
  // The runner is what a retry is supposed to restart. Counting calls proves it was started,
  // without spending a real agent turn.
  runExecutor: async () => {
    driveCalls += 1
    return { ok: true, stopped: 'idle', tookMs: 1, assistantText: '', toolCalls: 0 }
  },
})
service.updateSettings({ enabledGroups: seed.GROUPS.map(group => group.key) })

/** A task whose stage 1 is accepted, stage 2 escalated, and that has been started before. */
function escalatedTask(name) {
  const folder = mkdtempSync(join(dir, name + '-'))
  const workflow = service.db.workflows.find(item => item.key === 'w1')
  const entry = {}
  for (const input of workflow.entryInputs ?? []) {
    if (input.required === true) entry[input.key] = `占位-${input.key}`
  }
  const created = service.createTask({ name, folder, workflowId: workflow.id, entry, retrieval: { mode: 'fresh' } })
  const task = service.findTask(created.taskId)
  task.stages[0].status = 'accepted'
  task.stages[0].summary = '完成第 1 环：占位摘要足够长以便通过检查。'
  task.stages[0].endedAt = new Date().toISOString()
  task.stages[1].status = 'escalated'
  task.stages[1].attempts = 3
  task.stages[1].escalation = { at: new Date().toISOString(), reason: '重做次数已用尽（3/3）', by: 'runner' }
  task.status = 'running'
  task.startedAt = new Date().toISOString()
  // A started task has been confirmed once; a re-validation may have dropped the flag, which
  // is what made the old recovery impossible.
  task.preflight = { at: new Date().toISOString(), ok: true, checks: [] }
  service.save()
  return task
}

/** Let the detached loop take its first step, then park it so the next case starts clean. */
async function settle(taskId) {
  await sleep(60)
  try { service.stopRun(taskId) } catch { /* not running */ }
  await sleep(60)
}

try {
  // --- the old path really was broken, and stays restricted --------------
  {
    const task = escalatedTask('旧路径')
    const error = (() => {
      try { service.reopenStage(task.id, { index: 2, reason: '退回本环节重做一次试试看' }); return null }
      catch (err) { return String(err.message ?? err) }
    })()
    check('升级态下普通的退回重做仍被拒绝（没有偷偷放宽）', error !== null, String(error))
  }

  // --- 1. retry without reopening --------------------------------------
  {
    const task = escalatedTask('重试不退回')
    const before = driveCalls
    const result = service.retryAfterEscalation(task.id, { index: 2, reason: '上次是超时，环境原因，不是做错了', reopen: false })
    const after = service.findTask(task.id)
    check('重试不退回：升级被清除', after.stages[1].escalation === null)
    check('重试不退回：环节回到执行态', after.stages[1].status === 'running', after.stages[1].status)
    check('重试不退回：不消耗重做次数', after.stages[1].attempts === 3, String(after.stages[1].attempts))
    check('重试不退回：真的启动了自动执行', result.resumed === true || driveCalls > before,
      JSON.stringify({ resumed: result.resumed, driveCalls, before }))
    check('重试不退回：历史里记了原因',
      (after.stages[1].history ?? []).some(item => item.retry === true && item.reopen === false))
    await settle(task.id)
  }

  // --- 2. retry with a reopen ------------------------------------------
  {
    const task = escalatedTask('重试退回')
    const result = service.retryAfterEscalation(task.id, { index: 2, reason: '这次换个思路重做本环节', reopen: true })
    const after = service.findTask(task.id)
    check('重试退回：升级被清除', after.stages[1].escalation === null)
    check('重试退回：重做次数清零重新计数', after.stages[1].attempts === 0, String(after.stages[1].attempts))
    check('重试退回：历史记下清零前用了几次',
      (after.stages[1].history ?? []).some(item => item.reopen === true && item.attemptsResetFrom === 3),
      JSON.stringify((after.stages[1].history ?? []).slice(-1)))
    check('重试退回：真的启动了自动执行', result.resumed === true || service.runs.has(task.id))
    await settle(task.id)
  }

  // --- 3. hand it to the user ------------------------------------------
  {
    const task = escalatedTask('手动处理')
    const before = driveCalls
    const result = service.handleEscalationManually(task.id, { index: 2, reason: '我自己改这一环的文件' })
    const after = service.findTask(task.id)
    check('手动处理：升级被清除', after.stages[1].escalation === null)
    check('手动处理：环节保持进行中，等人来改', after.stages[1].status === 'running', after.stages[1].status)
    check('手动处理：不启动自动执行', driveCalls === before && service.runs.has(task.id) === false,
      JSON.stringify({ driveCalls, before }))
    check('手动处理：返回可继续操作的任务', result.ok === true && result.task?.stages?.[1]?.status === 'running')
  }

  // --- guard rails -----------------------------------------------------
  {
    const task = escalatedTask('参数校验')
    const bad = (() => {
      try { service.retryAfterEscalation(task.id, { index: 2, reason: '太短' }); return null }
      catch (err) { return String(err.message ?? err) }
    })()
    check('理由不足十个字时拒绝（不静默）', bad !== null, String(bad))

    // A stalled task (running, no worker, nothing escalated) can also be restarted — that is
    // the fourth state, found on a real task. The difference is recorded, not hidden.
    const stalled = escalatedTask('停滞任务')
    stalled.stages[1].escalation = null
    stalled.stages[1].status = 'pending'
    service.save()
    const resumedStalled = service.retryAfterEscalation(stalled.id, { index: 2, reason: '任务停在运行态但没有执行器，继续跑' })
    const stalledAfter = service.findTask(stalled.id)
    check('没有升级但任务停滞时也能重试', resumedStalled.ok === true, JSON.stringify(resumedStalled).slice(0, 160))
    check('停滞重试会标出「本次没有可解除的升级」',
      (stalledAfter.stages[1].history ?? []).some(item => item.hadEscalation === false))
    await settle(stalled.id)

    // The gate must still refuse when an executor is running: these are human actions.
    service.executorActing = true
    const gated = (() => {
      try { service.retryAfterEscalation(task.id, { index: 2, reason: '执行器不该能调用这个动作' }); return null }
      catch (err) { return String(err.message ?? err) }
    })()
    service.executorActing = false
    check('执行器不能自己调用恢复动作', gated !== null, String(gated))
  }

  // --- the client offers exactly three buttons in that state ------------
  {
    const text = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    check('界面有三个恢复按钮', ['taskDetail.retryNoReopen', 'taskDetail.retryReopen', 'taskDetail.handleManual']
      .every(key => text.includes(key)), '缺按钮标签')
    check('按钮调用的是真实动作',
      text.includes("'task.escalation.retry'") && text.includes("'task.escalation.manual'"))
    check('不再混用会失败的老动作',
      text.includes("'task.stage.resolve'") === false, '仍在调用处理升级的旧动作')

    // The reason these buttons did nothing for the user: every handler awaited
    // window.prompt, which returns null in DSH's Electron shell without showing anything, so
    // the handler returned at the null check. Not one native dialog may come back.
    const native = text.match(/window\.(prompt|confirm|alert)\(/g) ?? []
    check('不再使用浏览器原生对话框（Electron 里 prompt 直接返回 null）',
      native.length === 0, native.join(', '))
    check('面板自带对话框宿主', text.includes('function DialogHost(') && text.includes('h(DialogHost, null)'))
    check('询问理由走 askReason', text.includes('function askReason(') && text.includes('await askReason({'))
    check('确认删除走 askConfirm', text.includes('function askConfirm(') && text.includes('await askConfirm({'))
    check('对话框在没挂载时立即失败而不是挂死',
      text.includes("if (typeof dialogDeliver !== 'function') { resolve(null); return }"))
    check('对话框强制最短长度', text.includes('const tooShort =') && text.includes('disabled: tooShort'))
  }
} finally {
  try { service.stopRun() } catch { /* no run to stop */ }
  rmSync(dir, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nESCALATION RECOVERY OK' : `\nESCALATION RECOVERY FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
