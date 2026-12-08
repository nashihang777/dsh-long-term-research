/**
 * The retrieval protocol: one frozen query plan, executed until saturation.
 *
 * The problem this solves, stated as the user met it: two runs of the SAME topic
 * produced different corpora because each run invented its own search strings. The
 * reader then cannot tell "nothing more exists" from "we stopped looking", and a
 * survey that quietly missed material is worthless.
 *
 * Rules, each checkable by machine:
 *
 *   1. MANY queries, by DIFFERENT strategies, and EACH strategy must converge on its
 *      own. A single concept-intersection string finds one shape of the literature;
 *      synonyms, enumeration, citation chaining, author passes, a second language and
 *      review trawling each find another. "We tried citation chaining once" is not a
 *      covered strategy, so every strategy that was used has to show its own plateau.
 *   2. A run RESUMES or STARTS FRESH because the user pressed a button, never because
 *      an agent decided.
 *   3. SATURATION is a proportion AND an absolute count. A pure ratio gets LOOSER as
 *      the corpus grows — a 1700-item corpus would accept 85 new items per trailing
 *      query as "nothing new" — so the bar is `min(5% of the corpus, 5 items)`.
 *   4. KNOWN ANCHORS must be recovered. Every other signal is internal: it can say
 *      "I found nothing more", never "I missed a whole class of material". A frozen
 *      list of must-have papers is the only external check available.
 *   5. THREE terminal states, because "searched out" and "searched wrong" are not the
 *      same thing: `saturated`, `exhausted-with-drift` (needs a human to accept the
 *      drift), `not-saturated`.
 *   6. UNUSED strategies are disclosed with a reason, so "we never looked at Chinese
 *      sources" is a sentence in the record instead of a guess by the reader.
 *   7. A shelf life, because a field growing 95% a year invalidates a plateau quickly.
 *   8. OFF-TOPIC CONTROL per query, plus dedupe with the merge rule recorded.
 *
 * Everything here reads files and does arithmetic. It never calls a model, so a claim
 * of saturation is a measurement rather than a sentence in the report.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** The complementary strategies a plan should draw on. */
export const STRATEGIES = [
  'concept-intersection',   // 概念交叉：主题词 AND 方法词
  'synonym-expansion',      // 同义词/别名/缩写/化学式
  'enumeration',            // 枚举：材料名、环节名、机构名单
  'citation-chaining',      // 引文追溯：从种子文献向前向后
  'author-institution',     // 作者/机构维度反查
  'language-split',         // 中文库与英文库分开
  'review-trawl',           // 综述回溯：先捞综述再顺着参考文献走
]

/** The two ways a run may begin, both decided by the user before the first query. */
export const RUN_MODES = ['fresh', 'reuse']

/** The three ways a run may end. */
export const TERMINAL_STATES = ['saturated', 'exhausted-with-drift', 'not-saturated']

/** Defaults a plan may tighten but not loosen. */
export const DEFAULTS = {
  minQueries: 6,
  minStrategies: 4,
  minChannels: 2,
  tailWindow: 3,
  noveltyThreshold: 0.05,
  // The ratio alone gets looser as the corpus grows, so an absolute ceiling rides
  // with it: whichever of the two is stricter wins.
  absoluteNoveltyFloor: 5,
  maxExploratoryRatio: 0.2,
  // A corpus that is a fifth off-topic is not a corpus, it is a search that drifted.
  maxOffTopicRate: 0.15,
  // Any single query above this share of off-topic hits has to be rewritten.
  maxQueryOffTopicRate: 0.5,
  // Must-have papers the plan has to recover.
  minAnchors: 5,
  minAnchorRecall: 0.9,
  // Above this yearly growth a plateau is only good for about half a year.
  fastGrowthRate: 0.5,
  shortShelfLifeMonths: 6,
  longShelfLifeMonths: 12,
}

/** Merge rules that may be cited, with the meaning each one asserts. */
export const MERGE_RULES = [
  'exact-doi',              // 同一 DOI
  'exact-arxiv',            // 同一 arXiv id
  'exact-patent',           // 同一专利号
  'preprint-published',     // 预印本与其正式发表版
  'same-report-different-format', // 同一报告/统计的 PDF、网页、新闻稿三种形态
  'normalized-title-year',  // 题名归一化后一致且同年
  'same-dataset',           // 同一数据集的不同发布页
]

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const asArray = value => (Array.isArray(value) ? value : [])
const round4 = value => Math.round(value * 10000) / 10000

