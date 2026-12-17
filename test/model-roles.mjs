/**
 * Model roles: one model per job, and an honest independence verdict.
 *
 *   node test/model-roles.mjs
 *
 * Two things this locks down.
 *
 * 1. The feature: a model can be assigned to `default`, `reviewer` or `judge`, and
 *    each call site must actually use its own role. Before this, every model call
 *    went through one route, so "cross-family reviewer" was a setting nobody could
 *    express.
 * 2. A real bug it exposed: the independence flag compared against
 *    `resolveExecutorModel()` — a dependency that was never injected — so
 *    `familyOf('')` made `independent` silently always true. A same-model review was
 *    recorded as an independent one. Now both sides come from real routes.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../lib/db.js'
import { MODEL_ROLE_KEYS, ResearchService } from '../lib/service.js'
import * as seed from '../lib/seed/index.js'

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const dirs = []

function makeService({ defaultSelection = { provider: 'provider-a', model: 'deepseek-v4' }, models = {} } = {}) {
  // Each case gets its own store: settings are persisted state, so sharing one
  // directory would let case 3's assignment leak into case 4's baseline.
  const dir = mkdtempSync(join(tmpdir(), 'rw-roles-'))
  dirs.push(dir)
  const store = openStore(dir, seed)
  const calls = []
  const llm = {
    listProviders: () => Object.keys(models).map(id => ({ id, name: id })),
    listModels: async provider => (models[provider] ?? []).map(item => ({ id: item })),
    // Records which route each call used, so the test can prove the role reached
    // the provider rather than just being stored in settings.
    stream: options => (async function* stream() {
      calls.push({ provider: options.provider, model: options.model, purpose: options.purpose })
      yield { type: 'text-delta', text: '{"score":8,"verdict":"ready","weaknesses":[]}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
  }
  const service = new ResearchService({
    store,
    config: {},
    version: 'test',
    getLlm: () => llm,
    getDefaultSelection: () => defaultSelection,
    getCredentials: () => undefined,
    // Reviewers and judges run as agents now, so the agent runner is what a role reaches.
    // It is stubbed the same way the model stream is: record the route, answer once.
    runAgent: async ({ route, presetId, system, prompt, purpose }) => {
      calls.push({
        provider: route.provider,
        model: route.model,
        purpose: String(purpose ?? ''),
        preset: presetId ?? 'ptc',
        viaAgent: true,
      })
      const reply = String(system ?? '').includes('评审')
        ? '{"score":8,"verdict":"ready","weaknesses":[]}'
        : '{"ok":true,"risks":[],"notes":[]}'
      return { ok: true, text: reply, provider: route.provider, model: route.model, preset: presetId ?? 'ptc' }
    },
  })
  service.updateSettings({ enabledGroups: ['core', 'search', 'writing', 'audit'] })
  service.calls = calls
  return service
}

try {
  // --- 1. roles are a fixed, ordered set --------------------------------
  check('角色集合是 default / reviewer / judge',
    MODEL_ROLE_KEYS.join(',') === 'default,reviewer,judge', MODEL_ROLE_KEYS.join(','))

  // --- 2. unassigned roles fall back to default, and say so -------------
  {
    const service = makeService()
    const reviewer = service.resolveRoute('reviewer')
    check('未分配时 reviewer 回落到 default', reviewer.model === 'deepseek-v4', JSON.stringify(reviewer))
    check('回落被标记为 fallback', reviewer.fallback === true)
    check('角色名被带出来', reviewer.role === 'reviewer', reviewer.role)
  }

  // --- 3. assigning a role sticks and stops the fallback ----------------
  {
    const service = makeService()
    service.setModelRole('reviewer', { provider: 'provider-c', model: 'gpt-5-codex' })
    const reviewer = service.resolveRoute('reviewer')
    check('reviewer 用上了被分配的模型', reviewer.model === 'gpt-5-codex', reviewer.model)
    check('分配后不再是回落', reviewer.fallback === false)
    check('default 没有被牵连', service.resolveRoute('default').model === 'deepseek-v4')
    check('设置里能读回三个角色', Object.keys(service.settingsView().modelRoles).length === 3)
  }

  // --- 4. same model for both roles is visible, not hidden --------------
  {
    const service = makeService()
    const same = service.roleIndependence()
    check('默认情况下评审与执行同模型', same.sameRoute === true, JSON.stringify(same))
    check('同模型被判为不独立', same.independent === false)
    check('原因写明是同一个模型', same.reason === 'same-route', same.reason)
  }

  // --- 5. same family, different model is still not independent ---------
  {
    const service = makeService()
    service.setModelRole('reviewer', { provider: 'provider-a', model: 'deepseek-v4-pro' })
    const verdict = service.roleIndependence()
    check('同族不同模型不算独立', verdict.independent === false, JSON.stringify(verdict))
    check('原因写明同族', verdict.reason === 'same-family', verdict.reason)
    check('报告出两边的家族', verdict.executorFamily === verdict.reviewerFamily,
      `${verdict.executorFamily} vs ${verdict.reviewerFamily}`)
  }

  // --- 6. a different family is independent -----------------------------
  {
    const service = makeService()
    service.setModelRole('reviewer', { provider: 'provider-b', model: 'claude-sonnet' })
    const verdict = service.roleIndependence()
    check('不同家族才算独立', verdict.independent === true, JSON.stringify(verdict))
    check('不同家族时 reason 为 ok', verdict.reason === 'ok', verdict.reason)
  }

  // --- 7. clearing a role returns it to the fallback --------------------
  {
    const service = makeService()
    service.setModelRole('judge', { provider: 'provider-c', model: 'gpt-5-codex' })
    check('judge 被分配', service.resolveRoute('judge').model === 'gpt-5-codex')
    service.setModelRole('judge', null)
    check('清除后 judge 回落到 default', service.resolveRoute('judge').fallback === true)
    check('清除后不再存该角色', service.settingsView().modelRoles.judge.model === 'deepseek-v4')
  }

  // --- 8. bad input is refused, not stored -----------------------------
  {
    const service = makeService()
    const unknown = (() => { try { service.setModelRole('writer', { provider: 'a', model: 'b' }); return null } catch (error) { return String(error.message) } })()
    check('未知角色被拒绝', unknown !== null && /角色/.test(unknown), unknown)
    const incomplete = (() => { try { service.setModelRole('reviewer', { provider: 'a', model: '' }); return null } catch (error) { return String(error.message) } })()
    check('缺 model 被拒绝', incomplete !== null, incomplete)
    check('被拒绝后没有写入', service.settingsView().modelRoles.reviewer.fallback === true)
  }

  // --- 9. the reviewer call really uses the reviewer route --------------
  {
    const service = makeService()
    service.setModelRole('reviewer', { provider: 'provider-b', model: 'claude-sonnet' })
    const snapshot = service.snapshot()
    const workflow = snapshot.workflows.find(item => item.key === 'survey')
    const folder = mkdtempSync(join(tmpdir(), 'rw-roles-proj-'))
    const entry = {}
    for (const input of workflow.entryInputs ?? []) {
      if (input.required === true) entry[input.key] = `占位-${input.key}`
    }
    const created = service.createTask({ name: 'roles', folder, workflowId: workflow.id, entry })
    await service.validateTaskPreflight(service.findTask(created.taskId), { runJudge: false })
    const pre = service.findTask(created.taskId).preflight
    if (pre.ok !== true) service.acknowledgeRisks(created.taskId)
    service.confirmPreflight(created.taskId)
    service.startTask(created.taskId)
    const { writeFileSync } = await import('node:fs')
    const file = join(folder, 'S.md')
    writeFileSync(file, '# 方案\n\n内容说明，数字 42 来自台账 A-01。\n', 'utf8')
    service.completeStage(created.taskId, {
      index: 1,
      summary: '完成第 1 环：产出调研方案，写明目标编号与四条原则的落地做法，以及分节证据清单。',
      artifacts: [{ path: file, note: '方案' }],
    })
    try {
      await service.reviewStage(created.taskId, { index: 1 })
    } catch { /* the stub answer may not parse for this stage; the call is what matters */ }
    const reviewCall = service.calls.find(call => call.purpose === 'research-workbench/review')
    check('评审调用走 reviewer 角色',
      reviewCall?.provider === 'provider-b' && reviewCall?.model === 'claude-sonnet',
      JSON.stringify(reviewCall))
    check('评审通过 Agent 发生，而不是裸补全', reviewCall?.viaAgent === true, JSON.stringify(reviewCall))
    check('评审 Agent 用 ptc 模式', reviewCall?.preset === 'ptc', String(reviewCall?.preset))
    rmSync(folder, { recursive: true, force: true })
  }

  // --- 10. the judge call uses the judge route -------------------------
  {
    const service = makeService()
    service.setModelRole('judge', { provider: 'provider-c', model: 'gpt-5-codex' })
    let usedJudge = null
    try {
      await service.runJudge({ system: 's', user: 'u', purpose: 'research-workbench/validate' })
    } catch { /* parsing may fail; the route is what we assert */ }
    usedJudge = service.calls.find(call => call.purpose === 'research-workbench/validate')
    check('校验子智能体走 judge 角色',
      usedJudge?.provider === 'provider-c' && usedJudge?.model === 'gpt-5-codex',
      JSON.stringify(usedJudge))
    check('校验不再借用 default 路由',
      usedJudge?.model !== 'deepseek-v4', usedJudge?.model)
  }

  // --- 11. the model list groups provider + advertised models ---------
  {
    const service = makeService({
      models: { 'provider-a': ['deepseek-v4', 'deepseek-v4-pro'], 'provider-b': ['claude-sonnet'] },
    })
    const listed = await service.listModels()
    check('列出了所有 provider', listed.providers.length === 2, JSON.stringify(listed.providers))
    check('列出了全部模型', listed.models.length === 3, String(listed.models.length))
    check('每个模型带 family', listed.models.every(item => typeof item.family === 'string' && item.family !== ''),
      JSON.stringify(listed.models.map(item => item.family)))
    check('带上了 profile 默认模型以便无广告时也能选',
      listed.defaultSelection?.model === 'deepseek-v4', JSON.stringify(listed.defaultSelection))
    check('带回了三个角色的解析结果', Object.keys(listed.roles).length === 3)
  }

  // --- 12. a provider that fails to list models does not stall the page --
  {
    const service = makeService({ models: { broken: [] } })
    service.getLlm = () => ({
      listProviders: () => [{ id: 'broken', name: 'broken' }],
      listModels: async () => { throw new Error('provider down') },
    })
    const listed = await service.listModels()
    check('provider 报错时返回空列表而不是抛错', Array.isArray(listed.models), String(listed.models))
    check('仍然返回默认模型供选择', listed.defaultSelection !== null)
  }

  // --- 13. legacy single-route setting still works ---------------------
  {
    const service = makeService()
    service.db.settings.modelRoute = { provider: 'legacy', model: 'old-model' }
    service.save()
    check('旧的单路由设置被当作 default', service.resolveRoute('default').model === 'old-model',
      service.resolveRoute('default').model)
  }
