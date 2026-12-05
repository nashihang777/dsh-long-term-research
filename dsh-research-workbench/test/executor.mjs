/**
 * Executor plumbing test: the parts that must be right without spending tokens.
 *
 *   node test/executor.mjs
 *
 * The live route was verified by hand against the running host (one stage really
 * ran: 23 tool calls, an artifact on disk, `accept stage 1 by=audit` in the gate
 * log). Those facts cannot be asserted in a unit test without paying for a model
 * call every run, so what is locked down here is the wiring that made it work:
 *
 *   - the route comes from the profile's default selection;
 *   - a missing agentLoop / agentPresets / route is reported, not thrown;
 *   - the prompt carries the task id, the stage index and the reporting contract,
 *     because a stage that never learns to call complete_stage cannot progress.
 */
import {
  executorAvailability,
  readBrief,
  resolveExecutorRoute,
  stagePrompt,
  runStageExecutor,
} from '../lib/executor.js'

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

/** A context stub with only the services a case needs. */
function makeCtx(services) {
  return { get: name => services[name] }
}

// --- route resolution ------------------------------------------------------
const withRoute = makeCtx({
  agentDefaultModel: { currentSelection: () => ({ provider: 'volcengine', model: 'deepseek-v4-1-flash' }) },
})
check('默认模型路由能被读出',
  resolveExecutorRoute(withRoute)?.provider === 'volcengine'
  && resolveExecutorRoute(withRoute)?.model === 'deepseek-v4-1-flash')

check('没有默认模型服务时返回 null', resolveExecutorRoute(makeCtx({})) === null)
check('路由缺 model 时返回 null',
  resolveExecutorRoute(makeCtx({
    agentDefaultModel: { currentSelection: () => ({ provider: 'x', model: '' }) },
  })) === null)
check('currentSelection 抛错时不崩',
  resolveExecutorRoute(makeCtx({
    agentDefaultModel: { currentSelection: () => { throw new Error('boom') } },
  })) === null)

// --- availability ---------------------------------------------------------
// `executorAvailability` takes a context, not a bag of services, so every case
// goes through makeCtx.
const readyServices = {
  agentLoop: { create: async () => ({}) },
  agentPresets: { mount: async () => ({}) },
  agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
}
const ready = executorAvailability(makeCtx(readyServices))
check('依赖齐全时 ready=true', ready.ready === true, JSON.stringify(ready.problems))
check('ready 时报告 preset 名', typeof ready.preset === 'string' && ready.preset !== '')

const noLoop = executorAvailability(makeCtx({
  agentPresets: { mount: async () => ({}) },
  agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
}))
check('缺 agentLoop 时列出问题而不是抛错', noLoop.ready === false && noLoop.problems.includes('no-agent-loop'))

const noRoute = executorAvailability(makeCtx({
  agentLoop: { create: async () => ({}) },
  agentPresets: { mount: async () => ({}) },
}))
check('缺模型路由时列出问题', noRoute.ready === false && noRoute.problems.includes('no-model-route'))

// --- run refuses to start without its prerequisites ------------------------
const refused = await runStageExecutor({
  ctx: makeCtx({}),
  task: { id: 't1', name: 'n', folder: '.', stages: [] },
  stage: { index: 1, title: 's', skillKey: 'k' },
  skill: null,
  policy: { maxAttempts: 3 },
  prompt: 'p',
})
check('没有执行能力时返回 ok=false 而不是抛错', refused.ok === false)
check('拒绝原因点明缺什么', typeof refused.reason === 'string' && refused.reason.includes('no-agent-loop'), refused.reason)

// --- the prompt carries the reporting contract ----------------------------
const prompt = stagePrompt({
  task: { id: 'task_abc', name: '示例调研', folder: 'C:\\proj', stages: [{}, {}, {}] },
  stage: { index: 2, title: '材料采集', skillKey: 'rh-survey-collect', attempts: 1 },
  skill: { name: '采集技能', content: '技能正文内容' },
  policy: { maxAttempts: 3 },
  brief: '# 简报\n调研问题：X',
})
check('提示词里有任务 id', prompt.includes('task_abc'))
check('提示词里有环节序号', prompt.includes('第 2/3'))
check('提示词里有完整产物路径要求', prompt.includes('C:\\proj'))
check('提示词里带上了技能正文', prompt.includes('技能正文内容'))
check('提示词里带上了简报', prompt.includes('调研问题：X'))
check('提示词要求调用 complete_stage', prompt.includes('complete_stage'))
check('提示词写明只有工具调用成功才算推进', /只有这次工具调用成功/.test(prompt))
check('提示词给出重做次数预算', prompt.includes('1/3'))
check('提示词给出升级出口', prompt.includes('escalate_stage'))
check('技能为 null 时提示词仍完整',
  stagePrompt({
    task: { id: 't', name: 'n', folder: 'C:\\p', stages: [{}] },
    stage: { index: 1, title: 's', skillKey: 'k', attempts: 0 },
    skill: null,
    policy: { maxAttempts: 3 },
    brief: null,
  }).includes('complete_stage'))

// --- readBrief is defensive ----------------------------------------------
check('readBrief 对空路径返回 null', readBrief('') === null)
check('readBrief 对不存在的目录返回 null', readBrief('C:\\definitely-not-here-xyz') === null)
check('readBrief 对非字符串返回 null', readBrief(null) === null)

console.log(failures === 0 ? '\nEXECUTOR OK' : `\nEXECUTOR FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