function sha256OfFile(path) {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex')
  } catch {
    return null
  }
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function readJsonLines(path) {
  try {
    return readFileSync(path, 'utf8')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => {
        try { return JSON.parse(line) } catch { return null }
      })
      .filter(value => value !== null)
  } catch {
    return []
  }
}

/**
 * Normalise a title for anchor matching.
 *
 * Subtitles get added and dropped between the preprint and the published version, so
 * an exact comparison would report a recovered anchor as missing. Punctuation and
 * dashes go, letters and digits stay, and short results are rejected as too weak to
 * match on.
 */
export function normalizeTitle(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\u2010-\u2015\-_/]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '')
}

/**
 * Was this anchor found in the evidence table?
 *
 * Strong identifiers first (DOI, arXiv id), then the normalised title with a
 * containment test in either direction — a published version usually carries the
 * preprint's title as a prefix.
 */
export function anchorRecovered(anchor, items) {
  const doi = String(anchor?.doi ?? '').trim().toLowerCase()
  const arxivId = String(anchor?.arxivId ?? '').trim().toLowerCase()
  const title = normalizeTitle(anchor?.title)
  for (const item of asArray(items)) {
    if (doi !== '' && String(item?.doi ?? '').trim().toLowerCase() === doi) return true
    if (arxivId !== '' && String(item?.arxivId ?? '').trim().toLowerCase() === arxivId) return true
    if (title.length >= 12) {
      const other = normalizeTitle(item?.title)
      if (other.length >= 12 && (other.includes(title) || title.includes(other))) return true
    }
  }
  return false
}

/**
 * Look for a protocol a previous run left in the project.
 *
 * This is what the UI asks about before a task starts, so the user — not an agent —
 * decides whether to continue the earlier corpus or begin a new survey.
 */
export function findReusableProtocol(folder) {
  if (typeof folder !== 'string' || folder === '') return null
  const path = join(folder, '.research', 'RETRIEVAL_PROTOCOL.json')
  if (!existsSync(path)) return null
  const doc = readJson(path)
  if (doc === null) return null
  const evidencePath = join(folder, '.research', 'EVIDENCE.json')
  const evidence = existsSync(evidencePath) ? readJson(evidencePath) : null
  const items = evidence === null ? [] : asArray(evidence.items ?? evidence.records ?? evidence)
  return {
    path,
    sha256: sha256OfFile(path),
    protocol: doc,
    queryCount: asArray(doc.queries).length,
    topic: String(doc.topic ?? ''),
    timeWindow: isPlainObject(doc.timeWindow) ? doc.timeWindow : null,
    uniqueCount: Number(doc.uniqueCount ?? items.length ?? 0),
    lastRun: String(doc.lastRunAt ?? ''),
  }
}

/**
 * Compute saturation from the execution log.
 *
 * Novelty is two conditions in one: a proportion against the final corpus AND an
 * absolute count. The proportion alone is a trap — it scales with the corpus, so a
 * large corpus passes more easily than a small one. The absolute floor keeps a
 * 1700-item run from declaring victory while 85 items per query still arrive.
 *
 * Novelty is also required PER STRATEGY: the last query of every strategy used has to
 * plateau on its own, which is what stops "we tried that angle once" from counting as
 * coverage.
 *
 * Purity is measured only over queries that were not superseded, since a query that
 * was rewritten for drift has already been corrected.
 */
