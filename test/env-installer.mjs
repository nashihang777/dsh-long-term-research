/**
 * Environment installer test: a missing capability, fixed by an agent.
 *
 *   node test/env-installer.mjs
 *
 * The feature exists because a page that can only say "matplotlib: missing" leaves the user
 * to work out which interpreter is probed and which pip config is eating the install. Here
 * the recipe, the prompt and the state machine are checked, with the agent stubbed: what
 * matters is that the run is detached, that one install runs at a time, and above all that
 * success is decided by the probe — never by the agent's own claim.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../lib/db.js'
import * as seed from '../lib/seed/index.js'
import { ResearchService } from '../lib/service.js'
import { INSTALLABLE_CAPABILITIES, INSTALLABLE_KEYS, installPrompt, isInstallable } from '../lib/env-installer.js'

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// --- 1. recipes ---------------------------------------------------------
{
  check('每个可装能力都有配方', INSTALLABLE_KEYS.every(key => INSTALLABLE_CAPABILITIES[key] !== undefined),
    INSTALLABLE_KEYS.filter(key => INSTALLABLE_CAPABILITIES[key] === undefined).join(','))
  check('配方齐全（标签 / 步骤 / 验证命令 / 超时）', INSTALLABLE_KEYS.every(key => {
    const recipe = INSTALLABLE_CAPABILITIES[key]
    return typeof recipe.label === 'string' && recipe.label !== ''
      && Array.isArray(recipe.steps) && recipe.steps.length >= 1
      && typeof recipe.verify === 'string' && recipe.verify.trim() !== ''
      && Number(recipe.timeoutMs) > 0
      && ['light', 'medium', 'heavy'].includes(recipe.weight)
  }))
  // The page matches these keys against probe output, so a typo would show no button at all.
  check('可装能力的键与探测键同名', INSTALLABLE_KEYS.every(key => ['python', 'git', 'matplotlib', 'docx', 'tex', 'lean'].includes(key)),
    INSTALLABLE_KEYS.join(','))
  // These come from DSH services, not from the machine: no agent can install them.
  check('服务型能力不冒充可安装', ['web', 'llm', 'filesystem', 'node'].every(key => isInstallable(key) === false))
  check('未知能力不算可安装', isInstallable('photoshop') === false && isInstallable('') === false)
}

// --- 2. the prompt ------------------------------------------------------
{
  const prompt = installPrompt({
    key: 'matplotlib',
    recipe: INSTALLABLE_CAPABILITIES.matplotlib,
    probe: { ok: false, detail: 'python module matplotlib not importable' },
    platform: 'win32',
  })
  check('提示词带上探测原话', prompt.includes('python module matplotlib not importable'))
  check('提示词带上验证命令', prompt.includes("importlib.metadata as m"))
  check('提示词说明验证要跑真的命令', prompt.includes('验证') && prompt.includes('不要假装成功'))
  check('Python 包配方带 pip target 的坑', prompt.includes('global.target') && prompt.includes('sys.path'))
  check('提示词禁止改插件与研究文件', prompt.includes('不要修改这个插件的任何代码') && prompt.includes('研究文件夹'))
  const texPrompt = installPrompt({ key: 'tex', recipe: INSTALLABLE_CAPABILITIES.tex, probe: { ok: false, detail: 'spawnSync latexmk ENOENT' }, platform: 'win32' })
  check('TeX 配方提醒体积与耗时', texPrompt.includes('GB') || texPrompt.includes('十几分钟'))
  check('TeX 不套用 pip 的坑', texPrompt.includes('global.target') === false)
  check('未知键构造提示词会抛错', (() => {
    try { installPrompt({ key: 'nope', recipe: null, probe: null }); return false } catch { return true }
  })())
}

// --- 3. the state machine ----------------------------------------------
const dir = mkdtempSync(join(tmpdir(), 'rw-install-'))
/**
 * Just enough context for `executorAvailability`: the runner itself is stubbed, but the
 * service refuses to start an install it could not finish, and that refusal is real logic.
 */
const fakeCtx = {
  get: name => {
    if (name === 'agentLoop') return { create: async () => ({}) }
    if (name === 'agentPresets') return { mount: async () => {} }
    if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'stub', model: 'stub-model' }) }
    return undefined
  },
}
const makeService = ({ runAgent, ctx = fakeCtx } = {}) => new ResearchService({
  store: openStore(mkdtempSync(join(dir, 'store-')), seed),
  config: {},
  version: 'test',
  ctx,
  getLlm: () => undefined,
  getDefaultSelection: () => ({ provider: 'stub', model: 'stub-model' }),
  getCredentials: () => undefined,
  runAgent,
})

/** Replace the probe with a scripted one: the machine's real state is irrelevant here. */
function scriptProbe(service, script) {
  let calls = 0
  service.capabilities = () => {
    calls += 1
    const ok = calls === 1 ? false : (script.afterOk === true)
    return { git: { ok, detail: ok ? 'git version 2.0' : 'spawnSync git ENOENT' } }
  }
  return () => calls
}

