/**
 * End-to-end checks for the workbench API.
 *
 * Runs against the live plugin's loopback API, uses a scratch folder and removes
 * every task, workflow and skill it creates, so the profile database ends the run
 * exactly as it started.
 */
/** Required entry answers for a workflow, filled with placeholder values. */
function entryFor(workflow) {
  const entry = {}
  for (const input of workflow?.entryInputs ?? []) {
    if (input.required === true) entry[input.key] = `测试占位-${input.key}`
  }
  return entry
}
// The DSH Web port changes between installations; override with RW_API.
const API = process.env.RW_API ?? 'http://127.0.0.1:5412/dsh-research-workbench/api'

/**
 * The auxiliary skills the package ships. Read from the seed so the assertion tracks
 * the package instead of a literal that goes stale.
 */
function seedAuxiliaryKeys() {
  return AUXILIARY_SKILLS.map(skill => skill.key)
}

// Scratch work goes to the OS temp directory, not to wherever this checkout happens to
// sit: a hard-coded personal path in a shared repo leaks the author's disk layout and
// breaks for anyone else.
const FOLDER_ROOT = mkdtempSync(join(tmpdir(), 'rw-e2e-'))

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AUXILIARY_SKILLS } from '../lib/seed/index.js'

const folder = join(FOLDER_ROOT, 'rw-e2e-scratch')
mkdirSync(folder, { recursive: true })

// Everything this suite creates carries a createdAt at or after this instant, so
// cleanup can remove exactly those rows even when an assertion threw earlier.
const STARTED = new Date().toISOString()

