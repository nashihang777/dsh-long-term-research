/**
 * The retrieval protocol: one frozen query plan, executed until saturation.
 *
 * The problem this solves, stated as the user met it: two runs of the SAME topic
 * produced different corpora because each run invented its own search strings. The
 * reader then cannot tell "nothing more exists" from "we stopped looking", and a
 * survey that quietly missed material is worthless.
 *
 * Three rules, each checkable by machine:
 *
 *   1. MANY queries, by DIFFERENT strategies. One concept-intersection string finds
 *      one shape of the literature; synonyms, enumerated material names, citation
 *      chaining, author/institution passes and a second language each find another.
 *      A plan needs enough distinct strategies across enough channels.
 *   2. SATURATION, not a stopping point. New queries keep being added until the
 *      trailing queries stop contributing new unique items. "We ran 6 queries" is not
 *      evidence; "the last 3 queries added under 5% each" is.
 *   3. DEDUPE AND MERGE, with the rule recorded. The same fact arrives as a preprint,
 *      a published paper, a patent and a news item; those are one item, and the merge
 *      has to say why. Counting them separately inflates the corpus and double-counts
 *      the evidence.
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

/** Defaults a plan may tighten but not loosen. */
export const DEFAULTS = {
  minQueries: 6,
  minStrategies: 4,
  minChannels: 2,
  tailWindow: 3,
  noveltyThreshold: 0.05,
  maxExploratoryRatio: 0.2,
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
 * Reusing the frozen plan is the whole point: the second run of a topic must answer
 * with the same queries, so a difference between two reports is a difference in the
 * world (or the date), never in the search strings.
 */
export function findReusableProtocol(folder) {
  if (typeof folder !== 'string' || folder === '') return null
  const path = join(folder, '.research', 'RETRIEVAL_PROTOCOL.json')
  if (!existsSync(path)) return null
  const doc = readJson(path)
  if (doc === null) return null
  return { path, sha256: sha256OfFile(path), protocol: doc }
}

/**
 * Compute saturation from the execution log.
 *
 * A query's contribution is measured against the unique total it lands in: the same
 * three new items are noise in a 2000-item corpus and a signal in a 40-item one.
 * Saturation means the trailing queries each added less than the threshold share, so
 * further query invention is unlikely to surface anything the plan has not covered.
 */
export function computeSaturation({ queries, tailWindow = DEFAULTS.tailWindow, noveltyThreshold = DEFAULTS.noveltyThreshold }) {
  const ordered = [...queries].sort((a, b) => Number(a.batch ?? 0) - Number(b.batch ?? 0))
  let cumulative = 0
  const rows = ordered.map(item => {
    const before = cumulative
    const added = Math.max(0, Number(item.uniqueNew ?? 0))
    cumulative += added
    const ratioBefore = before === 0 ? 1 : added / before
    return {
      queryId: String(item.queryId ?? '?'),
      batch: Number(item.batch ?? 0),
      strategy: String(item.strategy ?? ''),
      channel: String(item.channel ?? ''),
      hits: Number(item.hits ?? 0),
      uniqueNew: added,
      cumulativeAfter: cumulative,
      ratioBefore: Math.round(ratioBefore * 10000) / 10000,
    }
  })
  const window = Math.min(tailWindow, rows.length)
  const tail = rows.slice(rows.length - window)
  const finalTotal = cumulative
  // Measured against the final corpus, so the number means "this query mattered less
  // than N% of everything we ended up with".
  const tailRatios = tail.map(row => (finalTotal === 0 ? 0 : row.uniqueNew / finalTotal))
  const saturated = rows.length > 0
    && window === tailWindow
    && tailRatios.every(ratio => ratio < noveltyThreshold)
  return {
    rows,
    totalQueries: rows.length,
    finalTotal,
    window,
    tailRatios: tailRatios.map(ratio => Math.round(ratio * 10000) / 10000),
    noveltyThreshold,
    saturated,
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

  // --- saturation is measured, not asserted -----------------------------
  const saturation = computeSaturation({ queries: log, tailWindow: limits.tailWindow, noveltyThreshold: limits.noveltyThreshold })
  if (!saturation.saturated) {
    const why = saturation.totalQueries < limits.tailWindow
      ? `only ${saturation.totalQueries} queries logged; at least ${limits.tailWindow} trailing queries are needed to show a plateau`
      : `the last ${saturation.window} queries still added ${saturation.tailRatios.map(r => `${(r * 100).toFixed(1)}%`).join(', ')} new items each; under ${(limits.noveltyThreshold * 100).toFixed(0)}% is the saturation point`
    problems.push(`not saturated: ${why}`)
  }
  notes.push(`saturation: ${saturation.totalQueries} queries, ${saturation.finalTotal} unique items, tail ${saturation.tailRatios.map(r => `${(r * 100).toFixed(1)}%`).join('/')}`)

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
        // Every merge has to say why the items are one fact, not just that they are.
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

  // --- the plan records what it was built from -------------------------
  if (String(protocol.reusedFrom ?? '').trim() !== '') {
    notes.push(`plan reused from ${protocol.reusedFrom}`)
  }
  if (protocol.supersedes !== undefined && protocol.supersedes !== null) {
    if (String(protocol.supersedesReason ?? '').trim() === '') {
      problems.push('the plan supersedes an earlier one but gives no reason')
    } else {
      notes.push(`plan supersedes an earlier version: ${protocol.supersedesReason}`)
    }
  }

  return {
    ok: problems.length === 0,
    problems,
    notes: [...new Set(notes)],
    protocolSha256: sha256OfFile(protocolPath),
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
    planned: planned.length,
    executed: planned.filter(id => done.has(id)).length,
    exploratory: log.filter(entry => !planned.includes(String(entry?.queryId ?? ''))).length,
  }
}
