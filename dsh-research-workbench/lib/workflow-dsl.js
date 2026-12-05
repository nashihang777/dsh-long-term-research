/**
 * The workflow DSL: a deliberately small YAML subset, plus validation.
 *
 * The host has no YAML package the plugin may import, so this file parses the
 * subset the DSL actually uses and rejects anything else with a line number
 * instead of guessing. Supported:
 *
 *   key: scalar            # string | number | true/false | null
 *   key:                   # nested block by indentation
 *   - scalar               # list of scalars
 *   - key: scalar          # list of maps, with further keys indented under it
 *   # comment
 *   blank lines
 *
 * Not supported (and reported): anchors, aliases, multi-line block scalars,
 * flow collections, tags. The DSL does not need them, so refusing is honest.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { extname, join } from 'node:path'

export const WORKFLOW_DIR = 'workflows'

class DslError extends Error {
  constructor(message, line) {
    super(line === undefined ? message : `${message} (line ${line})`)
    this.name = 'DslError'
    this.line = line
  }
}

function scalar(text) {
  const value = text.trim()
  if (value === '' || value === '~' || value === 'null') return null
  if (value === 'true') return true
  if (value === 'false') return false
  if (/^-?\d+$/.test(value)) return Number(value)
  if (/^-?\d*\.\d+$/.test(value)) return Number(value)
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1)
  }
  if (value.startsWith('[') || value.startsWith('{')) {
    throw new DslError('flow collections are not supported; use a block list')
  }
  if (value.startsWith('&') || value.startsWith('*') || value.startsWith('!')) {
    throw new DslError('anchors, aliases and tags are not supported')
  }
  if (value === '|' || value === '>') {
    throw new DslError('block scalars are not supported; write the text on one line')
  }
  return value
}

/** Split one `key: value` line, honouring quotes around the key. */
function splitPair(text, lineNumber) {
  const trimmed = text.trim()
  const quoted = /^(['"])(.*?)\1\s*:\s*(.*)$/.exec(trimmed)
  if (quoted !== null) return { key: quoted[2], rest: quoted[3] }
  const index = trimmed.indexOf(':')
  if (index <= 0) throw new DslError(`expected "key: value", got "${trimmed}"`, lineNumber)
  return { key: trimmed.slice(0, index).trim(), rest: trimmed.slice(index + 1).trim() }
}

function indentOf(text) {
  let count = 0
  for (const char of text) {
    if (char === ' ') count += 1
    else if (char === '\t') throw new DslError('tabs are not supported for indentation')
    else break
  }
  return count
}

/**
 * Parse the subset into a plain object. Throws DslError with a line number on
 * anything it cannot represent, so a typo never becomes a silently empty field.
 */
export function parseDsl(text) {
  const rawLines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)
  const lines = []
  for (let index = 0; index < rawLines.length; index += 1) {
    const raw = rawLines[index]
    if (raw.trim() === '' || raw.trim().startsWith('#')) continue
    lines.push({ number: index + 1, indent: indentOf(raw), text: raw })
  }
  if (lines.length === 0) return {}

  let cursor = 0

  function parseBlock(indent) {
    const isList = lines[cursor].text.trim().startsWith('- ')
      || lines[cursor].text.trim() === '-'
    return isList ? parseList(indent) : parseMap(indent)
  }

  function parseList(indent) {
    const out = []
    while (cursor < lines.length) {
      const line = lines[cursor]
      if (line.indent < indent) break
      if (line.indent > indent) throw new DslError('unexpected indentation in list', line.number)
      const trimmed = line.text.trim()
      if (!trimmed.startsWith('-')) break
      const body = trimmed.slice(1).trim()
      cursor += 1
      if (body === '') {
        // A bare dash starts a nested block one level deeper.
        if (cursor < lines.length && lines[cursor].indent > indent) out.push(parseBlock(lines[cursor].indent))
        else out.push(null)
        continue
      }
      if (body.includes(': ') || /^['"]/.test(body)) {
        // A list item that opens a map: its first key is on the dash line.
        const first = splitPair(body, line.number)
        const map = {}
        if (first.rest === '') {
          if (cursor < lines.length && lines[cursor].indent > indent) map[first.key] = parseBlock(lines[cursor].indent)
          else map[first.key] = null
        } else {
          map[first.key] = scalar(first.rest)
        }
        // Remaining keys of the same item sit at the deeper indent.
        if (cursor < lines.length && lines[cursor].indent > indent) {
          const rest = parseMap(lines[cursor].indent)
          Object.assign(map, rest)
        }
        out.push(map)
        continue
      }
      out.push(scalar(body))
    }
    return out
  }

  function parseMap(indent) {
    const out = {}
    while (cursor < lines.length) {
      const line = lines[cursor]
      if (line.indent < indent) break
      if (line.indent > indent) throw new DslError('unexpected indentation', line.number)
      const trimmed = line.text.trim()
      if (trimmed.startsWith('- ')) break
      const pair = splitPair(trimmed, line.number)
      cursor += 1
      if (pair.rest === '') {
        if (cursor < lines.length && lines[cursor].indent > indent) {
          out[pair.key] = parseBlock(lines[cursor].indent)
        } else if (cursor < lines.length && lines[cursor].indent === indent && lines[cursor].text.trim().startsWith('- ')) {
          // A list at the same indent belongs to this key.
          out[pair.key] = parseList(indent)
        } else {
          out[pair.key] = null
        }
      } else {
        out[pair.key] = scalar(pair.rest)
      }
    }
    return out
  }

  const result = parseBlock(lines[0].indent)
  if (cursor < lines.length) throw new DslError('could not parse the rest of the file', lines[cursor].number)
  return result
}

const CONTRACT_FIELDS = ['review', 'acceptance', 'exit']

/** Shape checks: every problem names the field, never just "invalid". */
export function validateWorkflowDsl(doc) {
  const problems = []
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    return [{ code: 'not-an-object', detail: 'the file must describe one workflow object' }]
  }
  if (typeof doc.id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(doc.id)) {
    problems.push({ code: 'bad-id', detail: 'id must be lowercase letters, digits and hyphens' })
  }
  if (typeof doc.name !== 'string' || doc.name.trim() === '') {
    problems.push({ code: 'missing-name', detail: 'name is required' })
  }
  if (!Array.isArray(doc.steps) || doc.steps.length === 0) {
    problems.push({ code: 'missing-steps', detail: 'steps must be a non-empty list' })
  } else {
    doc.steps.forEach((step, index) => {
      if (step === null || typeof step !== 'object' || typeof step.skill !== 'string' || step.skill === '') {
        problems.push({ code: 'bad-step', detail: `step ${index + 1} needs a skill key` })
      }
    })
    // A cycle is impossible in a linear list, but a repeated skill twice in a
    // row always means a copy-paste mistake.
    for (let index = 1; index < doc.steps.length; index += 1) {
      if (doc.steps[index]?.skill === doc.steps[index - 1]?.skill) {
        problems.push({ code: 'repeat-step', detail: `step ${index + 1} repeats the previous skill` })
      }
    }
  }
  const contracts = doc.contracts
  if (contracts === null || typeof contracts !== 'object' || Array.isArray(contracts)) {
    problems.push({ code: 'missing-contracts', detail: 'contracts must be a map with review/acceptance/exit' })
  } else {
    for (const field of CONTRACT_FIELDS) {
      const value = contracts[field]
      if (typeof value !== 'string' || value.trim().length < 10) {
        problems.push({ code: 'thin-contract', field, detail: `contracts.${field} needs at least 10 characters` })
      }
    }
  }
  return problems
}

/** Read one DSL file; returns `{ ok, doc, problems }` and never throws. */
export function readWorkflowFile(path) {
  if (extname(path).toLowerCase() === '.json') {
    try {
      const doc = JSON.parse(readFileSync(path, 'utf8'))
      const problems = validateWorkflowDsl(doc)
      return { ok: problems.length === 0, doc, problems, path }
    } catch (error) {
      return { ok: false, doc: null, problems: [{ code: 'bad-json', detail: String(error?.message ?? error) }], path }
    }
  }
  try {
    const doc = parseDsl(readFileSync(path, 'utf8'))
    const problems = validateWorkflowDsl(doc)
    return { ok: problems.length === 0, doc, problems, path }
  } catch (error) {
    return {
      ok: false,
      doc: null,
      problems: [{ code: error instanceof DslError ? 'parse-error' : 'read-error', detail: String(error?.message ?? error) }],
      path,
    }
  }
}

/** Discover `<folder>/.research/workflows/*.{yml,yaml,json}`. */
export function discoverWorkflowFiles(folder) {
  if (typeof folder !== 'string' || folder.trim() === '') return []
  const dir = join(folder, '.research', WORKFLOW_DIR)
  let names = []
  try {
    if (!statSync(dir).isDirectory()) return []
    names = readdirSync(dir)
  } catch {
    return []
  }
  const out = []
  for (const name of names.sort()) {
    if (!['.yml', '.yaml', '.json'].includes(extname(name).toLowerCase())) continue
    const path = join(dir, name)
    const result = readWorkflowFile(path)
    out.push({
      file: name,
      path,
      ok: result.ok,
      problems: result.problems,
      doc: result.doc,
    })
  }
  return out
}
