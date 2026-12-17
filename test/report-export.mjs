/**
 * Report export pipeline: markdown → LaTeX → PDF, and markdown → docx.
 *
 *   node test/report-export.mjs
 *
 * The two study workflows end with an export stage, so "the toolchain works" is now
 * part of the product, not a nice-to-have. This test runs the exact commands the
 * skill prescribes against a real Chinese report:
 *
 *   xelatex (twice, for the table of contents) and python-docx.
 *
 * It is deterministic and cheap: no model call, just the local tools. If a tool
 * disappears from this machine the failure says which one, instead of the export
 * stage failing at 3am with an empty PDF.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WORKFLOWS } from '../lib/seed/workflows.js'
import { probeCapabilities } from '../lib/validator.js'

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex')

// --- 1. the workflows carry the export stage and it is audit-signed ------
for (const key of ['survey', 'litreview']) {
  const workflow = WORKFLOWS.find(item => item.key === key)
  // Loop comparison stages now follow the export stage, so find export by key
  // rather than assuming it is last.
  const exportIndex = workflow.skillKeys.indexOf('rh-report-export')
  check(`${key} 含成品导出环节`, exportIndex >= 0, String(exportIndex))
  // Export is a mechanical product: it must be signed by the audit, never by a
  // paid review that would have nothing to judge.
  check(`${key} 的导出环节由确定性审计签收`,
    exportIndex >= 0 && workflow.stagePolicy.signers[exportIndex] === 'audit',
    JSON.stringify(workflow.stagePolicy.signers))
  check(`${key} 的签收人数量与环节数一致`,
    workflow.stagePolicy.signers.length === workflow.skillKeys.length,
    `${workflow.stagePolicy.signers.length} vs ${workflow.skillKeys.length}`)
  // Every stage still has its own criteria and a verdict path.
  const paths = new Set(workflow.contracts.acceptance.match(/verdicts\/\d\d-/g) ?? [])
  check(`${key} 每一环都有判据与落盘路径`, paths.size === workflow.skillKeys.length,
    `${paths.size} vs ${workflow.skillKeys.length}`)
  // The wording must follow the real stage count, so a stage added later cannot
  // leave the contract saying "seven stages" over an eight-stage chain.
  const CN = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二']
  const expectedExit = `${CN[workflow.skillKeys.length]}个环节全部 accepted`
  check(`${key} 的结束条件按实际环数措辞`,
    workflow.contracts.exit.startsWith(expectedExit),
    `want "${expectedExit}", got "${workflow.contracts.exit.slice(0, 24)}"`)
  check(`${key} 的契约提到导出成品`,
    /docx/.test(workflow.contracts.acceptance) && /pdf/i.test(workflow.contracts.acceptance))
  check(`${key} 的导出环节禁止降级`,
    /不许|不得|不降级|显式报错/.test(workflow.contracts.acceptance + workflow.contracts.exit))
}

// --- 2. the machine can actually produce the three formats --------------
const caps = probeCapabilities({ llmAvailable: true })
check('本机有 TeX（xelatex）', caps.tex.ok === true, caps.tex.detail)
check('本机有 python-docx', caps.docx.ok === true, caps.docx.detail)
check('本机有 python', caps.python.ok === true, caps.python.detail)

if (!caps.tex.ok || !caps.docx.ok) {
  console.log('\nREPORT EXPORT FAILURES ' + (failures + 1))
  process.exit(1)
}

const dir = mkdtempSync(join(tmpdir(), 'rw-export-'))
try {
  // A report that exercises the parts that actually break in conversion: Chinese
  // text, heading levels, a table, and a number that must survive verbatim.
  const markdown = [
    '# 社区养老服务设施使用情况调研报告',
    '',
    '## 一、基本情况',
    '',
    '本次调研覆盖 12 个社区，养老床位 19.11 万张，使用率 17.8%。',
    '',
    '## 二、主要堵点',
    '',
    '| 堵点 | 涉及社区数 |',
    '|---|---|',
    '| 设施不足 | 7 |',
    '| 运营人手缺 | 5 |',
    '',
    '## 三、建议',
    '',
    '建议按设施补强、运营跟进、财政不新增投入三条原则推进。',
  ].join('\n')
  writeFileSync(join(dir, 'REPORT.md'), markdown, 'utf8')

  const headings = (markdown.match(/^#{1,6} /gm) ?? []).length
  const tables = (markdown.match(/^\|.*\|$/gm) ?? []).length > 0 ? 1 : 0
  // `#` once plus `##` three times is four headings. On export the `#` becomes the
  // document title and each `##` a level-1 heading, so the count stays four.
  check('样例报告含标题与表格', headings === 4 && tables === 1, `${headings} 标题 / ${tables} 表`)

  // --- LaTeX source ------------------------------------------------------
  const tex = [
    '\\documentclass[UTF8,a4paper,11pt]{ctexart}',
    '\\usepackage{booktabs}',
    '\\usepackage{longtable}',
    '\\usepackage{graphicx}',
    '\\usepackage[margin=2.4cm]{geometry}',
    '\\title{社区养老服务设施使用情况调研报告}',
    '\\date{2026-12-06}',
    '\\begin{document}',
    '\\maketitle',
    '\\tableofcontents',
    '\\newpage',
    '\\section{基本情况}',
    '本次调研覆盖 12 个社区，养老床位 19.11 万张，使用率 17.8\\%。',
    '\\section{主要堵点}',
    '\\begin{tabular}{lr}',
    '\\toprule',
    '堵点 & 涉及社区数 \\\\',
    '\\midrule',
    '设施不足 & 7 \\\\',
    '运营人手缺 & 5 \\\\',
    '\\bottomrule',
    '\\end{tabular}',
    '\\section{建议}',
    '建议按设施补强、运营跟进、财政不新增投入三条原则推进。',
    '\\end{document}',
  ].join('\n')
  const texPath = join(dir, 'REPORT.tex')
  writeFileSync(texPath, tex, 'utf8')
  check('LaTeX 源码已生成', existsSync(texPath) && statSync(texPath).size > 0)
  check('LaTeX 源码用 ctexart 以支持中文', tex.includes('ctexart'))

  // --- compile twice: the TOC and cross references need the second run ---
  let compile = null
  for (let pass = 1; pass <= 2; pass += 1) {
    compile = spawnSync('xelatex', ['-interaction=nonstopmode', '-halt-on-error', 'REPORT.tex'], {
      cwd: dir, encoding: 'utf8', timeout: 180_000, windowsHide: true,
    })
    check(`xelatex 第 ${pass} 轮退出码为 0`, compile.status === 0,
      `${compile.status} ${String(compile.stdout ?? '').split('\n').filter(line => /^!/.test(line)).slice(0, 3).join(' ')}`)
    if (compile.status !== 0) break
  }
  const log = (() => { try { return readFileSync(join(dir, 'REPORT.log'), 'utf8') } catch { return '' } })()
  const pdfPath = join(dir, 'REPORT.pdf')
  check('PDF 已生成', existsSync(pdfPath) && statSync(pdfPath).size > 0,
    existsSync(pdfPath) ? String(statSync(pdfPath).size) : 'missing')
  check('编译日志里有 Output written', /Output written on REPORT\.pdf/.test(log))
  const undefinedRefs = (log.match(/There were undefined references/g) ?? []).length
  const undefinedCommands = (log.match(/Undefined control sequence/g) ?? []).length
  check('日志里没有未定义引用', undefinedRefs === 0, String(undefinedRefs))
  check('日志里没有未定义命令', undefinedCommands === 0, String(undefinedCommands))
  const pages = Number((log.match(/Output written on REPORT\.pdf \((\d+) page/) ?? [])[1] ?? 0)
  check('PDF 至少一页', pages >= 1, String(pages))

  // --- docx through python-docx -----------------------------------------
  const scriptPath = join(dir, 'make_docx.py')
  writeFileSync(scriptPath, [
    'import json, sys',
    'from docx import Document',
    'from docx.shared import Pt, Cm',
    'from docx.oxml.ns import qn',
    '',
    'out = sys.argv[1]',
    'doc = Document()',
    'normal = doc.styles["Normal"]',
    'normal.font.name = "Times New Roman"',
    'normal.font.size = Pt(11)',
    'normal.element.rPr.rFonts.set(qn("w:eastAsia"), "等线")',
    'doc.add_heading("社区养老服务设施使用情况调研报告", level=0)',
    'doc.add_heading("一、基本情况", level=1)',
    'doc.add_paragraph("本次调研覆盖 12 个社区，养老床位 19.11 万张，使用率 17.8%。")',
    'doc.add_heading("二、主要堵点", level=1)',
    'table = doc.add_table(rows=3, cols=2)',
    'table.style = "Table Grid"',
    'for row, (a, b) in enumerate([("堵点", "涉及社区数"), ("设施不足", "7"), ("运营人手缺", "5")]):',
    '    table.cell(row, 0).text = a',
    '    table.cell(row, 1).text = b',
    'doc.add_heading("三、建议", level=1)',
    'doc.add_paragraph("建议按设施补强、运营跟进、财政不新增投入三条原则推进。")',
    'doc.save(out)',
    'doc2 = Document(out)',
    'print(json.dumps({',
    '    "paragraphs": len(doc2.paragraphs),',
    '    "headings": sum(1 for p in doc2.paragraphs if p.style.name.startswith(("Heading", "Title"))),',
    '    "tables": len(doc2.tables),',
    '}))',
  ].join('\n'), 'utf8')
  const docxPath = join(dir, 'REPORT.docx')
  let docxInfo = null
  let docxError = null
  try {
    const stdout = execFileSync('python', [scriptPath, docxPath], { encoding: 'utf8', timeout: 120_000, windowsHide: true })
    docxInfo = JSON.parse(String(stdout).trim().split(/\r?\n/).pop())
  } catch (error) {
    docxError = String(error?.message ?? error)
  }
  check('docx 已生成', existsSync(docxPath) && statSync(docxPath).size > 0, docxError ?? 'missing')
  check('docx 能被 python-docx 重新打开并统计', docxInfo !== null, docxError)
  if (docxInfo !== null) {
    // One-to-one: the markdown title becomes the Word Title style, each `##` a
    // Heading 1. A mismatch means content was dropped during conversion.
    check('docx 的标题数与中间稿一致',
      docxInfo.headings === headings, `${docxInfo.headings} vs ${headings}`)
    check('docx 的表格数与中间稿一致', docxInfo.tables === tables, `${docxInfo.tables} vs ${tables}`)
    check('docx 有正文段落', docxInfo.paragraphs >= 4, String(docxInfo.paragraphs))
  }

  // --- the manifest ties the three together ------------------------------
  const manifest = {
    kind: 'research-workbench/export',
    schema: 1,
    at: new Date().toISOString(),
    source: { path: join(dir, 'REPORT.md'), sha256: sha256(join(dir, 'REPORT.md')) },
    tools: {
      tex: caps.tex.detail,
      docx: caps.docx.detail,
      python: caps.python.detail,
    },
    files: [
      { format: 'latex', path: texPath, bytes: statSync(texPath).size, sha256: sha256(texPath) },
      { format: 'pdf', path: pdfPath, bytes: statSync(pdfPath).size, sha256: sha256(pdfPath), pages },
      { format: 'docx', path: docxPath, bytes: statSync(docxPath).size, sha256: sha256(docxPath) },
    ],
  }
  const manifestPath = join(dir, 'EXPORT_MANIFEST.json')
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8')
  const reread = JSON.parse(readFileSync(manifestPath, 'utf8'))
  check('清单记录三份成品', reread.files.length === 3, String(reread.files.length))
  check('清单的三种格式齐全',
    ['latex', 'pdf', 'docx'].every(format => reread.files.some(item => item.format === format)))
  check('清单里每份的 sha256 与磁盘一致',
    reread.files.every(item => sha256(item.path) === item.sha256))
  check('清单里每份的字节数大于零', reread.files.every(item => item.bytes > 0))
  check('清单记录工具版本', /python-docx/.test(reread.tools.docx) && reread.tools.tex.length > 0)
  check('清单记录中间稿哈希以证明三份同源',
    /^[0-9a-f]{64}$/.test(reread.source.sha256), reread.source.sha256)

  // The report's numbers must survive conversion verbatim: a mangled number is the
  // quiet failure that makes an export worse than no export.
  const pdfText = (() => {
    const found = spawnSync('pdftotext', [pdfPath, '-'], { encoding: 'utf8', timeout: 60_000, windowsHide: true })
    return found.status === 0 ? String(found.stdout ?? '') : ''
  })()
  if (pdfText !== '') {
    check('PDF 里的关键数字未被改写',
      pdfText.includes('19.11') && pdfText.includes('17.8'), '数字丢失')
    check('PDF 里有中文标题', pdfText.includes('社区养老服务设施使用情况调研报告'))
  } else {
    // pdftotext is optional: say so rather than claim a check that did not run.
    console.log('SKIP  PDF 文本比对（本机无 pdftotext，用日志与文件大小代替校验）')
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nREPORT EXPORT OK' : `\nREPORT EXPORT FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
