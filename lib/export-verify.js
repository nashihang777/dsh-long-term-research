/**
 * Deterministic check of an exported report bundle.
 *
 * The contracts can say "every reference carries a clickable link", but a promise in
 * prose is not evidence. This module reads the files and counts what is actually in
 * them:
 *
 *   LaTeX  — `\href{...}` occurrences in the .tex source;
 *   PDF    — link annotations (`/Annots` → `/A` `/URI`) read by PyPDF2;
 *   docx   — external relationships in `word/_rels/document.xml.rels`.
 *
 * The PDF and docx sides need a zip/PDF reader, so one Python call produces both
 * counts and Node does the rest. Everything else (existence, size, hash, the manifest
 * arithmetic) stays in Node.
 *
 * Nothing here trusts the manifest: its numbers are compared against the files, and a
 * disagreement is a failure, not a warning.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { basename, join } from 'node:path'

/**
 * Python side: count link annotations in a PDF and external relationships in docx.
 *
 * Emitted as JSON on one line so the Node side can parse it without a temp file.
 */
const PY_PROBE = `
import json, sys, zipfile, re
import xml.etree.ElementTree as ET

def docx_external(path):
    try:
        with zipfile.ZipFile(path) as z:
            rels = z.read('word/_rels/document.xml.rels').decode('utf-8', 'replace')
            document = z.read('word/document.xml').decode('utf-8', 'replace')
    except Exception as error:
        return {'ok': False, 'error': str(error)}
    # A paragraph repeated many times inside one DOCX is what a broken markdown
    # converter produces (one real report repeated a bullet 44 times while its
    # markdown and PDF had it once). Count long paragraph texts from the XML: no
    # python-docx dependency, and hyperlink runs count too because w:t is inside w:p.
    duplicates = []
    try:
        root = ET.fromstring(document)
        ns = {'w': 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'}
        counts = {}
        for paragraph in root.iter('{http://schemas.openxmlformats.org/wordprocessingml/2006/main}p'):
            text = ''.join((node.text or '') for node in paragraph.iter('{http://schemas.openxmlformats.org/wordprocessingml/2006/main}t'))
            text = re.sub(r'\\s+', '', text)
            if len(text) >= 20:
                counts[text] = counts.get(text, 0) + 1
        duplicates = [
            {'text': text[:60], 'count': count}
            for text, count in sorted(counts.items(), key=lambda pair: (-pair[1], pair[0]))
            if count >= 3
        ]
    except Exception as error:
        return {'ok': False, 'error': 'document.xml: ' + str(error)}
    return {'ok': True, 'external': rels.count('TargetMode="External"'), 'rels': len(rels),
            'duplicates': duplicates}

def pdf_links(path):
    try:
        from PyPDF2 import PdfReader
    except Exception as error:
        return {'ok': False, 'error': 'PyPDF2 missing: ' + str(error)}
    try:
        reader = PdfReader(path)
        uris = []
        for page in reader.pages:
            annots = page.get('/Annots')
            if annots is None:
                continue
            for annot in annots.get_object():
                obj = annot.get_object()
                if str(obj.get('/Subtype')) != '/Link':
                    continue
                action = obj.get('/A')
                if action is None:
                    continue
                uri = action.get_object().get('/URI')
                if uri:
                    uris.append(str(uri))
        return {'ok': True, 'links': len(uris), 'pages': len(reader.pages), 'uris': uris}
    except Exception as error:
        return {'ok': False, 'error': str(error)}

payload = json.loads(sys.argv[1])
out = {}
if payload.get('pdf'):
    out['pdf'] = pdf_links(payload['pdf'])
if payload.get('docx'):
    out['docx'] = docx_external(payload['docx'])
print(json.dumps(out))
`

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/** Interpreters to try, in order. Mirrors the capability probe elsewhere. */
const PYTHONS = ['python', 'python3']

function runPython(script, args) {
  let lastError = ''
  for (const command of PYTHONS) {
    const result = spawnSync(command, ['-c', script, ...args], {
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    })
    if (result.error !== undefined) { lastError = String(result.error.message ?? result.error); continue }
    if (result.status !== 0) {
      lastError = `${result.stderr ?? ''}`.trim().slice(0, 300) || `exit ${result.status}`
      continue
    }
    const line = `${result.stdout ?? ''}`.trim().split(/\r?\n/).filter(Boolean).pop() ?? ''
    try {
      return { ok: true, data: JSON.parse(line) }
    } catch {
      lastError = `unparsable probe output: ${line.slice(0, 200)}`
    }
  }
  return { ok: false, error: lastError || 'python unavailable' }
}

/** Find the manifest in a set of artifact paths, or in a directory. */
export function findManifest(paths = []) {
  for (const path of paths) {
    const name = basename(String(path ?? ''))
    if (name === 'EXPORT_MANIFEST.json' && existsSync(path)) return path
  }
  return null
}

