/**
 * Status panel test: the reconciliation numbers must be computed, not asserted.
 *
 *   node test/status-panel.mjs
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../lib/db.js'
import { ResearchService } from '../lib/service.js'
import * as seed from '../lib/seed/index.js'
import { TOGGLES } from '../lib/toggles.js'

const dir = mkdtempSync(join(tmpdir(), 'rw-status-'))
/**
 * Entry answers for a workflow: every required input gets a placeholder value.
 * Tasks cannot be created without them, and these tests are not about the inputs.
 */
function entryFor(workflow, value = '测试占位') {
  const entry = {}
  for (const input of workflow?.entryInputs ?? []) {
    if (input.required === true) entry[input.key] = value
  }
  return entry
}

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

try {
  const panel = service.statusPanel()

  // --- totals and the R-level split -------------------------------------
  const countedSkills = service.db.skills.filter(skill => skill.auxiliary !== true)
  const auxiliarySkills = service.db.skills.filter(skill => skill.auxiliary === true)
  check('技能总数只算主账，不含辅助技能',
    panel.counts.skills === countedSkills.length,
    `${panel.counts.skills} vs ${countedSkills.length}`)
  check('辅助技能单独计数', panel.counts.auxiliary === auxiliarySkills.length,
    String(panel.counts.auxiliary))
  check('辅助技能不进入对账表',
    panel.rows.every(row => !auxiliarySkills.some(skill => skill.key === row.key)))
  check('辅助技能在单独列表里',
    panel.auxiliaryRows.some(row => row.key === 'rh-contracts'),
    JSON.stringify(panel.auxiliaryRows))
  // Derive the expected R-level split from the library instead of restating
  // magic numbers, so adding skills cannot silently break this assertion.
  const expectedLevels = { R1: 0, R2: 0, R3: 0, R4: 0, unrated: 0 }
  for (const skill of countedSkills) {
    const level = String(skill.rLevel ?? '')
    expectedLevels[level in expectedLevels ? level : 'unrated'] += 1
  }
  check('R 级分布与技能库一致',
    ['R1', 'R2', 'R3', 'R4', 'unrated'].every(level => panel.byLevel[level] === expectedLevels[level]),
    `${JSON.stringify(panel.byLevel)} vs ${JSON.stringify(expectedLevels)}`)
  check('没有未定级的技能', panel.byLevel.unrated === 0, String(panel.byLevel.unrated))
  check('R 级分布之和等于技能总数',
    panel.byLevel.R1 + panel.byLevel.R2 + panel.byLevel.R3 + panel.byLevel.R4 + panel.byLevel.unrated === panel.counts.skills)

  // --- published must match what the registry would publish -------------
  const published = service.skillsForRegistration()
  check('面板的已发布技能数 = 注册集合里的技能数',
    panel.counts.publishedSkills === published.filter(row => row.metadata.kind === 'skill').length,
    `${panel.counts.publishedSkills} vs ${published.filter(row => row.metadata.kind === 'skill').length}`)
  check('面板的入口技能数 = 注册集合里的入口数',
    panel.counts.publishedEntries === published.filter(row => row.metadata.kind === 'workflow-entry').length)
  check('入口技能列表与注册集合一致',
    panel.entries.map(entry => entry.name).sort().join(',')
      === published.filter(row => row.metadata.kind === 'workflow-entry').map(row => row.name).sort().join(','))

  // --- every row carries its four statuses ------------------------------
  check('对账表每行都带分组、R 级、★ 与可用性',
    panel.rows.length === countedSkills.length
    && panel.rows.every(row => typeof row.category === 'string' && row.categoryLabel.length > 0
      && typeof row.rLevel === 'string' && typeof row.groupEnabled === 'boolean'
      && typeof row.available === 'boolean' && Array.isArray(row.blockedBy)))
  check('★ 技能数与技能库一致',
    panel.rows.filter(row => row.recommended === true).length
      === countedSkills.filter(skill => skill.recommended === true).length,
    String(panel.rows.filter(row => row.recommended === true).length))

  // --- group and toggle summaries ---------------------------------------
  check('分组摘要覆盖九组', panel.groups.length === 9, String(panel.groups.length))
  check('开关摘要逐项对应', panel.toggles.length === TOGGLES.length, String(panel.toggles.length))
  check('不提供的能力不在摘要里',
    panel.toggles.every(toggle => toggle.key !== 'gpu.remote' && toggle.key !== 'poster.chromium'))
  check('关掉分组后该组技能在面板上显示为未启用', (() => {
    service.updateSettings({ enabledGroups: ['core'] })
    const next = service.statusPanel()
    const writing = next.rows.find(row => row.category === 'writing')
    return writing !== undefined && writing.groupEnabled === false
  })())

  // --- per-project evidence ---------------------------------------------
  const folder = mkdtempSync(join(tmpdir(), 'rw-status-proj-'))
  const workflow = service.snapshot().workflows.find(item => item.key === 'wm')
  const created = service.createTask({ name: 'Status probe', folder, workflowId: workflow.id })
  const withTask = service.statusPanel()
  check('任务出现在面板里', withTask.tasks.length === 1 && withTask.tasks[0].name === 'Status probe')
  check('面板读到了该任务的 .research', withTask.tasks[0].project.present === true)
  check('列出 run.json', withTask.tasks[0].project.files.some(file => file.name === 'run.json'),
    JSON.stringify(withTask.tasks[0].project.files))

  await service.validateTaskPreflight(service.findTask(created.taskId))
  const afterValidate = service.statusPanel()
  check('校验后 gate.log 有记录', afterValidate.tasks[0].project.gateLog.length >= 1,
    String(afterValidate.tasks[0].project.gateLog.length))
  check('gate.log 里能看到 validate',
    afterValidate.tasks[0].project.gateLog.some(entry => entry.action === 'validate'))

  // A folder that disappears must be reported, not crash the panel.
  rmSync(folder, { recursive: true, force: true })
  const afterDelete = service.statusPanel()
  check('文件夹消失后面板报告 present=false', afterDelete.tasks[0].project.present === false)

  rmSync(dir, { recursive: true, force: true })
} finally {
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* already gone */ }
}

console.log(failures === 0 ? '\nSTATUS PANEL OK' : `\nSTATUS PANEL FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
