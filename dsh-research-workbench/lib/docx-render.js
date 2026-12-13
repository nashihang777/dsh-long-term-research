/**
 * Render a deliverable into blocks a browser can show and a user can mark.
 *
 * The deliverable is a Word file by default, so the debugging pass has to show the Word
 * file as it reads — not a text dump. Rather than port a full OOXML parser, this asks
 * python-docx (already a probed capability, since the export stage writes .docx with it)
 * for the body in document order.
 *
 * Formats, because a folder holds more than one:
 *   docx  — headings, paragraphs, lists, tables with cell ids, image placeholders;
 *   xlsx  — sheets as tables, one block per cell;
 *   pdf   — extracted text, one block per paragraph (layout is not markable);
 *   md/tex/txt — plain text, one block per paragraph;
 *   doc   — refused with a reason: the old binary format needs a converter this plugin
 *           does not ship, and guessing would be worse than saying so.
 *
 * Ids are derived from the position in the document (`p12`, `t3r0c2`, `s0r1c2`), so they
 * are stable across renders of the same file — a mark that says "paragraph 12" keeps
 * meaning the same paragraph after a reload.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname } from 'node:path'

/** Parse output cap: a 300-page manual is not a debugging target and would freeze the pane. */
export const MAX_BLOCKS = 2000
export const MAX_TEXT = 400_000
/** Plain text is read directly, so it gets a byte cap instead of a block cap. */
const MAX_TEXT_BYTES = 8 * 1024 * 1024

/**
 * Where the interpreter is.
 *
 * The DSH host process does not necessarily inherit the shell's PATH: `python` can exit 9009
 * here while the user has a working Conda on another drive. Rather than telling them to fix
 * PATH, ask in the places Windows itself records.
 */
let pythonCache = null

function pythonCandidates() {
  if (pythonCache !== null) return pythonCache
  const list = []
  const push = (command, prefix = []) => {
    if (typeof command !== 'string' || command.trim() === '') return
    if (list.some(item => item.command === command && item.prefix.join(' ') === prefix.join(' '))) return
    list.push({ command, prefix })
  }
  push(process.env.RW_PYTHON)
  push(process.env.DSH_PYTHON)
  push(process.env.PYTHON)
  push('python')
  push('python3')
  // The Windows launcher often stays on PATH even when python does not.
  push('py', ['-3'])

  // The registry records every installed interpreter, including ones on other drives.
  if (process.platform === 'win32') {
    try {
      const result = execFileSync('reg', ['query', 'HKCU\\Software\\Python\\PythonCore', '/s', '/v', 'ExecutablePath'], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      })
      for (const match of String(result).matchAll(/ExecutablePath\s+REG_SZ\s+(.+)/g)) push(match[1].trim())
    } catch { /* no registry entry: the rest of the list still applies */ }
  }

  const home = process.env.USERPROFILE ?? process.env.HOME ?? ''
  if (home !== '') {
    push(home + '\\miniconda3\\python.exe')
    push(home + '\\anaconda3\\python.exe')
  }
  pythonCache = list
  return list
}

/** Shared preamble: Windows consoles default to GBK, and Chinese text makes print() raise. */
const PY_HEAD = `
import json, sys
try:
    sys.stdout.reconfigure(encoding='utf-8')
    sys.stderr.reconfigure(encoding='utf-8')
except Exception:
    pass
`

