/**
 * Review channel test: prompt, verdict parsing, family detection, trace writing,
 * and the exact reason the `agent` channel cannot run here.
 *
 *   node test/review.mjs
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CHANNELS,
  VERDICTS,
  agentChannelAvailability,
  buildReviewPrompt,
  familyOf,
  parseVerdict,
  writeTrace,
} from '../lib/review.js'

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const dir = mkdtempSync(join(tmpdir(), 'rw-review-'))

try {
  // --- families ----------------------------------------------------------
  check('识别 deepseek 族', familyOf('deepseek-v4-1-flash') === 'deepseek')
  check('识别 glm 族', familyOf('glm-5-3-flash-260828') === 'glm')
  check('识别 doubao 族', familyOf('doubao-seed-2-1-pro') === 'doubao')
  check('识别 minimax 族', familyOf('MiniMax-Text-01') === 'minimax')
  check('不认识的路由记为 unknown', familyOf('some-other-model') === 'unknown')
  check('familyOf 对空值不抛错', familyOf(undefined) === 'unknown')

  // --- prompt ------------------------------------------------------------
  const stage = {
    index: 2,
    title: '候选想法生成',
    skillKey: 'rh-idea-creator',
    summary: '产出 9 个候选并按可行性排序',
    artifacts: [{ path: 'C:\\x\\ideas.md', note: '候选表' }],
  }
  const skill = {
    key: 'rh-idea-creator',
    description: '产出候选想法',
    content: '## 目标\nx\n\n## 验收断言\n- 候选数量在 8 到 12 之间\n- 每个候选含可行性分值\n\n## 失败处理\ny',
  }
  const prompt = buildReviewPrompt({
    stage,
    skill,
    contracts: { review: '异族评审，score>=6', acceptance: '每步有产物', exit: '2 轮不过停轮' },
    outputLanguage: 'English',
    artifacts: stage.artifacts,
  })
  check('提示词里带环节与技能', prompt.user.includes('候选想法生成') && prompt.user.includes('rh-idea-creator'))
  check('提示词里带该技能的验收断言', prompt.user.includes('候选数量在 8 到 12 之间'))
  check('提示词里带三段契约', prompt.user.includes('score>=6') && prompt.user.includes('每步有产物') && prompt.user.includes('停轮'))
  check('提示词里带产物路径', prompt.user.includes('ideas.md'))
  check('提示词要求用指定语言写弱点', prompt.system.includes('English'))
  check('提示词规定六态裁决', VERDICTS.every(verdict => prompt.system.includes(verdict)))

  // --- verdict parsing ---------------------------------------------------
  const good = parseVerdict('{"score":7.5,"verdict":"almost","weaknesses":[{"severity":"minor","title":"t","detail":"d"}],"notes":["n"]}')
  check('解析正常裁决', good.score === 7.5 && good.verdict === 'almost' && good.weaknesses.length === 1)
  const fenced = parseVerdict('好的：\n```json\n{"score":3,"verdict":"needs-work","weaknesses":[]}\n```')
  check('容忍代码块包裹', fenced.score === 3 && fenced.verdict === 'needs-work')
  const unknownVerdict = parseVerdict('{"score":6,"verdict":"whatever"}')
  check('未知裁决降级为 needs-work 而不是当成通过', unknownVerdict.verdict === 'needs-work')
  check('超出范围的分数被拒绝', (() => {
    try { parseVerdict('{"score":42,"verdict":"ready"}'); return false } catch { return true }
  })())
  check('没有 JSON 被拒绝', (() => {
    try { parseVerdict('我觉得还行'); return false } catch { return true }
  })())
  const badSeverity = parseVerdict('{"score":8,"verdict":"ready","weaknesses":[{"severity":"meh","title":"t"}]}')
  check('未知严重度归为 important', badSeverity.weaknesses[0].severity === 'important')

  // --- trace -------------------------------------------------------------
  const tracePath = writeTrace(dir, {
    at: '2026-12-05T10:00:00.000Z',
    taskId: 'task_x',
    stageIndex: 1,
    result: good,
  })
  check('写出 trace 文件', tracePath !== null && existsSync(tracePath), String(tracePath))
  if (tracePath !== null) {
    const trace = JSON.parse(readFileSync(tracePath, 'utf8'))
    check('trace 里能看到评审者与结果', trace.result.score === 7.5)
  }
  check('文件夹不可写时不抛错', writeTrace('Z:\\no-such-path', { at: 'x' }) === null)

  // --- agent channel availability ---------------------------------------
  check('没有 agents 服务', agentChannelAvailability({}).reason === 'no-agents-service')
  check('没有 subagents 服务', agentChannelAvailability({ agents: {} }).reason === 'no-subagents-service')
  check('没有 startActivation',
    agentChannelAvailability({ agents: {}, subagents: {} }).reason === 'no-start-activation')
  check('没有 currentInitiator',
    agentChannelAvailability({ agents: {}, subagents: { startActivation() {} } }).reason === 'no-current-initiator')
  check('面板路径拿不到发起方（这是真实原因）',
    agentChannelAvailability({
      agents: { currentInitiator: () => undefined },
      subagents: { startActivation() {} },
    }).reason === 'no-initiator')
  check('currentInitiator 抛错时归为 initiator-unreadable',
    agentChannelAvailability({
      agents: { currentInitiator() { throw new Error('boom') } },
      subagents: { startActivation() {} },
    }).reason === 'initiator-unreadable')
  check('工具调用路径（有 Agent）才返回 ok', (() => {
    const result = agentChannelAvailability({
      agents: { currentInitiator: () => ({ id: 'agent-1' }) },
      subagents: { startActivation() {} },
    })
    return result.ok === true && result.agent.id === 'agent-1'
  })())
  check('两个通道名与设计一致', CHANNELS.join(',') === 'single,agent')
} finally {
  rmSync(dir, { recursive: true, force: true })
}

// --- the reviewer must be told what the plugin already knows -------------
//
// A real run filed two blocking defects that were about bookkeeping the reviewer
// could not see ("cannot verify the signer", "round counts are only the executor's
// claim"). Handing over the ledger is what turns those into checkable facts.
{
  const prompt = buildReviewPrompt({
    stage: { index: 5, title: '修订与复评收敛', skillKey: 'rh-doc-revise', summary: '摘要内容' },
    skill: { key: 'rh-doc-revise', description: '技能说明', content: '## 验收断言\n- 断言一\n\n## 产物\nx' },
    contracts: { review: '评审契约', acceptance: '约束契约', exit: '结束契约' },
    outputLanguage: '中文',
    artifacts: [{ path: 'C:\\p\\out.md', note: '交付稿' }],
    ledger: {
      reviewRounds: 1, maxRounds: 2, attempts: 2, maxAttempts: 3,
      auditOk: true, signer: 'review',
      verdictPath: 'C:\\p\\.research\\verdicts\\05-rh-doc-revise.json',
      gateLogPath: 'C:\\p\\.research\\gate.log.jsonl',
    },
  })
  check('提示词包含门禁事实一节', prompt.user.includes('门禁事实'))
  check('提示词写明评审轮次与上限',
    prompt.user.includes('评审轮次：1 / 上限 2'), prompt.user.slice(0, 200))
  check('提示词写明重做次数与上限', prompt.user.includes('重做次数：2 / 上限 3'))
  check('提示词写明审计已通过', prompt.user.includes('确定性审计：已通过'))
  check('提示词写明签收主体', prompt.user.includes('异族评审'))
  check('提示词给出判定记录与门禁日志位置',
    prompt.user.includes('05-rh-doc-revise.json') && prompt.user.includes('gate.log.jsonl'))
  check('系统提示要求不得把已给出的事实判为无法核验',
    prompt.system.includes('不要再判为「无法核验」'))
  // No ledger must still work: older tasks or an ad-hoc review.
  const bare = buildReviewPrompt({
    stage: { index: 1, title: 'x', skillKey: 'k', summary: 's' },
    skill: null, contracts: {}, outputLanguage: '中文', artifacts: [],
  })
  check('没有门禁事实时提示词仍然可用', bare.user.includes('请按上面的 JSON 格式给出裁决'))
  check('没有门禁事实时给出默认路径', bare.user.includes('verdicts'))
}

console.log(failures === 0 ? '\nREVIEW OK' : `\nREVIEW FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
