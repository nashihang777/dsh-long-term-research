/**
 * Seed audit: checks the 81 skills against SPEC.md and the design doc's rules.
 *
 * Run with: node test/seed-audit.mjs
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const seedDir = join(root, 'lib', 'seed')

const spec = readFileSync(join(seedDir, 'SPEC.md'), 'utf8')

// Parse the SPEC tables: | key | [★] | requires | rLevel | purpose |
// and the simpler two-column form used by search/audit/etc.
const expected = new Map()
let currentGroup = null
for (const line of spec.split('\n')) {
  const heading = /^## (core|search|audit|experiment|writing|patents|talks|meta|optional)（(\d+)）/.exec(line)
  if (heading !== null) { currentGroup = { key: heading[1], count: Number(heading[2]) }; continue }
  // Any other section (such as the auxiliary-skills table) ends the current group,
  // so its rows are never attributed to the group above it.
  if (/^## /.test(line)) { currentGroup = null; continue }
  if (currentGroup === null) continue
  if (!line.startsWith('|')) continue
  const cells = line.split('|').map(cell => cell.trim())
  // cells[0] is empty for a leading pipe
  let key = null
  let requires = null
  let rLevel = null
  let recommended = false
  if (cells.length >= 7 && cells[1].startsWith('`') === false && cells[1] !== 'key' && !cells[1].startsWith('-')) {
    // five-column form: key | ★ | requires | rLevel | purpose
    key = cells[1]
    recommended = cells[2] === '★'
    requires = cells[3]
    rLevel = cells[4]
  } else if (cells.length >= 6 && cells[1] !== 'key' && !cells[1].startsWith('-')) {
    // four-column form: key | requires | rLevel | purpose
    key = cells[1]
    requires = cells[2]
    rLevel = cells[3]
  }
  if (key === null || key === 'key' || key.includes('---') || key === '') continue
  if (!/^[a-z0-9-]+$/.test(key)) continue
  expected.set(`rh-${key}`, {
    group: currentGroup.key,
    requires: requires.split(/\s+/).filter(Boolean),
    rLevel,
    recommended,
  })
}

const GROUPS = ['core', 'search', 'audit', 'experiment', 'writing', 'patents', 'talks', 'meta', 'optional']
const problems = []
const seen = new Map()
let total = 0

for (const group of GROUPS) {
  const file = join(seedDir, `skills-${group}.js`)
  // A group may be split across the base file plus any number of suffixed files
  // (`-extra`, `-extra2`, …). All are audited the same way, so adding skills does
  // not mean editing one fat module.
  const extraFiles = (await import('node:fs')).readdirSync(seedDir)
    .filter(name => new RegExp(`^skills-${group}-extra\\d*\\.js$`).test(name))
    .sort()
  let mod
  try {
    mod = await import(`file://${file.replace(/\\/g, '/')}`)
  } catch (error) {
    problems.push(`${group}: cannot import (${error.message})`)
    continue
  }
  const list = [...(mod.SKILLS ?? [])]
  for (const extraName of extraFiles) {
    const extraFile = join(seedDir, extraName)
    try {
      const extra = await import(`file://${extraFile.replace(/\\/g, '/')}`)
      list.push(...(extra.SKILLS ?? []))
    } catch (error) {
      problems.push(`${extraName}: cannot import (${error.message})`)
    }
  }
  if (!Array.isArray(mod.SKILLS)) { problems.push(`${group}: SKILLS is not an array`); continue }
  // A stray comma leaves an empty slot that survives the import and only explodes
  // later inside applySeeds. Catch it here, where the message can name the file.
  const holes = list.filter(entry => entry === undefined || entry === null)
  if (holes.length > 0) {
    problems.push(`${group}: ${holes.length} empty array slot(s) in ${file.split(/[\\/]/).pop()} — a stray comma`)
    continue
  }
  total += list.length

  const raw = readFileSync(file, 'utf8')
  if (raw.includes('"')) problems.push(`${group}: file contains double quotes`)

  for (const skill of list) {
    const where = `${group}/${skill.key}`
    if (seen.has(skill.key)) problems.push(`${where}: duplicate key`)
    seen.set(skill.key, skill)
    const want = expected.get(skill.key)
    if (want === undefined) { problems.push(`${where}: not in SPEC`); continue }
    if (want.group !== group) problems.push(`${where}: SPEC says group ${want.group}`)
    if (skill.category !== group) problems.push(`${where}: category=${skill.category}`)
    if (want.recommended !== (skill.recommended === true)) {
      problems.push(`${where}: recommended should be ${want.recommended}`)
    }
    if (want.rLevel !== skill.rLevel) problems.push(`${where}: rLevel ${skill.rLevel} != ${want.rLevel}`)
    const reqWant = want.requires.slice().sort().join(',')
    const reqGot = (Array.isArray(skill.requires) ? skill.requires : []).slice().sort().join(',')
    if (reqWant !== reqGot) problems.push(`${where}: requires ${reqGot} != ${reqWant}`)

    const desc = String(skill.description ?? '')
    if (desc.length < 80 || desc.length > 140) problems.push(`${where}: description ${desc.length} chars`)
    const when = String(skill.whenToUse ?? '')
    if (when.length < 40 || when.length > 90) problems.push(`${where}: whenToUse ${when.length} chars`)
    if (String(skill.name ?? '').trim() === '') problems.push(`${where}: empty name`)

    const content = String(skill.content ?? '')
    for (const section of ['## 目标', '## 输入契约', '## 步骤', '## 产物', '## 验收断言', '## 失败处理']) {
      if (!content.includes(section)) problems.push(`${where}: missing ${section}`)
    }
    const body = content.split('## 验收断言')[1] ?? ''
    const assertions = body.split('## ')[0].split('\n').filter(line => line.trim().startsWith('- '))
    if (assertions.length < 3 || assertions.length > 6) {
      problems.push(`${where}: ${assertions.length} assertions (want 3-6)`)
    }
    const words = assertions.filter(line => /清晰|合理|恰当|良好|充分|认真/.test(line))
    if (words.length > 0) problems.push(`${where}: vague assertion(s): ${words.length}`)
    if (content.length < 250) problems.push(`${where}: content ${content.length} chars`)
  }
}

for (const key of expected.keys()) {
  if (!seen.has(key)) problems.push(`missing skill: ${key}`)
}

// --- no seed file may contain a hole in its array ----------------------
//
// A stray `,` between two entries yields an `undefined` element that survives the
// import and only explodes later, in `applySeeds`, with "cannot read properties of
// undefined". That happened four times while editing these files by script; the seed
// loader is not the place to discover it.
{
  const seedModules = [...GROUPS.map(group => `skills-${group}.js`)]
  const collected = []
  for (const name of readdirSync(seedDir)) {
    if (!name.startsWith('skills-') || !name.endsWith('.js')) continue
    if (!seedModules.includes(name)) collected.push(name)
  }
  for (const name of [...seedModules, ...collected]) {
    const file = join(seedDir, name)
    if (!existsSync(file)) continue
    try {
      const module = await import(pathToFileURL(file).href)
      const list = module.SKILLS ?? module.WORKFLOWS
      if (!Array.isArray(list)) continue
      const holes = list.filter(entry => entry === undefined || entry === null)
      if (holes.length > 0) problems.push(`${name}: ${holes.length} empty array slot(s) — a stray comma`)
      const nameless = list.filter(entry => entry !== undefined && entry !== null && typeof entry.key !== 'string')
      if (nameless.length > 0) problems.push(`${name}: ${nameless.length} entr(ies) without a key`)
    } catch (error) {
      problems.push(`${name}: cannot import (${String(error?.message ?? error)})`)
    }
  }
}

console.log(`spec=${expected.size} implemented=${total} groups=${GROUPS.length}`)
if (problems.length > 0) {
  console.log(`\n${problems.length} problem(s):`)
  for (const problem of problems.slice(0, 60)) console.log('  ' + problem)
  if (problems.length > 60) console.log(`  … and ${problems.length - 60} more`)
  process.exit(1)
}
console.log('\nSEED OK')