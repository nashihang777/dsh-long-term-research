/**
 * Export bundle verification: links must survive in all three formats.
 *
 *   node test/export-links.mjs
 *
 * The user's requirement is that a reader can click a reference and land on the
 * source, in whatever format they opened. That is a fact about bytes, so this test
 * builds a real bundle (xelatex + python-docx) and checks the verifier both ways:
 *
 *   - a correct bundle passes, with the link counts measured from the files;
 *   - a docx whose reference is plain text fails, even though the manifest claims
 *     the links are there. A verifier that trusts the manifest guards nothing.
 *
 * Skipped, not failed, when the toolchain is absent: a machine without TeX cannot
 * prove anything about PDFs.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { auditStage } from '../lib/audit.js'
import { countTexHref, verifyExportBundle } from '../lib/export-verify.js'
import { probeCapabilities } from '../lib/validator.js'

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex')

const caps = probeCapabilities({ llmAvailable: true })
check('本机有 TeX', caps.tex.ok === true, caps.tex.detail)
check('本机有 python-docx', caps.docx.ok === true, caps.docx.detail)
if (!caps.tex.ok || !caps.docx.ok) {
  console.log('\nEXPORT LINKS SKIPPED (no toolchain)')
  process.exit(0)
}

const dir = mkdtempSync(join(tmpdir(), 'rw-links-'))
const LINKS = [
  'https://doi.org/10.1000/alpha',
  'https://arxiv.org/abs/2401.00001',
  'https://example.org/beta-paper',
]

/** The LaTeX side: one \href per linked reference. */
function writeTex(path, { links }) {
  const body = links.map((url, index) => `\\href{${url}}{[${index + 1}] 文献 ${index + 1}。}`).join('\n\n')
  writeFileSync(path, [
    '\\documentclass[UTF8,a4paper,11pt]{ctexart}',
    '\\usepackage[unicode]{hyperref}',
    '\\urlstyle{same}',
    '\\begin{document}',
    '\\section{参考文献}',
    body,
    '\\end{document}',
  ].join('\n'), 'utf8')
  for (let pass = 0; pass < 2; pass += 1) {
    const out = spawnSync('xelatex', ['-interaction=nonstopmode', '-halt-on-error', path.split(/[\\/]/).pop()], {
      cwd: join(path, '..'), encoding: 'utf8', timeout: 180_000, windowsHide: true,
    })
    if (out.status !== 0) return `${out.status} ${String(out.stdout ?? '').slice(0, 200)}`
  }
  return null
}

const DOCX_SCRIPT = `
import sys, json
from docx import Document
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.opc.constants import RELATIONSHIP_TYPE as RT

out, mode, links = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
doc = Document()
doc.add_heading('参考文献', level=1)
for index, url in enumerate(links):
    text = '[%d] 文献 %d。' % (index + 1, index + 1)
    if mode == 'link':
        paragraph = doc.add_paragraph()
        paragraph.add_run('')
        r_id = doc.part.relate_to(url, RT.HYPERLINK, is_external=True)
        node = OxmlElement('w:hyperlink')
        node.set(qn('r:id'), r_id)
        run = OxmlElement('w:r')
        t = OxmlElement('w:t')
        t.text = text
        run.append(t)
        node.append(run)
        paragraph._p.append(node)
    else:
        # Plain text: the URL is present as characters, but nothing is clickable.
        doc.add_paragraph(text + ' ' + url)
doc.save(out)
print('ok')
`

function writeDocx(path, { links, mode }) {
  const script = join(dir, 'make_docx.py')
  writeFileSync(script, DOCX_SCRIPT, 'utf8')
  try {
    execFileSync('python', [script, path, mode, JSON.stringify(links)], { encoding: 'utf8', timeout: 120_000, windowsHide: true })
    return null
  } catch (error) {
    return String(error?.message ?? error)
  }
}

function buildBundle({ tag, docxMode }) {
  const root = join(dir, tag)
  mkdirSync(root, { recursive: true })
  const files = []
  const variants = []
  for (const variant of ['human', 'stiff']) {
    const md = join(root, `REPORT_${variant.toUpperCase()}.md`)
    writeFileSync(md, `# 社区养老调研\n\n覆盖 12 个社区，使用率 17.8%。\n\n## 参考文献\n\n${LINKS.map((url, i) => `[${i + 1}] ${url}`).join('\n')}\n`, 'utf8')
    const tex = join(root, `REPORT_${variant.toUpperCase()}.tex`)
    const texError = writeTex(tex, { links: LINKS })
    if (texError !== null) throw new Error(`xelatex failed: ${texError}`)
    const pdf = join(root, `REPORT_${variant.toUpperCase()}.pdf`)
    const docx = join(root, `REPORT_${variant.toUpperCase()}.docx`)
    const docxError = writeDocx(docx, { links: LINKS, mode: docxMode })
    if (docxError !== null) throw new Error(`python-docx failed: ${docxError}`)
    for (const [format, path] of [['latex', tex], ['pdf', pdf], ['docx', docx]]) {
      files.push({ variant, format, path, bytes: statSync(path).size, sha256: sha256(path) })
    }
    variants.push({ role: variant === 'stiff' ? 'stiff' : 'polished', path: join(root, `REPORT_${variant.toUpperCase()}.md`), sha256: sha256(join(root, `REPORT_${variant.toUpperCase()}.md`)) })
  }
  const manifest = {
    kind: 'research-workbench/export',
    schema: 2,
    files,
    variants,
    citations: { total: LINKS.length, withUrl: LINKS.length, missing: 0 },
    parity: { ok: true, detail: 'numbers and citations identical' },
  }
  const manifestPath = join(root, 'EXPORT_MANIFEST.json')
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8')
  return { root, manifestPath, manifest, files }
}