const PY_DOCX = PY_HEAD + `
import base64
import docx
from docx.table import Table
from docx.text.paragraph import Paragraph
from docx.oxml.ns import qn

path = sys.argv[1]
max_blocks = int(sys.argv[2])
# A preview pane is not a download manager: inline a reasonable amount, then say why not.
MAX_IMAGE_BYTES = 2_000_000
MAX_TOTAL_IMAGE_BYTES = 12_000_000
doc = docx.Document(path)

def has_drawing(paragraph):
    return bool(paragraph._p.findall('.//' + qn('w:drawing')))

def style_of(paragraph):
    try:
        return str(paragraph.style.name or '')
    except Exception:
        return ''

def heading_level(style):
    lowered = style.lower()
    if not lowered.startswith('heading') and 'heading' not in lowered:
        if lowered.startswith('title'):
            return 1
        return 0
    digits = ''.join(ch for ch in lowered if ch.isdigit())
    return int(digits) if digits else 1

def is_list(style):
    lowered = style.lower()
    return lowered.startswith('list') or 'list' in lowered or lowered.startswith('bullet')

def image_parts(paragraph):
    """Every embedded image in this paragraph, as (bytes, mime, part name).

    The relationship id on each blip points at the media part, which python-docx has
    already loaded — so the bytes come straight out of the package without unzipping by
    hand.
    """
    found = []
    for blip in paragraph._p.findall('.//' + qn('a:blip')):
        rid = blip.get(qn('r:embed')) or blip.get(qn('r:link'))
        if not rid:
            continue
        part = None
        try:
            part = paragraph.part.related_parts[rid]
        except Exception:
            try:
                part = paragraph.part.package.part_related_by(rid)
            except Exception:
                part = None
        if part is None:
            continue
        blob = getattr(part, 'blob', None)
        if not blob:
            continue
        mime = getattr(part, 'content_type', '') or 'image/png'
        name = str(getattr(part, 'partname', '') or '')
        found.append((blob, mime, name))
    return found

blocks = []
p_index = 0
t_index = 0
total_image_bytes = 0
for item in doc.iter_inner_content():
    if len(blocks) >= max_blocks:
        break
    if isinstance(item, Table):
        rows = []
        for r, row in enumerate(item.rows):
            cells = []
            for c, cell in enumerate(row.cells):
                cells.append({'id': 't%dr%dc%d' % (t_index, r, c), 'text': (cell.text or '').strip()[:2000]})
            rows.append(cells)
        blocks.append({'id': 't%d' % t_index, 'type': 'table', 'text': '', 'rows': rows})
        t_index += 1
        continue
    if not isinstance(item, Paragraph):
        continue
    style = style_of(item)
    text_value = (item.text or '').strip()
    level = heading_level(style)
    if has_drawing(item):
        images = image_parts(item)
        if not images:
            blocks.append({'id': 'p%d' % p_index, 'type': 'image', 'text': text_value[:400],
                           'note': 'unreadable'})
            p_index += 1
            continue
        for blob, mime, name in images:
            if len(blob) > MAX_IMAGE_BYTES:
                blocks.append({'id': 'p%d' % p_index, 'type': 'image', 'text': text_value[:400],
                               'note': 'too-large', 'bytes': len(blob), 'name': name[-80:]})
                p_index += 1
                continue
            if total_image_bytes + len(blob) > MAX_TOTAL_IMAGE_BYTES:
                blocks.append({'id': 'p%d' % p_index, 'type': 'image', 'text': text_value[:400],
                               'note': 'budget-spent', 'bytes': len(blob), 'name': name[-80:]})
                p_index += 1
                continue
            total_image_bytes += len(blob)
            blocks.append({
                'id': 'p%d' % p_index,
                'type': 'image',
                'text': text_value[:400],
                'mime': mime,
                'bytes': len(blob),
                'name': name[-80:],
                'data': base64.b64encode(blob).decode('ascii'),
            })
            p_index += 1
    elif level > 0 and text_value:
        blocks.append({'id': 'p%d' % p_index, 'type': 'heading', 'level': min(level, 6), 'text': text_value[:2000]})
        p_index += 1
    elif text_value == '':
        blocks.append({'id': 'p%d' % p_index, 'type': 'empty', 'text': ''})
        p_index += 1
    elif is_list(style):
        blocks.append({'id': 'p%d' % p_index, 'type': 'list', 'text': text_value[:2000]})
        p_index += 1
    else:
        blocks.append({'id': 'p%d' % p_index, 'type': 'paragraph', 'text': text_value[:4000]})
        p_index += 1

print(json.dumps({'blocks': blocks}, ensure_ascii=False))
`

