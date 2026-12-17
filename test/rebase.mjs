/**
 * 验证 rebase：未开工的任务能跟随工作流最新定义重建；已开工的必须被拒。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../lib/db.js'
import { ResearchService } from '../lib/service.js'
import * as seed from '../lib/seed/index.js'

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const dir = mkdtempSync(join(tmpdir(), 'rw-rebase-'))
const folder = mkdtempSync(join(tmpdir(), 'rw-rebase-proj-'))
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

function entryFor(workflow) {
  const entry = {}
  for (const input of workflow.entryInputs ?? []) {
    if (input.required === true) entry[input.key] = `占位-${input.key}`
  }
  return entry
}

try {
  // W9 spans search and writing, so enable those groups before validating.
  service.updateSettings({ enabledGroups: ['core', 'search', 'writing', 'audit'] })
  const workflow = service.snapshot().workflows.find(item => item.key === 'survey')
  const created = service.createTask({
    name: 'rebase 测试',
    folder,
    workflowId: workflow.id,
    entry: entryFor(workflow),
  })
  const task = service.findTask(created.taskId)

  // Simulate a task frozen on an older chain: truncate its stages to the old five.
  task.stages = task.stages.slice(0, 5)
  task.workflowSnapshot.skillKeys = task.workflowSnapshot.skillKeys.slice(0, 5)
  check('已构造出旧五环任务', task.stages.length === 5, String(task.stages.length))

  const rebased = service.rebaseTask(created.taskId)
  check('未开工的任务可以跟随最新定义', rebased.ok === true)
  check('重建后环节数等于当前工作流', rebased.to === workflow.skillKeys.length,
    `${rebased.to} vs ${workflow.skillKeys.length}`)
  check('重建后环节与工作流一致',
    service.findTask(created.taskId).stages.map(stage => stage.skillKey).join(',')
      === workflow.skillKeys.join(','))
  check('重建后校验结果被清空（旧链的校验不再有效）',
    service.findTask(created.taskId).preflight === null)
  check('重建后计数器归零',
    service.findTask(created.taskId).stages.every(stage => stage.reviewRounds === 0 && stage.attempts === 0))

  // Once anything has started, rebasing must be refused.
  await service.validateTaskPreflight(service.findTask(created.taskId))
  const pre = service.findTask(created.taskId).preflight
  if (pre.ok !== true) service.acknowledgeRisks(created.taskId)
  service.confirmPreflight(created.taskId)
  service.startTask(created.taskId)
  const refused = (() => {
    try {
      service.rebaseTask(created.taskId)
      return { ok: true }
    } catch (error) {
      return { ok: false, message: String(error.message) }
    }
  })()
  check('已开工的任务拒绝重建', refused.ok === false && /已经开工|开工/.test(refused.message), refused.message)
} finally {
  rmSync(dir, { recursive: true, force: true })
  rmSync(folder, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nREBASE OK' : `\nREBASE FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