/** Count `\href{` in a LaTeX source. */
export function countTexHref(file) {
  try {
    const text = readFileSync(file, 'utf8')
    return (text.match(/\\href\{/g) ?? []).length
  } catch {
    return null
  }
}

/**
 * Verify one export bundle.
 *
 * `dir` is not required; the manifest carries absolute paths. Returns a report the
 * caller can turn into an audit check or a test assertion.
 */
export function verifyExportBundle(manifestPath) {
  const problems = []
  let manifest = null
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    return { ok: false, problems: [`manifest unreadable: ${String(error?.message ?? error)}`] }
  }

  const files = Array.isArray(manifest.files) ? manifest.files : []
  if (files.length === 0) problems.push('manifest lists no files')

  // --- deliverables belong in the project folder, not in `.research/` ----
  //
  // `.research/` is the working record: ledgers, logs, verdicts, intermediate
  // drafts. The finished report is what the user opens, so it goes beside it in the
  // folder the user chose. A report buried one directory down is a report the user
  // will not find.
  const insideWorkdir = files.filter(entry => /[\\/]\.research[\\/]/.test(String(entry?.path ?? '')))
  if (insideWorkdir.length > 0) {
    problems.push(`${insideWorkdir.length} deliverable(s) were written inside .research/ instead of the project folder: ${insideWorkdir.slice(0, 3).map(entry => basename(String(entry.path))).join(', ')}`)
  }

  // --- every listed file must exist and match the manifest ---------------
  const variants = new Map()
  for (const entry of files) {
    const path = String(entry?.path ?? '')
    const format = String(entry?.format ?? '')
    if (path === '') { problems.push('a manifest entry has no path'); continue }
    if (!existsSync(path)) { problems.push(`missing file: ${basename(path)}`); continue }
    const size = statSync(path).size
    if (size <= 0) problems.push(`empty file: ${basename(path)}`)
    if (Number(entry.bytes) > 0 && Number(entry.bytes) !== size) {
      problems.push(`size drift: ${basename(path)} manifest=${entry.bytes} disk=${size}`)
    }
    if (typeof entry.sha256 === 'string' && entry.sha256 !== '' && entry.sha256 !== sha256(path)) {
      problems.push(`hash drift: ${basename(path)}`)
    }
    const variant = String(entry.variant ?? 'default')
    if (!variants.has(variant)) variants.set(variant, {})
    variants.get(variant)[format] = path
  }

  // --- both variants, three formats each ---------------------------------
  if (variants.size < 2) problems.push(`expected two variants (polished + stiff), found ${variants.size}`)
  for (const [variant, formats] of variants.entries()) {
    for (const format of ['latex', 'pdf', 'docx']) {
      if (formats[format] === undefined) problems.push(`variant ${variant} is missing ${format}`)
    }
  }

  // --- reference statistics must be internally consistent ---------------
  const citations = manifest.citations ?? {}
  const total = Number(citations.total ?? 0)
  const withUrl = Number(citations.withUrl ?? 0)
  const missing = Number(citations.missing ?? 0)
  if (total > 0 && withUrl + missing !== total) {
    problems.push(`citation counts do not add up: ${withUrl}+${missing} != ${total}`)
  }
  if (total > 0 && withUrl / total < 0.6) {
    problems.push(`only ${withUrl}/${total} references carry a link (needs 60%)`)
  }

  // --- the independent verification, on every variant -------------------
  const measured = []
  for (const [variant, formats] of variants.entries()) {
    const expected = Number(manifest.citations?.withUrl ?? 0)
    const row = { variant, expected, tex: null, pdf: null, docx: null }

    if (formats.latex !== undefined) {
      row.tex = countTexHref(formats.latex)
      if (row.tex === null) problems.push(`unreadable latex: ${basename(formats.latex)}`)
    }

    const probe = runPython(PY_PROBE, [JSON.stringify({ pdf: formats.pdf, docx: formats.docx })])
    if (!probe.ok) {
      problems.push(`link probe failed: ${probe.error}`)
    } else {
      const pdf = probe.data?.pdf
      const docx = probe.data?.docx
      if (pdf?.ok === true) {
        row.pdf = Number(pdf.links ?? 0)
        row.pages = Number(pdf.pages ?? 0)
        if (row.pages < 1) problems.push(`${variant}: pdf has no pages`)
      } else if (pdf !== undefined) {
        problems.push(`pdf probe failed for ${variant}: ${pdf.error}`)
      }
      if (docx?.ok === true) {
        row.docx = Number(docx.external ?? 0)
        const duplicates = Array.isArray(docx.duplicates) ? docx.duplicates : []
        for (const duplicate of duplicates.slice(0, 3)) {
          problems.push(`${variant}: docx repeats a paragraph ${duplicate.count} times: ${duplicate.text}`)
        }
      } else if (docx !== undefined) {
        problems.push(`docx probe failed for ${variant}: ${docx.error}`)
      }
    }

    // The point of the whole check: a link that survives in one format but degrades
    // to plain text in another is exactly what a reader would hit.
    if (expected > 0) {
      for (const [format, actual] of [['latex', row.tex], ['pdf', row.pdf], ['docx', row.docx]]) {
        if (actual !== null && actual !== expected) {
          problems.push(`${variant}: ${format} has ${actual} links, expected ${expected}`)
        }
      }
    }
    measured.push(row)
  }

  // --- the two variants must agree on facts -----------------------------
  const parity = manifest.parity ?? null
  if (parity === null) {
    problems.push('manifest carries no parity record between the two variants')
  } else if (parity.ok !== true) {
    problems.push(`variants disagree: ${String(parity.detail ?? 'parity not ok')}`)
  }

  const stiff = manifest.variants?.find?.(item => item.role === 'stiff')
  if (stiff !== undefined && typeof stiff.sha256 === 'string') {
    const path = String(stiff.path ?? '')
    if (path !== '' && existsSync(path) && sha256(path) !== stiff.sha256) {
      problems.push('the stiff backup changed after it was recorded')
    }
  }

  return {
    ok: problems.length === 0,
    problems,
    citations: { total, withUrl, missing },
    measured,
    hasPython: true,
  }
}

/** Loose helper for the stage: the directory a bundle lives in. */
export function bundleFiles(dir) {
  try {
    return readdirSync(dir)
      .filter(name => /\.(tex|pdf|docx|json|md)$/i.test(name))
      .map(name => join(dir, name))
  } catch {
    return []
  }
}

export { sha256 as sha256OfFile }
