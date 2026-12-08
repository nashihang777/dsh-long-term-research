/**
 * Retrieval protocol: many query strategies, measured saturation, honest dedupe.
 *
 *   node test/search-protocol.mjs
 *
 * The failure this guards against, in the user's words: two runs of the same topic
 * produced different corpora because each run invented its own search strings, which
 * makes the reader suspect material was missed — and a survey that missed material is
 * worthless.
 *
 * So the test checks three claims that must be measurements rather than sentences:
 *   1. the plan covers several distinct strategies across several channels;
 *   2. the log proves the trailing queries stopped finding anything new;
 *   3. the same fact arriving in four formats was merged once, with a stated reason.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import {
  DEFAULTS,
  MERGE_RULES,
  STRATEGIES,
  computeSaturation,
  findReusableProtocol,
  planProgress,
  verifyRetrievalProtocol,
} from '../lib/search-protocol.js'
import { auditStage } from '../lib/audit.js'

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const dir = mkdtempSync(join(tmpdir(), 'rw-protocol-'))
const sha256 = file => createHash('sha256').update(readFileSync(file, 'utf8')).digest('hex')
const readFileSync = (await import('node:fs')).readFileSync

const CHANNELS = ['openalex', 'arxiv', 'crossref', 'cnki', 'web']

/** A plan that satisfies every coverage rule. */
function goodPlan(overrides = {}) {
  return {
    version: 2,
    // A run begins either fresh or as a supplement to an earlier corpus, and the user
    // picks which before the first query.
    mode: 'fresh',
    userChoice: true,
    topic: '人工智能 + 稀土',
    timeWindow: { from: '2021-01-01', to: '2026-12-08' },
    channels: CHANNELS,
    limits: {},
    queries: [
      { id: 'Q01', strategy: 'concept-intersection', channel: 'openalex', expr: 'rare earth AND machine learning' },
      { id: 'Q02', strategy: 'synonym-expansion', channel: 'openalex', expr: '(NdFeB OR neodymium OR 钕铁硼) AND (ML OR 机器学习)' },
      { id: 'Q03', strategy: 'enumeration', channel: 'crossref', expr: 'rare earth AND (magnet OR separation OR phosphor) AND (ML)' },
      { id: 'Q04', strategy: 'citation-chaining', channel: 'openalex', expr: 'cited_by:L001|L002' },
      { id: 'Q05', strategy: 'author-institution', channel: 'openalex', expr: 'authorships.institutions.id:I01' },
      { id: 'Q06', strategy: 'language-split', channel: 'cnki', expr: '稀土 AND 机器学习' },
      { id: 'Q07', strategy: 'review-trawl', channel: 'openalex', expr: 'type:review AND rare earth' },
    ],
    ...overrides,
  }
}

/** A log that plateaus in its last three queries. */
function goodLog() {
  // reviewed / offTopic are what make "saturated" mean "exhausted AND on topic"; the
  // rates here stay around 5% so the corpus passes the purity gate.
  return [
    { queryId: 'Q01', batch: 1, strategy: 'concept-intersection', channel: 'openalex', hits: 1397, uniqueNew: 1397, reviewed: 200, offTopic: 12, at: '2026-12-08T13:41:00+08:00' },
    { queryId: 'Q02', batch: 2, strategy: 'synonym-expansion', channel: 'openalex', hits: 310, uniqueNew: 190, reviewed: 120, offTopic: 6, at: '2026-12-08T13:42:00+08:00' },
    { queryId: 'Q03', batch: 3, strategy: 'enumeration', channel: 'crossref', hits: 120, uniqueNew: 64, reviewed: 80, offTopic: 4, at: '2026-12-08T13:43:00+08:00' },
    { queryId: 'Q04', batch: 4, strategy: 'citation-chaining', channel: 'openalex', hits: 90, uniqueNew: 24, reviewed: 60, offTopic: 2, at: '2026-12-08T13:44:00+08:00' },
    { queryId: 'Q05', batch: 5, strategy: 'author-institution', channel: 'openalex', hits: 60, uniqueNew: 11, reviewed: 40, offTopic: 2, at: '2026-12-08T13:45:00+08:00' },
    { queryId: 'Q06', batch: 6, strategy: 'language-split', channel: 'cnki', hits: 40, uniqueNew: 8, reviewed: 30, offTopic: 1, at: '2026-12-08T13:46:00+08:00' },
    { queryId: 'Q07', batch: 7, strategy: 'review-trawl', channel: 'openalex', hits: 30, uniqueNew: 3, reviewed: 20, offTopic: 1, at: '2026-12-08T13:47:00+08:00' },
  ]
}