async function settle(service, key) {
  for (let index = 0; index < 200; index += 1) {
    const view = service.capabilityInstallView(key)
    if (view === null || view.status !== 'running') return view
    await sleep(5)
  }
  return service.capabilityInstallView(key)
}

try {
  // 3a. success is the probe's verdict, not the agent's
  {
    const seen = []
    const service = makeService({
      runAgent: async request => {
        seen.push(request)
        return { ok: true, text: '装好了，验证通过', preset: 'ptc' }
      },
    })
    scriptProbe(service, { afterOk: true })
    const started = service.installCapability('git')
    check('开始安装立即返回 running', started?.status === 'running', String(started?.status))
    const view = await settle(service, 'git')
    check('探测器说好了才算好', view?.status === 'ok', String(view?.status))
    check('跑的是 PTC 预设', seen[0]?.presetId === 'ptc', String(seen[0]?.presetId))
    check('提示词进了 agent', String(seen[0]?.prompt ?? '').includes('spawnSync git ENOENT'))
    check('装了超时预算', Number(seen[0]?.timeoutMs) > 0, String(seen[0]?.timeoutMs))
    check('报告被保留', String(view?.report ?? '').includes('装好了'))
  }

  // 3b. agent claims success but the probe still fails: that is not success
  {
    const service = makeService({ runAgent: async () => ({ ok: true, text: '应该可以了' }) })
    scriptProbe(service, { afterOk: false })
    service.installCapability('git')
    const view = await settle(service, 'git')
    check('agent 说成功但探测失败 → unverified', view?.status === 'unverified', String(view?.status))
  }

  // 3c. the turn itself failed
  {
    const service = makeService({ runAgent: async () => ({ ok: false, reason: 'timeout', detail: 'turn timed out' }) })
    scriptProbe(service, { afterOk: false })
    service.installCapability('git')
    const view = await settle(service, 'git')
    check('回合失败 → failed 且带原因', view?.status === 'failed' && String(view?.error).includes('timed out'),
      JSON.stringify({ status: view?.status, error: view?.error }))
  }

  // 3d. one at a time, and a failed key can be retried
  {
    let release = null
    const gate = new Promise(resolve => { release = resolve })
    const service = makeService({
      runAgent: async () => {
        await gate
        return { ok: true, text: 'ok' }
      },
    })
    scriptProbe(service, { afterOk: true })
    service.installCapability('git')
    let busy = ''
    try { service.installCapability('docx') } catch (error) { busy = String(error.message) }
    check('同时只允许一个安装', busy !== '' && busy.includes('已经有安装在进行'), busy)
    release()
    const view = await settle(service, 'git')
    check('第一个装完后可以再装下一个', view?.status === 'ok')
    // The same key may be retried: the second call starts a new run instead of refusing.
    scriptProbe(service, { afterOk: true })
    const again = service.installCapability('git')
    check('同一个能力可以重试', again?.status === 'running' || again?.status === 'ok', String(again?.status))
    await settle(service, 'git')
  }

  // 3e. already working: no agent is spent on it
  {
    let calls = 0
    const service = makeService({ runAgent: async () => { calls += 1; return { ok: true, text: '' } } })
    service.capabilities = () => ({ git: { ok: true, detail: 'git version 2.0' } })
    const view = service.installCapability('git')
    check('已经可用的能力不发起安装', view?.status === 'ok' && calls === 0, String(calls))
    check('已经可用时报告写明没装', String(view?.report ?? '').length > 0)
  }

  // 3f. refusals
  {
    const service = makeService({ runAgent: async () => ({ ok: true, text: '' }) })
    scriptProbe(service, { afterOk: true })
    let unknown = ''
    try { service.installCapability('photoshop') } catch (error) { unknown = String(error.message) }
    check('未知能力被拒绝', unknown.includes('photoshop'), unknown)
    const bare = makeService({ runAgent: async () => ({ ok: true, text: '' }), ctx: { get: () => undefined } })
    scriptProbe(bare, { afterOk: true })
    let unavailable = ''
    try { bare.installCapability('git') } catch (error) { unavailable = String(error.message) }
    check('Agent 驱动不可用时明说缺什么', unavailable.includes('Agent') || unavailable.includes('agent'), unavailable)
  }

  // 3g. the snapshot tells the page what it may install
  {
    const service = makeService({ runAgent: async () => ({ ok: true, text: '' }) })
    const snapshot = service.snapshot()
    check('快照带可装目录', Array.isArray(snapshot.capabilityInstall?.catalog) && snapshot.capabilityInstall.catalog.length >= 4,
      String(snapshot.capabilityInstall?.catalog?.length))
    check('目录里标出轻重', snapshot.capabilityInstall.catalog.every(entry => ['light', 'medium', 'heavy'].includes(entry.weight)))
    check('目录与配方同源', snapshot.capabilityInstall.catalog.map(entry => entry.key).join(',') === INSTALLABLE_KEYS.join(','))
    check('快照带安装状态位', typeof snapshot.capabilityInstall?.states === 'object')
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nENV INSTALLER OK' : `\nENV INSTALLER FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
