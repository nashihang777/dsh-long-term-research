/**
 * Entry-input test: a workflow must be startable by a user who has nothing yet.
 *
 *   node test/entry-inputs.mjs
 *
 * The bug this locks down: every workflow's first skill declares an "input
 * contract" that assumes upstream artefacts already exist ("待评审产物路径"、"审稿
 * 意见原文"). A user starting there had nowhere to say what they wanted, so the
 * first stage had to guess. Each workflow now declares entryInputs, the wizard
 * collects them, and the answers land in `.research/BRIEF.md`.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WORKFLOWS } from '../lib/seed/workflows.js'
import { openStore } from '../lib/db.js'
import { ResearchService } from '../lib/service.js'
import * as seed from '../lib/seed/index.js'

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

// --- 1. every workflow declares its entry inputs -------------------------
check('工作流都声明了 entryInputs 字段',
  WORKFLOWS.every(workflow => Array.isArray(workflow.entryInputs)),
  WORKFLOWS.filter(workflow => !Array.isArray(workflow.entryInputs)).map(w => w.key).join(','))

for (const workflow of WORKFLOWS) {
  const inputs = workflow.entryInputs ?? []
  check(`${workflow.key} 至少声明一项入口信息`, inputs.length >= 1, String(inputs.length))
  check(`${workflow.key} 的入口项都有 key 与非空 label`,
    inputs.every(input => typeof input.key === 'string' && input.key !== ''
      && typeof input.label === 'string' && input.label.trim() !== ''),
    JSON.stringify(inputs.map(input => input.key)))
  check(`${workflow.key} 的入口 key 不重复`,
    new Set(inputs.map(input => input.key)).size === inputs.length)
  // Every declared input needs a hint: the whole problem was users not knowing
  // what to type.
  check(`${workflow.key} 的入口项都有说明`,
    inputs.every(input => typeof input.hint === 'string' && input.hint.trim().length >= 4),
    JSON.stringify(inputs.filter(input => String(input.hint ?? '').trim().length < 4).map(input => input.key)))
}

// A workflow whose first stage needs nothing from the user (it reads a log) is
// allowed to have zero required inputs, but not all of them may be optional in
// every workflow — otherwise this whole feature would be decorative.
const withRequired = WORKFLOWS.filter(workflow => (workflow.entryInputs ?? []).some(input => input.required === true))
check('多数工作流有必填入口（防止整批退化）', withRequired.length >= 9, String(withRequired.length))

// --- 2. the service enforces required inputs ----------------------------
const dir = mkdtempSync(join(tmpdir(), 'rw-entry-'))
const folder = mkdtempSync(join(tmpdir(), 'rw-entry-proj-'))
const store = openStore(dir, seed)
const stubLlm = { stream: () => (async function* empty() {})() }
const service = new ResearchService({
  store,
  config: {},
  version: 'test',
  getLlm: () => stubLlm,
  getDefaultSelection: () => undefined,
  getCredentials: () => undefined,
})

try {
  const w1 = service.snapshot().workflows.find(workflow => workflow.key === 'w1')
  check('工作流视图暴露 entryInputs', Array.isArray(w1.entryInputs) && w1.entryInputs.length >= 1,
    String(w1.entryInputs?.length))
  check('工作流视图标出必填项', w1.entryInputs.some(input => input.required === true))
  check('工作流视图带 continuesFrom 说明', typeof w1.continuesFrom === 'string')

  // Missing the required field must fail, and the message must name the field.
  const rejected = (() => {
    try {
      service.createTask({ name: '缺入口', folder, workflowId: w1.id })
      return { ok: true }
    } catch (error) {
      return { ok: false, message: String(error.message) }
    }
  })()
  check('缺必填入口时不能创建任务', rejected.ok === false)
  check('拒绝时点名缺哪个字段', rejected.ok === false && rejected.message.includes('研究问题'), rejected.message)

  // Supplying it creates the task and records the answer.
  const created = service.createTask({
    name: '有入口',
    folder,
    workflowId: w1.id,
    entry: { topic: '离散扩散模型的因子化缺口', keywords: 'discrete diffusion' },
  })
  const task = service.findTask(created.taskId)
  check('填了必填入口可以创建', typeof created.taskId === 'string')
  check('任务记录了入口答案', task.entry?.topic === '离散扩散模型的因子化缺口', JSON.stringify(task.entry))
  check('未填的选填项不入库', task.entry?.venue === undefined)

  // The brief is the file the first stage actually reads.
  const brief = join(folder, '.research', 'BRIEF.md')
  check('落盘了 .research/BRIEF.md', existsSync(brief))
  if (existsSync(brief)) {
    const text = readFileSync(brief, 'utf8')
    check('简报含用户填写的值', text.includes('离散扩散模型的因子化缺口'))
    check('简报标出字段名', text.includes('研究问题或方向'))
    check('简报列出未提供的可选项', text.includes('未提供的可选项'))
    check('简报告诉首环节缺信息要问用户', text.includes('向用户确认'))
  }

  // The task view must show what was supplied, or the user cannot check it later.
  check('任务视图带 entry', service.taskView(task).entry?.topic !== undefined)
  check('任务视图带入口定义快照', (service.taskView(task).entryInputs ?? []).length >= 1)

  // A task created before this feature has no entry and must be blocked at start.
  const legacy = service.createTask({
    name: '旧任务',
    folder,
    workflowId: w1.id,
    entry: { topic: '先占位' },
  })
  const legacyTask = service.findTask(legacy.taskId)
  delete legacyTask.entry
  const missing = service.missingEntryInputs(legacyTask)
  check('没有入口的旧任务能识别出缺必填', missing.length >= 1, JSON.stringify(missing))

  check('工作流允许零必填（如读日志的自改进）',
    (WORKFLOWS.find(workflow => workflow.key === 'wm')?.entryInputs ?? []).every(input => input.required !== true))

  // --- 3. the two controls that are NOT entry inputs ----------------------
  // The structure template has its own picker and the uploaded file its own file
  // dialog, so they must not also appear as entry questions: asking the same thing
  // twice is what this locks down.
  const litreview = service.snapshot().workflows.find(workflow => workflow.key === 'litreview')
  check('综述入口不再重复声明结构模板与上传模板',
    (litreview.entryInputs ?? []).every(input => input.key !== 'template' && input.key !== 'templateFile'),
    JSON.stringify((litreview.entryInputs ?? []).map(input => input.key)))
  check('综述入口保留是否检索专利（向导里渲染成开关）',
    (litreview.entryInputs ?? []).some(input => input.key === 'patentScan'))
  check('专利开关的值仍是技能读的「需要」/「不需要」',
    (WORKFLOWS.find(workflow => workflow.key === 'litreview')?.entryInputs ?? [])
      .find(input => input.key === 'patentScan')?.hint.includes('打开') === true)

  const scanTask = service.createTask({
    name: '带专利',
    folder,
    workflowId: litreview.id,
    entry: { topic: '综述主题', purpose: '梳理方法脉络', patentScan: '需要' },
  })
  check('开关打开后入口值就是「需要」', service.findTask(scanTask.taskId).entry?.patentScan === '需要',
    JSON.stringify(service.findTask(scanTask.taskId).entry))

  // --- 4. the upload route behind the file dialog -------------------------
  const outline = [
    '# 同类综述的标题',
    '',
    '## 引言',
    '',
    '这一段正文不会被复制。',
    '',
    '## 方法脉络',
    '',
    '## 结论与空白',
    '',
  ].join('\n')
  const staged = service.saveUpload({ name: '我的综述骨架.md', data: Buffer.from(outline, 'utf8').toString('base64') })
  check('上传的文件被暂存并给出可读路径', existsSync(String(staged.path ?? '')), String(staged.path))
  check('暂存保留原文件名，用户能认出是哪个文件', String(staged.name ?? '') === '我的综述骨架.md', String(staged.name))

  const badKind = (() => {
    try { service.saveUpload({ name: 'old.doc', data: Buffer.from('x').toString('base64') }); return null } catch (error) { return String(error.message) }
  })()
  check('读不了的格式在上传时就被拒', badKind !== null && badKind.includes('.doc'), String(badKind))
  const emptyUpload = (() => {
    try { service.saveUpload({ name: 'empty.md', data: '' }); return null } catch (error) { return String(error.message) }
  })()
  check('空文件被拒', emptyUpload !== null)

  // The end-to-end path the wizard now takes: pick a file → stage it → create the
  // task with that path → the outline is imported and pinned on the task.
  const importedTask = service.createTask({
    name: '用上传骨架建的任务',
    folder,
    workflowId: litreview.id,
    entry: { topic: '大语言模型代码生成评估', purpose: '梳理方法脉络' },
    templateFile: staged.path,
  })
  const importedTaskRow = service.findTask(importedTask.taskId)
  check('上传的骨架被导入并钉在任务上',
    Array.isArray(importedTaskRow.template?.sections) && importedTaskRow.template.sections.length >= 3,
    JSON.stringify(importedTaskRow.template?.sections?.map(section => section.title)))
  check('导入的模板记下来源是上传', importedTaskRow.template?.source === 'imported', String(importedTaskRow.template?.source))
} finally {
  rmSync(dir, { recursive: true, force: true })
  rmSync(folder, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nENTRY INPUTS OK' : `\nENTRY INPUTS FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
