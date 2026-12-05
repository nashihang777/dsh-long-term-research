/**
 * Project workflow DSL test: discovery, validation, and use in a task.
 *
 *   node test/workflow-dsl.mjs
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../lib/db.js'
import { ResearchService } from '../lib/service.js'
import * as seed from '../lib/seed/index.js'
import { parseDsl, validateWorkflowDsl } from '../lib/workflow-dsl.js'

const dir = mkdtempSync(join(tmpdir(), 'rw-dsl-'))
const project = mkdtempSync(join(tmpdir(), 'rw-dsl-proj-'))

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const store = openStore(dir, seed)
const stubLlm = { stream: () => (async function* empty() {})() }
const service = new ResearchService({
  store,
  config: {},
  version: 'test',
  getLlm: () => stubLlm,
  getDefaultSelection: () => undefined,
  getCredentials: () => undefined,
})

const GOOD = `# 项目自带的两步工作流
id: w-local
name: 本地两步工作流
description: 先检索再查新
requires:
  - web
  - llm
steps:
  - skill: rh-research-lit
    produces: notes/lit.md
  - skill: rh-novelty-check
    produces: notes/novelty.md
contracts:
  review: 每步由异族评审打分，score 不低于 6 才算过
  acceptance: 每步产出带来源的证据表，至少 15 条
  exit: 两步都 accepted 才结束，2 轮不过停轮
`

try {
  // --- the parser itself -------------------------------------------------
  const doc = parseDsl(GOOD)
  check('解析出 id 与 name', doc.id === 'w-local' && doc.name === '本地两步工作流')
  check('解析出步骤列表', Array.isArray(doc.steps) && doc.steps.length === 2
    && doc.steps[0].skill === 'rh-research-lit', JSON.stringify(doc.steps[0]))
  check('解析出三段契约', typeof doc.contracts?.review === 'string' && doc.contracts.review.length > 10)
  check('解析出 requires 列表', Array.isArray(doc.requires) && doc.requires.join(',') === 'web,llm')
  check('合法文档没有问题', validateWorkflowDsl(doc).length === 0)
  check('拒绝流式集合', (() => {
    try { parseDsl('a: [1, 2]'); return false } catch { return true }
  })())
  check('拒绝块标量', (() => {
    try { parseDsl('a: |\n  x'); return false } catch { return true }
  })())

  // --- discovery over a project folder ----------------------------------
  const dslDir = join(project, '.research', 'workflows')
  mkdirSync(dslDir, { recursive: true })
  writeFileSync(join(dslDir, 'local.yml'), GOOD, 'utf8')
  writeFileSync(join(dslDir, 'broken.yml'), 'id: BAD ID\nname: \nsteps: []\n', 'utf8')
  writeFileSync(join(dslDir, 'missing-skill.yml'), GOOD.replace('rh-novelty-check', 'rh-does-not-exist'), 'utf8')
  writeFileSync(join(dslDir, 'notes.txt'), 'ignored', 'utf8')

  const found = service.projectWorkflows(project)
  check('只读 .research/workflows/ 下的 yml/json', found.length === 3, String(found.length))
  const good = found.find(entry => entry.file === 'local.yml')
  check('合法文件标记为可用', good?.ok === true, JSON.stringify(good?.problems))
  check('合法文件带出技能链', good?.skillKeys?.join(',') === 'rh-research-lit,rh-novelty-check')
  check('合法文件带出契约', good?.contracts?.review?.length > 10)
  const broken = found.find(entry => entry.file === 'broken.yml')
  check('非法文件列出问题而不是消失', broken?.ok === false && broken.problems.length > 0,
    JSON.stringify(broken?.problems))
  const missing = found.find(entry => entry.file === 'missing-skill.yml')
  check('引用不存在技能时标出缺哪个', missing?.ok === false
    && missing.problems.some(problem => problem.code === 'missing-skills'
      && String(problem.detail).includes('rh-does-not-exist')), JSON.stringify(missing?.problems))

  // --- using the file in a task -----------------------------------------
  const created = service.createTask({ name: 'DSL 任务', folder: project, workflowFile: good.path })
  check('可以用项目文件创建工作流', typeof created.taskId === 'string', created.error)
  check('任务记录了工作流来源', created.task.workflowSource === 'file', created.task.workflowSource)
  check('任务记录了文件路径', created.task.workflowPath === good.path)
  check('任务环节来自文件', created.task.stages.map(stage => stage.skillKey).join(',')
    === 'rh-research-lit,rh-novelty-check')
  const savedTask = service.findTask(created.taskId)
  check('任务契约来自文件', String(savedTask.workflowSnapshot.contracts.review).includes('异族评审'))
  check('快照里记了来源文件', savedTask.workflowSource === 'file' && savedTask.workflowPath === good.path)

  // A broken file must be refused with the reason.
  const refused = (() => {
    try {
      service.createTask({ name: '坏文件', folder: project, workflowFile: broken.path })
      return { ok: true }
    } catch (error) {
      return { ok: false, message: String(error.message) }
    }
  })()
  check('坏文件不能用来建任务', refused.ok === false)
  check('拒绝时说清问题', refused.ok === false && refused.message.length > 10, refused.message)

  // Editing the file changes the workflow on the next task.
  writeFileSync(join(dslDir, 'local.yml'), GOOD.replace('- skill: rh-novelty-check', '- skill: rh-research-review'), 'utf8')
  const refound = service.projectWorkflows(project).find(entry => entry.file === 'local.yml')
  check('改文件后重新读取就变了', refound?.skillKeys?.[1] === 'rh-research-review', refound?.skillKeys?.join(','))

  rmSync(project, { recursive: true, force: true })
  rmSync(dir, { recursive: true, force: true })
} finally {
  try { rmSync(project, { recursive: true, force: true }) } catch { /* gone */ }
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* gone */ }
}

console.log(failures === 0 ? '\nWORKFLOW DSL OK' : `\nWORKFLOW DSL FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
