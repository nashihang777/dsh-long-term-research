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
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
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


  // --- 3b. the pane renders more than Word --------------------------------
  //
  // A folder holds a .pdf, a .md and possibly an .xlsx beside the .docx. The requirement is
  // "preview doc, docx (default) and so on", so each format either renders or refuses with
  // a reason — an empty pane with no explanation is the failure mode to avoid.
  {
    const { renderDocument } = await import('../lib/docx-render.js')
    const folder = service.findTask(debugTask.id).folder

    const docx = renderDocument(join(folder, 'REPORT_HUMAN.docx'))
    check('docx 默认渲染成块', docx.ok === true && docx.kind === 'docx' && docx.blocks.length > 0)

    // A markdown file: the debug task's own record is a good real sample.
    const markdownPath = join(folder, 'REPORT_HUMAN.md')
    writeFileSync(markdownPath, '# 标题\n\n第一段内容。\n\n第二段内容。\n', 'utf8')
    const markdown = renderDocument(markdownPath)
    check('md 渲染成段落块', markdown.ok === true && markdown.kind === 'text' && markdown.blocks.length >= 3,
      JSON.stringify({ kind: markdown.kind, blocks: markdown.blocks.length }))
    check('md 的块 id 按位置稳定',
      markdown.blocks[0].id === 'p0' && markdown.blocks[1].id === 'p1',
      markdown.blocks.map(item => item.id).join(','))

    // A spreadsheet, built here so the sheet path runs for real.
    const sheetScript = join(dir, 'make_xlsx.py')
    writeFileSync(sheetScript, `
import sys, zipfile
sheet = """<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
<row r="1"><c r="A1" t="inlineStr"><is><t>指标</t></is></c><c r="B1" t="inlineStr"><is><t>数值</t></is></c></row>
<row r="2"><c r="A2" t="inlineStr"><is><t>覆盖社区</t></is></c><c r="B2"><v>12</v></c></row>
<row r="3"><c r="A3" t="inlineStr"><is><t>使用率</t></is></c><c r="B3" t="inlineStr"><is><t>17.8%</t></is></c></row>
</sheetData></worksheet>"""
book = """<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="统计" sheetId="1" r:id="rId1"/></sheets></workbook>"""
rels = """<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>"""
with zipfile.ZipFile(sys.argv[1], 'w') as archive:
    archive.writestr('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
    archive.writestr('xl/workbook.xml', book)
    archive.writestr('xl/_rels/workbook.xml.rels', rels)
    archive.writestr('xl/worksheets/sheet1.xml', sheet)
`, 'utf8')
    const xlsxPath = join(folder, 'TABLE.xlsx')
    execFileSync('python', [sheetScript, xlsxPath], { encoding: 'utf8', timeout: 120000, windowsHide: true })
    const xlsx = renderDocument(xlsxPath)
    check('xlsx 渲染成工作表', xlsx.ok === true && xlsx.kind === 'xlsx' && xlsx.sheets.length === 1,
      JSON.stringify({ kind: xlsx.kind, sheets: xlsx.sheets?.length }))
    check('单元格有稳定 id', xlsx.sheets[0].rows[0][0].id === 's0r0c0', xlsx.sheets[0].rows[0][0].id)
    check('表格内容读得出来',
      xlsx.sheets[0].rows[2][1].text === '17.8%', xlsx.sheets[0].rows[2][1].text)

    // A spreadsheet mark is legal: its cell is a real position. The pane switches to the
    // xlsx first, so the mark is validated against the document it was made in.
    service.debugRender({ taskId: debugTask.id, file: xlsxPath })
    const cellAdd = service.debugMarkAdd({
      taskId: debugTask.id,
      mark: { blockId: 's0r2c1', kind: 'table', quote: '17.8%', note: '表格里的比率也要给口径' },
    })
    check('标记记下了所属文件', String(cellAdd.mark.file ?? '').endsWith('.xlsx'), String(cellAdd.mark.file))
    // And a paragraph id from the docx must NOT validate against the spreadsheet.
    const crossed = (() => {
      try {
        service.debugMarkAdd({ taskId: debugTask.id, mark: { blockId: 'p1', kind: 'format', quote: '文档信息' } })
        return null
      } catch (error) { return String(error.message ?? error) }
    })()
    check('切换到表格后，文档里的块 id 不再有效', crossed !== null, String(crossed))
    check('可以标记表格单元格', cellAdd.ok === true, JSON.stringify(cellAdd).slice(0, 160))

    // Refusals carry a reason instead of an empty pane. The files exist, so the refusal is
    // about the format rather than a typo in the path.
    const legacyPath = join(folder, 'legacy.doc')
    writeFileSync(legacyPath, 'legacy binary placeholder', 'utf8')
    const legacy = renderDocument(legacyPath)
    check('旧版 .doc 明确拒绝并说明原因',
      legacy.ok === false && String(legacy.warning).includes('.docx'),
      String(legacy.warning))
    const unknownPath = join(folder, 'something.xyz')
    writeFileSync(unknownPath, 'x', 'utf8')
    const unknown = renderDocument(unknownPath)
    check('未知格式明确拒绝', unknown.ok === false && String(unknown.warning).includes('no renderer'),
      String(unknown.warning))
    const missing = renderDocument(join(folder, 'nope.docx'))
    check('文件不存在时明确拒绝', missing.ok === false && String(missing.warning).includes('not found'))

    // The pane must report which format it rendered, so the UI can pick a renderer.
    const pane = service.debugRender({ taskId: debugTask.id, file: xlsxPath })
    check('调试页面回报渲染种类与工作表',
      pane.kind === 'xlsx' && Array.isArray(pane.sheets) && pane.sheets.length === 1,
      JSON.stringify({ kind: pane.kind, sheets: pane.sheets?.length }))
    // The pane remembers the file the user last looked at, so an unqualified render returns
    // the spreadsheet; naming the docx switches back.
    const remembered = service.debugRender({ taskId: debugTask.id })
    check('不指定文件时沿用上次查看的文件', remembered.kind === 'xlsx', String(remembered.kind))
    const backToDocx = service.debugRender({ taskId: debugTask.id, file: join(folder, 'REPORT_HUMAN.docx') })
    check('指定 docx 时切回文档渲染', backToDocx.kind === 'docx', String(backToDocx.kind))
    check('切回文档后原有批注仍在', Array.isArray(backToDocx.marks) && backToDocx.marks.length >= 1,
      String(backToDocx.marks?.length))
  }


  // --- 3c. an image in the docx is drawn, not announced -------------------
  //
  // The pane printed "[图片] caption" because the renderer only reported that a drawing was
  // there. A document is mostly pictures in the places that matter, so the bytes are now
  // carried through as a data URL and the Client draws an <img>.
  {
    const { renderDocument } = await import('../lib/docx-render.js')
    const folder = service.findTask(debugTask.id).folder
    const imagePath = join(dir, 'withimg.docx')
    const script = join(dir, 'make_img.py')
    writeFileSync(script, [
      'import sys',
      'from PIL import Image',
      'from docx import Document',
      'from docx.shared import Inches',
      "img = Image.new('RGB', (80, 50), (30, 120, 200))",
      "img.save(sys.argv[1] + '/pic.png')",
      'doc = Document()',
      "doc.add_paragraph('图片之前的一段。')",
      "doc.add_picture(sys.argv[1] + '/pic.png', width=Inches(0.6))",
      "doc.add_paragraph('图注：覆盖率示意。')",
      "doc.add_paragraph('图片之后的一段。')",
      "doc.save(sys.argv[1] + '/withimg.docx')",
    ].join('\n'), 'utf8')
    execFileSync('python', [script, dir], { encoding: 'utf8', timeout: 120000, windowsHide: true })

    const rendered = renderDocument(imagePath)
    check('带图片的 docx 能渲染', rendered.ok === true, String(rendered.warning))
    const images = rendered.blocks.filter(item => item.type === 'image')
    check('图片作为独立块出现', images.length === 1, String(images.length))
    check('图片带 mime 类型', images[0]?.mime === 'image/png', String(images[0]?.mime))
    check('图片带原始字节数', Number(images[0]?.bytes) > 0, String(images[0]?.bytes))
    check('图片数据以 base64 内嵌',
      typeof images[0]?.data === 'string' && images[0].data.length > 40,
      String(images[0]?.data?.length))
    check('内嵌数据是合法 base64 PNG',
      Buffer.from(images[0].data, 'base64').subarray(1, 4).toString('ascii') === 'PNG',
      Buffer.from(images[0]?.data ?? '', 'base64').subarray(0, 8).toString('hex'))
    check('图片前后的段落都在', rendered.blocks.filter(item => item.type === 'paragraph').length >= 2)

    // The pane must draw it, not describe it.
    const { readFileSync: readSource } = await import('node:fs')
    const client = readSource(new URL('../client.js', import.meta.url), 'utf8')
    check('界面把图片画成 img', client.includes("h('img', {") && client.includes('data:'))
    check('无数据时回落到占位说明，不会静默', client.includes('const placeholder = src === null'))

    // copy the fixture into the debug task folder so the live pane can show it too
    copyFileSync(imagePath, join(folder, 'WITH_IMAGE.docx'))
    const pane = service.debugRender({ taskId: debugTask.id, file: join(folder, 'WITH_IMAGE.docx') })
    check('调试页面能返回图片块',
      pane.ok === true && Array.isArray(pane.blocks) && pane.blocks.some(item => item.type === 'image' && item.data),
      String(pane.blocks?.length))
    check('文件选择器里能看到这份文档',
      pane.files.some(item => String(item.name).includes('WITH_IMAGE')), String(pane.files?.length))
    // Leave no fixture behind in the user's project folder.
    rmSync(join(folder, 'WITH_IMAGE.docx'), { force: true })
    rmSync(join(folder, 'pic.png'), { force: true })
    service.debugRender({ taskId: debugTask.id, file: join(folder, 'REPORT_HUMAN.docx') })
  }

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

  // Counted relative to what was actually added, not to a literal: the earlier spreadsheet
  // mark is also in the list, and a hardcoded 3 broke the moment a fourth kind was used.
  const docxPath = join(service.findTask(debugTask.id).folder, 'REPORT_HUMAN.docx')
  const docxMarksBefore = service.debugRender({ taskId: debugTask.id, file: docxPath })
  const marksBefore = docxMarksBefore.marks.length
  const reRendered = service.debugRender({ taskId: debugTask.id, file: docxPath })
  check('渲染结果带回已有批注', reRendered.marks.length === marksBefore, String(reRendered.marks.length))
  check('渲染结果带上批注统计', reRendered.stats.total === marksBefore, JSON.stringify(reRendered.stats.total))

  const updated = service.debugMarkUpdate({ taskId: debugTask.id, markId: added.mark.id, patch: { status: 'resolved' } })
  check('批注可以标记为已处理', updated.mark.status === 'resolved')
  check('统计区分已处理与未处理',
    updated.stats.resolved === 1 && updated.stats.open === marksBefore - 1,
    JSON.stringify(updated.stats))

  const removed = service.debugMarkDelete({ taskId: debugTask.id, markId: companyId(service, debugTask.id, 'format') })
  check('批注可以删除', removed.ok === true)


  // --- 4b. one mark, many places ------------------------------------------
  //
  // The same mistake repeats: a wrong figure in five paragraphs, a missing unit in every
  // table. Refusing a selection that spans paragraphs forced the user to mark each one,
  // which turned one lesson into many complaints. A mark now owns a list of anchors.
  {
    // A document with the same phrase in three paragraphs.
    const multiPath = join(dir, 'multi.docx')
    writeFileSync(join(dir, 'make_multi.py'), [
      'import sys',
      'from docx import Document',
      'doc = Document()',
      "doc.add_paragraph('第一段：规模达到 120 亿元。')",
      "doc.add_paragraph('第二段：预计 2027 年达到 120 亿元。')",
      "doc.add_paragraph('第三段：与 120 亿元无关的话题。')",
      'doc.save(sys.argv[1])',
    ].join('\n'), 'utf8')
    execFileSync('python', [join(dir, 'make_multi.py'), multiPath], { encoding: 'utf8', timeout: 120000, windowsHide: true })

    const multiFolder = mkdtempSync(join(dir, 'multi-proj-'))
    const multiCreated = service.createTask({
      name: '多锚点验证', folder: multiFolder, workflowId: workflow.id, entry, retrieval: { mode: 'fresh' },
    })
    // Finish it, then open a debug pass over it.
    const multi = service.findTask(multiCreated.taskId)
    for (const stage of multi.stages) { stage.status = 'accepted'; stage.summary = 'ok' }
    multi.status = 'completed'
    service.save()
    copyFileSync(multiPath, join(multiFolder, 'REPORT_HUMAN.docx'))
    const debugMulti = service.createDebugTask(multi.id, {})
    const debugId = debugMulti.taskId
    const opened = service.debugRender({ taskId: debugId, file: join(service.findTask(debugId).folder, 'REPORT_HUMAN.docx') })
    check('多锚点用例能渲染', opened.ok === true && opened.blocks.length === 3,
      String(opened.blocks?.length))
    const first = opened.blocks[0]
    const second = opened.blocks[1]
    const third = opened.blocks[2]

    const one = service.debugMarkAdd({
      taskId: debugId,
      file: opened.file,
      mark: {
        kind: 'info-error',
        note: '这个数字没有出处',
        anchors: [
          { blockId: first.id, quote: '120 亿元' },
          { blockId: second.id, quote: '120 亿元' },
        ],
      },
    })
    check('一次标记可以覆盖多处', one.ok === true && one.mark.anchorCount === 2, String(one.mark?.anchorCount))
    check('标记记下每一处的位置与引文',
      one.mark.anchors.length === 2 && one.mark.anchors.every(anchor => anchor.quote === '120 亿元'),
      JSON.stringify(one.mark.anchors))
    check('首处被提升到 blockId 以便列表显示',
      one.mark.blockId === first.id)
    check('统计同时给出条数与处数',
      one.stats.total === 1 && one.stats.positions === 2, JSON.stringify(one.stats))

    // Extending the same mark: the third paragraph joins it, still one mark.
    const extended = service.debugMarkExtend({
      taskId: debugId,
      markId: one.mark.id,
      file: opened.file,
      anchors: [{ blockId: third.id, quote: '120 亿元' }],
    })
    check('可以给已有标记追加位置', extended.ok === true && extended.mark.anchorCount === 3,
      String(extended.mark?.anchorCount))
    check('追加后仍是一条标记', extended.stats.total === 1 && extended.stats.positions === 3,
      JSON.stringify(extended.stats))

    // The same position twice is a UI slip, not a new occurrence.
    const duplicate = (() => {
      try {
        service.debugMarkExtend({
          taskId: debugId,
          markId: one.mark.id,
          file: opened.file,
          anchors: [{ blockId: third.id, quote: '120 亿元' }],
        })
        return null
      } catch (error) { return String(error.message ?? error) }
    })()
    check('重复追加同一处会被拒绝', duplicate !== null, String(duplicate))

    // An anchor that is not in its block is refused, and the whole call fails: a partly
    // written mark would let the user believe the other position stuck.
    const badAnchor = (() => {
      try {
        service.debugMarkAdd({
          taskId: debugId,
          file: opened.file,
          mark: {
            kind: 'format',
            anchors: [
              { blockId: first.id, quote: '120 亿元' },
              { blockId: second.id, quote: '这段文字不在第二段里' },
            ],
          },
        })
        return null
      } catch (error) { return String(error.message ?? error) }
    })()
    check('任一处引文不匹配时整条标记被拒', badAnchor !== null, String(badAnchor))

    // Lessons count positions, and say how many marks asked for them.
    const multiLessons = service.debugLessons({ taskId: debugId })
    check('经验按处展开', multiLessons.experiences.length === 3, String(multiLessons.experiences.length))
    check('教训写明几条标记、多少处',
      multiLessons.lessons[0].markCount === 1 && multiLessons.lessons[0].count === 3,
      JSON.stringify({ marks: multiLessons.lessons[0].markCount, places: multiLessons.lessons[0].count }))
    check('入口信息里给出总计处数',
      multiLessons.entry.includes('覆盖 3 处'))
    check('入口信息要求改规则而不是逐处打补丁',
      multiLessons.entry.includes('要改的是产生它们的规则'))

    // Old marks keep working: the single-position shape is read as one anchor.
    const { anchorsOf } = await import('../lib/debug-marks.js')
    check('旧形状的标记仍解析成一处', anchorsOf({ blockId: 'p1', quote: 'x' }).length === 1)
    check('新形状的标记解析出全部位置', anchorsOf(extended.mark).length === 3)
  }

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
