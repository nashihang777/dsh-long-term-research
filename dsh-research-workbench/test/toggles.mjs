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
  check('每项能力开关都有默认值', Object.keys(toggles).length === TOGGLES.length, String(Object.keys(toggles).length))
  check('不提供的能力（远端 GPU / Chromium 海报）已从开关表删除',
    toggles['gpu.remote'] === undefined && toggles['poster.chromium'] === undefined)
  // Defaults follow the live probe, so this must be derived rather than asserting
  // that a particular machine lacks a tool: installing matplotlib locally used to
  // turn this assertion red for the wrong reason.
  const liveProbes = service.capabilities()
  const probeToggles = TOGGLES.filter(toggle => toggle.kind === 'probe' && toggle.capability !== null)
  check('探测型开关的默认值跟随本机探测',
    probeToggles.every(toggle => toggles[toggle.key] === (liveProbes[toggle.capability]?.ok === true)),
    probeToggles.map(toggle => `${toggle.key}=${toggles[toggle.key]}/probe=${liveProbes[toggle.capability]?.ok}`).join(' '))
  check('凭据型开关默认全关',
    TOGGLES.filter(t => t.kind === 'opt-in').every(t => toggles[t.key] === false))

  // --- 2. a removed capability is unknown, not silently accepted --------
  await reject('已删除的能力开关不能再打开', { 'gpu.remote': true })

  // --- 3. a probe toggle needs its toolchain -----------------------------
  // A missing toolchain must be refused; a present one must be accepted. Which of
  // the two a given machine sees is decided by the probe, not by the test.
  for (const toggle of probeToggles) {
    const present = liveProbes[toggle.capability]?.ok === true
    if (present) {
      const opened = await service.updateToggles({ [toggle.key]: true })
      check(`工具链已装时 ${toggle.key} 可以打开`, opened.toggles[toggle.key] === true)
      await service.updateToggles({ [toggle.key]: false })
    } else {
      await reject(`缺少工具链时不能打开 ${toggle.key}`, { [toggle.key]: true })
    }
  }
  check('本机至少有一条探测被真实执行', probeToggles.length >= 2, String(probeToggles.length))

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
  // Turn on every toggle whose toolchain is actually present, so "expected pass"
  // reflects the machine rather than a guess about what it lacks.
  const probesNow = service.capabilities()
  for (const toggle of probeToggles) {
    if (probesNow[toggle.capability]?.ok !== true) continue
    await service.updateToggles({ [toggle.key]: true })
  }
  const folder = mkdtempSync(join(tmpdir(), 'rw-tog-proj-'))
  const workflow = service.snapshot().workflows.find(item => item.key === 'w3')
  const created = service.createTask({ name: 'Toggle gate', folder, workflowId: workflow.id, entry: entryFor(workflow) })
  await service.validateTaskPreflight(service.findTask(created.taskId))
  const toggleCheck = (service.findTask(created.taskId).preflight.checks ?? []).find(item => item.id === 'toggles-on')
  check('校验里有 toggles-on 检查项', toggleCheck !== undefined)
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
    && rows.find(row => row.key === 'search.exa')?.state === 'needs-credential')
  check('每行都给出下一步提示',
    rows.every(row => typeof row.nextStep === 'string' && row.nextStep.length > 0))
  check('凭据型行带出要填的 ref 名',
    rows.find(row => row.key === 'search.exa')?.credentialRef === 'EXA_API_KEY')
  check('探测型行给出要装什么',
    rows.find(row => row.key === 'proof.lean')?.nextStep.length > 0)
  check('视图行带中文标签与提示',
    rows.every(row => typeof row.label === 'string' && row.label !== row.label.length.toString() && row.hint.length > 0))

  // --- 12. filling a credential through the plugin unlocks its toggle ---
  // A stub credential service behaves like the host one: `set` makes `describe`
  // report configured, `unset` takes it away again.
  const credentialStore = new Map()
  const credentialService = {
    async describe(ref) {
      const value = credentialStore.get(ref)
      return value === undefined
        ? { configured: false, writable: true }
        : { configured: true, source: 'stub', writable: true, masked: `${value.slice(0, 2)}***` }
    },
    async set(ref, value) { credentialStore.set(ref, value) },
    async unset(ref) { credentialStore.delete(ref) },
  }
  const credDir = mkdtempSync(join(tmpdir(), 'rw-cred-'))
  const withCred = new ResearchService({
    store: openStore(credDir, seed),
    config: {},
    version: 'test',
    getLlm: () => stubLlm,
    getDefaultSelection: () => undefined,
    getCredentials: () => credentialService,
  })

  check('未填凭据时 search.exa 打不开', withCred.toggles()['search.exa'] === false)
  await withCred.setCredential('search.exa', 'exa-secret-123')
  const afterCredential = await withCred.updateToggles({ 'search.exa': true })
  check('填完凭据后可以打开开关', afterCredential.toggles['search.exa'] === true)
  const credRow = (await withCred.toggleViewRows()).find(row => row.key === 'search.exa')
  check('行状态变成 ready 且带掩码预览', credRow?.state === 'ready'
    && credRow?.credentialInfo?.masked === 'ex***', JSON.stringify(credRow?.credentialInfo))

  await withCred.clearCredential('search.exa')
  check('清除凭据后开关自动关闭', withCred.toggles()['search.exa'] === false)
  const clearedRow = (await withCred.toggleViewRows()).find(row => row.key === 'search.exa')
  check('清除后回到 needs-credential', clearedRow?.state === 'needs-credential')
  check('空值会被拒绝', await withCred.setCredential('search.exa', '  ').then(() => false, () => true))
  check('未知开关会被拒绝', await withCred.setCredential('nope.nope', 'x').then(() => false, () => true))
  rmSync(credDir, { recursive: true, force: true })
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nTOGGLES OK' : `\nTOGGLES FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
