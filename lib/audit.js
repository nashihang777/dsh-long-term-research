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
import { templateAdherence } from './templates.js'
import { verifyChartBudget } from './chart-budget.js'
import { verifyRetrievalProtocol } from './search-protocol.js'
import {
  LOOP_COMPARE_SKILL,
  LOOP_STORE_SKILL,
  validateLoopCompareRecord,
  validateStoredTemplateReceipt,
} from './loop.js'

const TEXT_EXTENSIONS = new Set(['.md', '.txt', '.json', '.csv', '.tsv', '.tex', '.bib', '.yml', '.yaml', '.log', '.html'])
const MAX_READ_BYTES = 2 * 1024 * 1024
const MIN_SUMMARY_CHARS = 20
/** Skills whose stage must produce a patent scan when the brief asked for one. */
const PATENT_SCAN_SKILLS = new Set(['rh-survey-collect', 'rh-research-lit'])
/** Skills whose deliverable is prose a reader receives, so process notes must not appear. */
const PROCESS_FREE_SKILLS = new Set(['rh-survey-write', 'rh-review-write', 'rh-report-humanize', 'rh-doc-revise'])
/** Files that count as the delivered body (never the gap ledger or logs). */
const BODY_FILE = /(REPORT|SURVEY|LITREVIEW|MANUSCRIPT|DRAFT|正文|报告|综述).*\.(md|tex|docx|txt)$/i
/** Stages that write the deliverable body, where template shape is actually judged. */
const TEMPLATE_SHAPE_SKILLS = new Set(['rh-review-write', 'rh-survey-write', 'rh-doc-revise', 'rh-report-humanize', 'rh-report-export'])
/** Phrases that are self-talk about verification, never subject matter. */
const PROCESS_PHRASES = ['待验证问题', '不作结论', '本次未接入', '缺口补核', '本次未检索']
/** Stages whose draft is expected to carry the field's formal machinery. */
const THEORY_SKILLS = new Set(['rh-review-write', 'rh-review-synthesize', 'rh-paper-write'])
/** Stage that builds the reference base. */
const REFERENCE_SKILLS = new Set(['rh-research-lit', 'rh-survey-collect'])
/** Lowest reference count for a review-shaped deliverable. */
const MIN_REFERENCES = 120
/** Lowest display-equation count for a theory-bearing review. */
const MIN_EQUATIONS = 8
/** History nodes a review introduction must carry. */
const MIN_TIMELINE_NODES = 6
/** Template sections that must appear, as a ratio. */
const TEMPLATE_THRESHOLD = 0.7
/** "本节判断" style scaffolding sentences allowed per section. */
const MAX_SECTION_VERDICTS = 1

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
export function auditStage({
  stage,
  skill,
  t,
  previous,
  entry = null,
  template = null,
  reviewShaped = false,
  loop = null,
  templateKind = null,
  templateLibrary = [],
  folder = null,
}) {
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

  // --- a review carries equations, not just prose ---------------------
  //
  // The comparison against a human review of the same topic was blunt: 34 display equations
  // there, 3 here. Prose descriptions of a mechanism cannot be recomputed, which is what makes
  // a review usable for the next researcher.
  if (THEORY_SKILLS.has(String(skill?.key ?? ''))) {
    const corpus = artifacts
      .filter(artifact => /\.(tex|md)$/i.test(String(artifact?.path ?? '')))
      .map(artifact => readTextArtifact(String(artifact.path)))
      .filter(text => text !== null)
      .join('\n')
    const display = (corpus.match(/\\begin\{equation\}|\\\[|\$\$/g) ?? []).length
    const inline = (corpus.match(/\$[^$\n]{2,}\$/g) ?? []).length
    // The floors below describe a REVIEW deliverable. A workflow that is not review-shaped
    // (W1's collection stage, for instance) legitimately has few equations and a smaller base,
    // so the same numbers are reported as a warning instead of blocking its run.
    checks.push(check(
      'equation-depth',
      t('h.audit.equationDepth'),
      display >= MIN_EQUATIONS ? 'pass' : (reviewShaped ? 'fail' : 'warn'),
      display >= MIN_EQUATIONS
        ? t('h.audit.equationOk', { count: display, inline })
        : t('h.audit.equationTooFew', { count: display, min: MIN_EQUATIONS, inline }),
    ))
    if (display < MIN_EQUATIONS) warnings.push(t('h.audit.equationTooFew', { count: display, min: MIN_EQUATIONS, inline }))

    // A timeline is what turns a topic into a field.
    const years = new Set((corpus.match(/\b(19[5-9]\d|20[0-2]\d)\b/g) ?? []))
    checks.push(check(
      'history-timeline',
      t('h.audit.historyTimeline'),
      years.size >= MIN_TIMELINE_NODES ? 'pass' : (reviewShaped ? 'fail' : 'warn'),
      years.size >= MIN_TIMELINE_NODES
        ? t('h.audit.historyOk', { count: years.size })
        : t('h.audit.historyTooFew', { count: years.size, min: MIN_TIMELINE_NODES }),
    ))
  }

  // --- the theory block exists when the draft claims formal machinery ----
  //
  // The skill asks for THEORY_BLOCKS.md (equations, symbols, conditions). Without a check the
  // file is a suggestion; with it, a review that carries equations must also say what its
  // symbols mean.
  if (THEORY_SKILLS.has(String(skill?.key ?? '')) && reviewShaped === true) {
    const block = artifacts.find(artifact => /THEORY_BLOCKS\.md$/i.test(String(artifact?.path ?? '')))
    const text = block === undefined ? '' : (readTextArtifact(String(block.path)) ?? '')
    const hasSymbols = /符号表|symbol table/i.test(text)
    const hasEquations = /\$\$|\\begin\{equation\}|\\\[/.test(text)
    checks.push(check(
      'theory-block',
      t('h.audit.theoryBlock'),
      block !== undefined && hasEquations ? 'pass' : 'fail',
      block === undefined
        ? t('h.audit.theoryBlockMissing')
        : (hasEquations
          ? t('h.audit.theoryBlockOk', { symbols: hasSymbols ? 'yes' : 'no' })
          : t('h.audit.theoryBlockNoEquation')),
    ))
  }

  // --- the reference base is a floor, not a wish ----------------------
  if (REFERENCE_SKILLS.has(String(skill?.key ?? ''))) {
    const base = artifacts
      .filter(artifact => /(\.bib$|REFERENCES?\.md$|EVIDENCE[^/\\]*\.json$)/i.test(String(artifact?.path ?? '')))
      .map(artifact => readTextArtifact(String(artifact.path)))
      .filter(text => text !== null)
      .join('\n')
    const entries = (base.match(/^\s*@\w+\{|^\s*[-*]?\s*\[?\d+[\].]/gm) ?? []).length
    checks.push(check(
      'reference-base',
      t('h.audit.referenceBase'),
      entries >= MIN_REFERENCES ? 'pass' : (reviewShaped ? 'fail' : 'warn'),
      entries >= MIN_REFERENCES
        ? t('h.audit.referenceOk', { count: entries })
        : t('h.audit.referenceTooFew', { count: entries, min: MIN_REFERENCES }),
    ))
  }

  // --- the draft follows the task's structure template ----------------
  //
  // Only the stages that write the delivered body are judged here. W9's design/collection
  // stages ship files whose names contain SURVEY (SURVEY_DESIGN.md), and checking those
  // against the report skeleton would fail for the wrong reason.
  const skillKey = String(skill?.key ?? '')
  if (TEMPLATE_SHAPE_SKILLS.has(skillKey) && template !== null && template !== undefined && Array.isArray(template.sections) && template.sections.length > 0) {
    const body = artifacts
      .filter(artifact => BODY_FILE.test(String(artifact?.path ?? '')))
      .map(artifact => readTextArtifact(String(artifact.path)))
      .filter(text => text !== null)
      .join('\n')
    const report = templateAdherence({ text: body, template, threshold: TEMPLATE_THRESHOLD })
    checks.push(check(
      'template-shape',
      t('h.audit.templateShape', { name: String(template.name ?? '') }),
      report.ok === true ? 'pass' : 'fail',
      report.ok === true
        ? t('h.audit.templateOk', { matched: report.matched, total: report.total })
        : t('h.audit.templateMissing', { list: report.missing.slice(0, 5).join('、'), ratio: Math.round(report.ratio * 100) }),
    ))
  }

  // --- loop comparison: real authorities, each round new, and a full proposal ---
  //
  // The skill text asks for this; the check makes it a gate. The round's authorities are
  // compared with the task ledger of already-used works, so "use different works next
  // time" is enforced rather than remembered.
  if (skillKey === LOOP_COMPARE_SKILL) {
    const problems = []
    const paths = artifacts.map(artifact => String(artifact?.path ?? ''))
    for (const name of ['COMPARISON.md', 'RE_RUN_DIRECTIVE.md']) {
      if (!paths.some(path => path.toLowerCase().endsWith(name.toLowerCase()))) {
        problems.push(`${name} is missing from the recorded artifacts`)
      }
    }
    const recordPath = paths.find(path => path.toLowerCase().endsWith('loop_compare.json')) ?? null
    let record = null
    if (recordPath === null) {
      problems.push('LOOP_COMPARE.json is missing from the recorded artifacts')
    } else {
      record = readTextArtifact(recordPath) === null ? null : (() => {
        try { return JSON.parse(readTextArtifact(recordPath)) } catch { return null }
      })()
      if (record === null) {
        problems.push('LOOP_COMPARE.json is not readable JSON')
      } else {
        problems.push(...validateLoopCompareRecord(record, {
          round: Number(loop?.round ?? 0) + 1,
          usedReferences: Array.isArray(loop?.usedReferences) ? loop.usedReferences : [],
          expectedKind: templateKind,
          // Full-text files are verified on disk: conventions are not evidence.
          folder,
          // How many candidate works this round may try for a readable full text.
          fullTextAttemptLimit: Number(loop?.fullTextAttemptLimit) > 0 ? Number(loop.fullTextAttemptLimit) : null,
        }))
      }
    }
    checks.push(check(
      'loop-compare',
      t('h.audit.loopCompare'),
      problems.length === 0 ? 'pass' : 'fail',
      problems.length === 0
        ? t('h.audit.loopCompareOk', {
          works: Array.isArray(record?.authoritativeWorks) ? record.authoritativeWorks.length : 0,
          deficiencies: Array.isArray(record?.deficiencies) ? record.deficiencies.length : 0,
          angles: Array.isArray(record?.innovationAngles) ? record.innovationAngles.length : 0,
          sections: Array.isArray(record?.proposedTemplate?.sections) ? record.proposedTemplate.sections.length : 0,
        })
        : t('h.audit.loopCompareFail', { list: problems.slice(0, 6).join('; ') }),
    ))
    if (problems.length > 0) warnings.push(t('h.audit.loopCompareFail', { list: problems.slice(0, 6).join('; ') }))
  }

  // --- auto-store: the template is really in the library and carries its five marks ---
  if (skillKey === LOOP_STORE_SKILL) {
    const problems = []
    const receiptPath = artifacts
      .map(artifact => String(artifact?.path ?? ''))
      .find(path => path.toLowerCase().endsWith('template_stored.json')) ?? null
    let receipt = null
    if (receiptPath === null) {
      problems.push('TEMPLATE_STORED.json is missing from the recorded artifacts')
    } else {
      const text = readTextArtifact(receiptPath)
      try { receipt = text === null ? null : JSON.parse(text) } catch { receipt = null }
      if (receipt === null) problems.push('TEMPLATE_STORED.json is not readable JSON')
    }
    if (receipt !== null) {
      const round = Number(loop?.round ?? 0) + 1
      const templateId = String(receipt.templateId ?? receipt.template?.id ?? '')
      const libraryRecord = (Array.isArray(templateLibrary) ? templateLibrary : [])
        .find(item => String(item?.id ?? '') === templateId) ?? null
      if (templateId === '') problems.push('TEMPLATE_STORED.json has no templateId')
      if (libraryRecord === null) {
        problems.push('the template id is not present in the template library')
      } else {
        if (libraryRecord.source !== 'loop') problems.push('the stored template is not marked as loop-generated')
        if (String(libraryRecord.sourceTaskId ?? '') === '' || String(libraryRecord.sourceWorkflowKey ?? '') === ''
          || !Number.isFinite(Number(libraryRecord.sourceRound))) {
          problems.push('the stored template is missing sourceTaskId/sourceWorkflowKey/sourceRound')
        }
        const sections = Array.isArray(libraryRecord.sections) ? libraryRecord.sections : []
        if (sections.length < 3) problems.push('the stored template has fewer than 3 sections')
        if (sections.some(section => typeof section?.required !== 'boolean')) {
          problems.push('the stored template sections must carry a boolean required flag')
        }
      }
      problems.push(...validateStoredTemplateReceipt({
        receipt,
        round,
        storedTemplates: Array.isArray(loop?.storedTemplates) ? loop.storedTemplates : [],
        metadataOf: libraryRecord ?? receipt.template ?? receipt,
        // Deep parse (genres, analysis, per-section argumentation) must have survived
        // storage: a structure-only template is not what this round was asked to store.
        templateRecord: libraryRecord,
      }))
    }
    checks.push(check(
      'template-stored',
      t('h.audit.templateStored'),
      problems.length === 0 ? 'pass' : 'fail',
      problems.length === 0
        ? t('h.audit.templateStoredOk', {
          name: String(receipt?.template?.name ?? receipt?.name ?? ''),
          id: String(receipt?.templateId ?? receipt?.template?.id ?? ''),
        })
        : t('h.audit.templateStoredFail', { list: problems.slice(0, 6).join('; ') }),
    ))
    if (problems.length > 0) warnings.push(t('h.audit.templateStoredFail', { list: problems.slice(0, 6).join('; ') }))
  }

  // --- scaffolding sentences: at most one verdict per section ----------
  if (String(skill?.key ?? '') === 'rh-report-humanize') {
    const bodies = artifacts
      .filter(artifact => BODY_FILE.test(String(artifact?.path ?? '')))
      .map(artifact => readTextArtifact(String(artifact.path)))
      .filter(text => text !== null)
    const problems = []
    for (const text of bodies) {
      // Split on headings so each section is measured on its own.
      const sections = String(text).split(/\n(?=#{1,4}\s)/)
      for (const section of sections) {
        const hits = (section.match(/本节判断|本节结论|笔者认为/g) ?? []).length
        if (hits > MAX_SECTION_VERDICTS) problems.push(hits)
      }
    }
    const worst = problems.length === 0 ? 0 : Math.max(...problems)
    checks.push(check(
      'section-scaffolding',
      t('h.audit.sectionScaffolding'),
      problems.length === 0 ? 'pass' : 'fail',
      problems.length === 0
        ? t('h.audit.sectionScaffoldingOk', { max: MAX_SECTION_VERDICTS })
        : t('h.audit.sectionScaffoldingFail', { count: problems.length, worst, max: MAX_SECTION_VERDICTS }),
    ))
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