export function computeSaturation({
  queries,
  tailWindow = DEFAULTS.tailWindow,
  noveltyThreshold = DEFAULTS.noveltyThreshold,
  absoluteNoveltyFloor = DEFAULTS.absoluteNoveltyFloor,
  maxOffTopicRate = DEFAULTS.maxOffTopicRate,
}) {
  const ordered = [...queries].sort((a, b) => Number(a.batch ?? 0) - Number(b.batch ?? 0))
  let cumulative = 0
  const rows = ordered.map(item => {
    const before = cumulative
    const added = Math.max(0, Number(item.uniqueNew ?? 0))
    cumulative += added
    const ratioBefore = before === 0 ? 1 : added / before
    const reviewed = Number(item.reviewed ?? 0)
    const offTopic = Number(item.offTopic ?? 0)
    return {
      queryId: String(item.queryId ?? '?'),
      batch: Number(item.batch ?? 0),
      strategy: String(item.strategy ?? ''),
      channel: String(item.channel ?? ''),
      hits: Number(item.hits ?? 0),
      uniqueNew: added,
      reviewed: Number.isFinite(reviewed) ? reviewed : 0,
      offTopic: Number.isFinite(offTopic) ? offTopic : 0,
      offTopicRate: reviewed > 0 ? round4(offTopic / reviewed) : null,
      revisedBy: item.revisedBy === undefined || item.revisedBy === null ? null : String(item.revisedBy),
      cumulativeAfter: cumulative,
      ratioBefore: round4(ratioBefore),
    }
  })

  const finalTotal = cumulative
  // The bar: whichever of the two is stricter. A 50-item corpus keeps 2.5; a 1700-item
  // corpus gets 5 instead of 85.
  const ratioBar = noveltyThreshold * finalTotal
  const noveltyBar = round4(Math.min(ratioBar, absoluteNoveltyFloor))

  const window = Math.min(tailWindow, rows.length)
  const tail = rows.slice(rows.length - window)
  const tailRatios = tail.map(row => (finalTotal === 0 ? 0 : row.uniqueNew / finalTotal))
  const tailNew = tail.map(row => row.uniqueNew)
  const noveltyReached = rows.length > 0
    && window === tailWindow
    && tailNew.every(value => value < noveltyBar)

  // Per-strategy: the last query of each strategy used has to be under the same bar.
  const byStrategy = new Map()
  for (const row of rows) {
    if (row.strategy === '') continue
    byStrategy.set(row.strategy, row)
  }
  const perStrategy = [...byStrategy.entries()].map(([strategy, last]) => ({
    strategy,
    lastQueryId: last.queryId,
    uniqueNew: last.uniqueNew,
    passed: last.uniqueNew < noveltyBar,
  }))
  const strategyNoveltyReached = perStrategy.length > 0 && perStrategy.every(entry => entry.passed)

  // Purity is measured only over queries that were not superseded.
  const kept = rows.filter(row => row.revisedBy === null)
  const keptReviewed = kept.reduce((sum, row) => sum + row.reviewed, 0)
  const keptOffTopic = kept.reduce((sum, row) => sum + row.offTopic, 0)
  const overallOffTopicRate = keptReviewed > 0 ? round4(keptOffTopic / keptReviewed) : null
  const purityReached = overallOffTopicRate !== null && overallOffTopicRate <= maxOffTopicRate

  const noveltyAll = noveltyReached && strategyNoveltyReached
  // Three terminal states: "searched out", "searched out but the tail was mostly
  // noise", and "still finding things".
  const verdict = noveltyAll && purityReached
    ? 'saturated'
    : (noveltyAll ? 'exhausted-with-drift' : 'not-saturated')

  return {
    rows,
    totalQueries: rows.length,
    finalTotal,
    noveltyBar,
    ratioBar: round4(ratioBar),
    absoluteNoveltyFloor,
    window,
    tailRatios: tailRatios.map(round4),
    tailNew,
    noveltyThreshold,
    noveltyReached,
    perStrategy,
    strategyNoveltyReached,
    keptQueries: kept.length,
    revisedQueries: rows.length - kept.length,
    reviewedTotal: keptReviewed,
    offTopicTotal: keptOffTopic,
    overallOffTopicRate,
    maxOffTopicRate,
    purityReached,
    verdict,
    // Kept for callers that only ask "may this run stop?"; the acknowledgment check
    // happens in verifyRetrievalProtocol, which knows about the protocol document.
    saturated: verdict === 'saturated',
  }
}

/**
 * Estimate how long a saturation claim stays true.
 *
 * A field that doubles yearly does not stay surveyed for long. The rate comes from the
 * evidence table's publication years when they exist, else from a declared figure.
 */
