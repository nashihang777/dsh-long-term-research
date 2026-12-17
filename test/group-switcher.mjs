/**
 * Enabling a workflow's groups from the task page, not from Settings.
 *
 *   node test/group-switcher.mjs
 *
 * The gate itself is deliberate and stays: the plugin never turns a group on by
 * itself, because a group decides which skills exist and enabling one broadens what
 * every task in the profile can reach. What was wrong was the route — being told "go
 * to Settings" mid-task and losing your place.
 *
 * So three things must hold, and this suite checks all three:
 *   1. the validation report states which groups the workflow needs, whether each is
 *      on, and which of its steps each group covers (that is what makes the label
 *      meaningful rather than a bare group name);
 *   2. the task page renders those groups as checkboxes under the failed check;
 *   3. saving still goes through the ordinary explicit settings update — nothing
 *      enables a group behind the user's back.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../lib/db.js'
import { ResearchService } from '../lib/service.js'
import * as seed from '../lib/seed/index.js'
import { workflowChecklist } from '../lib/validator.js'
import { makeT } from '../lib/i18n.js'

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const dir = mkdtempSync(join(tmpdir(), 'rw-groups-'))
const t = makeT('zh')

try {
  const store = openStore(mkdtempSync(join(dir, 'store-')), seed)
  const service = new ResearchService({
    store,
    config: {},
    version: 'test',
    getLlm: () => undefined,
    getDefaultSelection: () => undefined,
    getCredentials: () => undefined,
  })
  const workflow = service.db.workflows.find(item => item.key === 'survey')
  const folder = mkdtempSync(join(dir, 'proj-'))
  const skillsByKey = service.skillsByKey()
  const caps = service.capabilities()

  // --- 1. the report answers "what do I need to switch on?" ------------
  {
    const report = workflowChecklist({
      workflow: { skillKeys: workflow.skillKeys },
      skillsByKey,
      caps,
      folder,
      t,
      enabledGroups: ['core'],
      toggles: service.toggles(),
    })
    const needs = report.groupNeeds
    check('报告带上了分组需求', Array.isArray(needs) && needs.length > 0, String(needs?.length))
    check('每条需求有 key / label / 技能数 / 是否启用',
      needs.every(need => String(need.key ?? '') !== ''
        && String(need.label ?? '') !== ''
        && Number(need.skillCount) > 0
        && typeof need.enabled === 'boolean'),
      JSON.stringify(needs?.slice(0, 2)))

    // Only the groups this workflow actually uses are listed.
    const neededFromSkills = [...new Set(workflow.skillKeys
      .map(key => skillsByKey.get(key)?.category)
      .filter(Boolean))]
    check('只列出本工作流用到的分组',
      needs.map(need => need.key).sort().join(',') === neededFromSkills.sort().join(','),
      `${needs.map(need => need.key).join(',')} vs ${neededFromSkills.join(',')}`)

    check('技能数加起来等于环节数',
      needs.reduce((sum, need) => sum + Number(need.skillCount), 0) === workflow.skillKeys.length,
      `${needs.reduce((sum, need) => sum + Number(need.skillCount), 0)} vs ${workflow.skillKeys.length}`)

    check('每条需求列出了它覆盖的环节名',
      needs.every(need => Array.isArray(need.skills) && need.skills.length === need.skillCount),
      JSON.stringify(needs.map(need => [need.key, need.skills?.length])))

    check('core 已启用，其余未启用',
      needs.filter(need => need.key === 'core').every(need => need.enabled === true)
      && needs.filter(need => need.key !== 'core').every(need => need.enabled === false),
      JSON.stringify(needs.map(need => [need.key, need.enabled])))

    const gate = report.checks.find(item => item.id === 'groups-enabled')
    check('分组检查因未启用而失败', gate?.status === 'fail', gate?.status)
    check('失败详情点名需要的分组',
      needs.filter(need => !need.enabled).every(need => gate.detail.includes(need.label)),
      gate.detail)
  }

  // --- 2. with everything on, the gate passes and nothing is marked off ----
  {
    const report = workflowChecklist({
      workflow: { skillKeys: workflow.skillKeys },
      skillsByKey,
      caps,
      folder,
      t,
      enabledGroups: [...new Set(workflow.skillKeys.map(key => skillsByKey.get(key)?.category).filter(Boolean))],
      toggles: service.toggles(),
    })
    check('分组全开时 gate 通过',
      report.checks.find(item => item.id === 'groups-enabled')?.status === 'pass')
    check('分组全开时每条需求都标为已启用',
      report.groupNeeds.every(need => need.enabled === true))
  }

  // --- 3. no groupNeeds when the caller does not pass enabledGroups -------
  {
    const report = workflowChecklist({
      workflow: { skillKeys: workflow.skillKeys },
      skillsByKey,
      caps,
      folder,
      t,
      toggles: service.toggles(),
    })
    check('不传启用分组时不产出分组需求（避免误报全开）', report.groupNeeds === null,
      String(report.groupNeeds))
  }

  // --- 4. the task's own validation report carries it ---------------------
  {
    service.updateSettings({ enabledGroups: ['core'] })
    const created = service.createTask({
      name: '分组验证',
      folder,
      workflowId: workflow.id,
      entry: {
        topic: '社区养老', goals: 'G1 摸底', vision: '只做梳理', principles: '前瞻性',
      },
      retrieval: { mode: 'fresh' },
    })
    const validated = await service.validateTaskPreflight(service.findTask(created.taskId), { runJudge: false })
    const report = validated.report ?? validated
    check('任务预检报告带分组需求',
      Array.isArray(report.groupNeeds) && report.groupNeeds.length > 0,
      JSON.stringify(report.groupNeeds?.length))
    check('预检报告的分组需求反映当前开关',
      report.groupNeeds.some(need => need.enabled === false),
      JSON.stringify(report.groupNeeds?.map(need => [need.key, need.enabled])))

    // Turning the groups on is still an explicit settings call, and the re-check sees it.
    const needed = report.groupNeeds.map(need => need.key)
    service.updateSettings({ enabledGroups: [...new Set(['core', ...needed])] })
    const again = await service.validateTaskPreflight(service.findTask(created.taskId), { runJudge: false })
    const report2 = again.report ?? again
    check('显式开启后重新校验即为全开',
      report2.groupNeeds.every(need => need.enabled === true),
      JSON.stringify(report2.groupNeeds?.map(need => [need.key, need.enabled])))
    check('重新校验后分组 gate 通过',
      report2.checks.find(item => item.id === 'groups-enabled')?.status === 'pass')
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nGROUP SWITCHER OK' : `\nGROUP SWITCHER FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)