/**
 * Project-side persistence test: does a task also live in its own folder?
 *
 * Runs against a throwaway database and a scratch folder, so it needs no running
 * Harness and leaves nothing behind.
 *
 *   node test/project-state.mjs
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../lib/db.js'
import { ResearchService } from '../lib/service.js'
import * as seed from '../lib/seed/index.js'

const dbDir = mkdtempSync(join(tmpdir(), 'rw-ps-db-'))
const projectDir = mkdtempSync(join(tmpdir(), 'rw-ps-proj-'))

/**
 * Entry answers for a workflow: every required input gets a placeholder value.
 * Tasks cannot be created without them, and these tests are not about the inputs.
 */
function entryFor(workflow, value = '测试占位') {
  const entry = {}
  for (const input of workflow?.entryInputs ?? []) {
    if (input.required === true) entry[input.key] = value
  }
  return entry
}

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

const store = openStore(dbDir, seed)
// A stub llm service: its presence is what makes the `llm` capability come back
// available; the judge call itself yields nothing and is treated as unavailable.
const stubLlm = { stream: () => (async function* empty() {})() }
function makeService() {
  return new ResearchService({
    store,
    config: {},
    version: 'test-1.0.0',
    getLlm: () => stubLlm,
    getDefaultSelection: () => undefined,
  })
}
let service = makeService()

