/**
 * Deterministic audit for one finished stage.
 *
 * Everything here is mechanical on purpose: the point of separating `done` from
 * `accepted` is that "I finished it" is a claim and "the artifacts survive a
 * machine check" is evidence. Nothing in this file calls a model.
 *
 * Checks:
 *   - artifact-exists   every recorded path exists and is a non-empty file
 *   - artifact-fresh    sha256 matches the one recorded at the previous audit
 *   - summary-present   the summary is long enough to say what happened
 *   - numbers-traceable every number in the summary appears in a text artifact
 *   - skill-assertions  the stage's skill declares 3–6 acceptance assertions
 *   - retrieval-protocol when the stage ships RETRIEVAL_PROTOCOL.json: the plan uses
 *                       enough distinct query strategies across enough channels, ran
 *                       to measured saturation, and merged duplicates with recorded
 *                       reasons (see lib/search-protocol.js)
 *   - chart-budget      when the stage ships CHART_BUDGET.json: the figure and table
 *                       count matches the declared proportion of the argument volume,
 *                       with the 2+2 floor, and every chart points at real evidence
 *   - export-links      when the stage ships EXPORT_MANIFEST.json: both variants exist
 *                       in all three formats and every reference link survived in
 *                       LaTeX, PDF and docx (see lib/export-verify.js)
 *   - patent-coverage   when the brief asked for a patent scan, PATENTS.md exists and
 *                       carries numbers, dates and a relationship verdict per row
 *   - body-clean        the delivered body must not carry process notes ("待验证问题",
 *                       "不作结论", …); those live in GAPS.md and are referenced by id
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname } from 'node:path'
import { findManifest, verifyExportBundle } from './export-verify.js'
import { verifyChartBudget } from './chart-budget.js'
import { verifyRetrievalProtocol } from './search-protocol.js'

const TEXT_EXTENSIONS = new Set(['.md', '.txt', '.json', '.csv', '.tsv', '.tex', '.bib', '.yml', '.yaml', '.log', '.html'])
const MAX_READ_BYTES = 2 * 1024 * 1024
const MIN_SUMMARY_CHARS = 20
/** Skills whose stage must produce a patent scan when the brief asked for one. */
const PATENT_SCAN_SKILLS = new Set(['rh-survey-collect', 'rh-research-lit'])
/** Skills whose deliverable is prose a reader receives, so process notes must not appear. */
const PROCESS_FREE_SKILLS = new Set(['rh-survey-write', 'rh-review-write', 'rh-report-humanize', 'rh-doc-revise'])
/** Files that count as the delivered body (never the gap ledger or logs). */
const BODY_FILE = /(REPORT|SURVEY|LITREVIEW|MANUSCRIPT|DRAFT|正文|报告|综述).*\.(md|tex|docx|txt)$/i
/** Phrases that are self-talk about verification, never subject matter. */
const PROCESS_PHRASES = ['待验证问题', '不作结论', '本次未接入', '缺口补核', '本次未检索']

export function sha256File(path) {
  try {
    const size = statSync(path).size
    if (size > MAX_READ_BYTES) return { ok: false, hash: null, size, reason: 'too-large' }
    const hash = createHash('sha256').update(readFileSync(path)).digest('hex')
    return { ok: true, hash, size, reason: null }
  } catch {
    return { ok: false, hash: null, size: 0, reason: 'unreadable' }
  }
}

/** Numbers with at least two digits, ignoring things like "1." list markers. */
function numbersIn(text) {
  const out = new Set()
  for (const match of String(text ?? '').matchAll(/(?<![\w.])(\d{1,3}(?:[.,]\d{3})+|\d+(?:\.\d+)?)(?![\w])/g)) {
    const raw = match[1].replace(/,/g, '')
    if (raw.length >= 2) out.add(raw)
  }
  return [...out]
}

