/**
 * Retrieval protocol: many strategies, each one converging, honest dedupe.
 *
 *   node test/search-protocol.mjs
 *
 * The failure this guards against, in the user's words: two runs of the same topic
 * produced different corpora because each run invented its own search strings, which
 * makes the reader suspect material was missed — and a survey that missed material is
 * worthless.
 *
 * Six stopping rules are tested here, each because it catches a different way to claim
 * coverage falsely:
 *
 *   P1  a proportion alone gets looser as the corpus grows, so an absolute floor rides
 *       with it: `uniqueNew < min(5% of corpus, 5 items)`;
 *   P2  every other signal is internal, so a frozen list of must-have papers is
 *       recovered and its recall measured;
 *   P3  the last query of EVERY strategy used has to plateau, not just the last three
 *       queries overall;
 *   P4  a strategy that was not used is disclosed with a reason;
 *   P5  three terminal states, because "searched out" and "searched wrong" differ;
 *   P7  a plateau in a fast-growing field has a shelf life.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import {
  DEFAULTS,
  MERGE_RULES,
  STRATEGIES,
  TERMINAL_STATES,
  anchorRecovered,
  computeSaturation,
  findReusableProtocol,
  normalizeTitle,
  planProgress,
  shelfLife,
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

const CHANNELS = ['openalex', 'arxiv', 'crossref', 'cnki', 'web']
/** Bulk size then convergence size, one pair per strategy. */
const STRATEGY_PAIRS = [
  ['concept-intersection', 1400, 3],
  ['synonym-expansion', 200, 2],
  ['enumeration', 62, 2],
  ['citation-chaining', 25, 1],
  ['author-institution', 12, 1],
  ['language-split', 6, 1],
  ['review-trawl', 4, 1],
]
const ANCHORS = [1, 2, 3, 4, 5].map(index => ({
  id: `A${index}`,
  title: `Must-have paper ${index}: the canonical study`,
  doi: `10.1000/anchor-${index}`,
}))
const TOTAL_UNIQUE = STRATEGY_PAIRS.reduce((sum, [, bulk, tail]) => sum + bulk + tail, 0)

/** A plan whose queries mirror the log, so ids line up. */
function goodPlan(overrides = {}) {
  const queries = []
  let counter = 0
  for (const [strategy] of STRATEGY_PAIRS) {
    counter += 1
    queries.push({ id: `B${String(counter).padStart(2, '0')}`, strategy, channel: 'openalex', expr: `${strategy} bulk` })
  }
  for (const [strategy] of STRATEGY_PAIRS) {
    counter += 1
    queries.push({ id: `C${String(counter - STRATEGY_PAIRS.length).padStart(2, '0')}`, strategy, channel: 'openalex', expr: `${strategy} narrowed` })
  }
  return {
    version: 3,
    mode: 'fresh',
    userChoice: true,
    topic: '人工智能 + 稀土',
    timeWindow: { from: '2021-01-01', to: '2026-12-08' },
    channels: CHANNELS,
    limits: {},
    anchors: ANCHORS,
    skippedStrategies: [],
    queries,
    ...overrides,
  }
}

/**
 * A log where the last query of every strategy has plateaued.
 *
 * `tailAdded` overrides the convergence contribution of every strategy; `oneLagging`
 * makes exactly one strategy keep finding things, which is what the per-strategy rule
 * exists to catch.
 */
function goodLog({ tailAdded = null, oneLagging = false, farOffTopic = false } = {}) {
  const rows = []
  let batch = 0
  for (const [strategy, bulk] of STRATEGY_PAIRS) {
    batch += 1
    rows.push({
      queryId: `B${String(STRATEGY_PAIRS.findIndex(pair => pair[0] === strategy) + 1).padStart(2, '0')}`,
      batch,
      strategy,
      channel: 'openalex',
      hits: bulk,
      uniqueNew: bulk,
      reviewed: Math.max(20, Math.round(bulk / 7)),
      // Exactly at the per-query ceiling: high enough to fail the corpus-level purity
      // gate, low enough not to count as a query that must be rewritten.
      offTopic: farOffTopic
        ? Math.floor(Math.max(20, Math.round(bulk / 7)) / 2)
        : 1,
      at: `2026-12-08T13:${String(40 + batch).padStart(2, '0')}:00+08:00`,
    })
  }
  let tailIndex = 0
  for (const [strategy, , tail] of STRATEGY_PAIRS) {
    batch += 1
    tailIndex += 1
    const lagging = oneLagging && tailIndex === 1
    rows.push({
      queryId: `C${String(tailIndex).padStart(2, '0')}`,
      batch,
      strategy,
      channel: 'openalex',
      hits: tail,
      uniqueNew: lagging ? 40 : (tailAdded ?? tail),
      reviewed: 20,
      offTopic: farOffTopic ? 10 : 0,
      at: `2026-12-08T13:${String(40 + batch).padStart(2, '0')}:00+08:00`,
    })
  }
  return rows
}

