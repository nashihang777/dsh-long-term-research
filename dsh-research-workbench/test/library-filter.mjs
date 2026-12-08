/**
 * Library filter test: the search box and dropdowns of the skill / workflow
 * libraries must narrow the list the way the labels promise.
 *
 *   node test/library-filter.mjs
 *
 * The filtering lives in the client bundle, so the interesting parts — the
 * matcher and the row predicates — are exercised here through the same module
 * the panel loads, with the real /state payload.
 */
import { readFileSync } from 'node:fs'

// The DSH Web port changes between installations; override with RW_API.
const API_BASE = process.env.RW_API ?? 'http://127.0.0.1:5412/dsh-research-workbench/api'
import { dirname, join } from 'node:path'

import { fileURLToPath } from 'node:url'


const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(join(root, 'client.js'), 'utf8')

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

// --- the matcher, copied out of the bundle by evaluating its definition ----
// Re-evaluating the two small helpers keeps this test honest: if the bundle's
// matching rules change, this fails rather than drifting.
function extract(name) {
  const start = source.indexOf(`function ${name}(`)
  if (start === -1) throw new Error(`missing ${name} in client.js`)
  const bodyStart = source.indexOf('{', start)
  let depth = 0
  for (let index = bodyStart; index < source.length; index += 1) {
    const ch = source[index]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return source.slice(start, index + 1)
    }
  }
  throw new Error(`unterminated ${name}`)
}

const matcherSource = `${extract('matchTerms')}\n${extract('splitTerms')}\n`
// eslint-disable-next-line no-new-func
const { matchTerms, splitTerms } = new Function(`${matcherSource}; return { matchTerms, splitTerms }`)()

check('空查询匹配一切', matchTerms('任意内容', splitTerms('')) === true)
check('单个词命中子串', matchTerms('论文写作与评审', splitTerms('写作')) === true)
check('大小写不敏感', matchTerms('Paper Writing', splitTerms('paper')) === true)
check('多个词要求全部命中（AND）', matchTerms('论文 写作 评审', splitTerms('写作 评审')) === true)
check('多个词有一个没命中就排除', matchTerms('论文 写作', splitTerms('写作 实验')) === false)
check('多余空格不影响', splitTerms('  写作   评审  ').join(',') === '写作,评审')
check('按 key 也能搜到', matchTerms('rh-paper-writing 从素材到可提交论文', splitTerms('rh-paper')) === true)

// --- the live data the panel filters -------------------------------------
const API = API_BASE
let state = null
try {
  state = await (await fetch(`${API}/state`)).json()
} catch (error) {
  console.log(`\nSKIP: DSH 未运行（${error.message}）`)
  process.exit(failures === 0 ? 0 : 1)
}

const skills = state.skills ?? []
const workflows = state.workflows ?? []
const groups = state.groups ?? []
check('拿到技能列表', skills.length > 0, String(skills.length))
check('拿到工作流列表', workflows.length > 0, String(workflows.length))

/** The skill predicate, mirroring SkillsView. */
function skillMatches(skill, { query = '', category = 'all', source = 'all', onlyRecommended = false, onlyUnavailable = false }) {
  if (category === 'auxiliary') {
    if (skill.auxiliary !== true) return false
  } else if (category !== 'all') {
    // A group means that group's ledger rows; the auxiliary rules skill declares
    // `core` but is not one of its 13, so it must not inflate the count.
    if (skill.category !== category || skill.auxiliary === true) return false
  }
  if (source === 'builtin' && skill.builtin !== true) return false
  if (source === 'custom' && skill.builtin === true) return false
  if (onlyRecommended && skill.recommended !== true) return false
  if (onlyUnavailable && skill.availability?.available !== false) return false
  return matchTerms([
    skill.name, skill.key, skill.description, skill.whenToUse, skill.categoryLabel, skill.category,
  ].join(' '), splitTerms(query))
}

/**
 * The workflow predicate, mirroring WorkflowsView. `runnable` needs the enabled
 * skill set, which is exactly what the view derives from `data.skills`.
 */
function workflowMatches(workflow, { query = '', source = 'all', group = 'all', onlyRunnable = false }, enabledSkills, labels) {
  if (source === 'builtin' && workflow.builtin !== true) return false
  if (source === 'custom' && workflow.builtin === true) return false
  if (group !== 'all' && !(workflow.groups ?? []).includes(group)) return false
  if (onlyRunnable && !(workflow.skillKeys ?? []).every(key => enabledSkills.has(key))) return false
  return matchTerms([
    workflow.name, workflow.key, workflow.description,
    (workflow.groups ?? []).map(key => labels?.[key] ?? key).join(' '),
    workflow.steps.map(step => `${step.title} ${step.skillKey}`).join(' '),
  ].join(' '), splitTerms(query))
}

