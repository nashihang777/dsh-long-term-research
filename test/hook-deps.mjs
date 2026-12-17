/**
 * Hook dependency check: a `useCallback` that reads component state must list
 * that state in its dependency array.
 *
 *   node test/hook-deps.mjs
 *
 * This exists because of a real bug: the settings-page save callback built its
 * request body from `groups` but did not depend on `groups`, so ticking a skill
 * group and pressing save sent the *old* list. The request succeeded, the toast
 * said "saved", and nothing changed — the worst kind of failure.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Strip comments before scanning.
 *
 * Without this, an apostrophe inside a `//` comment (for example "user's") opens a
 * fake string, the dependency-array scan then swallows the rest of the call, and
 * every state read in a perfectly correct callback is reported as missing. That
 * produced sixteen false failures in one go.
 */
function stripComments(text) {
  let out = ''
  let inString = null
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]
    const next = text[index + 1]
    if (inString !== null) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === inString) inString = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { inString = ch; out += ch; continue }
    if (ch === '/' && next === '/') {
      while (index < text.length && text[index] !== '\n') index += 1
      out += '\n'
      continue
    }
    if (ch === '/' && next === '*') {
      index += 2
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index += 1
      index += 1
      continue
    }
    out += ch
  }
  return out
}

const source = stripComments(readFileSync(join(root, 'client.js'), 'utf8'))

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

/** Index just past the `)` matching the `(` at `open`. */
function matchParen(text, open) {
  let depth = 0
  let inString = null
  let escaped = false
  let inTemplate = false
  for (let index = open; index < text.length; index += 1) {
    const ch = text[index]
    if (inString !== null) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === inString) inString = null
      continue
    }
    if (inTemplate) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '`') inTemplate = false
      continue
    }
    if (ch === '"' || ch === "'") { inString = ch; continue }
    if (ch === '`') { inTemplate = true; continue }
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return index + 1
    }
  }
  return -1
}

/** Every `useState` variable declared anywhere in the file. */
function stateNames(text) {
  const names = new Set()
  for (const match of text.matchAll(/const \[(\w+), set\w+\] = useState/g)) names.add(match[1])
  return names
}

/**
 * Split one useCallback call into its arrow body and its dependency array.
 *
 * The deps array is the final `[ ... ]` that appears at bracket depth 0 relative
 * to the call (template holes aside), which is how the calls are written here.
 */
function splitCallback(inner) {
  let depth = 0
  let inString = null
  let escaped = false
  let lastArray = null
  let arrayStart = -1
  for (let index = 0; index < inner.length; index += 1) {
    const ch = inner[index]
    if (inString !== null) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === inString) inString = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { inString = ch; continue }
    if (ch === '(' || ch === '[' || ch === '{') {
      if (ch === '[' && depth === 0) arrayStart = index
      depth += 1
      continue
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1
      if (ch === ']' && depth === 0 && arrayStart !== -1) {
        lastArray = inner.slice(arrayStart + 1, index)
        arrayStart = -1
      }
    }
  }
  const bodyEnd = lastArray === null ? inner.length : inner.indexOf('[', inner.length - (lastArray.length + 2))
  return { body: inner.slice(0, bodyEnd < 0 ? inner.length : bodyEnd), deps: lastArray ?? '' }
}

const states = stateNames(source)
check('找到组件状态变量', states.size >= 8, [...states].join(','))

/**
 * Names bound inside a block, which shadow component state.
 *
 * `catch (error)` and `async form => ...` bind locally; treating them as state
 * made the first version of this check report a dozen false alarms.
 */
function localBindings(body) {
  const names = new Set()
  for (const match of body.matchAll(/catch\s*\(\s*(\w+)/g)) names.add(match[1])
  for (const match of body.matchAll(/\(\s*([^()]*?)\s*\)\s*=>/g)) {
    for (const part of match[1].split(',')) {
      const name = part.trim().split(/[:=]/)[0].trim().replace(/^\.\.\./, '')
      if (/^\w+$/.test(name)) names.add(name)
    }
  }
  for (const match of body.matchAll(/(?:^|[^\w.$])(\w+)\s*=>/g)) names.add(match[1])
  for (const match of body.matchAll(/(?:const|let|var)\s+(\w+)/g)) names.add(match[1])
  for (const match of body.matchAll(/(?:const|let|var)\s*[[{]\s*([^\]}]*)[\]}]/g)) {
    for (const part of match[1].split(',')) {
      const name = part.trim().split(':').pop().trim()
      if (/^\w+$/.test(name)) names.add(name)
    }
  }
  return names
}

let callbacks = 0
let problems = 0
for (const match of source.matchAll(/useCallback\(/g)) {
  const open = match.index + match[0].length - 1
  const end = matchParen(source, open)
  if (end === -1) continue
  const inner = source.slice(open + 1, end - 1)
  const { body, deps } = splitCallback(inner)
  callbacks += 1
  // Strip comments and template literals: a name in prose is not a read.
  const searchable = body
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1 ')
    .replace(/`[^`]*`/g, '')
  const shadowed = localBindings(searchable)
  for (const name of states) {
    if (shadowed.has(name)) continue
    const used = new RegExp(`(?<![\\w.$'"])(?:${name})(?![\\w$:])`).test(searchable)
    if (!used) continue
    const declared = new RegExp(`(?<![\\w$])${name}(?![\\w$])`).test(deps)
    if (!declared) {
      problems += 1
      failures += 1
      const line = source.slice(0, match.index).split('\n').length
      console.log(`FAIL  useCallback@${line} 读取了 ${name} 但依赖数组里没有它 — deps: [${deps.trim()}]`)
    }
  }
}
check('检查了所有 useCallback', callbacks > 0, String(callbacks))
check('没有遗漏状态的 useCallback', problems === 0, `${problems} 处`)

// The specific regression, stated plainly so a future edit cannot quietly undo it.
const saveGroupsAt = source.indexOf('const saveGroups = useCallback')
if (saveGroupsAt === -1) {
  failures += 1
  console.log('FAIL  找不到 saveGroups，无法确认分组保存的依赖')
} else {
  const open = source.indexOf('(', source.indexOf('useCallback', saveGroupsAt))
  const end = matchParen(source, open)
  const { deps } = splitCallback(source.slice(open + 1, end - 1))
  check('saveGroups 依赖 groups（分组保存的原始 bug）', /(?<![\w$])groups(?![\w$])/.test(deps), deps.trim())
}

console.log(failures === 0 ? '\nHOOK DEPS OK' : `\nHOOK DEPS FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