export function shelfLife({ items = [], declaredGrowthRate = null, saturatedAt = null, limits = DEFAULTS }) {
  // Number(null) is 0, which would read as a declared flat growth rate and skip the
  // evidence entirely. Check for absence first.
  const declared = declaredGrowthRate === null || declaredGrowthRate === undefined
    ? NaN
    : Number(declaredGrowthRate)
  let growth = Number.isFinite(declared) ? declared : null
  let source = growth === null ? null : 'protocol'
  if (growth === null) {
    const counts = new Map()
    for (const item of asArray(items)) {
      const year = Number(item?.year)
      if (!Number.isFinite(year) || year < 1900) continue
      counts.set(year, (counts.get(year) ?? 0) + 1)
    }
    const years = [...counts.keys()].sort((a, b) => a - b)
    if (years.length >= 2) {
      const latest = years[years.length - 1]
      const previous = latest - 1
      const a = counts.get(previous) ?? 0
      const b = counts.get(latest) ?? 0
      if (a >= 10) {
        growth = round4((b - a) / a)
        source = `evidence ${previous}→${latest}`
      }
    }
  }
  if (growth === null) {
    return { growthRate: null, growthSource: null, shelfLifeMonths: null, expiresAt: null, saturatedAt }
  }
  const months = growth >= limits.fastGrowthRate ? limits.shortShelfLifeMonths : limits.longShelfLifeMonths
  let expiresAt = null
  const at = String(saturatedAt ?? '')
  if (at !== '') {
    const stamp = Date.parse(at)
    if (Number.isFinite(stamp)) expiresAt = new Date(stamp + months * 30 * 24 * 60 * 60 * 1000).toISOString()
  }
  return {
    growthRate: growth,
    growthSource: source,
    shelfLifeMonths: months,
    expiresAt,
    saturatedAt: at === '' ? null : at,
  }
}

/**
 * Verify a retrieval protocol against its own log and dedupe record.
 */
