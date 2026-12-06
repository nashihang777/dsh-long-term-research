/**
 * Contract overrides at creation time.
 *
 *   node test/contract-override.mjs
 *
 * The reported bug: the wizard showed three contract fields for every workflow
 * source, but `createTask` only read them in the self-composed branch. Picking a
 * built-in or project workflow silently discarded whatever the user typed, and the
 * task's own "edit contract" panel then showed the library text — so the field
 * looked broken.
 *
 * The rule now: an override supplied at creation wins for EVERY source, and the
 * snapshot records that the contract is the user's (`contractsEdited`) so the task
 * can explain why it differs from the library entry.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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

const dir = mkdtempSync(join(tmpdir(), 'rw-contracts-'))
const folders = []

function makeService() {
  const folder = mkdtempSync(join(tmpdir(), 'rw-contracts-proj-'))
  folders.push(folder)
  const store = openStore(dir, seed)
  const service = new ResearchService({
    store,
    config: {},
    version: 'test',
    // The preflight's skill-tools check treats a missing llm as a hard failure, so
    // provide an inert one: these tests are about contract text, not about models.
    getLlm: () => ({ stream: () => (async function* empty() {})() }),
    getDefaultSelection: () => undefined,
    getCredentials: () => undefined,
  })
  service.updateSettings({ enabledGroups: ['core', 'search', 'writing', 'audit'] })
  return { service, folder }
}

function entryFor(workflow) {
  const entry = {}
  for (const input of workflow.entryInputs ?? []) {
    if (input.required === true) entry[input.key] = `占位-${input.key}`
  }
  return entry
}

const OVERRIDE = {
  review: '用户自定义评审契约：只按调研报告的十条标准判事，blocking 必须给出行号。',
  acceptance: '用户自定义约束契约：每条建议必须有实施主体与成本。',
  exit: '用户自定义结束条件：出现无出处数字即停。',
}

// --- 1. a built-in workflow accepts the override ------------------------
{
  const { service, folder } = makeService()
  const workflow = service.snapshot().workflows.find(item => item.key === 'survey')
  const created = service.createTask({
    name: '内置工作流 + 契约覆盖',
    folder,
    workflowId: workflow.id,
    entry: entryFor(workflow),
    contracts: OVERRIDE,
  })
  const task = service.findTask(created.taskId)
  check('内置工作流接受契约覆盖',
    task.workflowSnapshot.contracts.review === OVERRIDE.review
    && task.workflowSnapshot.contracts.acceptance === OVERRIDE.acceptance
    && task.workflowSnapshot.contracts.exit === OVERRIDE.exit,
    JSON.stringify(task.workflowSnapshot.contracts))
  check('快照标注契约被用户改过', task.workflowSnapshot.contractsEdited === true)
  // The preview/checklist reads preflight.contracts, which is why the user could not
  // see their own text before: it was never stored.
  await service.validateTaskPreflight(service.findTask(created.taskId), { runJudge: false })
  const pre = service.findTask(created.taskId).preflight
  check('校验阶段能看到用户的契约',
    pre.contracts.review === OVERRIDE.review, pre.contracts?.review?.slice(0, 40))
}

// --- 2. no override keeps the library text -----------------------------
{
  const { service, folder } = makeService()
  const workflow = service.snapshot().workflows.find(item => item.key === 'survey')
  const created = service.createTask({
    name: '内置工作流 + 无覆盖',
    folder,
    workflowId: workflow.id,
    entry: entryFor(workflow),
  })
  const task = service.findTask(created.taskId)
  check('不覆盖时用工作流自己的契约',
    task.workflowSnapshot.contracts.review === workflow.contracts.review,
    task.workflowSnapshot.contracts.review?.slice(0, 40))
  check('不覆盖时不标记为已修改', task.workflowSnapshot.contractsEdited === false)
}

// --- 3. a partial override only replaces what was given ----------------
{
  const { service, folder } = makeService()
  const workflow = service.snapshot().workflows.find(item => item.key === 'survey')
  const created = service.createTask({
    name: '局部覆盖',
    folder,
    workflowId: workflow.id,
    entry: entryFor(workflow),
    contracts: { review: '只改评审契约', acceptance: '', exit: '   ' },
  })
  const contracts = service.findTask(created.taskId).workflowSnapshot.contracts
  check('给出的那段被替换', contracts.review === '只改评审契约', contracts.review)
  check('空串与空白不覆盖', contracts.acceptance === workflow.contracts.acceptance && contracts.exit === workflow.contracts.exit)
}

// --- 4. a project (DSL file) workflow accepts the override ------------
{
  const { service, folder } = makeService()
  const workflowsDir = join(folder, '.research', 'workflows')
  rmSync(workflowsDir, { recursive: true, force: true })
  mkdirSync(workflowsDir, { recursive: true })
  writeFileSync(join(workflowsDir, 'probe.yaml'), [
    'id: probe',
    'name: 项目工作流探针',
    'description: 用于验证契约覆盖',
    'steps:',
    '  - skill: rh-survey-design',
    '  - skill: rh-survey-collect',
    'contracts:',
    '  review: 文件里的评审契约文本，长度要够十个字符',
    '  acceptance: 文件里的约束契约文本，长度要够十个字符',
    '  exit: 文件里的结束条件文本，长度要够十个字符',
  ].join('\n'), 'utf8')
  const listed = service.projectWorkflows(folder)
  check('项目工作流被发现', listed.length === 1, String(listed.length))
  if (listed.length === 1) {
    const created = service.createTask({
      name: '项目工作流 + 覆盖',
      folder,
      workflowFile: listed[0].path,
      contracts: { review: 'DSL 覆盖后的评审契约', exit: 'DSL 覆盖后的结束条件' },
    })
    const contracts = service.findTask(created.taskId).workflowSnapshot.contracts
    check('项目工作流接受覆盖', contracts.review === 'DSL 覆盖后的评审契约', contracts.review)
    check('项目工作流未覆盖段保留文件原文', contracts.acceptance === '文件里的约束契约文本，长度要够十个字符', contracts.acceptance)
    check('项目工作流覆盖的另一段生效', contracts.exit === 'DSL 覆盖后的结束条件', contracts.exit)
  }
}

// --- 5. self-composed workflow still works ------------------------------
{
  const { service, folder } = makeService()
  const created = service.createTask({
    name: '自组合 + 契约',
    folder,
    skillKeys: ['rh-survey-design', 'rh-survey-collect'],
    workflowName: '我的组合',
    contracts: OVERRIDE,
    saveWorkflow: false,
  })
  const contracts = service.findTask(created.taskId).workflowSnapshot.contracts
  check('自组合工作流仍然使用用户契约', contracts.review === OVERRIDE.review, contracts.review)
}

// --- 6. editing the contract after creation still wins -----------------
{
  const { service, folder } = makeService()
  const workflow = service.snapshot().workflows.find(item => item.key === 'survey')
  const created = service.createTask({
    name: '创建后编辑',
    folder,
    workflowId: workflow.id,
    entry: entryFor(workflow),
  })
  await service.validateTaskPreflight(service.findTask(created.taskId), { runJudge: false })
  // A hard fail blocks confirmation by design; accept known risks first when the
  // checklist is only soft-failing, and fail loudly if it is genuinely blocking.
  const pre = service.findTask(created.taskId).preflight
  check('校验没有硬性失败', pre.hardFail !== true,
    JSON.stringify((pre.checks ?? []).filter(item => item.status === 'fail')))
  if (pre.ok !== true) service.acknowledgeRisks(created.taskId)
  service.confirmPreflight(created.taskId)
  check('创建后可以确认校验', service.findTask(created.taskId).preflight.confirmed === true)
  service.updateTaskSnapshot(created.taskId, { contracts: { review: '改后的评审契约', acceptance: '改后的约束', exit: '改后的结束' } })
  const task = service.findTask(created.taskId)
  check('任务界面的编辑契约生效', task.workflowSnapshot.contracts.review === '改后的评审契约',
    task.workflowSnapshot.contracts.review)
  // Editing the contract invalidates the checklist: it was validated against the old
  // text, so the confirmation must not survive.
  check('改契约后校验失效，需要重新校验', task.preflight === null)
  const blocked = (() => {
    try { service.startTask(created.taskId); return { ok: true } } catch { return { ok: false } }
  })()
  check('改契约后不能直接开工', blocked.ok === false)
}

// --- 7. the two sources agree: creation override == post-creation edit --
{
  const { service, folder } = makeService()
  const workflow = service.snapshot().workflows.find(item => item.key === 'survey')
  const viaCreate = service.findTask(service.createTask({
    name: 'A', folder, workflowId: workflow.id, entry: entryFor(workflow), contracts: OVERRIDE,
  }).taskId)
  const { service: service2, folder: folder2 } = makeService()
  const viaEdit = service2.findTask(service2.createTask({
    name: 'B', folder: folder2, workflowId: workflow.id, entry: entryFor(workflow),
  }).taskId)
  service2.updateTaskSnapshot(viaEdit.id, { contracts: OVERRIDE })
  const after = service2.findTask(viaEdit.id)
  check('创建时覆盖与创建后编辑效果等价',
    viaCreate.workflowSnapshot.contracts.review === after.workflowSnapshot.contracts.review
    && viaCreate.workflowSnapshot.contracts.acceptance === after.workflowSnapshot.contracts.acceptance
    && viaCreate.workflowSnapshot.contracts.exit === after.workflowSnapshot.contracts.exit)
}

for (const folder of folders) rmSync(folder, { recursive: true, force: true })
rmSync(dir, { recursive: true, force: true })

console.log(failures === 0 ? '\nCONTRACT OVERRIDE OK' : `\nCONTRACT OVERRIDE FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