/** rawCount/uniqueCount consistent with the merge groups. */
function goodDedupe({ rawCount = 1701, uniqueCount = 1697, merges = null } = {}) {
  const groups = merges ?? [
    { members: ['raw-1', 'raw-2'], keep: 'raw-1', rule: 'preprint-published', rationale: '同题同作者的 arXiv 预印本与 ICML 正式版' },
    { members: ['raw-3', 'raw-4', 'raw-5'], keep: 'raw-3', rule: 'same-report-different-format', rationale: '同一份统计年鉴的 PDF、网页与新闻稿三种形态' },
    { members: ['raw-6', 'raw-7'], keep: 'raw-6', rule: 'normalized-title-year', rationale: '题名去副标题后一致且同为 2024 年' },
  ]
  return { rawCount, uniqueCount, merges: groups }
}

function writeCase(tag, { plan = goodPlan(), log = goodLog(), dedupe = goodDedupe(), items = null }) {
  const root = join(dir, tag)
  const { mkdirSync } = awaitFs
  mkdirSync(root, { recursive: true })
  const protocolPath = join(root, 'RETRIEVAL_PROTOCOL.json')
  writeFileSync(protocolPath, JSON.stringify(plan, null, 2), 'utf8')
  const logPath = join(root, 'SEARCH_LOG.jsonl')
  writeFileSync(logPath, log.map(row => JSON.stringify(row)).join('\n'), 'utf8')
  let dedupePath = null
  if (dedupe !== null) {
    dedupePath = join(root, 'DEDUPE.json')
    writeFileSync(dedupePath, JSON.stringify(dedupe, null, 2), 'utf8')
  }
  let evidencePath = null
  if (items !== null) {
    evidencePath = join(root, 'EVIDENCE.json')
    writeFileSync(evidencePath, JSON.stringify({ items }, null, 2), 'utf8')
  }
  return { root, protocolPath, logPath, dedupePath, evidencePath }
}

const awaitFs = await import('node:fs')