const PY_XLSX = PY_HEAD + `
import zipfile
import xml.etree.ElementTree as ET

NS = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
REL = '{http://schemas.openxmlformats.org/officeDocument/2006/relationships}'

path = sys.argv[1]
max_cells = int(sys.argv[2])

with zipfile.ZipFile(path) as archive:
    names = set(archive.namelist())

    shared = []
    if 'xl/sharedStrings.xml' in names:
        root = ET.fromstring(archive.read('xl/sharedStrings.xml'))
        for entry in root.findall(NS + 'si'):
            text = ''.join(node.text or '' for node in entry.iter(NS + 't'))
            shared.append(text)

    # Sheet order and display names come from the workbook, not from file numbering.
    sheets_meta = []
    if 'xl/workbook.xml' in names:
        book = ET.fromstring(archive.read('xl/workbook.xml'))
        rels = {}
        if 'xl/_rels/workbook.xml.rels' in names:
            rel_root = ET.fromstring(archive.read('xl/_rels/workbook.xml.rels'))
            for rel in rel_root:
                rels[rel.get('Id')] = rel.get('Target') or ''
        container = book.find(NS + 'sheets')
        if container is not None:
            for sheet in container:
                target = rels.get(sheet.get(REL + 'id'), '')
                target = target.lstrip('/')
                if target.startswith('xl/'):
                    target = target[3:]
                sheets_meta.append((sheet.get('name') or '', target))

    sheets = []
    total = 0
    for index, (name, target) in enumerate(sheets_meta):
        entry = 'xl/' + target if target else ''
        if entry not in names:
            continue
        root = ET.fromstring(archive.read(entry))
        rows = []
        data = root.find(NS + 'sheetData')
        if data is None:
            continue
        for row_index, row in enumerate(data):
            cells = []
            for cell in row:
                reference = cell.get('r') or ''
                kind = cell.get('t') or ''
                value = ''
                if kind == 'inlineStr':
                    value = ''.join(node.text or '' for node in cell.iter(NS + 't'))
                else:
                    raw = cell.find(NS + 'v')
                    if raw is not None and raw.text is not None:
                        value = raw.text
                        if kind == 's':
                            try:
                                value = shared[int(value)]
                            except Exception:
                                value = ''
                cells.append({'id': 's%dr%dc%d' % (index, row_index, len(cells)), 'ref': reference, 'text': str(value)[:2000]})
                total += 1
            if any(item['text'] != '' for item in cells):
                rows.append(cells)
            if total >= max_cells:
                break
        if rows:
            sheets.append({'index': index, 'name': name or ('sheet %d' % (index + 1)), 'rows': rows})
        if total >= max_cells:
            break

print(json.dumps({'sheets': sheets}, ensure_ascii=False))
`

const PY_PDF = PY_HEAD + `
try:
    from PyPDF2 import PdfReader
except Exception as error:
    print(json.dumps({'error': 'PyPDF2 unavailable: ' + str(error)}))
    sys.exit(0)

path = sys.argv[1]
reader = PdfReader(path)
paragraphs = []
for page_index, page in enumerate(reader.pages):
    text = page.extract_text() or ''
    for chunk in text.split('\\n\\n'):
        lines_in_chunk = [line.strip() for line in chunk.split('\\n')]
        cleaned = '\\n'.join(line for line in lines_in_chunk if line != '')
        if cleaned == '':
            continue
        paragraphs.append(cleaned[:4000])
        if len(paragraphs) >= 2000:
            break
    if len(paragraphs) >= 2000:
        break
print(json.dumps({'pages': len(reader.pages), 'paragraphs': paragraphs}, ensure_ascii=False))
`

function runPython(script, args, timeout = 120_000) {
  let lastError = ''
  for (const candidate of pythonCandidates()) {
    const result = spawnSync(candidate.command, [...candidate.prefix, '-c', script, ...args], {
      encoding: 'utf8',
      timeout,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
      // Belt and braces beside the in-script reconfigure: a child that inherits a GBK
      // console still writes UTF-8 when this is set.
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    })
    if (result.error !== undefined) { lastError = String(result.error.message ?? result.error); continue }
    if (result.status !== 0) {
      lastError = `${result.stderr ?? ''}`.trim().slice(0, 400) || `exit ${result.status}`
      continue
    }
    const line = `${result.stdout ?? ''}`.trim()
    try {
      return { ok: true, data: JSON.parse(line) }
    } catch {
      lastError = `unparsable renderer output: ${line.slice(0, 200)}`
    }
  }
  return { ok: false, error: lastError || 'python unavailable' }
}

/** Every block in document order, for counting and for the mark-position check. */
export function blockIndex(blocks) {
  const map = new Map()
  const add = block => {
    if (block === null || typeof block !== 'object') return
    map.set(String(block.id ?? ''), block)
    for (const row of Array.isArray(block.rows) ? block.rows : []) {
      for (const cell of Array.isArray(row) ? row : []) {
        if (cell !== null && typeof cell === 'object') map.set(String(cell.id ?? ''), cell)
      }
    }
  }
  for (const block of Array.isArray(blocks) ? blocks : []) add(block)
  return map
}

/** Every cell id across sheets, so a spreadsheet mark can be validated too. */
export function sheetIndex(sheets) {
  const map = new Map()
  for (const sheet of Array.isArray(sheets) ? sheets : []) {
    for (const row of Array.isArray(sheet.rows) ? sheet.rows : []) {
      for (const cell of Array.isArray(row) ? row : []) {
        if (cell !== null && typeof cell === 'object') map.set(String(cell.id ?? ''), { ...cell, type: 'cell' })
      }
    }
  }
  return map
}