try {
  // --- 1. a correct bundle passes, with counts read from the files -------
  const good = buildBundle({ tag: 'good', docxMode: 'link' })
  check('LaTeX 里数出了三个链接', countTexHref(good.files.find(f => f.format === 'latex').path) === 3)

  const report = verifyExportBundle(good.manifestPath)
  check('合格导出包整体通过', report.ok === true, JSON.stringify(report.problems))
  check('两版都被检查到', report.measured.length === 2, String(report.measured.length))
  check('PDF 链接数等于参考文献数',
    report.measured.every(row => row.pdf === 3), JSON.stringify(report.measured.map(r => r.pdf)))
  check('docx 外部链接数等于参考文献数',
    report.measured.every(row => row.docx === 3), JSON.stringify(report.measured.map(r => r.docx)))
  check('LaTeX 链接数等于参考文献数',
    report.measured.every(row => row.tex === 3), JSON.stringify(report.measured.map(r => r.tex)))
  check('PDF 页数被读出', report.measured.every(row => Number(row.pages) >= 1))

  // --- 1b. a DOCX that repeats the same long paragraph must fail ---------
  // A real W9 export repeated one bullet 44 times in the DOCX while its markdown and
  // PDF had it once. The verifier now reads w:p texts from document.xml and flags any
  // paragraph of at least 20 chars that occurs 3+ times.
  {
    const dup = buildBundle({ tag: 'dup', docxMode: 'link' })
    const dupScript = join(dir, 'dup_docx.py')
    writeFileSync(dupScript, [
      'import sys',
      'from docx import Document',
      'doc = Document(sys.argv[1])',
      'text = "这是一段用于检验导出件重复段落的同一段文字，长度超过二十个字，重复三次应当被判定为导出缺陷。"',
      'for _ in range(3):',
      '    doc.add_paragraph(text)',
      'doc.save(sys.argv[1])',
    ].join('\n'), 'utf8')
    for (const file of dup.files.filter(entry => entry.format === 'docx')) {
      execFileSync('python', [dupScript, file.path], { encoding: 'utf8', timeout: 120_000, windowsHide: true })
      file.bytes = statSync(file.path).size
      file.sha256 = sha256(file.path)
    }
    writeFileSync(dup.manifestPath, JSON.stringify(dup.manifest, null, 2), 'utf8')
    const dupReport = verifyExportBundle(dup.manifestPath)
    check('docx 重复段落会被判失败',
      dupReport.ok === false && dupReport.problems.some(text => /repeats a paragraph 3 times/.test(text)),
      JSON.stringify(dupReport.problems))
  }

  // --- 2. a docx with plain-text references must fail --------------------
  const broken = buildBundle({ tag: 'broken', docxMode: 'plain' })
  const brokenReport = verifyExportBundle(broken.manifestPath)
  check('docx 里链接退化成纯文本时整体不通过', brokenReport.ok === false, JSON.stringify(brokenReport.problems))
  check('失败原因点名 docx 的链接数',
    brokenReport.problems.some(text => /docx has 0 links/.test(text)),
    JSON.stringify(brokenReport.problems))
  check('PDF 仍然是对的（说明失败定位到了格式，而不是笼统报错）',
    brokenReport.measured.every(row => row.pdf === 3))

  // --- 3. a missing file and a hash drift must both fail ----------------
  {
    const tampered = JSON.parse(JSON.stringify(good.manifest))
    tampered.files[0].bytes = 1
    const path = join(dir, 'tampered.json')
    writeFileSync(path, JSON.stringify(tampered), 'utf8')
    const tamperedReport = verifyExportBundle(path)
    check('体积对不上会失败', tamperedReport.ok === false)
    check('失败原因点名体积漂移',
      tamperedReport.problems.some(text => /size drift/.test(text)),
      JSON.stringify(tamperedReport.problems))
  }
  {
    const missing = JSON.parse(JSON.stringify(good.manifest))
    missing.files[1].path = join(dir, 'nope.pdf')
    const path = join(dir, 'missing.json')
    writeFileSync(path, JSON.stringify(missing), 'utf8')
    const missingReport = verifyExportBundle(path)
    check('缺文件会失败', missingReport.ok === false)
    check('失败原因点明缺哪个文件',
      missingReport.problems.some(text => /missing file/.test(text)),
      JSON.stringify(missingReport.problems))
  }

  // --- 4. too few links fails, a few missing is allowed -----------------
  {
    const few = JSON.parse(JSON.stringify(good.manifest))
    few.citations = { total: 10, withUrl: 3, missing: 7 }
    const path = join(dir, 'few.json')
    writeFileSync(path, JSON.stringify(few), 'utf8')
    check('带链接比例低于六成会失败', verifyExportBundle(path).ok === false)
  }
  {
    // 8/10 linked, 2 explicitly marked: allowed, and the arithmetic must add up.
    const allowed = JSON.parse(JSON.stringify(good.manifest))
    allowed.citations = { total: 10, withUrl: 8, missing: 2 }
    const path = join(dir, 'allowed.json')
    writeFileSync(path, JSON.stringify(allowed), 'utf8')
    const allowedReport = verifyExportBundle(path)
    // The files still hold 3 links, so the per-format comparison fails — that is the
    // point: the manifest cannot claim more links than the files contain.
    check('清单虚报链接数会被逐格式比对抓住', allowedReport.ok === false
      && allowedReport.problems.some(text => /latex has 3 links, expected 8/.test(text)),
      JSON.stringify(allowedReport.problems))
  }
  {
    const wrongSum = JSON.parse(JSON.stringify(good.manifest))
    wrongSum.citations = { total: 10, withUrl: 3, missing: 3 }
    const path = join(dir, 'wrongsum.json')
    writeFileSync(path, JSON.stringify(wrongSum), 'utf8')
    check('条目数与两项之和不符会失败',
      verifyExportBundle(path).problems.some(text => /do not add up/.test(text)))
  }

  // --- 5. the audit surfaces it as a check, not a warning ---------------
  {
    const stage = {
      index: 8,
      title: '双版本成品导出',
      skillKey: 'rh-report-export',
      artifacts: [{ path: good.manifestPath }],
      summary: '导出润色稿与原稿各三份，参考文献带可点击链接，覆盖 12 个社区。',
    }
    const skill = { content: '## 验收断言\n- a\n- b\n- c\n' }
    const t = (key, params) => {
      if (key === 'h.audit.exportLinksOk') return `ok ${params.withUrl}/${params.total}`
      if (key === 'h.audit.exportLinksFail') return `fail ${params.list}`
      return key
    }
    const audit = auditStage({ stage, skill, t, previous: null })
    const linkCheck = (audit.checks ?? []).find(item => item.id === 'export-links')
    check('审计里出现 export-links 检查项', linkCheck !== undefined)
    check('合格包在审计里是 pass', linkCheck?.status === 'pass', JSON.stringify(linkCheck))

    const badStage = { ...stage, artifacts: [{ path: broken.manifestPath }] }
    const badAudit = auditStage({ stage: badStage, skill, t, previous: null })
    const badCheck = (badAudit.checks ?? []).find(item => item.id === 'export-links')
    check('退化包在审计里是 fail', badCheck?.status === 'fail', JSON.stringify(badCheck))
    check('fail 会让整个审计不通过', badAudit.ok === false)
    check('失败信息点名 docx', /docx has 0 links/.test(String(badCheck?.detail ?? '')), String(badCheck?.detail))
  }

  // --- 5b. deliverables belong beside .research, not inside it ---------
  //
  // `.research/` is the working record; the finished report is what the user opens, so
  // it goes in the folder the user chose. A report buried one directory down is a
  // report the user will not find.
  {
    const strayed = JSON.parse(JSON.stringify(good.manifest))
    for (const entry of strayed.files) {
      entry.path = join(good.root, '.research', basename(entry.path))
    }
    // The files still exist at their real places; only the recorded paths moved, which
    // is exactly what happens when an export stage writes into `.research/`.
    const dirPath = join(good.root, '.research')
    mkdirSync(dirPath, { recursive: true })
    for (const entry of strayed.files) {
      writeFileSync(entry.path, readFileSync(join(good.root, basename(entry.path))))
    }
    const path = join(dir, 'inside-research.json')
    strayed.files = strayed.files.map(entry => ({ ...entry, sha256: sha256(entry.path), bytes: statSync(entry.path).size }))
    writeFileSync(path, JSON.stringify(strayed), 'utf8')
    const report = verifyExportBundle(path)
    check('成品写在 .research 里时失败', report.ok === false, JSON.stringify(report.problems))
    check('失败原因点名交付位置',
      report.problems.some(text => /inside \.research/.test(text)),
      JSON.stringify(report.problems))
  }

  // --- 6. stages without a manifest are untouched ----------------------
  {
    const stage = {
      index: 1,
      title: '调研方案与提纲',
      skillKey: 'rh-survey-design',
      artifacts: [{ path: join(good.root, 'REPORT_HUMAN.md') }],
      summary: '产出调研方案，目标编号 G1-G3，覆盖 12 个社区。',
    }
    const audit = auditStage({ stage, skill: { content: '## 验收断言\n- a\n- b\n- c\n' }, t: key => key, previous: null })
    check('没有清单的环节不做导出检查',
      (audit.checks ?? []).every(item => item.id !== 'export-links'))
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nEXPORT LINKS OK' : `\nEXPORT LINKS FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