/** Evidence items: the anchors first, then filler, so recall is controllable. */
function goodEvidence({ anchorsFound = 5, withYears = true } = {}) {
  const items = []
  for (let index = 0; index < TOTAL_UNIQUE; index += 1) {
    if (index < anchorsFound && index < ANCHORS.length) {
      const anchor = ANCHORS[index]
      items.push({ doi: anchor.doi, title: anchor.title, year: withYears ? 2021 + (index % 5) : undefined })
    } else {
      items.push({ doi: `10.1000/filler-${index}`, title: `Filler paper ${index}`, year: withYears ? 2021 + (index % 5) : undefined })
    }
  }
  return { items }
}

/** Merge groups whose removals sum to rawCount − uniqueCount. */
function goodDedupe({ rawCount = TOTAL_UNIQUE + 20 } = {}) {
  const merges = []
  for (let index = 0; index < 20; index += 1) {
    merges.push({
      members: [`raw-${index * 2}`, `raw-${index * 2 + 1}`],
      keep: `raw-${index * 2}`,
      rule: index % 2 === 0 ? 'preprint-published' : 'normalized-title-year',
      rationale: index % 2 === 0 ? '同题同作者的预印本与正式版' : '题名去副标题后一致且同年',
    })
  }
  return { rawCount, uniqueCount: TOTAL_UNIQUE, merges }
}

function writeCase(tag, { plan = goodPlan(), log = goodLog(), dedupe = goodDedupe(), evidence = goodEvidence() } = {}) {
  const root = join(dir, tag)
  mkdirSync(root, { recursive: true })
  const protocolPath = join(root, 'RETRIEVAL_PROTOCOL.json')
  writeFileSync(protocolPath, JSON.stringify(plan, null, 2), 'utf8')
  const logPath = join(root, 'SEARCH_LOG.jsonl')
  writeFileSync(logPath, log.map(row => JSON.stringify(row)).join('\n'), 'utf8')
  const dedupePath = dedupe === null ? null : join(root, 'DEDUPE.json')
  if (dedupePath !== null) writeFileSync(dedupePath, JSON.stringify(dedupe, null, 2), 'utf8')
  const evidencePath = evidence === null ? null : join(root, 'EVIDENCE.json')
  if (evidencePath !== null) writeFileSync(evidencePath, JSON.stringify(evidence, null, 2), 'utf8')
  return { root, protocolPath, logPath, dedupePath, evidencePath }
}

const verify = world => verifyRetrievalProtocol({
  protocolPath: world.protocolPath,
  logPath: world.logPath,
  dedupePath: world.dedupePath,
  evidencePath: world.evidencePath,
})