// --- 14. probing a route reports provider errors verbatim --------------
{
  // A provider can advertise a model the account has not activated. Probing before
  // assigning is what turns "hours later, mid-run" into "right now, in the list".
  //
  // The stub answers, so this suite never calls a live provider: a test that needs
  // one specific account's activated models is not a test, it is a machine check
  // that fails on everyone else's laptop.
  const ok = makeService()
  const good = await ok.probeModelRoute({ provider: 'provider-a', model: 'deepseek-v4' })
  check('可用模型探测通过', good.ok === true, JSON.stringify(good))
  check('探测把回答文本带回来', typeof good.reply === 'string', String(good.reply))

  const failing = makeService()
  failing.getLlm = () => ({
    stream: () => (async function* stream() {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: '404 ModelNotOpen: account has not activated glm', code: 'NOT_FOUND' } } }
    })(),
  })
  const bad = await failing.probeModelRoute({ provider: 'provider-a', model: 'glm-4' })
  check('未开通的模型探测失败', bad.ok === false)
  check('探测把 provider 的原始报错带回来', /ModelNotOpen/.test(String(bad.error)), bad.error)
  check('探测结果里带上了路由信息', bad.provider === 'provider-a' && bad.model === 'glm-4')

  const noRoute = await ok.probeModelRoute({ provider: '', model: '' })
    .then(() => null)
    .catch(error => String(error.message))
  check('空路由被直接拒绝', noRoute !== null, String(noRoute))
}

// --- 15. reviewer independence is recorded per review -----------------
{
  // The recorded flag must come from the real pair, not from a model string that was
  // never supplied: that bug made every review look independent.
  const service = makeService({ models: { 'provider-a': ['deepseek-v4'] } })
  service.setModelRole('reviewer', { provider: 'provider-a', model: 'deepseek-v4' })
  const verdict = service.roleIndependence()
  check('同模型时 independent 为 false', verdict.independent === false)
  service.setModelRole('reviewer', { provider: 'provider-a', model: 'doubao-pro' })
  check('换族后 independent 为 true', service.roleIndependence().independent === true)
  check('两族名称都被报告',
    service.roleIndependence().executorFamily === 'deepseek'
    && service.roleIndependence().reviewerFamily === 'doubao',
    JSON.stringify(service.roleIndependence()))
}
} finally {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nMODEL ROLES OK' : `\nMODEL ROLES FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