export function verifyRetrievalProtocol({ protocolPath, logPath, dedupePath = null, evidencePath = null }) {
  const problems = []
  const notes = []

  const protocol = readJson(protocolPath)
  if (protocol === null) return { ok: false, problems: [`retrieval protocol unreadable: ${protocolPath}`] }

  const limits = { ...DEFAULTS, ...(isPlainObject(protocol.limits) ? protocol.limits : {}) }
  const queries = asArray(protocol.queries)
  const channels = asArray(protocol.channels).map(value => String(value))

  // --- the user chose the mode, before the first query -------------------
  const mode = String(protocol.mode ?? '')
  if (!RUN_MODES.includes(mode)) {
    problems.push(`run mode "${mode || '(none)'}" is not one of ${RUN_MODES.join(', ')}; the user decides this, not the run`)
  }
  if (protocol.userChoice !== true) {
    problems.push('the protocol does not record that the user chose the run mode')
  }
  if (mode === 'reuse') {
    const base = isPlainObject(protocol.base) ? protocol.base : null
    if (base === null) {
      problems.push('a reuse run must record the earlier corpus it continues (base.uniqueCount and base.protocolSha256)')
    } else {
      if (!Number.isFinite(Number(base.uniqueCount))) problems.push('base.uniqueCount is missing')
      if (String(base.protocolSha256 ?? '').trim() === '') problems.push('base.protocolSha256 is missing')
      if (String(protocol.reusedFrom ?? '').trim() === '') problems.push('a reuse run must record reusedFrom')
      notes.push(`reuse run: continuing a corpus of ${base.uniqueCount} item(s) with ${queries.length} supplementing quer${queries.length === 1 ? 'y' : 'ies'}`)
    }
  }
  if (mode === 'fresh' && protocol.supersedes !== undefined && protocol.supersedes !== null) {
    if (String(protocol.supersedesReason ?? '').trim() === '') {
      problems.push('a fresh run over an earlier protocol must say why it starts over')
    } else {
      notes.push(`fresh run over an earlier protocol: ${protocol.supersedesReason}`)
    }
  }

  const ids = new Set()

  // --- the plan covers enough ground ------------------------------------
  if (queries.length < limits.minQueries) {
    problems.push(`only ${queries.length} quer${queries.length === 1 ? 'y' : 'ies'} in the plan; at least ${limits.minQueries} are needed to cover the shapes of the literature`)
  }
  if (channels.length < limits.minChannels) {
    problems.push(`only ${channels.length} channel(s); at least ${limits.minChannels} are needed`)
  }
  const strategies = new Set()
  for (const query of queries) {
    const id = String(query?.id ?? '')
    if (id === '') { problems.push('a query has no id'); continue }
    if (ids.has(id)) problems.push(`duplicate query id: ${id}`)
    ids.add(id)
    const strategy = String(query?.strategy ?? '')
    if (strategy === '') problems.push(`query ${id} names no strategy`)
    else if (!STRATEGIES.includes(strategy)) {
      problems.push(`query ${id} uses unknown strategy "${strategy}"; allowed: ${STRATEGIES.join(', ')}`)
    } else strategies.add(strategy)
    if (String(query?.expr ?? '').trim() === '') problems.push(`query ${id} has an empty expression`)
    const channel = String(query?.channel ?? '')
    if (channel === '') problems.push(`query ${id} names no channel`)
    else if (channels.length > 0 && !channels.includes(channel)) {
      problems.push(`query ${id} uses channel "${channel}" which the plan does not declare`)
    }
  }
  if (strategies.size < limits.minStrategies) {
    problems.push(`only ${strategies.size} distinct strateg${strategies.size === 1 ? 'y' : 'ies'}; at least ${limits.minStrategies} are needed (${[...strategies].join(', ') || 'none'})`)
  }

  // --- a strategy not used has to be explained --------------------------
  //
  // "We never looked at Chinese sources" is a legitimate decision, but it must be a
  // sentence in the record rather than something the reader has to infer from absence.
  const skipped = asArray(protocol.skippedStrategies)
  const skippedMap = new Map()
  for (const entry of skipped) {
    const strategy = String(entry?.strategy ?? '')
    if (strategy === '') { problems.push('a skippedStrategies entry names no strategy'); continue }
    if (!STRATEGIES.includes(strategy)) problems.push(`skipped strategy "${strategy}" is not one of the seven`)
    if (String(entry?.reason ?? '').trim() === '') problems.push(`skipped strategy "${strategy}" gives no reason`)
    if (strategies.has(strategy)) problems.push(`strategy "${strategy}" is both used and declared skipped`)
    skippedMap.set(strategy, entry)
  }
  const unused = STRATEGIES.filter(strategy => !strategies.has(strategy))
  const undisclosed = unused.filter(strategy => !skippedMap.has(strategy))
  if (undisclosed.length > 0) {
    problems.push(`${undisclosed.length} strateg${undisclosed.length === 1 ? 'y' : 'ies'} neither used nor explained: ${undisclosed.join(', ')}`)
  }

  const window = isPlainObject(protocol.timeWindow) ? protocol.timeWindow : null
  if (window === null || String(window.from ?? '') === '' || String(window.to ?? '') === '') {
    problems.push('the plan records no time window; a corpus without a window cannot be reproduced')
  }

  // --- every planned query actually ran, and nothing else did -----------
  const log = readJsonLines(logPath)
  if (log.length === 0) {
    problems.push('the search log is empty or unreadable')
    return { ok: false, problems, notes, protocolSha256: sha256OfFile(protocolPath) }
  }
  const ran = new Map()
  for (const entry of log) {
    const id = String(entry?.queryId ?? '')
    if (id === '') { problems.push('a log entry has no queryId'); continue }
    if (ran.has(id)) problems.push(`query ${id} was logged more than once`)
    ran.set(id, entry)
    if (!Number.isFinite(Number(entry?.hits))) problems.push(`log entry ${id} records no hit count`)
    if (!Number.isFinite(Number(entry?.uniqueNew))) problems.push(`log entry ${id} records no uniqueNew count`)
    if (String(entry?.at ?? '').trim() === '') problems.push(`log entry ${id} records no timestamp`)
    if (!Number.isFinite(Number(entry?.reviewed))) {
      problems.push(`log entry ${id} records no reviewed count; an off-topic rate cannot be computed without it`)
    } else if (Number(entry.reviewed) <= 0) {
      problems.push(`log entry ${id} reviewed no items, so its off-topic rate is unmeasurable`)
    }
    if (!Number.isFinite(Number(entry?.offTopic))) {
      problems.push(`log entry ${id} records no offTopic count`)
    } else if (Number(entry.offTopic) < 0 || Number(entry.offTopic) > Number(entry.reviewed)) {
      problems.push(`log entry ${id} reports ${entry.offTopic} off-topic of ${entry.reviewed} reviewed`)
    }
    if (entry?.exploratory === true && !ids.has(id)) {
      notes.push(`query ${id} was exploratory (not in the plan)`)
    }
  }
  const missing = [...ids].filter(id => !ran.has(id))
  if (missing.length > 0) {
    problems.push(`${missing.length} planned query/queries never ran: ${missing.slice(0, 6).join(', ')}`)
  }
  for (const [id, entry] of ran.entries()) {
    if (ids.has(id)) continue
    if (entry?.exploratory !== true) {
      problems.push(`query ${id} ran but is not in the frozen plan; mark it exploratory or add it to the plan`)
    }
  }
  const exploratoryCount = [...ran.keys()].filter(id => !ids.has(id)).length
  if (log.length > 0 && exploratoryCount / log.length > limits.maxExploratoryRatio) {
    problems.push(`${exploratoryCount}/${log.length} queries were invented outside the plan (limit ${Math.round(limits.maxExploratoryRatio * 100)}%)`)
  }

  // --- a drifting query must be rewritten, not kept ----------------------
  for (const entry of log) {
    const id = String(entry?.queryId ?? '')
    const reviewed = Number(entry?.reviewed ?? 0)
    const offTopic = Number(entry?.offTopic ?? 0)
    if (!Number.isFinite(reviewed) || reviewed <= 0) continue
    const rate = offTopic / reviewed
    if (rate <= limits.maxQueryOffTopicRate) continue
    const revisedBy = entry?.revisedBy === undefined || entry?.revisedBy === null ? '' : String(entry.revisedBy)
    if (revisedBy === '') {
      problems.push(`query ${id} was ${Math.round(rate * 100)}% off-topic (limit ${Math.round(limits.maxQueryOffTopicRate * 100)}%) and must name the revised query that replaced it`)
    } else if (!ran.has(revisedBy)) {
      problems.push(`query ${id} says it was replaced by ${revisedBy}, but that query never ran`)
    } else if (ran.get(revisedBy)?.revisedBy) {
      problems.push(`query ${id} was replaced by ${revisedBy}, which was itself replaced; resolve the chain to one final query`)
    }
  }

  // --- saturation is measured, not asserted -----------------------------
  const saturation = computeSaturation({
    queries: log,
    tailWindow: limits.tailWindow,
    noveltyThreshold: limits.noveltyThreshold,
    absoluteNoveltyFloor: limits.absoluteNoveltyFloor,
    maxOffTopicRate: limits.maxOffTopicRate,
  })
  if (!saturation.noveltyReached) {
    const why = saturation.totalQueries < limits.tailWindow
      ? `only ${saturation.totalQueries} queries logged; at least ${limits.tailWindow} trailing queries are needed to show a plateau`
      : `the last ${saturation.window} queries added ${saturation.tailNew.join(', ')} new items each; the bar is fewer than ${saturation.noveltyBar} (the stricter of ${Math.round(limits.noveltyThreshold * 100)}% of ${saturation.finalTotal} and ${limits.absoluteNoveltyFloor})`
    problems.push(`not saturated on novelty: ${why}`)
  }
  if (!saturation.strategyNoveltyReached && saturation.perStrategy.length > 0) {
    const lagging = saturation.perStrategy.filter(entry => !entry.passed)
    problems.push(`${lagging.length} strateg${lagging.length === 1 ? 'y' : 'ies'} never plateaued on their own: ${lagging.map(entry => `${entry.strategy} (last ${entry.lastQueryId} added ${entry.uniqueNew})`).join('; ')}`)
  }
  notes.push(`novelty bar: fewer than ${saturation.noveltyBar} new items per trailing query (ratio ${Math.round(limits.noveltyThreshold * 100)}% of ${saturation.finalTotal} = ${saturation.ratioBar}, absolute floor ${limits.absoluteNoveltyFloor}); observed ${saturation.tailNew.join('/')}`)
  notes.push(`per-strategy plateau: ${saturation.perStrategy.map(entry => `${entry.strategy}=${entry.passed ? 'ok' : 'still finding'}`).join(', ')}`)
  if (saturation.revisedQueries > 0) {
    notes.push(`${saturation.revisedQueries} query/queries were rewritten for drift and excluded from the purity rate`)
  }

  // --- known anchors: the only external check on a blind spot -----------
  const anchors = asArray(protocol.anchors)
  if (anchors.length < limits.minAnchors) {
    problems.push(`only ${anchors.length} known anchor(s); at least ${limits.minAnchors} must-have items are needed to show the plan finds what a competent survey of this topic has to find`)
  }
  let anchorReport = { total: anchors.length, checkable: 0, recovered: 0, recall: null, found: [], missing: [], exempt: [] }
  if (anchors.length > 0) {
    // An anchor that is declared impossible to obtain is removed from the denominator
    // with its reason recorded, instead of quietly dragging recall down forever.
    const checkable = anchors.filter(anchor => anchor?.available !== false)
    anchorReport.exempt = anchors.filter(anchor => anchor?.available === false).map(anchor => ({
      id: String(anchor?.id ?? '?'),
      reason: String(anchor?.unavailableReason ?? ''),
    }))
    for (const entry of anchorReport.exempt) {
      if (entry.reason.trim() === '') problems.push(`anchor ${entry.id} is declared unavailable without a reason`)
    }
    if (evidencePath === null || !existsSync(evidencePath)) {
      problems.push('the plan declares known anchors but no evidence table was supplied, so their recall cannot be checked')
    } else {
      const evidence = readJson(evidencePath)
      const items = evidence === null ? [] : asArray(evidence.items ?? evidence.records ?? evidence)
      const found = []
      const missed = []
      for (const anchor of checkable) {
        const id = String(anchor?.id ?? '?')
        if (String(anchor?.title ?? '').trim() === '' && String(anchor?.doi ?? '').trim() === '') {
          problems.push(`anchor ${id} has neither a title nor a DOI`)
          continue
        }
        if (anchorRecovered(anchor, items)) found.push(id)
        else missed.push(id)
      }
      const checkableCount = checkable.length
      const recall = checkableCount === 0 ? null : round4(found.length / checkableCount)
      anchorReport = { ...anchorReport, checkable: checkableCount, recovered: found.length, recall, found, missing: missed }
      if (recall === null) {
        problems.push('no anchor was checkable, so recall cannot be established')
      } else if (recall < limits.minAnchorRecall) {
        problems.push(`anchor recall is ${Math.round(recall * 100)}% (needs ${Math.round(limits.minAnchorRecall * 100)}%); the plan has a blind spot around: ${missed.slice(0, 6).join(', ')}`)
      } else {
        notes.push(`anchor recall: ${found.length}/${checkableCount} (${Math.round(recall * 100)}%)`)
      }
      if (anchorReport.exempt.length > 0) {
        notes.push(`${anchorReport.exempt.length} anchor(s) exempted as unavailable: ${anchorReport.exempt.map(entry => entry.id).join(', ')}`)
      }
    }
  }

  // --- the terminal state, including the drift acknowledgment -----------
  let verdict = saturation.verdict
  if (verdict === 'exhausted-with-drift') {
    // "Searched out" and "searched wrong" are different, and the second one needs a
    // human to accept it rather than an agent deciding the drift is fine.
    const ack = isPlainObject(protocol.driftAcknowledgment) ? protocol.driftAcknowledgment : null
    if (ack === null) {
      problems.push(`the run exhausted the topic but ${(saturation.overallOffTopicRate * 100).toFixed(1)}% of reviewed items were off-topic (ceiling ${Math.round(limits.maxOffTopicRate * 100)}%); record a driftAcknowledgment (who accepted it and why) or keep searching`)
    } else {
      if (String(ack.by ?? '').trim() === '') problems.push('driftAcknowledgment names nobody')
      if (String(ack.reason ?? '').trim() === '') problems.push('driftAcknowledgment gives no reason')
      notes.push(`drift accepted by ${ack.by}: ${ack.reason}`)
    }
  } else if (verdict === 'not-saturated') {
    if (!saturation.purityReached && saturation.overallOffTopicRate !== null) {
      notes.push(`off-topic rate ${(saturation.overallOffTopicRate * 100).toFixed(1)}% (ceiling ${Math.round(limits.maxOffTopicRate * 100)}%) — secondary to the novelty failure above`)
    }
  }

  // --- how long the claim lasts ----------------------------------------
  const lastAt = String(log[log.length - 1]?.at ?? '')
  let evidenceItems = []
  if (evidencePath !== null && existsSync(evidencePath)) {
    const evidence = readJson(evidencePath)
    evidenceItems = evidence === null ? [] : asArray(evidence.items ?? evidence.records ?? evidence)
  }
  const shelf = shelfLife({
    items: evidenceItems,
    declaredGrowthRate: protocol.annualGrowthRate ?? null,
    saturatedAt: lastAt,
    limits,
  })
  if (shelf.growthRate === null) {
    notes.push('shelf life unknown: no publication years in the evidence table and no declared growth rate')
  } else {
    notes.push(`shelf life: ${shelf.shelfLifeMonths} months (growth ${(shelf.growthRate * 100).toFixed(1)}% from ${shelf.growthSource})${shelf.expiresAt === null ? '' : `, expires ${shelf.expiresAt.slice(0, 10)}`}`)
  }

  // --- dedupe and merge arithmetic -------------------------------------
  let dedupe = null
  if (dedupePath !== null) {
    dedupe = readJson(dedupePath)
    if (dedupe === null) {
      problems.push(`dedupe record unreadable: ${dedupePath}`)
    } else {
      const raw = Number(dedupe.rawCount ?? NaN)
      const unique = Number(dedupe.uniqueCount ?? NaN)
      const merges = asArray(dedupe.merges)
      if (!Number.isFinite(raw) || !Number.isFinite(unique)) {
        problems.push('the dedupe record does not state rawCount and uniqueCount')
      } else {
        if (unique > raw) problems.push(`uniqueCount ${unique} exceeds rawCount ${raw}`)
        const removed = raw - unique
        const groups = merges.map(group => asArray(group?.members).map(value => String(value)).filter(Boolean))
        const extra = groups.reduce((sum, members) => sum + Math.max(0, members.length - 1), 0)
        if (merges.length > 0 && extra !== removed) {
          problems.push(`merge groups account for ${extra} removed item(s) but ${removed} were removed`)
        }
        const seen = new Set()
        merges.forEach((group, index) => {
          const members = groups[index]
          const rule = String(group?.rule ?? '')
          if (members.length < 2) problems.push(`merge group ${index + 1} has fewer than two members`)
          if (rule === '') problems.push(`merge group ${index + 1} records no rule`)
          else if (!MERGE_RULES.includes(rule)) {
            problems.push(`merge group ${index + 1} uses unknown rule "${rule}"`)
          }
          if (String(group?.rationale ?? '').trim() === '') {
            problems.push(`merge group ${index + 1} gives no rationale for merging`)
          }
          for (const member of members) {
            if (seen.has(member)) problems.push(`item ${member} is merged by more than one group`)
            seen.add(member)
          }
        })
        if (merges.length === 0 && removed > 0) {
          problems.push(`${removed} item(s) were removed but no merge group explains them`)
        }
        const base = isPlainObject(protocol.base) ? protocol.base : null
        if (mode === 'reuse' && base !== null && Number.isFinite(Number(base.uniqueCount))) {
          const baseCount = Number(base.uniqueCount)
          if (unique < baseCount) {
            problems.push(`reuse run shrank the corpus: the earlier run had ${baseCount} item(s), this one has ${unique}`)
          } else {
            notes.push(`reuse net gain: ${unique - baseCount} item(s) added to ${baseCount}`)
          }
        }
      }
    }
  } else {
    notes.push('no dedupe record supplied; duplicate handling was not verified')
  }

  // --- the evidence table agrees with the bookkeeping ------------------
  if (evidencePath !== null && dedupe !== null) {
    const evidence = readJson(evidencePath)
    if (evidence === null) {
      problems.push(`evidence table unreadable: ${evidencePath}`)
    } else {
      const items = asArray(evidence.items ?? evidence.records ?? evidence)
      const declared = Number(dedupe.uniqueCount ?? NaN)
      if (Number.isFinite(declared) && items.length !== declared) {
        problems.push(`evidence table has ${items.length} item(s) but the dedupe record says ${declared}`)
      }
      const identifiers = []
      for (const item of items) {
        const id = String(item?.doi ?? item?.arxivId ?? item?.id ?? '').trim().toLowerCase()
        if (id === '') { problems.push('an evidence item carries no identifier'); continue }
        identifiers.push(id)
      }
      const dupes = identifiers.filter((id, index) => identifiers.indexOf(id) !== index)
      if (dupes.length > 0) {
        problems.push(`the evidence table repeats ${new Set(dupes).size} identifier(s): ${[...new Set(dupes)].slice(0, 4).join(', ')}`)
      }
    }
  }

  return {
    ok: problems.length === 0,
    problems,
    notes: [...new Set(notes)],
    protocolSha256: sha256OfFile(protocolPath),
    mode,
    verdict,
    strategies: [...strategies],
    skipped: [...skippedMap.keys()],
    channels,
    saturation,
    anchors: anchorReport,
    shelfLife: shelf,
  }
}

/** Which of the plan's queries ran, for a status surface. */
export function planProgress({ protocolPath, logPath }) {
  const protocol = readJson(protocolPath)
  const log = readJsonLines(logPath)
  const planned = asArray(protocol?.queries).map(query => String(query?.id ?? '')).filter(Boolean)
  const done = new Set(log.map(entry => String(entry?.queryId ?? '')))
  return {
    mode: String(protocol?.mode ?? ''),
    planned: planned.length,
    executed: planned.filter(id => done.has(id)).length,
    exploratory: log.filter(entry => !planned.includes(String(entry?.queryId ?? ''))).length,
  }
}