try {
  // --- 0. the vocabulary is complete -----------------------------------
  check('七类检索策略都被命名', STRATEGIES.length === 7, STRATEGIES.join(','))
  check('三种终局状态被命名', TERMINAL_STATES.length === 3, TERMINAL_STATES.join(','))
  check('合并规则包含预印本与多形态报告',
    MERGE_RULES.includes('preprint-published') && MERGE_RULES.includes('same-report-different-format'))
  check('默认门槛：6 条查询 / 4 类策略 / 2 个通道 / 5 条锚点',
    DEFAULTS.minQueries === 6 && DEFAULTS.minStrategies === 4
    && DEFAULTS.minChannels === 2 && DEFAULTS.minAnchors === 5)
  check('绝对新颖性下限为 5 条', DEFAULTS.absoluteNoveltyFloor === 5)

  // --- 1. P1: the bar is the stricter of ratio and absolute count ------
  {
    // A 1700-item corpus would let 85 new items per trailing query through on the
    // ratio alone. That is the bug this floor exists to fix.
    const big = computeSaturation({ queries: goodLog() })
    check('大语料下纯比例阈值会放得很松', big.ratioBar > 60, String(big.ratioBar))
    check('绝对下限把阈值压到 5 条', big.noveltyBar === 5, String(big.noveltyBar))
    check('尾部每条新增 1–3 条时判为新颖性达标', big.noveltyReached === true, big.tailNew.join(','))

    const leaky = computeSaturation({ queries: goodLog({ tailAdded: 40 }) })
    check('尾部每条新增 40 条时不算饱和（旧规则会放过）',
      leaky.noveltyReached === false,
      `bar=${leaky.noveltyBar} tail=${leaky.tailNew.join(',')}`)

    // On a small corpus the ratio is the stricter one, so nothing gets looser.
    const small = computeSaturation({
      queries: [
        { queryId: 'Q1', batch: 1, strategy: 'concept-intersection', channel: 'openalex', hits: 40, uniqueNew: 40, reviewed: 20, offTopic: 1 },
        { queryId: 'Q2', batch: 2, strategy: 'synonym-expansion', channel: 'openalex', hits: 6, uniqueNew: 6, reviewed: 10, offTopic: 0 },
        { queryId: 'Q3', batch: 3, strategy: 'enumeration', channel: 'openalex', hits: 3, uniqueNew: 3, reviewed: 10, offTopic: 0 },
        { queryId: 'Q4', batch: 4, strategy: 'citation-chaining', channel: 'openalex', hits: 1, uniqueNew: 1, reviewed: 10, offTopic: 0 },
      ],
    })
    check('小语料下仍按比例判（2.5 条）', small.noveltyBar === 2.5, String(small.noveltyBar))
  }

  // --- 2. P3: every strategy must plateau on its own ------------------
  {
    const report = computeSaturation({ queries: goodLog() })
    check('每类策略各自收敛时通过', report.strategyNoveltyReached === true,
      JSON.stringify(report.perStrategy))
    check('逐策略明细被记录', report.perStrategy.length === 7, String(report.perStrategy.length))

    const lagging = computeSaturation({ queries: goodLog({ oneLagging: true }) })
    check('某类策略仍在大量发现新东西时不算饱和', lagging.strategyNoveltyReached === false)
    check('仍能指出是哪一类策略没收敛',
      lagging.perStrategy.some(entry => entry.passed === false),
      JSON.stringify(lagging.perStrategy.filter(entry => !entry.passed)))
  }

  // --- 3. a compliant protocol passes -------------------------------
  {
    const world = writeCase('good', {})
    const report = verify(world)
    check('合规方案整体通过', report.ok === true, JSON.stringify(report.problems))
    check('终局状态为 saturated', report.verdict === 'saturated', report.verdict)
    check('锚点召回 5/5', report.anchors.recovered === 5 && report.anchors.recall === 1,
      JSON.stringify(report.anchors))
    check('记录了新颖性阈值与实测值',
      report.notes.some(text => /novelty bar: fewer than 5/.test(text)),
      JSON.stringify(report.notes.filter(text => text.startsWith('novelty bar'))))
    check('记录了逐策略收敛情况',
      report.notes.some(text => /per-strategy plateau/.test(text)))
  }

  // --- 4. P2: known anchors are the only external check --------------
  {
    check('题名归一化忽略标点与大小写',
      normalizeTitle('ReFe–X: A Study (2024)') === normalizeTitle('refexastudy2024'))
    check('副标题不同也能匹配上',
      anchorRecovered({ title: 'Must-have paper 1: the canonical study' },
        [{ title: 'Must-have paper 1: the canonical study — an extended version' }]))
    check('DOI 精确匹配', anchorRecovered({ doi: '10.1000/anchor-1' }, [{ doi: '10.1000/ANCHOR-1' }]))

    const fewer = writeCase('anchors-few', { plan: goodPlan({ anchors: ANCHORS.slice(0, 3) }) })
    check('锚点少于 5 条时失败',
      verify(fewer).problems.some(text => /known anchor/.test(text)),
      JSON.stringify(verify(fewer).problems))

    const missed = writeCase('anchors-missed', { evidence: goodEvidence({ anchorsFound: 3 }) })
    const missedReport = verify(missed)
    check('锚点召回不足 90% 时失败', missedReport.ok === false)
    check('失败原因点名漏了哪些锚点',
      missedReport.problems.some(text => /anchor recall is 60%/.test(text)),
      JSON.stringify(missedReport.problems))

    // An anchor nobody can obtain is exempted with a reason instead of dragging recall
    // down forever.
    const exempt = goodPlan({
      anchors: [
        ...ANCHORS.slice(0, 4),
        { id: 'A5', title: 'Never published', available: false, unavailableReason: '内部报告，未公开' },
      ],
    })
    const exemptWorld = writeCase('anchors-exempt', { plan: exempt, evidence: goodEvidence({ anchorsFound: 4 }) })
    const exemptReport = verify(exemptWorld)
    check('声明不可得的锚点被排除且不拖累召回', exemptReport.ok === true, JSON.stringify(exemptReport.problems))
    check('不可得的锚点要写理由',
      verify(writeCase('anchors-exempt-noreason', {
        plan: goodPlan({ anchors: [...ANCHORS.slice(0, 4), { id: 'A5', available: false }] }),
        evidence: goodEvidence({ anchorsFound: 4 }),
      })).problems.some(text => /declared unavailable without a reason/.test(text)))

    const noEvidence = writeCase('anchors-no-evidence', { evidence: null })
    check('有锚点却无证据表时失败（无法核对）',
      verify(noEvidence).problems.some(text => /cannot be checked/.test(text)))
  }

  // --- 5. P4: unused strategies must be disclosed --------------------
  {
    // Four strategies used, three not: each of the three needs a reason.
    const fourPlan = goodPlan({
      queries: goodPlan().queries.filter(query => ['concept-intersection', 'synonym-expansion', 'enumeration', 'citation-chaining'].includes(query.strategy)),
    })
    const fourLog = goodLog().filter(row => ['concept-intersection', 'synonym-expansion', 'enumeration', 'citation-chaining'].includes(row.strategy))
    // Total shrinks, so the evidence table has to shrink with it.
    const fourTotal = fourLog.reduce((sum, row) => sum + row.uniqueNew, 0)
    const fourEvidence = { items: Array.from({ length: fourTotal }, (_, index) => (index < 5
      ? { doi: ANCHORS[index].doi, title: ANCHORS[index].title, year: 2024 }
      : { doi: `10.1000/f${index}`, title: `Filler ${index}`, year: 2024 })) }
    const fourDedupe = { rawCount: fourTotal + 4, uniqueCount: fourTotal, merges: [0, 1, 2, 3].map(n => ({ members: [`r${n}a`, `r${n}b`], keep: `r${n}a`, rule: 'exact-doi', rationale: '同一 DOI' })) }

    const silent = writeCase('unused-silent', {
      plan: fourPlan, log: fourLog, evidence: fourEvidence, dedupe: fourDedupe,
    })
    const silentReport = verify(silent)
    check('用了四类策略却没交代另外三类时失败', silentReport.ok === false)
    check('失败原因列出未交代的策略',
      silentReport.problems.some(text => /neither used nor explained/.test(text)),
      JSON.stringify(silentReport.problems.filter(text => /neither used/.test(text))))

    const disclosed = writeCase('unused-disclosed', {
      plan: goodPlan({
        queries: fourPlan.queries,
        skippedStrategies: [
          { strategy: 'author-institution', reason: '本主题作者分散，机构反查收益低' },
          { strategy: 'language-split', reason: '该主题中文文献极少，已由枚举覆盖' },
          { strategy: 'review-trawl', reason: '尚无成熟综述可回溯' },
        ],
      }),
      log: fourLog, evidence: fourEvidence, dedupe: fourDedupe,
    })
    const disclosedReport = verify(disclosed)
    check('写明理由后接受', disclosedReport.ok === true, JSON.stringify(disclosedReport.problems))
    check('未用策略被记录', disclosedReport.skipped.length === 3, disclosedReport.skipped.join(','))

    check('未用策略的理由不能为空',
      verify(writeCase('unused-empty-reason', {
        plan: goodPlan({ queries: fourPlan.queries, skippedStrategies: [{ strategy: 'author-institution', reason: '' }] }),
        log: fourLog, evidence: fourEvidence, dedupe: fourDedupe,
      })).problems.some(text => /gives no reason/.test(text)))
  }

  // --- 6. P5: three terminal states ---------------------------------
  {
    // Novelty fine, purity bad → "searched out but drifted", which needs a human.
    const drifted = goodLog({ farOffTopic: true })
    const driftSaturation = computeSaturation({ queries: drifted })
    check('尾部跑题严重时判为 exhausted-with-drift',
      driftSaturation.verdict === 'exhausted-with-drift',
      `${driftSaturation.verdict} rate=${driftSaturation.overallOffTopicRate}`)

    const noAck = writeCase('drift-no-ack', { log: drifted })
    const noAckReport = verify(noAck)
    check('漂移搜尽但没有人工确认时失败', noAckReport.ok === false)
    check('失败原因要求记录 driftAcknowledgment',
      noAckReport.problems.some(text => /record a driftAcknowledgment/.test(text)),
      JSON.stringify(noAckReport.problems))

    const withAck = writeCase('drift-acked', {
      plan: goodPlan({ driftAcknowledgment: { by: '张三', reason: '主题公开材料已接近枯竭，尾部命中多为同源噪声' } }),
      log: drifted,
    })
    check('人工确认后接受', verify(withAck).ok === true, JSON.stringify(verify(withAck).problems))
    check('确认人姓名不能为空',
      verify(writeCase('drift-ack-noname', {
        plan: goodPlan({ driftAcknowledgment: { by: '', reason: 'x' } }),
        log: drifted,
      })).problems.some(text => /names nobody/.test(text)))

    const stillFinding = computeSaturation({ queries: goodLog({ tailAdded: 40, farOffTopic: true }) })
    check('还在大量发现时是 not-saturated（不是漂移搜尽）',
      stillFinding.verdict === 'not-saturated',
      stillFinding.verdict)
  }

  // --- 7. P7: a plateau has a shelf life ------------------------------
  {
    const fast = shelfLife({ declaredGrowthRate: 0.95, saturatedAt: '2026-12-08T10:00:00+08:00' })
    check('高增长主题的结论保质期是 6 个月', fast.shelfLifeMonths === 6, JSON.stringify(fast))
    check('算出了失效日期', typeof fast.expiresAt === 'string' && fast.expiresAt.startsWith('2027-06'))

    const slow = shelfLife({ declaredGrowthRate: 0.1 })
    check('低增长主题的保质期是 12 个月', slow.shelfLifeMonths === 12)

    // 10 items in 2024 and 12 in 2025 is a 20% yearly rise; the guard needs at least
    // ten in the base year before it trusts the ratio.
    const fromYears = shelfLife({ items: [...Array.from({ length: 10 }, () => ({ year: 2024 })), ...Array.from({ length: 12 }, () => ({ year: 2025 }))] })
    check('能从证据表的年份推出增长率', fromYears.growthRate === 0.2, JSON.stringify(fromYears))
    check('样本太小时不硬推', shelfLife({ items: [{ year: 2024 }, { year: 2025 }] }).growthRate === null)
    check('增长率未知时不给保质期', shelfLife({ items: [] }).shelfLifeMonths === null)

    const world = writeCase('shelf', {
      plan: goodPlan({ annualGrowthRate: 0.95 }),
    })
    const report = verify(world)
    check('审计报告里带上保质期',
      report.notes.some(text => /shelf life: 6 months/.test(text)),
      JSON.stringify(report.notes.filter(text => text.startsWith('shelf'))))
  }

  // --- 8. the run mode is the user's decision, recorded not assumed ---
  {
    const noMode = writeCase('no-mode', { plan: goodPlan({ mode: undefined, userChoice: undefined }) })
    check('没记录运行模式时失败',
      verify(noMode).problems.some(text => /not one of fresh, reuse/.test(text)))
    check('没记录用户做过选择时失败',
      verify(writeCase('no-choice', { plan: goodPlan({ userChoice: undefined }) }))
        .problems.some(text => /does not record that the user chose/.test(text)))

    const reusePlan = goodPlan({
      mode: 'reuse',
      reusedFrom: '/earlier/.research/RETRIEVAL_PROTOCOL.json',
      base: { uniqueCount: 1000, protocolSha256: 'a'.repeat(64) },
    })
    const grown = verify(writeCase('reuse-grown', { plan: reusePlan }))
    check('沿用后语料变大时通过', grown.ok === true, JSON.stringify(grown.problems))
    check('报告了净增条数', grown.notes.some(text => new RegExp(`net gain: ${TOTAL_UNIQUE - 1000}`).test(text)),
      JSON.stringify(grown.notes.filter(text => text.startsWith('reuse'))))

    check('沿用后语料反而变小时失败',
      verify(writeCase('reuse-shrunk', {
        plan: goodPlan({
          mode: 'reuse',
          reusedFrom: '/earlier/.research/RETRIEVAL_PROTOCOL.json',
          base: { uniqueCount: 99999, protocolSha256: 'b'.repeat(64) },
        }),
      })).problems.some(text => /reuse run shrank the corpus/.test(text)))

    check('沿用却没记基础语料时失败',
      verify(writeCase('reuse-no-base', {
        plan: goodPlan({ mode: 'reuse', reusedFrom: '/earlier/.research/RETRIEVAL_PROTOCOL.json' }),
      })).problems.some(text => /must record the earlier corpus/.test(text)))

    check('替换旧方案却不说理由时失败',
      verify(writeCase('supersede-noreason', { plan: goodPlan({ supersedes: 'abc', supersedesReason: '' }) }))
        .problems.some(text => /must say why it starts over/.test(text)))
    check('写明理由的替换被接受',
      verify(writeCase('supersede-reason', { plan: goodPlan({ supersedes: 'abc', supersedesReason: '用户选择新建' }) })).ok === true)
  }

  // --- 9. the plan itself must be broad enough ----------------------
  {
    check('检索式少于 6 条时失败',
      verify(writeCase('few-queries', {
        plan: goodPlan({ queries: goodPlan().queries.slice(0, 3) }),
        log: goodLog().slice(0, 3),
      })).problems.some(text => /in the plan; at least/.test(text)))

    const oneStrategy = goodPlan({
      queries: goodPlan().queries.map(query => ({ ...query, strategy: 'concept-intersection' })),
      skippedStrategies: STRATEGIES.filter(strategy => strategy !== 'concept-intersection')
        .map(strategy => ({ strategy, reason: '未使用' })),
    })
    const oneLog = goodLog().map(row => ({ ...row, strategy: 'concept-intersection' }))
    check('只用一类策略时失败',
      verify(writeCase('one-strategy', { plan: oneStrategy, log: oneLog }))
        .problems.some(text => /distinct strateg/.test(text)))

    check('通道少于 2 个时失败',
      verify(writeCase('one-channel', { plan: goodPlan({ channels: ['openalex'] }) }))
        .problems.some(text => /channel/.test(text)))
    check('没有时间窗时失败',
      verify(writeCase('no-window', { plan: goodPlan({ timeWindow: null }) }))
        .problems.some(text => /time window/.test(text)))
  }

  // --- 10. every planned query ran, and drift was rewritten ---------
  {
    const dropped = goodLog().filter(row => row.queryId !== 'C02')
    check('计划内查询没跑时失败',
      verify(writeCase('skipped-query', { log: dropped }))
        .problems.some(text => /never ran: C02/.test(text)))

    const unmarked = [...goodLog(), { queryId: 'QX', batch: 99, strategy: 'synonym-expansion', channel: 'openalex', hits: 5, uniqueNew: 1, reviewed: 5, offTopic: 0, at: '2026-12-08T14:59:00+08:00' }]
    check('未经申报的临时检索失败',
      verify(writeCase('unmarked', { log: unmarked }))
        .problems.some(text => /not in the frozen plan/.test(text)))
    const marked = unmarked.map(row => (row.queryId === 'QX' ? { ...row, exploratory: true } : row))
    check('标注 exploratory 的临时检索被接受',
      verify(writeCase('marked', { log: marked })).ok === true)

    // A drifting query has to be replaced, and the replacement has to exist.
    const drifting = goodLog().map(row => (row.queryId === 'C03' ? { ...row, reviewed: 20, offTopic: 15 } : row))
    check('单条跑题率过高却没改写时失败',
      verify(writeCase('drift-unrewritten', { log: drifting }))
        .problems.some(text => /must name the revised query/.test(text)))

    const rewritten = goodLog().map(row => (row.queryId === 'C03' ? { ...row, reviewed: 20, offTopic: 15, revisedBy: 'R03' } : row))
    rewritten.push({ queryId: 'R03', batch: 50, strategy: 'enumeration', channel: 'crossref', hits: 4, uniqueNew: 1, reviewed: 20, offTopic: 1, at: '2026-12-08T14:20:00+08:00' })
    const rewrittenPlan = goodPlan({ queries: [...goodPlan().queries, { id: 'R03', strategy: 'enumeration', channel: 'crossref', expr: 'narrowed further' }] })
    const rewrittenReport = verify(writeCase('drift-rewritten', { plan: rewrittenPlan, log: rewritten }))
    check('改写后通过的检索被接受', rewrittenReport.ok === true, JSON.stringify(rewrittenReport.problems))
    check('被改写的查询不参与纯度计算',
      rewrittenReport.saturation.revisedQueries === 1,
      String(rewrittenReport.saturation.revisedQueries))

    check('改写指向不存在的检索式时失败',
      verify(writeCase('drift-ghost', {
        log: goodLog().map(row => (row.queryId === 'C03' ? { ...row, reviewed: 20, offTopic: 15, revisedBy: 'nope' } : row)),
      })).problems.some(text => /but that query never ran/.test(text)))

    check('改写链套娃时失败',
      verify(writeCase('drift-chain', {
        log: goodLog().map(row => {
          if (row.queryId === 'C03') return { ...row, reviewed: 20, offTopic: 15, revisedBy: 'C04' }
          if (row.queryId === 'C04') return { ...row, reviewed: 20, offTopic: 15, revisedBy: 'C05' }
          return row
        }),
      })).problems.some(text => /itself replaced/.test(text)))
  }

  // --- 11. the log must carry the off-topic judgement ---------------
  {
    const noJudgement = goodLog().map(({ reviewed, offTopic, ...rest }) => rest)
    check('日志没有跑题判定时失败',
      verify(writeCase('no-judgement', { log: noJudgement }))
        .problems.some(text => /records no reviewed count/.test(text)))
    check('reviewed 为 0 时失败',
      verify(writeCase('zero-reviewed', {
        log: goodLog().map(row => (row.queryId === 'B02' ? { ...row, reviewed: 0, offTopic: 0 } : row)),
      })).problems.some(text => /reviewed no items/.test(text)))
    check('跑题数超过判定数时失败',
      verify(writeCase('ot-over', {
        log: goodLog().map(row => (row.queryId === 'B02' ? { ...row, reviewed: 10, offTopic: 20 } : row)),
      })).problems.some(text => /off-topic of/.test(text)))
  }

  // --- 12. dedupe arithmetic must balance --------------------------
  {
    check('去重差额与分组不符时失败',
      verify(writeCase('bad-math', { dedupe: { ...goodDedupe(), uniqueCount: TOTAL_UNIQUE + 5 } }))
        .problems.some(text => /merge groups account for/.test(text)))
    check('删了条目却无分组说明时失败',
      verify(writeCase('unexplained', { dedupe: { rawCount: TOTAL_UNIQUE + 20, uniqueCount: TOTAL_UNIQUE, merges: [] } }))
        .problems.some(text => /no merge group explains/.test(text)))
    check('合并组没有理由时失败',
      verify(writeCase('no-rationale', {
        dedupe: { rawCount: TOTAL_UNIQUE + 1, uniqueCount: TOTAL_UNIQUE, merges: [{ members: ['a', 'b'], keep: 'a', rule: 'exact-doi' }] },
      })).problems.some(text => /no rationale/.test(text)))
    check('未知合并规则时失败',
      verify(writeCase('bad-rule', {
        dedupe: { rawCount: TOTAL_UNIQUE + 1, uniqueCount: TOTAL_UNIQUE, merges: [{ members: ['a', 'b'], keep: 'a', rule: 'vibes', rationale: '看着像' }] },
      })).problems.some(text => /unknown rule/.test(text)))
    check('同一成员出现在两个合并组时失败',
      verify(writeCase('cross-group', {
        dedupe: {
          rawCount: TOTAL_UNIQUE + 2,
          uniqueCount: TOTAL_UNIQUE,
          merges: [
            { members: ['a', 'b'], keep: 'a', rule: 'exact-doi', rationale: '同一 DOI' },
            { members: ['a', 'c'], keep: 'a', rule: 'exact-arxiv', rationale: '同一 arXiv id' },
          ],
        },
      })).problems.some(text => /merged by more than one group/.test(text)))
  }

  // --- 13. the evidence table agrees with the bookkeeping ----------
  {
    const full = goodEvidence().items
    const short = { items: full.slice(0, full.length - 10) }
    check('证据表条数与去重记录不符时失败',
      verify(writeCase('short-table', { evidence: short }))
        .problems.some(text => /evidence table has/.test(text)))
    check('证据表里同一 DOI 出现两次时失败',
      verify(writeCase('dup-doi', {
        dedupe: { rawCount: TOTAL_UNIQUE, uniqueCount: TOTAL_UNIQUE, merges: [] },
        evidence: { items: Array.from({ length: TOTAL_UNIQUE }, (_, index) => (index < 5
          ? { doi: ANCHORS[index].doi, title: ANCHORS[index].title }
          : { doi: index === 6 ? '10.1000/filler-5' : `10.1000/filler-${index}`, title: `Filler ${index}` })) },
      })).problems.some(text => /repeats/.test(text)))
  }

  // --- 14. reusing a frozen plan is what makes runs comparable -----
  {
    const projectRoot = join(dir, 'reuse-project')
    mkdirSync(join(projectRoot, '.research'), { recursive: true })
    const projectProtocol = join(projectRoot, '.research', 'RETRIEVAL_PROTOCOL.json')
    writeFileSync(projectProtocol, JSON.stringify(goodPlan(), null, 2), 'utf8')
    writeFileSync(join(projectRoot, '.research', 'EVIDENCE.json'), JSON.stringify(goodEvidence()), 'utf8')
    const reused = findReusableProtocol(projectRoot)
    check('能在项目里找到已冻结的方案', reused !== null && reused.sha256 === sha256(projectProtocol))
    check('返回已有语料条数', reused?.uniqueCount === TOTAL_UNIQUE, String(reused?.uniqueCount))
    check('没有方案时返回 null', findReusableProtocol(join(dir, 'nope')) === null)
  }

  // --- 15. progress is reportable ----------------------------------
  {
    const world = writeCase('progress', { log: goodLog().slice(0, 5) })
    const progress = planProgress({ protocolPath: world.protocolPath, logPath: world.logPath })
    check('能报告已跑/计划内数量',
      progress.planned === 14 && progress.executed === 5, JSON.stringify(progress))
  }

  // --- 16. the audit surfaces it as a check ------------------------
  {
    const t = (key, params) => {
      if (key === 'h.audit.retrievalProtocolOk') return `ok ${params.queries}/${params.items}`
      if (key === 'h.audit.retrievalProtocolFail') return `fail ${params.list}`
      return key
    }
    const skill = { content: '## 验收断言\n- a\n- b\n- c\n' }
    const world = writeCase('audit', {})

    const stage = {
      index: 2,
      title: '情况与材料采集',
      skillKey: 'rh-survey-collect',
      artifacts: [
        { path: world.protocolPath },
        { path: world.logPath },
        { path: world.dedupePath },
        { path: world.evidencePath },
      ],
      summary: `跑完 14 条检索式，去重后 ${TOTAL_UNIQUE} 条，已证明饱和。`,
    }
    const audit = auditStage({ stage, skill, t, previous: null })
    const entry = (audit.checks ?? []).find(item => item.id === 'retrieval-protocol')
    check('审计里出现 retrieval-protocol 检查项', entry !== undefined)
    check('合规检索在审计里是 pass', entry?.status === 'pass', JSON.stringify(entry))

    const bad = writeCase('audit-bad', { log: goodLog({ tailAdded: 40 }) })
    const badAudit = auditStage({
      stage: { ...stage, artifacts: [{ path: bad.protocolPath }, { path: bad.logPath }, { path: bad.dedupePath }, { path: bad.evidencePath }] },
      skill, t, previous: null,
    })
    const badEntry = (badAudit.checks ?? []).find(item => item.id === 'retrieval-protocol')
    check('不合规检索在审计里是 fail', badEntry?.status === 'fail', JSON.stringify(badEntry))
    check('fail 会让整个审计不通过', badAudit.ok === false)

    const plain = {
      index: 3,
      title: '调研报告成文',
      skillKey: 'rh-survey-write',
      artifacts: [{ path: world.dedupePath }],
      summary: '报告正文完成，结论六条。',
    }
    check('没有检索方案的环节不做这项检查',
      (auditStage({ stage: plain, skill, t, previous: null }).checks ?? []).every(item => item.id !== 'retrieval-protocol'))
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nSEARCH PROTOCOL OK' : `\nSEARCH PROTOCOL FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