/** Split plain text into paragraph blocks, keeping ids positional. */
function textBlocks(text) {
  const blocks = []
  for (const chunk of String(text).split(/\r?\n\s*\r?\n/)) {
    const cleaned = chunk.replace(/\r/g, '').trim()
    if (cleaned === '') continue
    blocks.push({ id: `p${blocks.length}`, type: 'paragraph', text: cleaned.slice(0, 4000) })
    if (blocks.length >= MAX_BLOCKS) break
  }
  return blocks
}

const failure = (path, warning) => ({ ok: false, kind: 'none', blocks: [], sheets: [], text: '', warning, path })

/**
 * Render one file. Returns `{ ok, kind, blocks, sheets, text, warning }`.
 *
 * A missing file, an unreadable archive or a missing python module all come back as a
 * warning with an empty result, never as a thrown error: the pane must still open so the
 * user can see why and pick another file.
 */
export function renderDocument(path, { maxBlocks = MAX_BLOCKS } = {}) {
  if (typeof path !== 'string' || path.trim() === '') return failure(path, 'no file given')
  if (!existsSync(path)) return failure(path, `file not found: ${path}`)
  let size = 0
  try { size = statSync(path).size } catch { size = 0 }
  if (size === 0) return failure(path, 'empty file')

  const ext = extname(path).slice(1).toLowerCase()

  if (ext === 'docx') {
    const probed = runPython(PY_DOCX, [path, String(maxBlocks)])
    if (probed.ok !== true) return failure(path, `cannot render: ${probed.error}`)
    const blocks = Array.isArray(probed.data?.blocks) ? probed.data.blocks : []
    return {
      ok: true,
      kind: 'docx',
      blocks,
      sheets: [],
      text: textOfBlocks(blocks),
      blocksTruncated: blocks.length >= maxBlocks,
      warning: null,
      path,
    }
  }

  if (ext === 'xlsx' || ext === 'xlsm') {
    const probed = runPython(PY_XLSX, [path, String(maxBlocks)])
    if (probed.ok !== true) return failure(path, `cannot render: ${probed.error}`)
    const sheets = Array.isArray(probed.data?.sheets) ? probed.data.sheets : []
    return {
      ok: true,
      kind: 'xlsx',
      blocks: [],
      sheets,
      text: sheets.map(sheet => sheet.rows.map(row => row.map(cell => cell.text).join(' | ')).join('\n')).join('\n\n'),
      warning: null,
      path,
    }
  }

  if (ext === 'pdf') {
    const probed = runPython(PY_PDF, [path])
    if (probed.ok !== true) return failure(path, `cannot render: ${probed.error}`)
    if (typeof probed.data?.error === 'string') return failure(path, probed.data.error)
    const paragraphs = Array.isArray(probed.data?.paragraphs) ? probed.data.paragraphs : []
    const blocks = paragraphs.map((text, index) => ({ id: `p${index}`, type: 'paragraph', text }))
    return {
      ok: blocks.length > 0,
      kind: 'pdf',
      blocks,
      sheets: [],
      text: paragraphs.join('\n\n'),
      // Layout cannot survive text extraction, so a mark on a PDF points at a paragraph
      // rather than a position on a page. Saying so avoids a surprise.
      warning: blocks.length === 0
        ? 'this PDF has no extractable text (a scan needs OCR, which this pane does not do)'
        : null,
      path,
    }
  }

  if (['md', 'markdown', 'tex', 'txt', 'log', 'csv', 'json'].includes(ext)) {
    if (size > MAX_TEXT_BYTES) return failure(path, `text file too large: ${Math.round(size / 1024 / 1024)} MB`)
    let text = ''
    try { text = readFileSync(path, 'utf8') } catch (error) { return failure(path, String(error?.message ?? error)) }
    const blocks = textBlocks(text)
    return {
      ok: blocks.length > 0,
      kind: 'text',
      blocks,
      sheets: [],
      text: text.slice(0, MAX_TEXT),
      warning: blocks.length === 0 ? 'the file is empty' : null,
      path,
    }
  }

  if (ext === 'doc') {
    // Said plainly rather than shown as an empty pane: the old binary Word format needs a
    // converter (LibreOffice, pandoc) that this plugin does not ship.
    return failure(path, 'the legacy .doc format cannot be rendered here; export or save it as .docx first')
  }

  return failure(path, `no renderer for .${ext}`)
}

function textOfBlocks(blocks) {
  const text = blocks
    .map(block => (block.type === 'table'
      ? (block.rows ?? []).map(row => row.map(cell => cell.text).join(' | ')).join('\n')
      : String(block.text ?? '')))
    .join('\n')
  return text.slice(0, MAX_TEXT)
}

/** Kept for callers that only handle Word documents. */
export function renderDocx(path, options = {}) {
  return renderDocument(path, options)
}
