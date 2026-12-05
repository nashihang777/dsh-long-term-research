/**
 * Locale maintenance tool.
 *
 * Usage:
 *   node test/locale-tool.mjs add <key> <zh> <en>
 *   node test/locale-tool.mjs check
 *
 * `check` is the real guard: every key used by the Client and Host must exist in
 * both dictionaries, the two dictionaries must have identical key sets, and no
 * `{placeholder}` may differ between them.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
// UI dictionaries live in lib/locale, so the bundle's `./locale/*.json` export
// only contains per-language display metadata (one file per language id).
const zhPath = join(root, 'lib', 'locale', 'ui.zh.json')
const enPath = join(root, 'lib', 'locale', 'ui.en.json')

function read(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function writeSorted(file, dict) {
  const sorted = {}
  for (const key of Object.keys(dict).sort()) sorted[key] = dict[key]
  writeFileSync(file, `${JSON.stringify(sorted, null, 2)}\n`, 'utf8')
}

const [command, ...rest] = process.argv.slice(2)

if (command === 'add') {
  const [key, zh, en] = rest
  const zhDict = read(zhPath)
  const enDict = read(enPath)
  zhDict[key] = zh
  enDict[key] = en
  writeSorted(zhPath, zhDict)
  writeSorted(enPath, enDict)
  console.log(`added ${key}`)
  process.exit(0)
}

const zhDict = read(zhPath)
const enDict = read(enPath)
const problems = []

for (const key of Object.keys(zhDict)) if (!(key in enDict)) problems.push(`en missing: ${key}`)
for (const key of Object.keys(enDict)) if (!(key in zhDict)) problems.push(`zh missing: ${key}`)

function placeholders(text) {
  return [...String(text).matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort().join(',')
}

// The client substituter only understands `{name}`. ICU syntax would be shown
// verbatim to the user, so it is banned outright.
function hasIcu(text) {
  return /\{\w+\s*,\s*(select|plural|selectordinal)/.test(String(text))
}

for (const key of Object.keys(zhDict)) {
  if (!(key in enDict)) continue
  const a = placeholders(zhDict[key])
  const b = placeholders(enDict[key])
  if (a !== b) problems.push(`placeholder mismatch: ${key} (zh: ${a} | en: ${b})`)
  if (hasIcu(zhDict[key]) || hasIcu(enDict[key])) problems.push(`ICU syntax in ${key}: the client only fills {name}`)
}

// Every statically referenced key in the sources must exist.
const sources = ['client.js', 'lib/service.js', 'lib/validator.js', 'index.js']
const dynamicFamilies = {
  'task.status.': ['draft', 'running', 'completed', 'failed'],
  'stage.status.': ['pending', 'running', 'done', 'failed', 'skipped'],
  'check.status.': ['pass', 'warn', 'fail'],
  'risk.level.': ['warn', 'fail'],
  'contracts.': ['review', 'acceptance', 'exit', 'reviewHint', 'acceptanceHint', 'exitHint'],
  'requires.': ['none', 'web', 'llm', 'filesystem', 'tex', 'python', 'lean', 'git', 'node'],
  'wizard.step.': ['basic', 'workflow', 'review'],
  'h.category.': ['core', 'search', 'audit', 'experiment', 'writing', 'patents', 'talks', 'meta', 'optional'],
}
const used = new Set()
for (const source of sources) {
  const text = readFileSync(join(root, source), 'utf8')
  for (const match of text.matchAll(/\b(?:T|t|translate)\(\s*'([a-zA-Z0-9_.-]+)'/g)) used.add(match[1])
  for (const match of text.matchAll(/\bt\('([a-zA-Z0-9_.-]+)\.' \+/g)) used.add(match[1])
}
for (const [prefix, tails] of Object.entries(dynamicFamilies)) for (const tail of tails) used.add(prefix + tail)
for (const key of used) {
  if (!(key in zhDict)) problems.push(`used but undefined (zh): ${key}`)
  if (!(key in enDict)) problems.push(`used but undefined (en): ${key}`)
}

const unused = Object.keys(zhDict).filter(key => !used.has(key) && !key.startsWith('h.'))
console.log(`zh keys: ${Object.keys(zhDict).length}, en keys: ${Object.keys(enDict).length}, referenced: ${used.size}`)
if (unused.length > 0) console.log(`note: ${unused.length} key(s) not referenced statically: ${unused.slice(0, 12).join(', ')}${unused.length > 12 ? '…' : ''}`)
if (problems.length > 0) {
  console.log(`\n${problems.length} problem(s):`)
  for (const problem of problems.slice(0, 40)) console.log('  ' + problem)
  process.exit(1)
}
console.log('\nLOCALE OK')