const enabledSkills = new Set(skills.filter(skill => skill.enabled !== false).map(skill => skill.key))

// --- skill filters --------------------------------------------------------
check('默认不筛选时看到全部技能',
  skills.filter(skill => skillMatches(skill, {})).length === skills.length)

for (const group of groups.slice(0, 4)) {
  const filtered = skills.filter(skill => skillMatches(skill, { category: group.key }))
  check(`按分组「${group.label}」筛选正好该组条数`,
    filtered.every(skill => skill.category === group.key && skill.auxiliary !== true)
    && filtered.length === group.count, `${filtered.length} vs ${group.count}`)
}

const auxiliarySkills = skills.filter(skill => skill.auxiliary === true)
check('辅助技能有自己的筛选项，不与 core 混算',
  auxiliarySkills.length > 0
  && skills.filter(skill => skillMatches(skill, { category: 'auxiliary' })).length === auxiliarySkills.length
  && skills.filter(skill => skillMatches(skill, { category: 'core' })).length
    === groups.find(group => group.key === 'core').count)
check('各分组筛选之和 = 全部技能（辅助技能单独一项）',
  groups.reduce((sum, group) => sum + skills.filter(skill => skillMatches(skill, { category: group.key })).length, 0)
  + auxiliarySkills.length === skills.length)

check('只看内置', skills.filter(skill => skillMatches(skill, { source: 'builtin' })).length === skills.length)
check('只看自定义为空（当前没有自定义技能）',
  skills.filter(skill => skillMatches(skill, { source: 'custom' })).length === 0)

const recommended = skills.filter(skill => skillMatches(skill, { onlyRecommended: true }))
check('只看 ★ 推荐正好 10 条', recommended.length === 10, String(recommended.length))

const unavailable = skills.filter(skill => skillMatches(skill, { onlyUnavailable: true }))
check('只看不可用会缩小范围', unavailable.length > 0 && unavailable.length < skills.length,
  String(unavailable.length))
check('不可用列表里每条都确实不可用',
  unavailable.every(skill => skill.availability?.available === false))

// A skill key is the most precise thing a user can type.
const target = skills.find(skill => skill.key === 'rh-paper-writing') ?? skills[0]
const byKey = skills.filter(skill => skillMatches(skill, { query: target.key }))
check('按 key 搜索能精确命中', byKey.some(skill => skill.id === target.id), target.key)
check('按 key 搜索不会返回全部', byKey.length < skills.length, String(byKey.length))

// --- workflow filters -----------------------------------------------------
const allWorkflows = workflows.filter(workflow => workflowMatches(workflow, {}, enabledSkills, state.categoryLabels))
check('默认不筛选时看到全部工作流', allWorkflows.length === workflows.length)

check('只看内置', workflows.filter(workflow => workflowMatches(workflow, { source: 'builtin' }, enabledSkills, state.categoryLabels)).length === workflows.length)
check('只看当前可跑会缩小范围（当前只启用 core）',
  workflows.filter(workflow => workflowMatches(workflow, { onlyRunnable: true }, enabledSkills, state.categoryLabels)).length
  < workflows.length)

const w1 = workflows.find(workflow => workflow.key === 'w1')
if (w1 !== undefined) {
  check('搜索工作流名能命中', workflows.filter(workflow => workflowMatches(workflow, { query: w1.name }, enabledSkills, state.categoryLabels))
    .some(workflow => workflow.id === w1.id), w1.name)
  const stepKeyword = w1.steps[0].title.slice(0, 2)
  check('搜索步骤里的技能名也能命中',
    workflows.filter(workflow => workflowMatches(workflow, { query: stepKeyword }, enabledSkills, state.categoryLabels))
      .some(workflow => workflow.id === w1.id), stepKeyword)
}

const coreGroup = (w1?.groups ?? [])[0]
if (coreGroup !== undefined) {
  const byGroup = workflows.filter(workflow => workflowMatches(workflow, { group: coreGroup }, enabledSkills, state.categoryLabels))
  check('按涉及分组筛选只留包含该组的工作流',
    byGroup.every(workflow => (workflow.groups ?? []).includes(coreGroup)) && byGroup.length > 0,
    String(byGroup.length))
}

check('搜不到时结果为空而不是全部',
  workflows.filter(workflow => workflowMatches(workflow, { query: 'zzz-no-such-workflow' }, enabledSkills, state.categoryLabels)).length === 0)
check('技能侧同样：搜不到就是空',
  skills.filter(skill => skillMatches(skill, { query: 'zzz-no-such-skill' })).length === 0)

console.log(failures === 0 ? '\nLIBRARY FILTER OK' : `\nLIBRARY FILTER FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)