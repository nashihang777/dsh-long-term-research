/**
 * Registration test: what the plugin publishes to DSH's skill registry.
 *
 * Runs the service against a throwaway database, so it does not touch the real
 * profile and needs no running Harness.
 *
 *   node test/registration.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../lib/db.js'
import { ResearchService } from '../lib/service.js'
import * as seed from '../lib/seed/index.js'

const dir = mkdtempSync(join(tmpdir(), 'rw-reg-'))
let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const store = openStore(dir, seed)
let changes = 0
const service = new ResearchService({
  store,
  config: {},
  version: 'test',
  registrationChanged: () => { changes += 1 },
  getLlm: () => undefined,
  getDefaultSelection: () => undefined,
})

try {
  // --- default: core only -------------------------------------------------
  const coreOnly = service.skillsForRegistration()
  const skillRows = coreOnly.filter(row => row.metadata.kind === 'skill')
  const entryRows = coreOnly.filter(row => row.metadata.kind === 'workflow-entry')
  check('默认只发布 core 分组（13 条）', skillRows.length === 13, String(skillRows.length))
  check('只发布分组齐全的工作流入口（仅 W M）',
    entryRows.length === 1 && entryRows[0].name === 'rh-wm',
    entryRows.map(row => row.name).join(','))

  const names = coreOnly.map(row => row.name)
  check('技能名唯一', new Set(names).size === names.length)
  check('技能名都是 kebab-case', names.every(name => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)), names.join(','))
  check('每条都有非空 description', coreOnly.every(row => String(row.description ?? '').trim().length > 0))
  check('每条都有正文', coreOnly.every(row => String(row.content ?? '').length > 200))
  check('发布来源标记为 runtime', coreOnly.every(row => row.source === 'runtime'))

  // --- entry skill body ---------------------------------------------------
  const entry = entryRows[0]
  check('入口技能正文含三段契约', ['## 评审裁决', '## 约束契约', '## 结束条件'].every(head => entry.content.includes(head)))
  check('入口技能正文含步骤链', entry.content.includes('## 步骤链'))
  check('入口技能正文含 4 条可判定断言',
    entry.content.split('## 验收断言')[1].split('\n').filter(line => line.trim().startsWith('- ')).length === 4)
  check('入口技能告诉模型用 research_workbench 驱动', entry.content.includes('research_workbench'))
  check('入口技能写明校验未通过不得 start', entry.content.includes('validate_task'))

  // --- turning groups on --------------------------------------------------
  service.updateSettings({ enabledGroups: ['core', 'search', 'audit', 'experiment', 'writing', 'patents', 'talks', 'meta', 'optional'] })
  check('改分组会触发重新注册', changes >= 1, String(changes))
  const all = service.skillsForRegistration()
  check('全部开启后发布 81 条技能',
    all.filter(row => row.metadata.kind === 'skill').length === 81,
    String(all.filter(row => row.metadata.kind === 'skill').length))
  check('全部开启后发布 10 个工作流入口',
    all.filter(row => row.metadata.kind === 'workflow-entry').length === 10,
    all.filter(row => row.metadata.kind === 'workflow-entry').map(row => row.name).join(','))
  const entryNames = all.filter(row => row.metadata.kind === 'workflow-entry').map(row => row.name).sort()
  check('入口技能名与文档一致（rh-w1 / rh-w1-5 / rh-wiki / rh-wm …）',
    entryNames.join(',') === 'rh-w1,rh-w1-5,rh-w2,rh-w3,rh-w4,rh-w5,rh-w6,rh-w7,rh-wiki,rh-wm',
    entryNames.join(','))
  check('发布总数 = 81 + 10', all.length === 91, String(all.length))

  // --- custom workflow naming --------------------------------------------
  const created = service.createWorkflow({
    name: 'My combo',
    skillKeys: ['rh-research-pipeline', 'rh-paper-writing'],
    contracts: { review: 'r', acceptance: 'a', exit: 'e' },
  })
  const afterCustom = service.skillsForRegistration()
  const custom = afterCustom.find(row => row.metadata.workflowId === created.workflowId)
  check('自定义工作流入口用 rh-wf- 前缀，避免与技能撞名',
    custom !== undefined && custom.name.startsWith('rh-wf-'),
    custom?.name)
  check('自定义工作流也会触发重新注册', changes >= 2, String(changes))

  // --- a group turned off again removes its skills ------------------------
  service.updateSettings({ enabledGroups: ['core'] })
  const back = service.skillsForRegistration()
  check('关掉分组后对应技能不再发布', back.filter(row => row.metadata.kind === 'skill').length === 13,
    String(back.filter(row => row.metadata.kind === 'skill').length))
} finally {
  service.save?.()
  rmSync(dir, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nREGISTRATION OK' : `\nREGISTRATION FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
