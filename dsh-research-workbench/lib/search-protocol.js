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
 *   1. MANY queries, by DIFFERENT strategies. One concept-intersection string finds
 *      one shape of the literature; synonyms, enumerated material names, citation
 *      chaining, author/institution passes and a second language each find another.
 *   2. A run RESUMES or STARTS FRESH because the user pressed a button, never because
 *      an agent decided. `mode: 'reuse'` continues an earlier corpus — same evidence
 *      table, new queries appended to supplement it; `mode: 'fresh'` begins again from
 *      nothing. The choice is recorded with the hash of what it continued from.
 *   3. SATURATION needs BOTH conditions: the trailing queries stopped finding new
 *      items, AND the corpus is not polluted by off-topic hits. A run that plateaus
 *      because every remaining query drifts is not saturated, it is exhausted.
 *   4. OFF-TOPIC CONTROL per query. A query whose off-topic rate is too high is a
 *      broken query, not a corpus problem: it must name the revised query that
 *      replaced it, and the overall rate is computed from the queries that survived.
 *   5. DEDUPE AND MERGE, with the rule recorded. The same fact arrives as a preprint,
 *      a published paper, a patent and a news item; those are one item, and the merge
 *      has to say why.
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

/** Defaults a plan may tighten but not loosen. */
export const DEFAULTS = {
  minQueries: 6,
  minStrategies: 4,
  minChannels: 2,
  tailWindow: 3,
  noveltyThreshold: 0.05,
  maxExploratoryRatio: 0.2,
  // A corpus that is a fifth off-topic is not a corpus, it is a search that drifted.
  maxOffTopicRate: 0.15,
  // Any single query above this share of off-topic hits has to be rewritten.
  maxQueryOffTopicRate: 0.5,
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
 * A query's contribution is measured against the unique total it lands in: the same
 * three new items are noise in a 2000-item corpus and a signal in a 40-item one.
 *
 * Two gates, both required:
 *   - novelty: the trailing queries each added less than the threshold share, so
 *     further query invention is unlikely to surface anything new;
 *   - purity: the surviving queries' combined off-topic rate is under the ceiling, so
 *     "nothing new" means nothing new *on topic*, not that the search drifted away.
 *
 * Queries that were rewritten (`revisedBy`) are excluded from purity but their
 * replacement is what remains, so a fixed query is not punished for its first try.
 */
export function computeSaturation({
  queries,
  tailWindow = DEFAULTS.tailWindow,
  noveltyThreshold = DEFAULTS.noveltyThreshold,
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

  const window = Math.min(tailWindow, rows.length)
  const tail = rows.slice(rows.length - window)
  const finalTotal = cumulative
  const tailRatios = tail.map(row => (finalTotal === 0 ? 0 : row.uniqueNew / finalTotal))
  const noveltyReached = rows.length > 0
    && window === tailWindow
    && tailRatios.every(ratio => ratio < noveltyThreshold)

  // Purity is measured only over queries that were not superseded.
  const kept = rows.filter(row => row.revisedBy === null)
  const keptReviewed = kept.reduce((sum, row) => sum + row.reviewed, 0)
  const keptOffTopic = kept.reduce((sum, row) => sum + row.offTopic, 0)
  const overallOffTopicRate = keptReviewed > 0 ? round4(keptOffTopic / keptReviewed) : null
  const purityReached = overallOffTopicRate !== null && overallOffTopicRate <= maxOffTopicRate

  return {
    rows,
    totalQueries: rows.length,
    finalTotal,
    window,
    tailRatios: tailRatios.map(round4),
    noveltyThreshold,
    noveltyReached,
    keptQueries: kept.length,
    revisedQueries: rows.length - kept.length,
    reviewedTotal: keptReviewed,
    offTopicTotal: keptOffTopic,
    overallOffTopicRate,
    maxOffTopicRate,
    purityReached,
    // The stopping rule the workflow quotes: both gates, never one.
    saturated: noveltyReached && purityReached,
  }
}

/**
 * Verify a retrieval protocol against its own log and dedupe record.
 *
 * `evidencePath` is optional; when given, the evidence table's unique count must
 * match the dedupe record, because a table that silently disagrees with its own
 * bookkeeping is how a corpus shrinks between stages.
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
  //
  // Resuming and restarting are different research acts, so neither may be an agent's
  // improvisation: the record has to name which one the user picked, and a restart
  // over an existing corpus has to say why the earlier one was abandoned.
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
    // Off-topic judgement is what makes the stopping rule mean "on topic and exhausted"
    // rather than "exhausted".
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
  //
  // The user's rule: one search that wanders too far means the query itself is broken
  // and the next one has to change. So a high-drift query cannot simply sit in the log
  // contributing to the corpus; it has to name the query that replaced it, and that
  // replacement has to exist.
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
    maxOffTopicRate: limits.maxOffTopicRate,
  })
  if (!saturation.noveltyReached) {
    const why = saturation.totalQueries < limits.tailWindow
      ? `only ${saturation.totalQueries} queries logged; at least ${limits.tailWindow} trailing queries are needed to show a plateau`
      : `the last ${saturation.window} queries still added ${saturation.tailRatios.map(r => `${(r * 100).toFixed(1)}%`).join(', ')} new items each; under ${(limits.noveltyThreshold * 100).toFixed(0)}% is the saturation point`
    problems.push(`not saturated on novelty: ${why}`)
  }
  if (!saturation.purityReached) {
    problems.push(saturation.overallOffTopicRate === null
      ? 'not saturated on purity: no query recorded an off-topic judgement'
      : `not saturated on purity: ${(saturation.overallOffTopicRate * 100).toFixed(1)}% of reviewed items were off-topic (ceiling ${(limits.maxOffTopicRate * 100).toFixed(0)}%)`)
  }
  notes.push(`saturation: ${saturation.totalQueries} queries, ${saturation.finalTotal} unique items, novelty tail ${saturation.tailRatios.map(r => `${(r * 100).toFixed(1)}%`).join('/')}, off-topic ${saturation.overallOffTopicRate === null ? 'n/a' : `${(saturation.overallOffTopicRate * 100).toFixed(1)}%`}`)
  if (saturation.revisedQueries > 0) {
    notes.push(`${saturation.revisedQueries} query/queries were rewritten for drift and excluded from the purity rate`)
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
        // A reuse run may only grow the corpus it continued.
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
    strategies: [...strategies],
    channels,
    saturation,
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