async function post(type, payload) {
  const response = await fetch(`${API}/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type, payload: payload ?? {} }),
  })
  const body = await response.json().catch(() => ({}))
  return { status: response.status, ...body }
}

async function get(query) {
  const response = await fetch(`${API}${query}`)
  return response.json()
}

let failures = 0
function check(label, condition, detail) {
  if (condition) {
    console.log(`PASS  ${label}`)
  } else {
    failures += 1
    console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

const cleanup = { tasks: [], workflows: [], skills: [] }
// The settings that existed before this run. Restoring them is the difference between a test
// and an incident: an earlier version hardcoded ['core'] and left real profiles unable to
// start W9/W10, whose skills live in the writing/search/audit groups.
let settingsSnapshot = null

try {
  const state = await get('/state')
  settingsSnapshot = {
    uiLanguage: state.settings.uiLanguage,
    outputLanguage: state.settings.outputLanguage,
    enabledGroups: Array.isArray(state.settings.enabledGroups) ? [...state.settings.enabledGroups] : null,
  }
  const skills = state.skills
  // Only core-group skills are enabled by default, so the generic chains this
  // suite builds must stay inside that group.
  const coreSkills = skills.filter(skill => skill.category === 'core')
  const keyA = coreSkills[0].key
  const keyB = coreSkills[1].key
  const w1 = state.workflows.find(item => item.key === 'w1')

  // --- 1. Chinese names must not collide on the derived workflow key --------
  const first = await post('task.create', { name: '组合甲', folder, skillKeys: [keyA, keyB], workflowName: '我的组合' })
  const second = await post('task.create', { name: '组合乙', folder, skillKeys: [keyA, keyB], workflowName: '我的组合' })
  if (first.taskId) cleanup.tasks.push(first.taskId)
  if (second.taskId) cleanup.tasks.push(second.taskId)
  check('第一个中文名组合任务创建成功', first.ok === true, first.error)
  check('第二个同名组合任务也能创建（key 自动去重）', second.ok === true, second.error)
  if (first.task?.workflowId) cleanup.workflows.push(first.task.workflowId)
  if (second.task?.workflowId) cleanup.workflows.push(second.task.workflowId)

  const afterCreate = await get('/state')
  const customs = afterCreate.workflows.filter(item => !item.builtin)
  check('两个自定义工作流 key 互不相同', new Set(customs.map(item => item.key)).size === customs.length,
    customs.map(item => item.key).join(','))

  // --- 2. Saving a built-in workflow forks a new one instead of editing it --
  const forked = await post('workflow.update', { workflowId: w1.id, skillKeys: w1.skillKeys, contracts: w1.contracts })
  check('默认工作流另存为新工作流', forked.created === true && typeof forked.workflowId === 'string', forked.error)
  if (forked.workflowId) cleanup.workflows.push(forked.workflowId)
  const copied = await post('workflow.copy', { workflowId: w1.id })
  check('默认工作流可以复制（W1 的 key 是 w1，旧版会撞名）', copied.ok === true && typeof copied.workflowId === 'string', copied.error)
  if (copied.workflowId) cleanup.workflows.push(copied.workflowId)
  const stillThere = await get('/workflow?id=' + encodeURIComponent(w1.id))
  check('默认工作流本身未被改动', stillThere.workflow?.skillKeys?.length === w1.skillKeys.length)

  // --- 3. Batch delete reports the full blast radius first -----------------
  const impact = await post('task.deleteImpact', { taskIds: [first.taskId] })
  check('删除影响面包含自身', impact.total === 1 && impact.children === 0, JSON.stringify(impact))
  check('删除影响面列出任务名', Array.isArray(impact.names) && impact.names.length === 1)

  // --- 4. A fork without evidence is refused, not half-created ------------
  const parent = await post('task.create', {
    name: '分叉父任务',
    folder,
    skillKeys: [keyA, keyB],
    contracts: { review: '异族评审 score>=6 才过', acceptance: '证据表不少于 15 条带来源', exit: '两步 accepted 结束，2 轮不过停轮' },
  })
  if (parent.taskId) cleanup.tasks.push(parent.taskId)
  if (parent.task?.workflowId) cleanup.workflows.push(parent.task.workflowId)
  const fork = await post('task.fork', { taskId: parent.taskId, stageIndex: 1 })
  check('前一个环节没做完时分叉被拒', fork.created === false && fork.taskId === null, JSON.stringify(fork.report?.checks?.filter(c => c.status === 'fail')?.map(c => c.label)))
  const afterFork = await get('/state')
  check('被拒的分叉没有留下孤儿任务', afterFork.tasks.filter(task => task.parentId === parent.taskId).length === 0,
    `${afterFork.tasks.filter(task => task.parentId !== null).length} forks exist`)

  // --- 5. Finishing a stage, then forking for real ------------------------
  const parentReport = await post('task.validate', { taskId: parent.taskId })
  // Both execution modes sit behind one gate: the checklist must be CONFIRMED.
  // Acknowledge first when the judge raised blocking risks (that is the user
  // accepting them), then confirm, then start.
  if (parentReport.report.ok !== true) {
    const refusedUnacknowledged = await post('task.start', { taskId: parent.taskId })
    check('有阻断风险时未接受风险不能开始',
      refusedUnacknowledged.ok === false, refusedUnacknowledged.error)
    const ack = await post('task.acknowledge', { taskId: parent.taskId })
    check('接受风险成功', ack.ok === true, ack.error)
  }
  // Confirmation is what unlocks starting; acknowledging risks alone is not enough.
  const refusedUnconfirmed = await post('task.start', { taskId: parent.taskId })
  check('只接受风险不足以开始，必须先确认校验',
    refusedUnconfirmed.ok === false && /确认/.test(String(refusedUnconfirmed.error ?? '')),
    refusedUnconfirmed.error)
  const refusedRunUnconfirmed = await post('task.run', { taskId: parent.taskId })
  check('未确认时自动执行也被拒',
    refusedRunUnconfirmed.ok === false, refusedRunUnconfirmed.reason ?? refusedRunUnconfirmed.error)
  const confirmed = await post('task.confirm', { taskId: parent.taskId })
  check('确认校验通过', confirmed.ok === true, confirmed.error)
  const started = await post('task.start', { taskId: parent.taskId })
  check('确认后可以开始', started.ok === true, started.error)

  // --- 5a. done and accepted are separate states --------------------------
  writeFileSync(join(folder, 'evidence.md'), '# evidence\n\n18 records, 3 databases\n', 'utf8')
  const completed = await post('task.stage.complete', {
    taskId: parent.taskId,
    index: 1,
    summary: '产出证据表 18 条，覆盖 3 个数据库',
    artifacts: [{ path: join(folder, 'evidence.md') }],
  })
  check('complete_stage 只把环节推到 done', completed.task?.stages?.[0]?.status === 'done',
    completed.task?.stages?.[0]?.status)
  check('完成不等于推进：下一环节仍待执行', completed.task?.stages?.[1]?.status === 'pending',
    completed.task?.stages?.[1]?.status)
  check('返回里明确告知在等验收', completed.awaitingAccept === true)
  check('任务进度不计未验收的环节', completed.task?.progress?.done === 0,
    String(completed.task?.progress?.done))

  // --- 5b. acceptance requires a verdict handle --------------------------
  const noHandle = await post('task.stage.accept', { taskId: parent.taskId, index: 1 })
  check('没有审阅人与裁决编号不能验收', noHandle.ok === false, noHandle.error)

  // --- 5c. audit -----------------------------------------------------------
  const audit = await post('task.stage.audit', { taskId: parent.taskId, index: 1 })
  check('审计能跑通并落盘', audit.ok === true && audit.report?.checks?.length >= 5, String(audit.report?.checks?.length))
  check('审计检查产物存在性', audit.report.checks.some(item => item.id === 'artifact-exists' && item.status === 'pass'))
  check('审计检查数字可回溯', audit.report.checks.some(item => item.id === 'numbers-traceable'))

  // --- 5d. a changed artifact makes the next audit stale -------------------
  writeFileSync(join(folder, 'evidence.md'), '# evidence\n\n18 records, 3 databases\n\nrevised\n', 'utf8')
  const audit2 = await post('task.stage.audit', { taskId: parent.taskId, index: 1 })
  check('产物被改写后审计报 STALE', audit2.report.checks.some(item => item.id === 'artifact-fresh' && item.status === 'warn'),
    JSON.stringify(audit2.report.checks.find(item => item.id === 'artifact-fresh')))

  // --- 5e. accept moves the task forward --------------------------------
  // A verdict id claiming to be a review must point at a real review record.
  const fakeReview = await post('task.stage.accept', {
    taskId: parent.taskId,
    index: 1,
    reviewer: '人工复核',
    verdictId: 'review-does-not-exist',
  })
  check('声称来自评审的裁决号必须有评审记录', fakeReview.ok === false, fakeReview.error)

  const accepted = await post('task.stage.accept', {
    taskId: parent.taskId,
    index: 1,
    reviewer: '异族评审 cross-family',
    verdictId: 'manual-e2e-01',
  })
  check('带裁决把手可以验收', accepted.ok === true, accepted.error)
  check('验收后环节状态为 accepted', accepted.task?.stages?.[0]?.status === 'accepted',
    accepted.task?.stages?.[0]?.status)
  check('验收记录了审阅人与裁决编号',
    accepted.task?.stages?.[0]?.verdict?.reviewer === '异族评审 cross-family'
    && accepted.task?.stages?.[0]?.verdict?.id === 'manual-e2e-01')
  check('验收后推进到下一环节', accepted.task?.stages?.[1]?.status === 'running',
    accepted.task?.stages?.[1]?.status)
  check('进度现在计入这个环节', accepted.task?.progress?.done === 1,
    String(accepted.task?.progress?.done))

  const realFork = await post('task.fork', { taskId: parent.taskId, stageIndex: 1 })
  check('已验收的环节可以分叉', realFork.created === true && typeof realFork.taskId === 'string', realFork.error)
  if (realFork.taskId) cleanup.tasks.push(realFork.taskId)
  check('分叉任务继承 1 个环节', realFork.task?.stages?.filter(stage => stage.inherited === true).length === 1)
  check('分叉任务从第 2 个环节继续', realFork.task?.stages?.[1]?.status === 'pending')
  check('继承的环节保持 accepted 状态', realFork.task?.stages?.[0]?.status === 'accepted',
    realFork.task?.stages?.[0]?.status)

  // --- 5f. resume re-audits a done-but-unaccepted stage ------------------
  const draft2 = await post('task.create', {
    name: 'Resume probe',
    folder,
    skillKeys: [keyA, keyB],
    contracts: { review: '异族评审 score>=6 才过', acceptance: '产出证据表不少于 15 条带来源', exit: '两步 accepted 结束，2 轮不过停轮' },
  })
  if (draft2.taskId) cleanup.tasks.push(draft2.taskId)
  if (draft2.task?.workflowId) cleanup.workflows.push(draft2.task.workflowId)
  const rv = await post('task.validate', { taskId: draft2.taskId })
  if (rv.report.ok !== true) await post('task.acknowledge', { taskId: draft2.taskId })
  await post('task.confirm', { taskId: draft2.taskId })
  await post('task.start', { taskId: draft2.taskId })
  await post('task.stage.complete', { taskId: draft2.taskId, index: 1, summary: '只留一句摘要，没有产物' })
  const resumed = await post('task.resume', { taskId: draft2.taskId })
  check('resume 会重新审计 done 未验收的环节', resumed.reaudited === 1, String(resumed.reaudited))
  check('resume 审计指出缺口', resumed.reports?.[0]?.ok === false)
  check('审计未通过时 resume 把环节退回进行中', resumed.reopened === 1
    && resumed.task?.stages?.[0]?.status === 'running',
    JSON.stringify({ reopened: resumed.reopened, status: resumed.task?.stages?.[0]?.status }))
  check('resume 后任务回到可继续执行的状态', resumed.task?.status === 'running')

  // --- 6. Contract editing clears the old pre-flight (draft task) ---------
  const draft = await post('task.create', {
    name: '契约编辑测试',
    folder,
    skillKeys: [keyA, keyB],
    contracts: { review: '', acceptance: '', exit: '' },
  })
  if (draft.taskId) cleanup.tasks.push(draft.taskId)
  if (draft.task?.workflowId) cleanup.workflows.push(draft.task.workflowId)
  await post('task.validate', { taskId: draft.taskId })
  const edited = await post('task.snapshot.update', {
    taskId: draft.taskId,
    contracts: { review: '改过的评审规则', acceptance: '改过的契约', exit: '改过的结束条件' },
  })
  check('可以编辑任务的工作流契约', edited.ok === true, edited.error)
  check('编辑后旧的校验结果被清空', edited.task?.preflight === null)
  const restartWithoutValidate = await post('task.start', { taskId: draft.taskId })
  check('改契约后必须重新校验才能开始', restartWithoutValidate.ok === false, restartWithoutValidate.error)

  // --- 8. Settings switch both languages and the report follows -----------
  // The suite is idempotent: normalise to Chinese first so a previous aborted
  // run cannot make the "default" assertion fail for the wrong reason.
  await post('settings.update', { uiLanguage: 'zh', outputLanguage: 'zh' })
  const before = await get('/state')
  check('界面语言可设为中文', before.settings.uiLanguage === 'zh', before.settings.uiLanguage)
  check('语言选项包含中英双语', before.languages.map(item => item.code).sort().join(',') === 'en,zh')
  const switched = await post('settings.update', { uiLanguage: 'en', outputLanguage: 'en' })
  check('可以切换到英文界面', switched.ok === true && switched.settings.uiLanguage === 'en', switched.error)
  const enState = await get('/state')
  check('英文界面下类别标签也变英文', enState.categoryLabels.core === 'Core orchestration', enState.categoryLabels.core)
  const enDict = await get('/locale?lang=en')
  check('英文词典可取到', enDict.ok === true && enDict.dictionary['nav.settings'] === 'Settings')
  const zhDict = await get('/locale?lang=zh')
  check('中文词典可取到', zhDict.ok === true && zhDict.dictionary['nav.settings'] === '设置')

  const langTask = await post('task.create', { name: 'Language probe', folder, workflowId: w1.id, entry: entryFor(w1) })
  if (langTask.taskId) cleanup.tasks.push(langTask.taskId)
  const enReport = await post('task.validate', { taskId: langTask.taskId })
  const stepsCheck = enReport.report?.checks?.find(item => item.id === 'steps-exist')
  check('校验报告标签跟随界面语言', stepsCheck?.label === 'Every skill in the workflow is installed',
    stepsCheck?.label)
  check('报告里带上最终交付语言', enReport.report?.outputLanguage === 'en', enReport.report?.outputLanguage)

  const restored = await post('settings.update', { uiLanguage: 'zh', outputLanguage: 'zh' })
  check('可以切回中文', restored.ok === true && restored.settings.uiLanguage === 'zh')
  const backState = await get('/state')
  check('切回后报告语言同步', backState.settings.outputLanguage === 'zh')

  // --- 9. Group gate: workflows that need off groups are blocked ---------
  // Normalize first: this section asserts the shipped default, and a previous
  // interrupted run could have left other groups on.
  await post('settings.update', { enabledGroups: ['core'] })
  const groupState = await get('/state')
  // Derive the ledger total from the group counts the server reports, instead of
  // hard-coding 81: adding skills must not fail this for the wrong reason.
  const groupTotal = groupState.groups.reduce((sum, group) => sum + group.count, 0)
  // The auxiliary count comes from the seed, not from a literal: the split between
  // ledger and auxiliary skills is a package fact, and hard-coding it made this test
  // fail the day a second auxiliary skill was added.
  const expectedAuxiliary = seedAuxiliaryKeys().length
  check('主账技能总数等于各分组计数之和',
    groupState.stats.skills === groupTotal && groupState.stats.auxiliary === expectedAuxiliary,
    `skills=${groupState.stats.skills} groupTotal=${groupTotal} auxiliary=${groupState.stats.auxiliary} (seed ${expectedAuxiliary})`)
  // Count from the seed instead of hard-coding, so adding a workflow does not
  // break the suite for the wrong reason.
  const builtinCount = groupState.workflows.filter(workflow => workflow.builtin).length
  check('内置工作流都注册了（含 W8 专利线与调研/综述线）', builtinCount === 13, String(builtinCount))
  check('专利工作流 W8 有九个环节',
    (groupState.workflows.find(workflow => workflow.key === 'w8')?.steps ?? []).length === 9,
    String(groupState.workflows.find(workflow => workflow.key === 'w8')?.steps?.length))
  check('默认只启用 core 分组', groupState.settings.enabledGroups.join(',') === 'core', groupState.settings.enabledGroups.join(','))
  check('默认可用的主账技能只有 13 条（辅助技能不计）',
    groupState.skills.filter(skill => skill.enabled && skill.auxiliary !== true).length === 13,
    String(groupState.skills.filter(skill => skill.enabled && skill.auxiliary !== true).length))
  // The group counts are the ledger; assert internal consistency plus the groups
  // that must never silently change shape, rather than freezing every number.
  check('分组计数与技能库一致',
    groupState.groups.every(group => group.count === groupState.skills
      .filter(skill => skill.category === group.key && skill.auxiliary !== true).length),
    groupState.groups.map(group => `${group.key}:${group.count}`).join(','))
  check('分组集合仍为九个',
    groupState.groups.map(group => group.key).join(',') === 'core,search,audit,experiment,writing,patents,talks,meta,optional',
    groupState.groups.map(group => group.key).join(','))

  // Saving only groups (no language change) must persist — the UI used to send a
  // stale group list because its save callback did not depend on the draft.
  const groupsOnly = await post('settings.update', { enabledGroups: ['core', 'writing'] })
  check('只改分组也能保存', groupsOnly.ok === true
    && groupsOnly.settings.enabledGroups.slice().sort().join(',') === 'core,writing',
  JSON.stringify(groupsOnly.settings?.enabledGroups))
  const groupsReread = await get('/state')
  check('分组保存后重新读取仍然是新值',
    groupsReread.settings.enabledGroups.slice().sort().join(',') === 'core,writing',
    groupsReread.settings.enabledGroups.join(','))
  await post('settings.update', { enabledGroups: ['core'] })

  const w1Workflow = groupState.workflows.find(workflow => workflow.key === 'w1')
  const gateTask = await post('task.create', { name: 'Group gate', folder, workflowId: w1Workflow.id, entry: entryFor(w1Workflow) })
  if (gateTask.taskId) cleanup.tasks.push(gateTask.taskId)
  const gateReport = await post('task.validate', { taskId: gateTask.taskId })
  const gateCheck = gateReport.report.checks.find(check => check.id === 'groups-enabled')
  check('需要未启用分组的工作流被拦下', gateCheck?.status === 'fail', JSON.stringify(gateCheck))
  check('分组缺口是硬性失败（不能靠勾选绕过）', gateReport.report.hardFail === true)
  const gateStart = await post('task.start', { taskId: gateTask.taskId })
  check('分组没开时无法开始', gateStart.ok === false, gateStart.error)

  await post('settings.update', { enabledGroups: ['core', 'search', 'audit', 'experiment'] })
  const gateReport2 = await post('task.validate', { taskId: gateTask.taskId })
  check('开启分组后同一任务校验通过',
    gateReport2.report.checks.find(check => check.id === 'groups-enabled')?.status === 'pass')
  const emptyGroups = await post('settings.update', { enabledGroups: [] })
  check('不允许把分组全部关掉', emptyGroups.ok === false, emptyGroups.error)
  await post('settings.update', { enabledGroups: ['core'] })

  // --- 10. Project state travels with the folder -------------------------
  const projFolder = join(FOLDER_ROOT, 'rw-e2e-project')
  mkdirSync(projFolder, { recursive: true })
  try {
    const projState = await get('/state')
    const projWf = projState.workflows.find(workflow => workflow.key === 'wm')
    const projTask = await post('task.create', { name: 'Project state probe', folder: projFolder, workflowId: projWf.id, entry: entryFor(projWf) })
    if (projTask.taskId) cleanup.tasks.push(projTask.taskId)
    check('.research/run.json 在研究文件夹里生成',
      existsSync(join(projFolder, '.research', 'run.json')))
    const runFile = JSON.parse(readFileSync(join(projFolder, '.research', 'run.json'), 'utf8'))
    check('run.json 记录 kind/schema/任务名',
      runFile.kind === 'research-workbench/run' && runFile.schema === 1 && runFile.name === 'Project state probe')
    check('run.json 记录工作流契约', typeof runFile.workflow?.contracts?.review === 'string')

    const inspect = await post('project.inspect', { folder: projFolder })
    check('能检查文件夹里的项目', inspect.project?.hasRun === true && inspect.project?.alreadyImported === true,
      JSON.stringify({ hasRun: inspect.project?.hasRun, already: inspect.project?.alreadyImported }))

    // Deleting the task must leave the project files behind, so it can be restored.
    await post('task.delete', { taskIds: [projTask.taskId], force: true })
    check('删除任务后 .research 仍然保留', existsSync(join(projFolder, '.research', 'run.json')))
    const afterDeleteInspect = await post('project.inspect', { folder: projFolder })
    check('删除后可以重新发现这个项目', afterDeleteInspect.project?.hasRun === true
      && afterDeleteInspect.project?.alreadyImported === false)

    const imported = await post('project.import', { folder: projFolder })
    if (imported.taskId) cleanup.tasks.push(imported.taskId)
    check('可以从文件夹导入任务', imported.ok === true && typeof imported.taskId === 'string', imported.error)
    check('导入的任务保留原名', imported.task?.name === 'Project state probe')
    const again = await post('project.import', { folder: projFolder })
    check('重复导入默认被拒绝', again.ok === false, again.error)
    const replaced = await post('project.import', { folder: projFolder, replace: true })
    check('显式替换可以重新导入', replaced.ok === true && replaced.replaced === true)
  } finally {
    rmSync(projFolder, { recursive: true, force: true })
  }

  // --- 11. Capability toggles -------------------------------------------
  const toggleState = await get('/state')
  const toggleKeys = Object.keys(toggleState.settings.toggles)
  check('设置里带能力开关', toggleKeys.length > 0, String(toggleKeys.length))
  check('不提供的能力已删除',
    !toggleKeys.includes('gpu.remote') && !toggleKeys.includes('poster.chromium'),
    toggleKeys.join(','))
  const toggleRows = await post('toggles.get', {})
  check('每行都带状态与能否打开',
    Array.isArray(toggleRows.rows) && toggleRows.rows.length === toggleKeys.length
    && toggleRows.rows.every(row => typeof row.state === 'string' && typeof row.canEnable === 'boolean'))
  check('每行都给出下一步提示',
    toggleRows.rows.every(row => typeof row.nextStep === 'string' && row.nextStep.length > 0))
  check('缺凭据的显示 needs-credential',
    toggleRows.rows.find(row => row.key === 'search.exa')?.state === 'needs-credential')
  check('凭据型行带出要填的 ref 名',
    toggleRows.rows.find(row => row.key === 'search.exa')?.credentialRef === 'EXA_API_KEY')

  const removedToggle = await post('toggles.update', { changes: { 'poster.chromium': true } })
  check('已删除的开关不能打开', removedToggle.ok === false, removedToggle.error)
  const denyCredential = await post('toggles.update', { changes: { 'search.exa': true } })
  check('缺凭据的开关不能打开', denyCredential.ok === false, denyCredential.error)
  const denyProbe = await post('toggles.update', { changes: { 'proof.lean': true } })
  check('缺工具链的开关不能打开', denyProbe.ok === false, denyProbe.error)

  const texOff = await post('toggles.update', { changes: { 'tex.compile': false } })
  check('关掉 tex.compile 允许', texOff.ok === true && texOff.toggles['tex.compile'] === false)
  const afterTexOff = await get('/state')
  check('关掉后依赖 TeX 的技能标记为不可用',
    afterTexOff.skills.find(skill => skill.key === 'rh-paper-compile')?.availability?.available === false)
  const texOn = await post('toggles.update', { changes: { 'tex.compile': true } })
  check('打开 tex.compile 后恢复', texOn.ok === true && texOn.toggles['tex.compile'] === true)

  // --- 12. Project workflow DSL files ------------------------------------
  const dslFolder = join(FOLDER_ROOT, 'rw-e2e-dsl')
  const dslDir = join(dslFolder, '.research', 'workflows')
  mkdirSync(dslDir, { recursive: true })
  try {
    writeFileSync(join(dslDir, 'two-step.yml'), [
      '# project workflow',
      'id: w-e2e-two-step',
      'name: E2E two step',
      'description: search then novelty',
      'requires:',
      '  - web',
      'steps:',
      '  - skill: rh-research-lit',
      '    produces: notes/lit.md',
      '  - skill: rh-novelty-check',
      '    produces: notes/novelty.md',
      'contracts:',
      '  review: 每步由异族评审打分，score 不低于 6 才算过，最多 2 轮',
      '  acceptance: 每步产出带来源与检索时间的证据表，去重后至少 15 条',
      '  exit: 两步都 accepted 才结束；2 轮不过或评审不可用即停轮升级',
      '',
    ].join('\n'), 'utf8')
    writeFileSync(join(dslDir, 'broken.yml'), 'id: BAD ID\nname:\nsteps: []\n', 'utf8')

    const listed = await post('project.workflows', { folder: dslFolder })
    check('能发现项目里的工作流文件', listed.ok === true && listed.workflows.length === 2,
      String(listed.workflows?.length))
    const good = listed.workflows.find(entry => entry.file === 'two-step.yml')
    check('合法文件解析出技能链', good?.ok === true && good.skillKeys.join(',') === 'rh-research-lit,rh-novelty-check',
      JSON.stringify(good?.problems))
    check('合法文件解析出三段契约', good?.contracts?.review?.length > 10)
    const bad = listed.workflows.find(entry => entry.file === 'broken.yml')
    check('坏文件列出问题而不是被静默跳过', bad?.ok === false && bad.problems.length > 0,
      JSON.stringify(bad?.problems))

    const dslTask = await post('task.create', { name: 'DSL task', folder: dslFolder, workflowFile: good.path })
    if (dslTask.taskId) cleanup.tasks.push(dslTask.taskId)
    check('可以用项目文件创建工作流', dslTask.ok === true, dslTask.error)
    check('任务记录来源为文件', dslTask.task?.workflowSource === 'file', dslTask.task?.workflowSource)
    check('任务环节来自文件', dslTask.task?.stages?.map(stage => stage.skillKey).join(',')
      === 'rh-research-lit,rh-novelty-check')
    const refuse = await post('task.create', { name: 'Broken', folder: dslFolder, workflowFile: bad.path })
    check('坏文件不能用来建任务', refuse.ok === false, refuse.error)
  } finally {
    rmSync(dslFolder, { recursive: true, force: true })
  }

  // --- 13. Running tasks are protected from deletion ---------------------
  await post('task.start', { taskId: parent.taskId })
  const blockedDelete = await post('task.delete', { taskIds: [parent.taskId] })
  check('正在执行的任务默认不能删除', blockedDelete.ok === false, blockedDelete.error)
  const forcedDelete = await post('task.delete', { taskIds: [parent.taskId], force: true })
  check('确认后可以强制删除', forcedDelete.ok === true, forcedDelete.error)
} finally {
  // Remove everything this run created. Rows are selected by createdAt so an
  // assertion that threw mid-way cannot leave the profile dirty.
  const state = await get('/state')
  const mine = state.tasks.filter(task => String(task.createdAt) >= STARTED).map(task => task.id)
  const leftovers = [...new Set([...mine, ...cleanup.tasks])]
    .filter(id => state.tasks.some(task => task.id === id))
  if (leftovers.length > 0) await post('task.delete', { taskIds: leftovers, force: true })

  const workflows = [...new Set([...cleanup.workflows,
    ...state.workflows.filter(workflow => workflow.builtin !== true && String(workflow.createdAt) >= STARTED).map(workflow => workflow.id)])]
  for (const workflowId of workflows) {
    const wf = await get('/workflow?id=' + encodeURIComponent(workflowId))
    if (wf.workflow && wf.workflow.builtin !== true && wf.ok !== false) await post('workflow.delete', { workflowId })
  }
  rmSync(folder, { recursive: true, force: true })
  // Put the profile back exactly as it was found. Falling back to ['core'] only when there
  // was nothing to restore, so a first run on a fresh profile still ends in a known state.
  const restore = settingsSnapshot ?? { uiLanguage: 'zh', outputLanguage: 'zh', enabledGroups: ['core'] }
  await post('settings.update', {
    uiLanguage: restore.uiLanguage ?? 'zh',
    outputLanguage: restore.outputLanguage ?? 'zh',
    enabledGroups: restore.enabledGroups ?? ['core'],
  })
  const final = await get('/state')
  console.log(`\ncleanup: tasks=${final.tasks.length} workflows=${final.workflows.filter(workflow => workflow.builtin).length} builtin workflows, skills=${final.skills.length}, groups=${final.settings.enabledGroups.join(',')}`)
}

console.log(failures === 0 ? '\nE2E OK' : `\nE2E FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
