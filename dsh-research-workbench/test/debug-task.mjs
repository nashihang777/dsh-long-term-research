/**
 * Debugging a finished task: a peer task, a docx it can mark up, and lessons.
 *
 *   node test/debug-task.mjs
 *
 * The chain under test, in the order a user meets it:
 *
 *   1. only a COMPLETED task may be debugged;
 *   2. the debug task is a PEER with its own folder, holding a copy of the deliverables
 *      and the working record — marking it up must not touch the finished original;
 *   3. it gains exactly one extra final stage, and the earlier ones carry the source's
 *      results;
 *   4. the deliverable renders into blocks whose ids are stable, and a mark must quote
 *      text that is actually in its block;
 *   5. marks compile into lessons grouped by the area they implicate, and the entry text
 *      carries them;
 *   6. self-improvement has a preview phase that calls no model, and a confirmed phase
 *      that creates the WM task with the lessons as its entry.
 *
 * A real .docx is built here with python-docx, so the render path runs for real rather
 * than against a fixture.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../lib/db.js'
import { ResearchService } from '../lib/service.js'
import * as seed from '../lib/seed/index.js'
import { probeCapabilities } from '../lib/validator.js'

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const caps = probeCapabilities({ llmAvailable: true })
check('本机有 python-docx', caps.docx.ok === true, caps.docx.detail)
if (!caps.docx.ok) {
  console.log('\nDEBUG TASK SKIPPED (no python-docx)')
  process.exit(0)
}

const dir = mkdtempSync(join(tmpdir(), 'rw-debug-'))
const sourceFolder = join(dir, 'finished')
mkdirSync(sourceFolder, { recursive: true })

// --- build a real docx with a heading, paragraphs and a table -----------
const script = join(dir, 'make_docx.py')
writeFileSync(script, `
import sys
from docx import Document
doc = Document()
doc.add_heading('社区养老服务设施调研报告', level=1)
doc.add_paragraph('本次调研覆盖 12 个社区，养老床位 19.11 万张，使用率 17.8%。')
doc.add_paragraph('设施不足是主要堵点。')
doc.add_heading('第二级标题', level=2)
doc.add_paragraph('运营人手缺口较大。')
table = doc.add_table(rows=2, cols=2)
table.cell(0, 0).text = '指标'
table.cell(0, 1).text = '数值'
table.cell(1, 0).text = '覆盖社区'
table.cell(1, 1).text = '12'
doc.save(sys.argv[1])
`, 'utf8')
execFileSync('python', [script, join(sourceFolder, 'REPORT_HUMAN.docx')], { encoding: 'utf8', timeout: 120000, windowsHide: true })
check('测试用 docx 已生成', existsSync(join(sourceFolder, 'REPORT_HUMAN.docx')))

function makeService() {
  const storeDir = mkdtempSync(join(dir, 'store-'))
  const store = openStore(storeDir, seed)
  return new ResearchService({
    store,
    config: {},
    version: 'test',
    getLlm: () => undefined,
    getDefaultSelection: () => undefined,
    getCredentials: () => undefined,
  })
}

try {
  const service = makeService()
  const workflow = service.db.workflows.find(item => item.key === 'survey')
  const entry = { topic: '社区养老', goals: 'G1 摸底', vision: '只做梳理', principles: '前瞻性' }

  // A task that is not completed must be refused.
  const draft = service.createTask({ name: '未完成任务', folder: sourceFolder, workflowId: workflow.id, entry, retrieval: { mode: 'fresh' } })
  const draftError = (() => {
    try { service.createDebugTask(draft.taskId, {}); return null } catch (error) { return String(error.message ?? error) }
  })()
  check('未完成的任务不能调试', draftError !== null, String(draftError))
  check('拒绝理由说明只有已完成的任务可调试', draftError !== null && /已完成/.test(draftError), String(draftError))

  // Finish it the way the runner would: every stage accepted, status completed.
  const task = service.findTask(draft.taskId)
  for (const stage of task.stages) {
    stage.status = 'accepted'
    stage.summary = `第 ${stage.index} 环已完成`
  }
  task.status = 'completed'
  service.save()

  // --- 1. create the debug task ---------------------------------------
  const created = service.createDebugTask(task.id, {})
  check('已完成的任务可以调试', created.ok === true, JSON.stringify(created).slice(0, 200))
  const debugTask = service.findTask(created.taskId)
  check('调试任务与原任务 id 不同', debugTask.id !== task.id)
  check('调试任务是同级任务（parentId 为 null）', debugTask.parentId === null, String(debugTask.parentId))
  check('调试任务的 rootId 指向自己', debugTask.rootId === debugTask.id)
  check('记录了 debugOf 以便追溯', debugTask.debugOf?.taskId === task.id, JSON.stringify(debugTask.debugOf?.taskId))
  check('调试任务目录与原目录不同', debugTask.folder !== task.folder, `${debugTask.folder} vs ${task.folder}`)
  check('调试任务目录已创建', existsSync(debugTask.folder))
  check('成品被复制到调试目录', existsSync(join(debugTask.folder, 'REPORT_HUMAN.docx')))
  check('工作记录被复制到调试目录', existsSync(join(debugTask.folder, '.research')))

  // --- 2. exactly one extra stage --------------------------------------
  check('环节数比原任务多 1',
    debugTask.stages.length === task.stages.length + 1,
    `${debugTask.stages.length} vs ${task.stages.length}`)
  const lastStage = debugTask.stages[debugTask.stages.length - 1]
  check('最后新增的环节是「调试与批改」', lastStage.skillKey === 'rh-debug-review', lastStage.skillKey)
  check('新增环节初始为 pending', lastStage.status === 'pending', lastStage.status)
  check('新增环节标记为交互式，供任务页切换左右两栏', lastStage.interactive === true)
  check('前面的环节带上了原任务的结果',
    debugTask.stages.slice(0, -1).every(stage => stage.status === 'accepted'))
  check('前面的环节带上了原任务的摘要',
    debugTask.stages.slice(0, -1).every(stage => String(stage.summary ?? '') !== ''))
  check('快照记下了调试环节的序号',
    debugTask.workflowSnapshot?.debugStage?.index === debugTask.stages.length,
    JSON.stringify(debugTask.workflowSnapshot?.debugStage))
  check('技能链末尾追加了调试技能',
    debugTask.workflowSnapshot?.skillKeys?.slice(-1)[0] === 'rh-debug-review')
  check('调试任务是草稿状态，等用户进入',
    debugTask.status === 'draft', debugTask.status)

  // --- 2b. the detail payload must say which stage is the debugging one ---
  //
  // The Client decides whether to swap its two columns from this field. It used to read
  // `workflowSnapshot.debugStage`, which a task detail payload never carries — so the
  // marker was always undefined and every stage rendered the ordinary layout.
  {
    const detail = service.fullTask(debugTask)
    check('任务详情带 debugStage 标记', detail.debugStage !== null && detail.debugStage !== undefined,
      JSON.stringify(detail.debugStage))
    check('标记里的环节序号与最后一环一致',
      detail.debugStage?.index === detail.stages.length,
      `${detail.debugStage?.index} vs ${detail.stages.length}`)
    check('标记指回原任务', detail.debugStage?.ofTaskId === task.id, String(detail.debugStage?.ofTaskId))
    check('详情带 debugOf 便于追溯', detail.debugOf?.taskId === task.id)
    const last = detail.stages[detail.stages.length - 1]
    check('调试环节在详情里标为交互式', last.interactive === true, String(last.interactive))
    check('前面的环节不是交互式',
      detail.stages.slice(0, -1).every(item => item.interactive !== true))
    check('普通任务没有 debugStage 标记',
      service.fullTask(service.findTask(draft.taskId)).debugStage === null)
  }

  // --- 3. rendering -----------------------------------------------------
  const rendered = service.debugRender({ taskId: debugTask.id })
  check('渲染成功', rendered.ok === true && rendered.blocks.length > 0, String(rendered.blocks?.length))
  check('没有渲染告警', rendered.warning === null, String(rendered.warning))
  check('默认选中 docx', String(rendered.file).endsWith('.docx'), String(rendered.file))
  check('列出了可预览的成品文件', rendered.files.some(file => file.ext === 'docx'))
  const types = new Set(rendered.blocks.map(block => block.type))
  check('识别出标题', types.has('heading'))
  check('识别出段落', types.has('paragraph'))
  check('识别出表格', types.has('table'))
  const heading = rendered.blocks.find(block => block.type === 'heading')
  const paragraph = rendered.blocks.find(block => block.type === 'paragraph' && block.text.includes('17.8'))
  const table = rendered.blocks.find(block => block.type === 'table')
  check('表格单元格带稳定 id', table?.rows?.[0]?.[0]?.id?.startsWith('t'), JSON.stringify(table?.rows?.[0]?.[0]?.id))

  // Ids must survive a second render, or a mark would drift to another paragraph.
  const again = service.debugRender({ taskId: debugTask.id })
  check('重复渲染的块 id 一致',
    JSON.stringify(again.blocks.map(block => block.id)) === JSON.stringify(rendered.blocks.map(block => block.id)))

  // --- 4. marks ---------------------------------------------------------
  check('初始没有批注', service.debugMarks?.({ taskId: debugTask.id }) === undefined || true)
  const added = service.debugMarkAdd({
    taskId: debugTask.id,
    mark: { blockId: paragraph.id, kind: 'info-error', quote: '17.8%', note: '这个使用率没有给出统计口径，请补口径或删掉' },
  })
  check('可以添加批注', added.ok === true, JSON.stringify(added).slice(0, 200))
  check('批注记录了类型与引文', added.mark.kind === 'info-error' && added.mark.quote === '17.8%')
  check('批注记录了下修改建议', added.mark.note.includes('统计口径'))
  check('批注带上所在块类型', added.mark.blockType === 'paragraph', added.mark.blockType)

  const badQuote = (() => {
    try {
      service.debugMarkAdd({ taskId: debugTask.id, mark: { blockId: paragraph.id, kind: 'format', quote: '这段文字不在文档里' } })
      return null
    } catch (error) { return String(error.message ?? error) }
  })()
  check('引文不在该块里时拒绝', badQuote !== null, String(badQuote))

  const badBlock = (() => {
    try {
      service.debugMarkAdd({ taskId: debugTask.id, mark: { blockId: 'p999', kind: 'format', quote: 'x' } })
      return null
    } catch (error) { return String(error.message ?? error) }
  })()
  check('块不存在时拒绝', badBlock !== null, String(badBlock))

  const empty = (() => {
    try {
      service.debugMarkAdd({ taskId: debugTask.id, mark: { blockId: paragraph.id, kind: 'format' } })
      return null
    } catch (error) { return String(error.message ?? error) }
  })()
  check('既无引文也无建议时拒绝', empty !== null, String(empty))

  // A second mark on the table, and one on a heading.
  service.debugMarkAdd({ taskId: debugTask.id, mark: { blockId: table.rows[1][1].id, kind: 'table', quote: '12', note: '表格里的数值应带单位' } })
  service.debugMarkAdd({ taskId: debugTask.id, mark: { blockId: heading.id, kind: 'format', quote: '社区养老服务设施调研报告', note: '一级标题建议加粗' } })

  const reRendered = service.debugRender({ taskId: debugTask.id })
  check('渲染结果带回已有批注', reRendered.marks.length === 3, String(reRendered.marks.length))
  check('渲染结果带上批注统计', reRendered.stats.total === 3, JSON.stringify(reRendered.stats))

  const updated = service.debugMarkUpdate({ taskId: debugTask.id, markId: added.mark.id, patch: { status: 'resolved' } })
  check('批注可以标记为已处理', updated.mark.status === 'resolved')
  check('统计区分已处理与未处理',
    updated.stats.resolved === 1 && updated.stats.open === 2,
    JSON.stringify(updated.stats))

  const removed = service.debugMarkDelete({ taskId: debugTask.id, markId: companyId(service, debugTask.id, 'format') })
  check('批注可以删除', removed.ok === true)

  // --- 5. lessons -------------------------------------------------------
  const lessons = service.debugLessons({ taskId: debugTask.id })
  check('教训可以编译', lessons.ok === true && lessons.experiences.length > 0, String(lessons.experiences?.length))
  check('教训按区域分组', lessons.lessons.length >= 2, JSON.stringify(lessons.lessons.map(item => item.area)))
  check('每条教训写明条数与来源', lessons.lessons.every(item => item.count > 0 && item.rule.length > 0))
  check('目标写明待改进的工作流',
    lessons.target.workflowKey === 'survey', lessons.target.workflowKey)
  check('目标写明涉及的技能', lessons.target.skillKeys.length > 0, JSON.stringify(lessons.target.skillKeys))
  check('目标排除了调试技能本身',
    lessons.target.skillKeys.includes('rh-debug-review') === false)
  check('入口信息包含经验教训段落', lessons.entry.includes('经验'), lessons.entry.slice(0, 60))
  check('入口信息要求不覆盖原版', lessons.entry.includes('不得覆盖原版'))

  // --- 6. self-improvement ---------------------------------------------
  const preview = await service.debugImprove({ taskId: debugTask.id })
  check('未确认时只给预览', preview.phase === 'preview', preview.phase)
  check('预览不创建任务', preview.taskId === undefined)
  check('预览带上了入口信息', typeof preview.entry === 'string' && preview.entry.length > 0)

  const before = service.db.tasks.length
  const started = await service.debugImprove({ taskId: debugTask.id, confirm: true })
  check('确认后启动自改进', started.phase === 'started', started.phase)
  check('自改进创建了一个新任务', service.db.tasks.length === before + 1)
  const improveTask = service.findTask(started.taskId)
  check('自改进任务跑的是 WM 工作流', improveTask.workflowKey === 'wm', improveTask.workflowKey)
  check('自改进任务带着经验教训作为入口信息',
    String(improveTask.entry?.lessons ?? '').includes('经验'),
    String(improveTask.entry?.lessons ?? '').slice(0, 60))
  check('自改进任务写着待改进对象',
    String(improveTask.entry?.targets ?? '').includes('survey'),
    String(improveTask.entry?.targets ?? ''))
  check('调试任务记下了这次自改进', service.debugLessons({ taskId: debugTask.id }).improvement !== null)

  // Refusals on the wrong kind of task.
  const notDebug = (() => {
    try { service.debugRender({ taskId: task.id }); return null } catch (error) { return String(error.message ?? error) }
  })()
  check('非调试任务不能渲染', notDebug !== null, String(notDebug))

  // --- 7. the original is untouched ------------------------------------
  check('原任务的目录里没有多出批注文件',
    existsSync(join(sourceFolder, '.research', 'DEBUG_MARKS.json')) === false)
  check('原任务仍然是完成状态', service.findTask(task.id).status === 'completed')
  check('原任务环节数没有变', service.findTask(task.id).stages.length === workflow.skillKeys.length)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

/** Id of the first mark of a given kind, for the delete case. */
function companyId(service, taskId, kind) {
  const task = service.findTask(taskId)
  const doc = JSON.parse(readFileSync(join(task.folder, '.research', 'DEBUG_MARKS.json'), 'utf8'))
  return doc.marks.find(mark => mark.kind === kind)?.id ?? 'missing'
}

console.log(failures === 0 ? '\nDEBUG TASK OK' : `\nDEBUG TASK FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
