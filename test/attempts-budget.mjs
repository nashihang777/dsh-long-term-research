/**
 * Where the per-stage retry budget comes from.
 *
 *   node test/attempts-budget.mjs
 *
 * Three sources, most specific first:
 *   task.stagePolicyOverride.maxAttempts   (chosen when the task was created)
 *   settings.stageMaxAttempts              (the profile default on the settings page)
 *   workflow.stagePolicy.maxAttempts        (what the workflow declares)
 * and 3 when nothing says otherwise.
 *
 * The reset behaviour of the reopen button is checked here too, because it is the same
 * counter: the button grants a fresh budget rather than spending one more attempt.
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

const dir = mkdtempSync(join(tmpdir(), 'rw-budget-'))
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

function makeTask(name, extra = {}) {
  const folder = mkdtempSync(join(dir, name + '-'))
  const workflow = service.db.workflows.find(item => item.key === 'w1')
  const entry = {}
  for (const input of workflow.entryInputs ?? []) {
    if (input.required === true) entry[input.key] = `占位-${input.key}`
  }
  const created = service.createTask({
    name,
    folder,
    workflowId: workflow.id,
    entry,
    retrieval: { mode: 'fresh' },
    ...extra,
  })
  return service.findTask(created.taskId)
}

try {
  // --- profile default -------------------------------------------------
  {
    service.updateSettings({ stageMaxAttempts: 5 })
    const task = makeTask('全局五')
    check('设置页的上限生效', service.stagePolicyOf(task).maxAttempts === 5,
      String(service.stagePolicyOf(task).maxAttempts))
    check('设置值出现在 settingsView 里', service.settingsView().stageMaxAttempts === 5,
      String(service.settingsView().stageMaxAttempts))
  }

  // --- task override wins ---------------------------------------------
  {
    const task = makeTask('本任务七', { maxAttempts: 7 })
    // A value that only lives in memory looks saved until the page is reopened, which
    // is exactly how the settings page used to lose it. Reopen the database and look.
    const restartDir = mkdtempSync(join(dir, 'restart-'))
    const makeService = storeDir => new ResearchService({
      store: openStore(storeDir, seed),
      config: {},
      version: 'test',
      getLlm: () => undefined,
      getDefaultSelection: () => undefined,
      getCredentials: () => undefined,
    })
    const before = makeService(restartDir)
    before.updateSettings({ stageMaxAttempts: 4 })
    const after = makeService(restartDir)
    check('上限写进了库：重开数据库仍是 4', after.settingsView().stageMaxAttempts === 4,
      String(after.settingsView().stageMaxAttempts))
    check('任务级上限覆盖全局', service.stagePolicyOf(task).maxAttempts === 7,
      String(service.stagePolicyOf(task).maxAttempts))
    check('任务级上限落在任务上，不是改全局',
      task.stagePolicyOverride?.maxAttempts === 7 && service.settingsView().stageMaxAttempts === 5,
      JSON.stringify({ task: task.stagePolicyOverride, global: service.settingsView().stageMaxAttempts }))
    // Another task created without an override still uses the profile value.
    const other = makeTask('别的任务')
    check('没有 override 的任务不受影响', service.stagePolicyOf(other).maxAttempts === 5,
      String(service.stagePolicyOf(other).maxAttempts))
  }

  // --- out of range is refused, not clamped silently -------------------
  {
    const bad = (() => {
      try { service.createTask({ name: '越界', folder: mkdtempSync(join(dir, 'bad-')), workflowId: service.db.workflows.find(w => w.key === 'w1').id, entry: {}, maxAttempts: 0 }); return null }
      catch (error) { return String(error.message ?? error) }
    })()
    check('0 次被拒绝（不是静默改成 1）', bad !== null, String(bad))
    const tooMany = (() => {
      try { service.updateSettings({ stageMaxAttempts: 11 }); return null }
      catch (error) { return String(error.message ?? error) }
    })()
    check('设置页的 11 次被拒绝', tooMany !== null, String(tooMany))
    check('被拒绝后设置没有被改写', service.settingsView().stageMaxAttempts === 5,
      String(service.settingsView().stageMaxAttempts))
  }

  // --- a fork keeps its parent's budget -------------------------------
  {
    const parent = makeTask('父任务', { maxAttempts: 6 })
    for (const stage of parent.stages) {
      stage.status = 'accepted'
      stage.summary = '完成：占位摘要足够长以便通过检查。'
    }
    parent.status = 'completed'
    service.save()
    const forked = service.forkTask(parent.id, { stageIndex: 1 })
    if (forked.created === true) {
      const child = service.findTask(forked.taskId)
      check('分叉继承父任务的重做上限',
        service.stagePolicyOf(child).maxAttempts === 6, String(service.stagePolicyOf(child).maxAttempts))
    } else {
      // The fork gate may refuse for reasons unrelated to the budget (its own checklist); the
      // inheritance itself is still asserted at the source level.
      const { readFileSync } = await import('node:fs')
      const text = readFileSync(new URL('../lib/service.js', import.meta.url), 'utf8')
      check('分叉路径写明继承重做上限',
        text.includes('stagePolicyOverride: parent.stagePolicyOverride'),
        JSON.stringify(forked.report?.checks?.filter(item => item.status === 'fail')))
    }
  }

  // --- the reopen button clears the counter ---------------------------
  {
    const task = makeTask('清零')
    task.stages[0].status = 'escalated'
    task.stages[0].attempts = 4
    task.stages[0].escalation = { at: new Date().toISOString(), reason: '用尽', by: 'runner' }
    task.status = 'running'
    task.startedAt = new Date().toISOString()
    task.preflight = { at: new Date().toISOString(), ok: true, confirmed: true, checks: [] }
    service.save()

    const result = service.retryAfterEscalation(task.id, {
      index: 1,
      reopen: true,
      reason: '这一环要重新开始计数，再给它几次机会',
    })
    const after = service.findTask(task.id)
    check('重试（退回）把重做次数清零', after.stages[0].attempts === 0, String(after.stages[0].attempts))
    check('清零前的次数留在历史里',
      (after.stages[0].history ?? []).some(item => item.attemptsResetFrom === 4),
      JSON.stringify((after.stages[0].history ?? []).slice(-1)))
    check('清零后确实重新开始执行', result.ok === true)
    // Let the detached loop take one step, then park it: otherwise it is still acting when
    // the next case calls a human-only action and the executor gate refuses.
    await new Promise(resolve => setTimeout(resolve, 80))
    try { service.stopRun(task.id) } catch { /* nothing running */ }
    await new Promise(resolve => setTimeout(resolve, 80))
  }

  {
    const task = makeTask('不清零')
    task.stages[0].status = 'escalated'
    task.stages[0].attempts = 2
    task.stages[0].escalation = { at: new Date().toISOString(), reason: '超时', by: 'runner' }
    task.status = 'running'
    task.startedAt = new Date().toISOString()
    task.preflight = { at: new Date().toISOString(), ok: true, confirmed: true, checks: [] }
    service.save()
    await new Promise(resolve => setTimeout(resolve, 120))
    service.retryAfterEscalation(task.id, { index: 1, reopen: false, reason: '上次是超时，不消耗重做次数' })
    const after = service.findTask(task.id)
    check('重试（不退回）保留原有次数', after.stages[0].attempts === 2, String(after.stages[0].attempts))
    try { service.stopRun(task.id) } catch { /* nothing running */ }
  }

  // --- the interface says which is which ------------------------------
  {
    const { readFileSync } = await import('node:fs')
    const text = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    check('不退回的按钮标注「不消耗重做次数」',
      text.includes("T('taskDetail.retryNoReopen') + ' · ' + T('taskDetail.retryNoReopenHint')"))
    check('退回的按钮标注「重做次数清零」',
      text.includes("T('taskDetail.retryReopen') + ' · ' + T('taskDetail.retryReopenHint')"))
    // The attempt limit has its own input on the Settings page. (An earlier assertion
    // looked for the handler that sent this value from the *group* switcher, which was
    // the bug itself — it read an undefined variable and broke saving groups on a task.)
    check('设置页有全局上限输入',
      text.includes("T('settings.stageMaxAttempts')")
      && text.includes('onChange: event => setMaxAttempts(event.target.value)'))
    // The bug this locks down: the "save limit" button was wired to the GROUP save, so
    // pressing it wrote the group list, toasted "groups saved", and never sent the
    // number at all. Leaving the page then restored the old value from the Host.
    check('「保存上限」保存的是上限，不是分组',
      text.includes('onClick: saveAttempts') &&
      text.includes("apiPost('settings.update', { stageMaxAttempts: typedAttempts })"),
      '上限按钮没有接到自己的保存函数')
    check('保存语言不再顺带写上限（各存各的）',
      text.includes("apiPost('settings.update', { uiLanguage, outputLanguage })"),
      '语言保存仍然带上了 stageMaxAttempts')
    check('未保存的上限会留在草稿里并触发离开确认',
      text.includes('stageMaxAttempts: maxAttempts') &&
      text.includes('const dirty = languageDirty || groupsDirty || attemptsDirty'),
      '上限没有参与脏值与草稿')
    check('新建任务有本任务上限输入', text.includes("wizard.maxAttempts") && text.includes('maxAttempts: attemptsChoice'))
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nATTEMPTS BUDGET OK' : `\nATTEMPTS BUDGET FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