try {
  const state = service.snapshot()
  const workflow = state.workflows.find(item => item.key === 'wm')
  const created = service.createTask({ name: '项目落盘测试', folder: projectDir, workflowId: workflow.id })
  const taskId = created.taskId
  const research = join(projectDir, '.research')

  check('.research/ 目录已创建', existsSync(research))
  check('run.json 已写入', existsSync(join(research, 'run.json')))
  check('traces/ 与 verdicts/ 已创建',
    existsSync(join(research, 'traces')) && existsSync(join(research, 'verdicts')))

  const run = readJson(join(research, 'run.json'))
  check('run.json 标记了 kind 与 schema', run.kind === 'research-workbench/run' && run.schema === 1)
  check('run.json 带插件版本', run.pluginVersion === 'test-1.0.0')
  check('run.json 记录任务名与文件夹', run.name === '项目落盘测试' && run.folder === projectDir)
  check('run.json 记录工作流与契约',
    run.workflow?.key === 'wm' && typeof run.workflow?.contracts?.review === 'string')
  check('run.json 记录全部环节', Array.isArray(run.stages) && run.stages.length === 2)

  // --- validating writes the capability snapshot -------------------------
  await service.validateTaskPreflight(service.findTask(taskId))
  check('capabilities.json 在校验后写入', existsSync(join(research, 'capabilities.json')))
  const caps = readJson(join(research, 'capabilities.json'))
  check('capabilities.json 含探测结果', typeof caps.capabilities === 'object' && caps.capabilities !== null)
  check('gate.log.jsonl 记录了这次校验',
    readFileSync(join(research, 'gate.log.jsonl'), 'utf8').includes('"action":"validate"'))

  // --- driving a stage updates run.json and writes a verdict file --------
  const task = service.findTask(taskId)
  if (task.preflight.ok !== true) service.acknowledgeRisks(taskId)
  service.confirmPreflight(taskId)
  service.startTask(taskId)
  writeFileSync(join(projectDir, 'report.md'), '# report\n\n42 records, accuracy 0.87\n', 'utf8')
  service.completeStage(taskId, {
    index: 1,
    summary: '产出报告，42 条记录，准确率 0.87，覆盖 3 个数据集',
    artifacts: [{ path: join(projectDir, 'report.md') }],
  })
  const afterDone = readJson(join(research, 'run.json'))
  check('run.json 跟着阶段状态更新', afterDone.stages[0].status === 'done', afterDone.stages[0].status)
  check('run.json 记录了产物路径', afterDone.stages[0].artifacts[0]?.path === join(projectDir, 'report.md'))

  service.acceptStage(taskId, { index: 1, reviewer: '单元测试', verdictId: 'verdict-1' })
  const afterAccept = readJson(join(research, 'run.json'))
  check('run.json 记录 accepted 状态', afterAccept.stages[0].status === 'accepted', afterAccept.stages[0].status)
  check('run.json 记录 verdict', afterAccept.stages[0].verdict?.id === 'verdict-1')
  const verdictFile = join(research, 'verdicts', '01-rh-meta-optimize.json')
  check('verdicts/ 写出裁决文件', existsSync(verdictFile))
  if (existsSync(verdictFile)) {
    const verdict = readJson(verdictFile)
    check('裁决文件含审阅人与审计结果',
      verdict.verdict?.reviewer === '单元测试' && verdict.audit?.ok === true)
  }
  const gateLog = readFileSync(join(research, 'gate.log.jsonl'), 'utf8').trim().split('\n')
  check('gate.log.jsonl 逐条记录审计与验收',
    gateLog.some(line => line.includes('"action":"audit"')) && gateLog.some(line => line.includes('"action":"accept"')),
    `${gateLog.length} lines`)
  const events = readFileSync(join(research, 'traces', 'events.jsonl'), 'utf8').trim().split('\n')
  check('events.jsonl 是只追加的事件流', events.length >= 5, `${events.length} lines`)
  check('事件流里能看到验收事件', events.some(line => line.includes('accept')))

  // --- a read-only/missing folder must not break the mutation ------------
  rmSync(projectDir, { recursive: true, force: true })
  const more = service.acknowledgeRisks(taskId)
  check('文件夹被删掉后操作仍然成功（镜像失败不阻断）', more.ok === true)

  // --- adopt the project on a fresh profile -----------------------------
  const projectDir2 = mkdtempSync(join(tmpdir(), 'rw-ps-proj2-'))
  const dbDir2 = mkdtempSync(join(tmpdir(), 'rw-ps-db2-'))
  const store2 = openStore(dbDir2, seed)
  const service2 = new ResearchService({
    store: store2,
    config: {},
    version: 'test-1.0.0',
    getLlm: () => undefined,
    getDefaultSelection: () => undefined,
  })
  const wf2 = service2.snapshot().workflows.find(item => item.key === 'wm')
  const t2 = service2.createTask({ name: '可搬运的任务', folder: projectDir2, workflowId: wf2.id })
  service2.updateSettings({ enabledGroups: ['core'] })

  const inspect = service2.inspectProjectFolder(projectDir2)
  check('能识别文件夹里的 run', inspect.hasRun === true && inspect.run?.name === '可搬运的任务')
  check('识别出同一任务已导入', inspect.alreadyImported === true)

  // Wipe the database, then adopt from the folder alone.
  const dbDir3 = mkdtempSync(join(tmpdir(), 'rw-ps-db3-'))
  const store3 = openStore(dbDir3, seed)
  const service3 = new ResearchService({
    store: store3,
    config: {},
    version: 'test-1.0.0',
    getLlm: () => undefined,
    getDefaultSelection: () => undefined,
  })
  check('新库初始没有任务', service3.snapshot().tasks.length === 0)
  const imported = service3.importProjectTask(projectDir2)
  check('能从 .research/run.json 导入任务', imported.ok === true && typeof imported.taskId === 'string', imported.error)
  check('导入保留任务名', imported.task?.name === '可搬运的任务')
  check('导入保留环节与状态',
    imported.task?.stages?.length === 2 && imported.task?.stages?.[0]?.skillKey === t2.task?.stages?.[0]?.skillKey)
  check('导入记录来源', imported.task?.importedFrom?.originalId === t2.taskId)
  const again = (() => {
    try { service3.importProjectTask(projectDir2); return { ok: true } } catch (error) { return { ok: false, error: String(error.message) } }
  })()
  check('重复导入默认被拒绝', again.ok === false, again.error)
  const replaced = service3.importProjectTask(projectDir2, { replace: true })
  check('显式替换可以重新导入', replaced.ok === true && replaced.replaced === true)
  check('替换后任务数仍是 1', service3.snapshot().tasks.length === 1, String(service3.snapshot().tasks.length))

  rmSync(projectDir2, { recursive: true, force: true })
  rmSync(dbDir2, { recursive: true, force: true })
  rmSync(dbDir3, { recursive: true, force: true })
} finally {
  rmSync(dbDir, { recursive: true, force: true })
  rmSync(projectDir, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nPROJECT STATE OK' : `\nPROJECT STATE FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