try {
  // --- 1. the vocabulary is complete and the rules are stated -----------
  check('七类检索策略都被命名', STRATEGIES.length === 7, STRATEGIES.join(','))
  check('合并规则包含预印本与多形态报告',
    MERGE_RULES.includes('preprint-published') && MERGE_RULES.includes('same-report-different-format'))
  check('默认门槛要求至少 6 条查询、4 类策略、2 个通道',
    DEFAULTS.minQueries === 6 && DEFAULTS.minStrategies === 4 && DEFAULTS.minChannels === 2)

  // --- 2. saturation is a computation, not a claim ---------------------
  {
    const s = computeSaturation({ queries: goodLog() })
    check('饱和被算出来', s.saturated === true, JSON.stringify(s.tailRatios))
    check('尾部占比逐条记录', s.tailRatios.length === 3, s.tailRatios.join(','))
    check('累计总量正确', s.finalTotal === 1697, String(s.finalTotal))
  }
  {
    // A run that stopped while queries were still finding a lot: not saturated.
    const noisy = goodLog().map((row, index) => index >= 4 ? { ...row, uniqueNew: 120 } : row)
    const s = computeSaturation({ queries: noisy })
    check('尾部仍在大量新增时不算饱和', s.saturated === false, JSON.stringify(s.tailRatios))
  }
  {
    // Too few queries to show a plateau at all.
    const few = computeSaturation({ queries: goodLog().slice(0, 2) })
    check('查询太少无法证明饱和', few.saturated === false)
  }

  // --- 3. a compliant protocol passes -------------------------------
  {
    const built = writeCase('good', {})
    const report = verifyRetrievalProtocol({
      protocolPath: built.protocolPath,
      logPath: built.logPath,
      dedupePath: built.dedupePath,
    })
    check('合规方案整体通过', report.ok === true, JSON.stringify(report.problems))
    check('记录了策略与通道',
      report.strategies.length >= 4 && report.channels.length === 5,
      `${report.strategies.length} / ${report.channels.length}`)
    check('饱和信息随报告返回', report.saturation.saturated === true)
  }

  // --- 4. too few strategies fails -----------------------------------
  {
    const single = goodPlan({
      queries: [
        { id: 'Q01', strategy: 'concept-intersection', channel: 'openalex', expr: 'a AND b' },
        { id: 'Q02', strategy: 'concept-intersection', channel: 'openalex', expr: 'a AND c' },
        { id: 'Q03', strategy: 'concept-intersection', channel: 'openalex', expr: 'a AND d' },
        { id: 'Q04', strategy: 'concept-intersection', channel: 'openalex', expr: 'a AND e' },
        { id: 'Q05', strategy: 'concept-intersection', channel: 'openalex', expr: 'a AND f' },
        { id: 'Q06', strategy: 'concept-intersection', channel: 'openalex', expr: 'a AND g' },
      ],
    })
    const built = writeCase('one-strategy', {
      plan: single,
      log: goodLog().map((row, index) => ({
        ...row,
        queryId: `Q0${index + 1}`,
        strategy: 'concept-intersection',
      })).slice(0, 6),
    })
    const report = verifyRetrievalProtocol({ protocolPath: built.protocolPath, logPath: built.logPath })
    check('只用一类策略时失败', report.ok === false)
    check('失败原因点名策略数量',
      report.problems.some(text => /distinct strateg/.test(text)),
      JSON.stringify(report.problems))
  }

  // --- 5. too few queries or channels fails --------------------------
  {
    const thin = goodPlan({ queries: goodPlan().queries.slice(0, 3) })
    const built = writeCase('few-queries', { plan: thin, log: goodLog().slice(0, 3) })
    check('检索式少于 6 条时失败',
      verifyRetrievalProtocol({ protocolPath: built.protocolPath, logPath: built.logPath })
        .problems.some(text => /in the plan; at least/.test(text)))
  }
  {
    const oneChannel = goodPlan({ channels: ['openalex'] })
    const built = writeCase('one-channel', { plan: oneChannel })
    check('通道少于 2 个时失败',
      verifyRetrievalProtocol({ protocolPath: built.protocolPath, logPath: built.logPath })
        .problems.some(text => /channel/.test(text)))
  }

  // --- 6. a missing time window fails -------------------------------
  {
    const noWindow = goodPlan({ timeWindow: null })
    const built = writeCase('no-window', { plan: noWindow })
    check('没有时间窗时失败',
      verifyRetrievalProtocol({ protocolPath: built.protocolPath, logPath: built.logPath })
        .problems.some(text => /time window/.test(text)))
  }

  // --- 7. skipping a planned query fails ----------------------------
  {
    const built = writeCase('skipped', { log: goodLog().filter(row => row.queryId !== 'Q04') })
    const report = verifyRetrievalProtocol({ protocolPath: built.protocolPath, logPath: built.logPath })
    check('计划内查询没跑时失败', report.ok === false)
    check('失败原因点名哪条没跑',
      report.problems.some(text => /never ran: Q04/.test(text)),
      JSON.stringify(report.problems))
  }

  // --- 8. an unplanned query must be marked exploratory -------------
  {
    const log = [...goodLog(), { queryId: 'QX', batch: 8, strategy: 'synonym-expansion', channel: 'openalex', hits: 5, uniqueNew: 1, reviewed: 5, offTopic: 0, at: '2026-12-08T13:50:00+08:00' }]
    const built = writeCase('unmarked', { log })
    check('未经申报的临时检索失败',
      verifyRetrievalProtocol({ protocolPath: built.protocolPath, logPath: built.logPath })
        .problems.some(text => /not in the frozen plan/.test(text)))
  }
  {
    const log = [...goodLog(), { queryId: 'QX', batch: 8, strategy: 'synonym-expansion', channel: 'openalex', hits: 5, uniqueNew: 1, reviewed: 5, offTopic: 0, at: '2026-12-08T13:50:00+08:00', exploratory: true }]
    const built = writeCase('marked', { log })
    const report = verifyRetrievalProtocol({ protocolPath: built.protocolPath, logPath: built.logPath })
    check('标注 exploratory 的临时检索被接受', report.ok === true, JSON.stringify(report.problems))
  }

  // --- 9. not saturated fails ---------------------------------------
  {
    const log = goodLog().map((row, index) => index >= 4 ? { ...row, uniqueNew: 150 } : row)
    const built = writeCase('unsaturated', { log })
    const report = verifyRetrievalProtocol({ protocolPath: built.protocolPath, logPath: built.logPath })
    check('未饱和时失败', report.ok === false)
    check('失败原因给出尾部占比',
      report.problems.some(text => /not saturated/.test(text)),
      JSON.stringify(report.problems))
  }

  // --- 10. dedupe arithmetic must balance ---------------------------
  {
    const built = writeCase('bad-math', { dedupe: goodDedupe({ rawCount: 1700, uniqueCount: 1690 }) })
    const report = verifyRetrievalProtocol({
      protocolPath: built.protocolPath,
      logPath: built.logPath,
      dedupePath: built.dedupePath,
    })
    check('去重差额与分组不符时失败',
      report.problems.some(text => /merge groups account for/.test(text)),
      JSON.stringify(report.problems))
  }
  {
    const built = writeCase('unexplained-removal', { dedupe: { rawCount: 1700, uniqueCount: 1697, merges: [] } })
    check('删了条目却无分组说明时失败',
      verifyRetrievalProtocol({ protocolPath: built.protocolPath, logPath: built.logPath, dedupePath: built.dedupePath })
        .problems.some(text => /no merge group explains/.test(text)))
  }
  {
    const merges = [
      { members: ['a', 'b'], keep: 'a', rule: 'exact-doi', rationale: '同一 DOI' },
      { members: ['a', 'c'], keep: 'a', rule: 'exact-arxiv', rationale: '同一 arXiv id' },
    ]
    const built = writeCase('cross-group', { dedupe: { rawCount: 10, uniqueCount: 8, merges } })
    check('同一成员出现在两个合并组时失败',
      verifyRetrievalProtocol({ protocolPath: built.protocolPath, logPath: built.logPath, dedupePath: built.dedupePath })
        .problems.some(text => /merged by more than one group/.test(text)))
  }

  // --- 11. a merge without a reason is not a merge ------------------
  {
    const merges = [{ members: ['a', 'b'], keep: 'a', rule: 'exact-doi' }]
    const built = writeCase('no-rationale', { dedupe: { rawCount: 10, uniqueCount: 9, merges } })
    check('合并组没有理由时失败',
      verifyRetrievalProtocol({ protocolPath: built.protocolPath, logPath: built.logPath, dedupePath: built.dedupePath })
        .problems.some(text => /no rationale/.test(text)))
  }
  {
    const merges = [{ members: ['a', 'b'], keep: 'a', rule: 'vibes', rationale: '看起来一样' }]
    const built = writeCase('bad-rule', { dedupe: { rawCount: 10, uniqueCount: 9, merges } })
    check('未知合并规则时失败',
      verifyRetrievalProtocol({ protocolPath: built.protocolPath, logPath: built.logPath, dedupePath: built.dedupePath })
        .problems.some(text => /unknown rule/.test(text)))
  }

  // --- 12. the evidence table must agree with the dedupe record -----
  {
    const items = Array.from({ length: 5 }, (_, index) => ({ doi: `10.1000/x${index}` }))
    const built = writeCase('short-table', {
      dedupe: { rawCount: 20, uniqueCount: 9, merges: [] },
      items,
    })
    const report = verifyRetrievalProtocol({
      protocolPath: built.protocolPath,
      logPath: built.logPath,
      dedupePath: built.dedupePath,
      evidencePath: built.evidencePath,
    })
    check('证据表条数与去重记录不符时失败',
      report.problems.some(text => /evidence table has 5 item/.test(text)),
      JSON.stringify(report.problems))
  }
  {
    const items = [{ doi: '10.1000/a' }, { doi: '10.1000/A' }]
    const built = writeCase('dup-doi', {
      dedupe: { rawCount: 10, uniqueCount: 2, merges: [] },
      items,
    })
    const report = verifyRetrievalProtocol({
      protocolPath: built.protocolPath,
      logPath: built.logPath,
      dedupePath: built.dedupePath,
      evidencePath: built.evidencePath,
    })
    check('证据表里同一 DOI 出现两次时失败',
      report.problems.some(text => /repeats 1 identifier/.test(text)),
      JSON.stringify(report.problems))
  }

  // --- 13. reusing a frozen plan is what makes runs comparable ------
  {
    // A real project keeps the plan under .research/; that is where a second run looks.
    const projectRoot = join(dir, 'reuse-project')
    awaitFs.mkdirSync(join(projectRoot, '.research'), { recursive: true })
    const planText = JSON.stringify(goodPlan(), null, 2)
    const projectProtocol = join(projectRoot, '.research', 'RETRIEVAL_PROTOCOL.json')
    writeFileSync(projectProtocol, planText, 'utf8')
    const reused = findReusableProtocol(projectRoot)
    check('能在项目里找到已冻结的方案', reused !== null && reused.sha256 === sha256(projectProtocol))
    check('沿用的方案内容与落盘的完全一致',
      reused !== null && reused.protocol.queries.length === 7,
      reused === null ? 'null' : String(reused.protocol.queries.length))
    check('返回的哈希可用于比对', typeof reused?.sha256 === 'string' && reused.sha256.length === 64)

    const absent = findReusableProtocol(join(dir, 'does-not-exist'))
    check('没有方案时返回 null', absent === null)

    // A plan that quietly changes its strings must say why.
    const plan = goodPlan({ supersedes: 'abc123', supersedesReason: '' })
    const changed = writeCase('supersede-no-reason', { plan })
    check('替换旧方案却不说理由时失败',
      verifyRetrievalProtocol({ protocolPath: changed.protocolPath, logPath: changed.logPath })
        .problems.some(text => /must say why it starts over/.test(text)))

    const withReason = writePlanWithReason()
    check('写明理由的替换被接受',
      verifyRetrievalProtocol({ protocolPath: withReason.protocolPath, logPath: withReason.logPath }).ok === true)
  }

  // --- 13b. the run mode is the user's decision, recorded not assumed ---
  {
    const noMode = goodPlan({ mode: undefined, userChoice: undefined })
    const built = writeCase('no-mode', { plan: noMode })
    const report = verifyRetrievalProtocol({ protocolPath: built.protocolPath, logPath: built.logPath })
    check('没记录运行模式时失败', report.ok === false)
    check('失败原因点明模式由用户决定',
      report.problems.some(text => /not one of fresh, reuse/.test(text)),
      JSON.stringify(report.problems))

    const notChosen = goodPlan({ userChoice: undefined })
    const noChoice = writeCase('no-choice', { plan: notChosen })
    check('没记录用户做过选择时失败',
      verifyRetrievalProtocol({ protocolPath: noChoice.protocolPath, logPath: noChoice.logPath })
        .problems.some(text => /does not record that the user chose/.test(text)))
  }

  // --- 13c. a reuse run must grow the corpus it continues --------------
  {
    const plan = goodPlan({
      mode: 'reuse',
      reusedFrom: join(dir, 'earlier-project', '.research', 'RETRIEVAL_PROTOCOL.json'),
      base: { uniqueCount: 1500, protocolSha256: 'a'.repeat(64) },
    })
    // 1697 unique after dedupe is a net gain over 1500, so this passes.
    const grown = writeCase('reuse-grown', { plan })
    const grownReport = verifyRetrievalProtocol({
      protocolPath: grown.protocolPath,
      logPath: grown.logPath,
      dedupePath: grown.dedupePath,
    })
    check('沿用后语料变大时通过', grownReport.ok === true, JSON.stringify(grownReport.problems))
    check('报告了净增条数',
      grownReport.notes.some(text => /net gain: 197/.test(text)),
      JSON.stringify(grownReport.notes))

    // A "reuse" whose corpus shrank lost the earlier data — refuse it.
    const shrunk = writeCase('reuse-shrunk', {
      plan: goodPlan({
        mode: 'reuse',
        reusedFrom: '/earlier/.research/RETRIEVAL_PROTOCOL.json',
        base: { uniqueCount: 5000, protocolSha256: 'b'.repeat(64) },
      }),
    })
    const shrunkReport = verifyRetrievalProtocol({
      protocolPath: shrunk.protocolPath,
      logPath: shrunk.logPath,
      dedupePath: shrunk.dedupePath,
    })
    check('沿用后语料反而变小时失败',
      shrunkReport.problems.some(text => /reuse run shrank the corpus/.test(text)),
      JSON.stringify(shrunkReport.problems))

    const noBase = writeCase('reuse-no-base', {
      plan: goodPlan({ mode: 'reuse', reusedFrom: '/earlier/.research/RETRIEVAL_PROTOCOL.json' }),
    })
    check('沿用却没记基础语料时失败',
      verifyRetrievalProtocol({ protocolPath: noBase.protocolPath, logPath: noBase.logPath })
        .problems.some(text => /must record the earlier corpus/.test(text)))
  }

  // --- 13d. off-topic control: one drifting query must be rewritten ----
  {
    // A query that was two-thirds off-topic and named no replacement is a broken
    // query left in the corpus.
    const log = goodLog().map(row => row.queryId === 'Q03' ? { ...row, reviewed: 60, offTopic: 40 } : row)
    const built = writeCase('drift-unrewritten', { log })
    const report = verifyRetrievalProtocol({ protocolPath: built.protocolPath, logPath: built.logPath })
    check('单条跑题率过高却没改写时失败', report.ok === false)
    check('失败原因要求改写检索式',
      report.problems.some(text => /must name the revised query/.test(text)),
      JSON.stringify(report.problems))
  }
  {
    // Rewritten, and the replacement exists: accepted, and the original is excluded
    // from the purity rate.
    const log = goodLog().map(row => row.queryId === 'Q03'
      ? { ...row, reviewed: 60, offTopic: 40, revisedBy: 'Q03b' }
      : row)
    log.push({ queryId: 'Q03b', batch: 8, strategy: 'enumeration', channel: 'crossref', hits: 70, uniqueNew: 22, reviewed: 50, offTopic: 3, at: '2026-12-08T13:48:00+08:00' })
    const built = writeCase('drift-rewritten', { log, plan: goodPlan({ queries: [...goodPlan().queries, { id: 'Q03b', strategy: 'enumeration', channel: 'crossref', expr: 'narrowed' }] }) })
    const report = verifyRetrievalProtocol({ protocolPath: built.protocolPath, logPath: built.logPath })
    check('改写后通过的检索被接受', report.ok === true, JSON.stringify(report.problems))
    check('被改写的查询不参与纯度计算',
      report.saturation.revisedQueries === 1 && report.saturation.purityReached === true,
      JSON.stringify({ revised: report.saturation.revisedQueries, rate: report.saturation.overallOffTopicRate }))
  }
  {
    const log = goodLog().map(row => row.queryId === 'Q03'
      ? { ...row, reviewed: 60, offTopic: 40, revisedBy: 'Q-nope' }
      : row)
    const built = writeCase('drift-ghost', { log })
    check('改写指向不存在的检索式时失败',
      verifyRetrievalProtocol({ protocolPath: built.protocolPath, logPath: built.logPath })
        .problems.some(text => /but that query never ran/.test(text)))
  }
  {
    const log = goodLog().map(row => {
      if (row.queryId === 'Q03') return { ...row, reviewed: 60, offTopic: 40, revisedBy: 'Q04' }
      if (row.queryId === 'Q04') return { ...row, reviewed: 60, offTopic: 40, revisedBy: 'Q05' }
      return row
    })
    const built = writeCase('drift-chain', { log })
    check('改写链套娃时失败',
      verifyRetrievalProtocol({ protocolPath: built.protocolPath, logPath: built.logPath })
        .problems.some(text => /itself replaced/.test(text)))
  }

  // --- 13e. the second stopping condition: purity ---------------------
  {
    // Novelty plateaus perfectly, but the corpus is a quarter off-topic: "nothing new
    // on topic" is not "nothing new because we drifted away".
    const log = goodLog().map((row, index) => index < 4
      ? { ...row, reviewed: 100, offTopic: 30 }
      : row)
    const s = computeSaturation({ queries: log })
    check('新颖性达标但跑题率超标时不算饱和',
      s.noveltyReached === true && s.purityReached === false && s.saturated === false,
      JSON.stringify({ novelty: s.noveltyReached, purity: s.purityReached, rate: s.overallOffTopicRate }))

    const built = writeCase('impure', { log })
    const report = verifyRetrievalProtocol({ protocolPath: built.protocolPath, logPath: built.logPath })
    check('纯度过低时整体不通过', report.ok === false)
    check('失败原因给出跑题率与上限',
      report.problems.some(text => /not saturated on purity/.test(text)),
      JSON.stringify(report.problems))
  }

  // --- 13f. a log without the off-topic judgement is unusable ---------
  {
    const log = goodLog().map(({ reviewed, offTopic, ...rest }) => rest)
    const built = writeCase('no-judgement', { log })
    const report = verifyRetrievalProtocol({ protocolPath: built.protocolPath, logPath: built.logPath })
    check('日志没有跑题判定时失败', report.ok === false)
    check('失败原因说明跑题率算不出来',
      report.problems.some(text => /records no reviewed count/.test(text)),
      JSON.stringify(report.problems))
  }
  {
    const log = goodLog().map(row => row.queryId === 'Q02' ? { ...row, reviewed: 0, offTopic: 0 } : row)
    const built = writeCase('zero-reviewed', { log })
    check('reviewed 为 0 时失败',
      verifyRetrievalProtocol({ protocolPath: built.protocolPath, logPath: built.logPath })
        .problems.some(text => /reviewed no items/.test(text)))
  }
  {
    const log = goodLog().map(row => row.queryId === 'Q02' ? { ...row, reviewed: 10, offTopic: 20 } : row)
    const built = writeCase('offtopic-over-reviewed', { log })
    check('跑题数超过判定数时失败',
      verifyRetrievalProtocol({ protocolPath: built.protocolPath, logPath: built.logPath })
        .problems.some(text => /off-topic of/.test(text)))
  }

  // --- 14. progress is reportable -----------------------------------
  {
    const built = writeCase('progress', { log: goodLog().slice(0, 4) })
    const progress = planProgress({ protocolPath: built.protocolPath, logPath: built.logPath })
    check('能报告已跑/计划内数量', progress.planned === 7 && progress.executed === 4,
      JSON.stringify(progress))
  }

  // --- 15. the audit surfaces it as a check -------------------------
  {
    const t = (key, params) => {
      if (key === 'h.audit.retrievalProtocolOk') return `ok ${params.queries}/${params.items}`
      if (key === 'h.audit.retrievalProtocolFail') return `fail ${params.list}`
      return key
    }
    const skill = { content: '## 验收断言\n- a\n- b\n- c\n' }
    const built = writeCase('audit', {})

    const stage = {
      index: 2,
      title: '情况与材料采集',
      skillKey: 'rh-survey-collect',
      artifacts: [
        { path: built.protocolPath },
        { path: built.logPath },
        { path: built.dedupePath },
      ],
      summary: '跑完七条检索式，去重后 1697 条，已证明饱和。',
    }
    const audit = auditStage({ stage, skill, t, previous: null })
    const item = (audit.checks ?? []).find(entry => entry.id === 'retrieval-protocol')
    check('审计里出现 retrieval-protocol 检查项', item !== undefined)
    check('合规检索在审计里是 pass', item?.status === 'pass', JSON.stringify(item))

    const badLog = writeCase('audit-bad', { log: goodLog().slice(0, 2) })
    const badStage = {
      ...stage,
      artifacts: [{ path: badLog.protocolPath }, { path: badLog.logPath }],
    }
    const badAudit = auditStage({ stage: badStage, skill, t, previous: null })
    const badItem = (badAudit.checks ?? []).find(entry => entry.id === 'retrieval-protocol')
    check('不合规检索在审计里是 fail', badItem?.status === 'fail', JSON.stringify(badItem))
    check('fail 会让整个审计不通过', badAudit.ok === false)

    const plain = {
      index: 3,
      title: '调研报告成文',
      skillKey: 'rh-survey-write',
      artifacts: [{ path: built.dedupePath }],
      summary: '报告正文完成，结论六条。',
    }
    const plainAudit = auditStage({ stage: plain, skill, t, previous: null })
    check('没有检索方案的环节不做这项检查',
      (plainAudit.checks ?? []).every(entry => entry.id !== 'retrieval-protocol'))
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

function writePlanWithReason() {
  const plan = goodPlan({ mode: 'fresh', supersedes: 'abc123', supersedesReason: '首轮漏了中文库，补上 language-split 一路' })
  return writeCase('supersede-with-reason', { plan })
}

console.log(failures === 0 ? '\nSEARCH PROTOCOL OK' : `\nSEARCH PROTOCOL FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
