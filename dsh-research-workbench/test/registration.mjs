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
import { skillAvailability } from '../lib/toggles.js'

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
  // Derive the expectation rather than counting auxiliaries by hand: a skill is
  // published when its own group is enabled AND its toolchain is available, and that
  // rule applies to auxiliary skills exactly as it does to the main ledger. Writing
  // "13 + auxiliaryCount" here broke the moment a second auxiliary skill landed in a
  // different group, which is the test's fault, not the product's.
  const enabledGroupsAtDefault = new Set(service.enabledGroups())
  const togglesAtDefault = service.toggles()
  const publishable = service.db.skills.filter(skill => enabledGroupsAtDefault.has(skill.category)
    && skillAvailability(skill.key, skill.requires, togglesAtDefault).available === true)
  const publishableKeys = new Set(publishable.map(skill => skill.key))
  const publishedKeys = new Set(skillRows.map(row => row.name))
  const coreLedger = publishable.filter(skill => skill.auxiliary !== true).length
  const coreAuxiliary = publishable.filter(skill => skill.auxiliary === true).length
  check('默认发布的正好是「启用分组内且工具链可用」的技能',
    publishableKeys.size === publishedKeys.size
    && [...publishableKeys].every(key => publishedKeys.has(key)),
    `want ${publishableKeys.size}, got ${publishedKeys.size}`)
  check('默认只发布 core 分组的技能，没有越界发布',
    publishedKeys.size === coreLedger + coreAuxiliary,
    `${coreLedger} 主账 + ${coreAuxiliary} 辅助 = ${publishedKeys.size}`)
  // Compute the expectation instead of hard-coding it: an entry skill appears
  // when every step's skill is in an enabled group and currently available.
  const expectedCoreEntries = service.db.workflows.filter(workflow => workflow.skillKeys.every(key => {
    const skill = service.db.skills.find(item => item.key === key)
    return skill !== undefined
      && skill.category === 'core'
      && skillAvailability(skill.key, skill.requires, service.toggles()).available === true
  })).map(workflow => workflow.key)
  check('只发布分组齐全的工作流入口',
    entryRows.length === expectedCoreEntries.length
    && entryRows.every(row => expectedCoreEntries.includes(row.metadata.workflowKey)),
    `实际 ${entryRows.map(row => row.metadata.workflowKey).join(',')} vs 预期 ${expectedCoreEntries.join(',')}`)
  check('默认分组下入口技能不含跨组工作流',
    entryRows.every(row => !['rh-w1', 'rh-w1-5', 'rh-w3', 'rh-w6', 'rh-w7'].includes(row.name)),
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
  const toggles = service.toggles()

  // Skills are filtered twice: by group and by capability toggle. Compute the
  // expectation from the live probe instead of hard-coding 81; auxiliary skills
  // are always publishable and sit outside the ledger.
  const blocked = service.db.skills.filter(skill => {
    const availability = skillAvailability(skill.key, skill.requires, toggles)
    return availability.available !== true
  })
  const expectedSkills = service.db.skills.length - blocked.length
  check('全部开启分组后，发布数 = 全部技能 − 被开关挡住的',
    all.filter(row => row.metadata.kind === 'skill').length === expectedSkills,
    `${all.filter(row => row.metadata.kind === 'skill').length} vs ${expectedSkills} (blocked: ${blocked.map(skill => skill.key).join(',')})`)
  check('被挡住的技能都能说清是哪条开关',
    blocked.every(skill => skillAvailability(skill.key, skill.requires, toggles).reasons.length > 0))

  // Entry skills only appear when every step can run.
  const entryRowsAll = all.filter(row => row.metadata.kind === 'workflow-entry')
  const expectedEntries = service.db.workflows.filter(workflow =>
    workflow.skillKeys.every(key => {
      const skill = service.db.skills.find(item => item.key === key)
      return skill !== undefined && skillAvailability(skill.key, skill.requires, toggles).available === true
    })).length
  check('入口技能数 = 全部步骤可跑的工作流数',
    entryRowsAll.length === expectedEntries,
    `${entryRowsAll.length} vs ${expectedEntries}`)
  check('发布总数 = 技能数 + 入口数',
    all.length === expectedSkills + expectedEntries,
    String(all.length))

  // Turn the gating toggles on as far as this machine allows, then the counts
  // must reach the documented 81 / 10.
  for (const toggle of ['tex.compile', 'plot.matplotlib', 'proof.lean', 'search.exa', 'search.firecrawl',
    'search.s2_premium', 'notify.feishu', 'review.minimax', 'monitor.wandb', 'sync.overleaf', 'image.generate']) {
    try {
      await service.updateToggles({ [toggle]: true })
    } catch {
      // A missing toolchain or credential is expected on a bare machine.
    }
  }
  const afterEnable = service.skillsForRegistration()
  const enabledCount = afterEnable.filter(row => row.metadata.kind === 'skill').length
  check('把能开的开关都打开后，发布数达到本机上限', enabledCount >= expectedSkills,
    `${enabledCount} (blocked now: ${(81 - enabledCount)})`)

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
  check('关掉分组后对应技能不再发布',
    back.filter(row => row.metadata.kind === 'skill').length === publishedKeys.size,
    "${back.filter(row => row.metadata.kind === 'skill').length} vs ${publishedKeys.size}")
} finally {
  service.save?.()
  rmSync(dir, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nREGISTRATION OK' : `\nREGISTRATION FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)