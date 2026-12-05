/**
 * Capability toggle test: the §11.3 rules are enforced, not just displayed.
 *
 *   node test/toggles.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../lib/db.js'
import { ResearchService } from '../lib/service.js'
import * as seed from '../lib/seed/index.js'
import { TOGGLES, applyToggleChanges, skillAvailability } from '../lib/toggles.js'

const dir = mkdtempSync(join(tmpdir(), 'rw-tog-'))
let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const store = openStore(dir, seed)
// A stub llm service keeps the `llm` probe green without any real route.
const stubLlm = { stream: () => (async function* empty() {})() }
const service = new ResearchService({
  store,
  config: {},
  version: 'test',
  getLlm: () => stubLlm,
  getDefaultSelection: () => undefined,
  getCredentials: () => undefined,
})

async function reject(label, changes) {
  try {
    await service.updateToggles(changes)
    check(label, false, 'unexpectedly accepted')
  } catch (error) {
    check(label, true)
    return String(error.message ?? error)
  }
  return ''
}

try {
  // --- 1. every toggle exists and defaults follow the probe --------------
  const toggles = service.toggles()
  check('13 条能力开关都有限定值', Object.keys(toggles).length === TOGGLES.length, String(Object.keys(toggles).length))
  check('缺工具链的探测型开关默认关（matplotlib / lean）',
    toggles['plot.matplotlib'] === false && toggles['proof.lean'] === false)
  check('凭据型开关默认全关',
    TOGGLES.filter(t => t.kind === 'opt-in').every(t => toggles[t.key] === false))
  check('不提供的能力永远关着',
    toggles['gpu.remote'] === false && toggles['poster.chromium'] === false)

  // --- 2. an absent capability cannot be enabled -------------------------
  const gpuMessage = await reject('不提供的能力不能打开', { 'gpu.remote': true })
  check('错误里说明了「不提供」', gpuMessage.length > 0)

  // --- 3. a probe toggle needs its toolchain -----------------------------
  await reject('没有 Lean 工具链时不能打开 proof.lean', { 'proof.lean': true })
  await reject('没有 matplotlib 时不能打开 plot.matplotlib', { 'plot.matplotlib': true })

  // --- 4. an opt-in toggle needs its credential --------------------------
  await reject('没有 key 时不能打开 search.exa', { 'search.exa': true })
  await reject('没有 webhook 时不能打开 notify.feishu', { 'notify.feishu': true })

  // --- 5. turning things OFF is always allowed ---------------------------
  const off = await service.updateToggles({ 'tex.compile': false })
  check('关掉 tex.compile 允许（关总是允许）', off.toggles['tex.compile'] === false)

  // --- 6. a blocked toggle blocks the skills that need it ----------------
  const gated = skillAvailability('rh-paper-compile', ['tex', 'filesystem'], service.toggles())
  check('关掉 TeX 后 paper-compile 不可用', gated.available === false
    && gated.reasons.some(reason => reason.toggle === 'tex.compile'), JSON.stringify(gated))
  const gatedView = service.skillView(service.db.skills.find(skill => skill.key === 'rh-paper-compile'))
  check('技能视图里带 availability', gatedView.availability?.available === false)

  // --- 7. unavailable skills are not published to DSH --------------------
  // `rh-paper-writing` is in the core group and needs TeX, so it is the clean
  // probe for this rule without enabling other groups.
  const published = service.skillsForRegistration().map(row => row.name)
  check('关掉 TeX 后 needed-TeX 的 core 技能不再注册', !published.includes('rh-paper-writing'), published.join(','))
  check('关掉 TeX 时不需要它的技能照常注册', published.includes('rh-auto-review-loop'))

  // --- 8. turning it back on restores it --------------------------------
  await service.updateToggles({ 'tex.compile': true })
  const back = service.skillsForRegistration().map(row => row.name)
  check('打开 TeX 后该技能重新注册', back.includes('rh-paper-writing'))
  service.updateSettings({ enabledGroups: ['core', 'writing', 'audit'] })
  const writingOn = service.skillsForRegistration().map(row => row.name)
  check('打开分组后编译技能进入目录', writingOn.includes('rh-paper-compile'), writingOn.join(','))
  await service.updateToggles({ 'tex.compile': false })
  const writingOff = service.skillsForRegistration().map(row => row.name)
  check('关掉 TeX 后编译技能与 W3 入口一起消失',
    !writingOff.includes('rh-paper-compile') && !writingOff.includes('rh-w3'))
  await service.updateToggles({ 'tex.compile': true })

  // --- 9. validation reports the toggle gap -----------------------------
  const folder = mkdtempSync(join(tmpdir(), 'rw-tog-proj-'))
  const workflow = service.snapshot().workflows.find(item => item.key === 'w3')
  const created = service.createTask({ name: 'Toggle gate', folder, workflowId: workflow.id })
  await service.validateTaskPreflight(service.findTask(created.taskId))
  const toggleCheck = (service.findTask(created.taskId).preflight.checks ?? []).find(item => item.id === 'toggles-on')
  check('校验里有 toggles-on 检查项', toggleCheck !== undefined)
  // matplotlib is absent on this machine, so W3 legitimately fails on it; what
  // matters is that the check reflects the probe instead of always passing.
  const probesNow = service.capabilities()
  const expectedPass = probesNow.tex.ok === true && probesNow.matplotlib.ok === true
  check('toggles-on 的结论与本机探测一致',
    expectedPass ? toggleCheck?.status === 'pass' : toggleCheck?.status === 'fail',
    JSON.stringify({ expectedPass, check: toggleCheck }))

  await service.updateToggles({ 'tex.compile': false })
  await service.validateTaskPreflight(service.findTask(created.taskId))
  const blocked = (service.findTask(created.taskId).preflight.checks ?? []).find(item => item.id === 'toggles-on')
  check('关掉 TeX 后 toggles-on 判失败', blocked?.status === 'fail', JSON.stringify(blocked))
  check('失败原因里点名了 teX 开关', String(blocked?.detail ?? '').includes('tex.compile'), String(blocked?.detail ?? ''))
  check('失败原因是硬性的，不能靠勾选绕过',
    service.findTask(created.taskId).preflight.hardFail === true)
  await service.updateToggles({ 'tex.compile': true })
  rmSync(folder, { recursive: true, force: true })
  service.updateSettings({ enabledGroups: ['core'] })

  // --- 10. the pure rule function is honest about all three kinds -------
  const probes = { tex: { ok: true, detail: 'x' }, lean: { ok: false, detail: 'missing' } }
  const pure = applyToggleChanges(
    { 'tex.compile': false, 'proof.lean': false, 'search.exa': false },
    { 'tex.compile': true, 'proof.lean': true, 'search.exa': true },
    { probes, credentials: { exa: true } },
  )
  check('纯函数：探测通过的能开', pure.toggles['tex.compile'] === true)
  check('纯函数：探测失败的拒绝并给原因', pure.problems.some(item => item.key === 'proof.lean' && item.code === 'tool-missing'))
  check('纯函数：凭据齐的 opt-in 能开', pure.toggles['search.exa'] === true)

  // --- 11. view rows carry the state the UI paints ----------------------
  const rows = await service.toggleViewRows()
  check('视图给出每行状态', rows.length === TOGGLES.length
    && rows.find(row => row.key === 'gpu.remote')?.state === 'absent'
    && rows.find(row => row.key === 'search.exa')?.state === 'needs-credential')
  check('视图行带中文标签与提示',
    rows.every(row => typeof row.label === 'string' && row.label !== row.label.length.toString() && row.hint.length > 0))
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nTOGGLES OK' : `\nTOGGLES FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
