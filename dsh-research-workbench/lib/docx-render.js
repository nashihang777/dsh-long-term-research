/**
 * Render a .docx into blocks a browser can show and a user can mark.
 *
 * The plugin's deliverable is a Word file, so the debugging pass has to show the Word
 * file as it reads — not a text dump. Rather than port a full OOXML parser, this asks
 * python-docx (already a probed capability, since the export stage writes .docx with it)
 * for the body in document order and turns it into a flat block list:
 *
 *   { id, type: 'heading' | 'paragraph' | 'list' | 'table' | 'image' | 'empty', text, cells? }
 *
 * Ids are derived from the position in the body (`p12`, `t3`, `t3r0c2`), so they are
 * stable across renders of the same file — a mark that says "paragraph 12" keeps meaning
 * the same paragraph after a reload, and a moved paragraph is detected rather than
 * silently re-pointed.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'

/** Parse output cap: a 300-page manual is not a debugging target and would freeze the pane. */
export const MAX_BLOCKS = 2000
export const MAX_TEXT = 400_000

const PYTHONS = ['python', 'python3']

/**
 * python-docx walk.
 *
 * `iter_inner_content()` yields paragraphs and tables in document order, which is what
 * makes the rendered page match the file. Each paragraph is classified by its style id:
 * headings carry a level so the pane can show structure, list styles become list items,
 * and a paragraph holding a drawing becomes an image placeholder (the bytes are not
 * needed for marking — only a visible anchor and its caption).
 */
const PY_SCRIPT = `
import json, sys
# Windows consoles default to GBK here, and a report full of Chinese text makes the
# final print() raise UnicodeEncodeError. Force UTF-8 on both directions.
try:
    sys.stdout.reconfigure(encoding='utf-8')
    sys.stderr.reconfigure(encoding='utf-8')
except Exception:
    pass
import docx
from docx.table import Table
from docx.text.paragraph import Paragraph
from docx.oxml.ns import qn

path = sys.argv[1]
max_blocks = int(sys.argv[2])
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

blocks = []
p_index = 0
t_index = 0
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
    text = (item.text or '').strip()
    level = heading_level(style)
    if has_drawing(item):
        # Keep the caption text if the paragraph mixes an image with a caption.
        blocks.append({'id': 'p%d' % p_index, 'type': 'image', 'text': text[:400]})
    elif level > 0 and text:
        blocks.append({'id': 'p%d' % p_index, 'type': 'heading', 'level': min(level, 6), 'text': text[:2000]})
    elif text == '':
        blocks.append({'id': 'p%d' % p_index, 'type': 'empty', 'text': ''})
    elif is_list(style):
        blocks.append({'id': 'p%d' % p_index, 'type': 'list', 'text': text[:2000]})
    else:
        blocks.append({'id': 'p%d' % p_index, 'type': 'paragraph', 'text': text[:4000]})
    p_index += 1

print(json.dumps({'blocks': blocks}, ensure_ascii=False))
`

function runPython(script, args) {
  let lastError = ''
  for (const command of PYTHONS) {
    const result = spawnSync(command, ['-c', script, ...args], {
      encoding: 'utf8',
      timeout: 120_000,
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

/**
 * Render one file. Returns `{ ok, kind, blocks, text, warning }`.
 *
 * A missing file, an unreadable archive or a missing python-docx all come back as a
 * warning with an empty block list, never as a thrown error: the debugging pane must
 * still open so the user can see why and pick another file.
 */
export function renderDocx(path, { maxBlocks = MAX_BLOCKS } = {}) {
  if (typeof path !== 'string' || path.trim() === '') {
    return { ok: false, kind: 'none', blocks: [], text: '', warning: 'no file given' }
  }
  if (!existsSync(path)) {
    return { ok: false, kind: 'none', blocks: [], text: '', warning: `file not found: ${path}` }
  }
  let size = 0
  try { size = statSync(path).size } catch { size = 0 }
  if (size === 0) return { ok: false, kind: 'none', blocks: [], text: '', warning: 'empty file' }

  const probed = runPython(PY_SCRIPT, [path, String(maxBlocks)])
  if (probed.ok !== true) {
    return {
      ok: false,
      kind: 'none',
      blocks: [],
      text: '',
      warning: `cannot render: ${probed.error}`,
    }
  }
  const blocks = Array.isArray(probed.data?.blocks) ? probed.data.blocks : []
  const text = blocks
    .map(block => (block.type === 'table'
      ? (block.rows ?? []).map(row => row.map(cell => cell.text).join(' | ')).join('\n')
      : String(block.text ?? '')))
    .join('\n')
  return {
    ok: true,
    kind: 'docx',
    blocks,
    text: text.slice(0, MAX_TEXT),
    textTruncated: text.length > MAX_TEXT,
    blocksTruncated: blocks.length >= maxBlocks,
    warning: null,
  }
}