function readTextArtifact(path) {
  const ext = extname(path).toLowerCase()
  if (!TEXT_EXTENSIONS.has(ext)) return null
  try {
    if (statSync(path).size > MAX_READ_BYTES) return null
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

function check(id, label, status, detail) {
  return { id, label, status, detail }
}

/**
 * Audit one stage. Mutates `stage.artifacts[].sha256` only through the returned
 * `hashes` map, so the caller decides when to persist.
 */
export function auditStage({ stage, skill, t, previous, entry = null }) {
  const checks = []
  const warnings = []
  const stale = []
  const artifacts = Array.isArray(stage?.artifacts) ? stage.artifacts : []
  const hashes = {}

  // --- artifacts exist ----------------------------------------------------
  const missing = []
  const empty = []
  for (const artifact of artifacts) {
    const path = String(artifact?.path ?? '')
    if (path === '') continue
    if (!existsSync(path)) { missing.push(path); continue }
    try {
      if (statSync(path).size === 0) empty.push(path)
    } catch {
      missing.push(path)
    }
  }
  if (artifacts.length === 0) {
    checks.push(check('artifact-exists', t('h.audit.artifactExists'), 'fail', t('h.audit.artifactNone')))
    warnings.push(t('h.audit.artifactNoneWarning'))
  } else if (missing.length > 0 || empty.length > 0) {
    const parts = []
    if (missing.length > 0) parts.push(t('h.audit.artifactMissing', { list: missing.join(', ') }))
    if (empty.length > 0) parts.push(t('h.audit.artifactEmpty', { list: empty.join(', ') }))
    checks.push(check('artifact-exists', t('h.audit.artifactExists'), 'fail', parts.join('; ')))
  } else {
    checks.push(check('artifact-exists', t('h.audit.artifactExists'), 'pass', t('h.audit.artifactOk', { count: artifacts.length })))
  }

  // --- artifacts unchanged since the previous audit -----------------------
  for (const artifact of artifacts) {
    const path = String(artifact?.path ?? '')
    if (path === '' || !existsSync(path)) continue
    const result = sha256File(path)
    if (result.hash !== null) hashes[path] = result.hash
    const prior = artifact?.sha256
    if (typeof prior === 'string' && prior !== '' && result.hash !== null && prior !== result.hash) {
      stale.push({ path, previous: prior, current: result.hash })
    }
  }
  checks.push(check(
    'artifact-fresh',
    t('h.audit.artifactFresh'),
    stale.length === 0 ? 'pass' : 'warn',
    stale.length === 0
      ? t('h.audit.artifactFreshOk')
      : t('h.audit.artifactStale', { list: stale.map(item => item.path).join(', ') }),
  ))
  if (stale.length > 0) warnings.push(t('h.audit.artifactStaleWarning'))

  // --- summary ------------------------------------------------------------
  const summary = String(stage?.summary ?? '').trim()
  checks.push(check(
    'summary-present',
    t('h.audit.summaryPresent'),
    summary.length >= MIN_SUMMARY_CHARS ? 'pass' : 'fail',
    summary.length >= MIN_SUMMARY_CHARS
      ? t('h.audit.summaryOk', { count: summary.length })
      : t('h.audit.summaryTooShort', { count: summary.length, min: MIN_SUMMARY_CHARS }),
  ))

  // --- numbers in the summary can be found in a text artifact -------------
  const numbers = numbersIn(summary)
  if (numbers.length === 0) {
    checks.push(check('numbers-traceable', t('h.audit.numbersTraceable'), 'pass', t('h.audit.numbersNone')))
  } else {
    const corpus = artifacts
      .map(artifact => readTextArtifact(String(artifact?.path ?? '')))
      .filter(text => text !== null)
      .join('\n')
    if (corpus === '') {
      checks.push(check('numbers-traceable', t('h.audit.numbersTraceable'), 'warn', t('h.audit.numbersNoTextArtifact', { count: numbers.length })))
      warnings.push(t('h.audit.numbersNoTextArtifact', { count: numbers.length }))
    } else {
      const lost = numbers.filter(number => !corpus.includes(number))
      const ratio = 1 - lost.length / numbers.length
      const status = lost.length === 0 ? 'pass' : (ratio >= 0.8 ? 'warn' : 'fail')
      checks.push(check(
        'numbers-traceable',
        t('h.audit.numbersTraceable'),
        status,
        lost.length === 0
          ? t('h.audit.numbersOk', { count: numbers.length })
          : t('h.audit.numbersLost', { list: lost.slice(0, 8).join(', '), count: lost.length }),
      ))
      if (lost.length > 0) warnings.push(t('h.audit.numbersLost', { list: lost.slice(0, 8).join(', '), count: lost.length }))
    }
  }

  // --- the skill ships machine-checkable assertions -----------------------
  const content = String(skill?.content ?? '')
  const body = content.split('## 验收断言')[1] ?? ''
  const declared = body.split('\n## ')[0].split('\n').filter(line => line.trim().startsWith('- ')).length
  checks.push(check(
    'skill-assertions',
    t('h.audit.skillAssertions'),
    declared >= 3 ? 'pass' : 'warn',
    declared >= 3
      ? t('h.audit.skillAssertionsOk', { count: declared })
      : t('h.audit.skillAssertionsFew', { count: declared }),
  ))
  if (declared < 3) warnings.push(t('h.audit.skillAssertionsFew', { count: declared }))

  // --- retrieval coverage: many queries, saturation, real dedupe --------
  //
  // The complaint this answers: two runs of the same topic produced different corpora
  // because each invented its own search strings, so a reader cannot tell "nothing
  // more exists" from "we stopped looking". The plan is frozen and reused; the log
  // proves saturation; the dedupe record proves the same fact was not counted three
  // times because it arrived as a preprint, a paper and a news item.
  const artifactPaths = artifacts.map(artifact => String(artifact?.path ?? ''))
  const protocolPath = artifactPaths.find(path => path !== '' && path.endsWith('RETRIEVAL_PROTOCOL.json') && existsSync(path)) ?? null
  if (protocolPath !== null) {
    const dir = protocolPath.slice(0, Math.max(protocolPath.lastIndexOf('/'), protocolPath.lastIndexOf('\\')) + 1)
    const findNear = name => {
      const direct = artifactPaths.find(path => path.endsWith(name) && existsSync(path))
      if (direct !== undefined) return direct
      const beside = `${dir}${name}`
      return existsSync(beside) ? beside : null
    }
    let report = null
    try {
      report = verifyRetrievalProtocol({
        protocolPath,
        logPath: findNear('SEARCH_LOG.jsonl'),
        dedupePath: findNear('DEDUPE.json'),
        evidencePath: findNear('EVIDENCE.json'),
      })
    } catch (error) {
      report = { ok: false, problems: [String(error?.message ?? error)] }
    }
    checks.push(check(
      'retrieval-protocol',
      t('h.audit.retrievalProtocol'),
      report.ok === true ? 'pass' : 'fail',
      report.ok === true
        ? t('h.audit.retrievalProtocolOk', {
          queries: report.saturation?.totalQueries ?? 0,
          items: report.saturation?.finalTotal ?? 0,
          strategies: (report.strategies ?? []).length,
        })
        : t('h.audit.retrievalProtocolFail', { list: report.problems.slice(0, 6).join('; ') }),
    ))
    if (report.ok !== true) warnings.push(t('h.audit.retrievalProtocolFail', { list: report.problems.slice(0, 6).join('; ') }))
  }

  // --- the chart budget is arithmetic, so check the arithmetic ------------
  //
  // The rule is a proportion of the argument volume with a floor, and the two ways to
  // cheat it are to invent chart data or to pad the argument with extra conclusions.
  // The first is caught by requiring evidence ids that exist in the declared universe;
  // the second by hash-comparing the conclusion list against the stage that wrote it.
  const budgetPath = artifacts
    .map(artifact => String(artifact?.path ?? ''))
    .find(path => path !== '' && path.endsWith('CHART_BUDGET.json') && existsSync(path)) ?? null
  if (budgetPath !== null) {
    const argumentMapPath = artifacts
      .map(artifact => String(artifact?.path ?? ''))
      .find(path => path !== '' && path.endsWith('ARGUMENT_MAP.json') && existsSync(path)) ?? null
    let report = null
    try {
      report = verifyChartBudget(budgetPath, { argumentMapPath })
    } catch (error) {
      report = { ok: false, problems: [String(error?.message ?? error)] }
    }
    checks.push(check(
      'chart-budget',
      t('h.audit.chartBudget'),
      report.ok === true ? 'pass' : 'fail',
      report.ok === true
        ? t('h.audit.chartBudgetOk', {
          charts: report.charts,
          figures: report.figures,
          tables: report.tables,
          quantity: report.computed.quantity,
        })
        : t('h.audit.chartBudgetFail', { list: report.problems.slice(0, 6).join('; ') }),
    ))
    if (report.ok !== true) warnings.push(t('h.audit.chartBudgetFail', { list: report.problems.slice(0, 6).join('; ') }))
  }

  // --- export bundles get their links verified, not just promised ----------
  //
  // A reference that is clickable in the PDF but plain text in the docx is exactly the
  // failure a reader hits, so this runs on the real files: `\href` in the source,
  // link annotations in the PDF, external relationships in the docx. Only stages that
  // ship a manifest are checked, so every other stage keeps its five checks.
  const manifestPath = findManifest(artifacts.map(artifact => String(artifact?.path ?? '')))
  if (manifestPath !== null) {
    let report = null
    try {
      report = verifyExportBundle(manifestPath)
    } catch (error) {
      report = { ok: false, problems: [String(error?.message ?? error)] }
    }
    checks.push(check(
      'export-links',
      t('h.audit.exportLinks'),
      report.ok === true ? 'pass' : 'fail',
      report.ok === true
        ? t('h.audit.exportLinksOk', {
          total: report.citations.total,
          withUrl: report.citations.withUrl,
        })
        : t('h.audit.exportLinksFail', { list: report.problems.slice(0, 6).join('; ') }),
    ))
    if (report.ok !== true) warnings.push(t('h.audit.exportLinksFail', { list: report.problems.slice(0, 6).join('; ') }))
  }

  // --- patent scan, when the brief asked for one ------------------------
  //
  // The entry input is a yes/no the user filled in. Without this check, "需要" was a wish:
  // the stage could pass while producing no patent evidence at all.
  const wantsPatents = String(entry?.patentScan ?? '').trim() === '需要'
  if (wantsPatents && PATENT_SCAN_SKILLS.has(String(skill?.key ?? ''))) {
    const patents = artifacts.find(artifact => /(^|[\\/])PATENTS\.md$/i.test(String(artifact?.path ?? '')))
    if (patents === undefined) {
      checks.push(check(
        'patent-coverage',
        t('h.audit.patentCoverage'),
        'fail',
        t('h.audit.patentMissing'),
      ))
    } else {
      const text = readTextArtifact(String(patents.path)) ?? ''
      const rows = text.split(/\r?\n/).filter(line => /\|/.test(line) && /(CN|US|EP|WO|JP|KR)\s*\d/i.test(line))
      const dated = /20\d{2}[-年/]\d{1,2}/.test(text)
      const relation = /同技术路线|相邻路线|已商品化|无关/.test(text)
      const problems = []
      if (rows.length === 0) problems.push(t('h.audit.patentNoRows'))
      if (!dated) problems.push(t('h.audit.patentNoDate'))
      if (!relation) problems.push(t('h.audit.patentNoRelation'))
      checks.push(check(
        'patent-coverage',
        t('h.audit.patentCoverage'),
        problems.length === 0 ? 'pass' : 'fail',
        problems.length === 0
          ? t('h.audit.patentOk', { count: rows.length })
          : problems.join('; '),
      ))
      if (problems.length > 0) warnings.push(problems.join('; '))
    }
  }

  // --- the delivered body carries conclusions, not process notes ---------
  //
  // These phrases are the model talking to itself about what it could not verify. They
  // belong in GAPS.md, with ids the body can reference. Only substantive documents are
  // scanned, and only for phrases that cannot be subject matter: "人才缺口" is content,
  // "缺口补核" is process.
  if (PROCESS_FREE_SKILLS.has(String(skill?.key ?? ''))) {
    const scanned = []
    const hits = []
    for (const artifact of artifacts) {
      const path = String(artifact?.path ?? '')
      if (!BODY_FILE.test(path) || !TEXT_EXTENSIONS.has(extname(path).toLowerCase())) continue
      const text = readTextArtifact(path)
      if (text === null) continue
      scanned.push(path)
      for (const phrase of PROCESS_PHRASES) {
        if (text.includes(phrase)) hits.push(`${path}:「${phrase}」`)
      }
    }
    checks.push(check(
      'body-clean',
      t('h.audit.bodyClean'),
      hits.length === 0 ? 'pass' : 'fail',
      hits.length === 0
        ? t('h.audit.bodyCleanOk', { count: scanned.length })
        : t('h.audit.bodyCleanFail', { list: [...new Set(hits)].slice(0, 4).join('; ') }),
    ))
    if (hits.length > 0) warnings.push(t('h.audit.bodyCleanFail', { list: [...new Set(hits)].slice(0, 4).join('; ') }))
  }

  const fail = checks.filter(item => item.status === 'fail')
  return {
    ok: fail.length === 0,
    checks,
    warnings: [...new Set(warnings)],
    stale,
    hashes,
    declaredAssertions: declared,
  }
}
