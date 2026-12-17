/**
 * Loop comparison (W9/W10) shared vocabulary and deterministic validation.
 *
 * The loop stage pair is appended to the survey and literature-review workflows:
 *   rh-loop-compare       — find authoritative reviews/reports, compare, propose a template
 *   rh-template-autostore — validate the five metadata marks and store the template
 *
 * Both the Host (service) and the deterministic audit need the same rules for "the same
 * authority counts as a repeat" and for the required fields, so they live here instead of
 * being re-implemented twice with subtly different normalisation.
 *
 * The comparison is against the ORIGINAL full text, not against metadata. Every selected
 * authority therefore has to ship: (a) the downloaded original file, (b) a readable text
 * extraction of it, and (c) at least one verbatim quote from that text used as evidence
 * in a deficiency or template difference. The checks below verify the files exist, their
 * hashes match, the text is long enough not to be an abstract, and each quote can be
 * found in the referenced work's own text — mechanically, without a model.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'

export const LOOP_COMPARE_SKILL = 'rh-loop-compare'
export const LOOP_STORE_SKILL = 'rh-template-autostore'
export const LOOP_SKILLS = new Set([LOOP_COMPARE_SKILL, LOOP_STORE_SKILL])
export const LOOP_STAGE_KEYS = [LOOP_COMPARE_SKILL, LOOP_STORE_SKILL]
export const LOOP_DEFAULT_MAX_ROUNDS = 2
export const LOOP_MAX_ROUNDS_LIMIT = 10
/** How many candidate works one comparison round may try to get a readable full text for. */
export const LOOP_FULLTEXT_ATTEMPTS_DEFAULT = 10
export const LOOP_FULLTEXT_ATTEMPTS_LIMIT = 100
export const TEMPLATE_KINDS = ['review', 'survey', 'both']
export const TEMPLATE_METADATA_FIELDS = ['topics', 'sourceReports', 'applicableProblems', 'keywords', 'tags']
/** Non-space characters a text extraction of an original must have to count as full text. */
export const LOOP_FULLTEXT_MIN_CHARS = 2500
/** Characters a verbatim quote must have before it can serve as evidence. */
export const LOOP_MIN_QUOTE_CHARS = 12

function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/** True when `target` sits inside `parentDir` (both resolved; equal is not inside). */
function isInside(parentDir, target) {
  const rel = relative(resolve(parentDir), resolve(target))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/** Whitespace-collapsed lower-case text used to compare a quote with the full text. */
export function loopQuoteKey(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
}

/** One stable identity for a work: DOI first, then arXiv id, URL, normalised title. */
export function loopReferenceKey(work) {
  const raw = work !== null && typeof work === 'object' ? work : {}
  const doi = String(raw.doi ?? '').trim().toLowerCase().replace(/^https?:\/\/doi\.org\//, '')
  if (doi !== '') return `doi:${doi}`
  const arxiv = String(raw.arxivId ?? raw.arxiv ?? '').trim().toLowerCase().replace(/^arxiv:/, '')
  if (arxiv !== '') return `arxiv:${arxiv}`
  const url = String(raw.url ?? raw.link ?? '').trim().toLowerCase()
    .replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '')
  if (url !== '') return `url:${url}`
  const title = String(raw.title ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
  return title === '' ? '' : `title:${title}`
}

/** Required fields of the five-marks metadata block on a loop-generated template. */
export function missingTemplateMetadata(template) {
  const missing = []
  const source = template !== null && typeof template === 'object' ? template : {}
  for (const field of TEMPLATE_METADATA_FIELDS) {
    const values = Array.isArray(source[field])
      ? source[field].map(item => String(item ?? '').trim()).filter(Boolean)
      : []
    if (values.length === 0) missing.push(field)
  }
  return missing
}

/** The three shares of a text / figure / table ratio. */
export const VISUAL_RATIO_KEYS = ['text', 'figures', 'tables']

/**
 * A visual ratio is `{ text, figures, tables }` with shares in [0, 1] that add up to 1
 * (±0.05 for rounding). The authoritative parse records what portion of a section (or of
 * the whole document) is running text, figures and tables; a template without it has
 * lost the shape of the argument it was derived from.
 */
export function validateVisualRatio(value, label) {
  const problems = []
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return [`${label} must be an object {text, figures, tables}`]
  }
  const parts = {}
  for (const key of VISUAL_RATIO_KEYS) {
    const number = Number(value[key])
    if (!Number.isFinite(number) || number < 0 || number > 1) {
      problems.push(`${label}.${key} must be a number between 0 and 1`)
    } else {
      parts[key] = number
    }
  }
  if (Object.keys(parts).length === VISUAL_RATIO_KEYS.length) {
    const sum = parts.text + parts.figures + parts.tables
    if (Math.abs(sum - 1) > 0.05) {
      problems.push(`${label}.text+figures+tables should sum to 1 (got ${sum.toFixed(3)})`)
    }
  }
  return problems
}

/**
 * Deep parse of an authoritative work, carried by a loop-generated template:
 *   - genres: report categories the template suits (industry research, public-opinion
 *     monitoring, user personas, …); the space is open-ended.
 *   - analysis.overallLogic / analysis.conclusionPath / analysis.visualRatio
 *   - every section: argumentPath, dataSources, argumentResult, visualRatio
 * Structure alone (titles and intents) is no longer enough for a generated template.
 */
export function validateTemplateDeep(template, prefix = 'proposedTemplate') {
  const problems = []
  if (template === null || typeof template !== 'object' || Array.isArray(template)) {
    return [`${prefix} must be a JSON object`]
  }
  const genres = Array.isArray(template.genres) ? template.genres : []
  if (genres.length === 0 || genres.some(item => String(item ?? '').trim() === '')) {
    problems.push(`${prefix}.genres must be a non-empty array of report categories`)
  }
  const analysis = template.analysis
  if (analysis === null || typeof analysis !== 'object' || Array.isArray(analysis)) {
    problems.push(`${prefix}.analysis must be an object {overallLogic, conclusionPath, visualRatio}`)
  } else {
    if (String(analysis.overallLogic ?? '').trim() === '') {
      problems.push(`${prefix}.analysis.overallLogic is empty (整体分析思路)`)
    }
    if (String(analysis.conclusionPath ?? '').trim() === '') {
      problems.push(`${prefix}.analysis.conclusionPath is empty (整体结论的论证路径)`)
    }
    problems.push(...validateVisualRatio(analysis.visualRatio, `${prefix}.analysis.visualRatio`))
  }
  // Presentation layer learned from the authoritative originals: how a human report
  // opens, how it titles and closes chapters, how it uses charts and how it writes
  // recommendations. A template that stores only section names loses this.
  const expression = template.expression
  if (expression === null || typeof expression !== 'object' || Array.isArray(expression)) {
    problems.push(`${prefix}.expression must be an object (表达层解析：前置结构/摘要/章节小结/标题风格/每页结构/图表风格/建议风格/来源风格)`)
  } else {
    const frontMatter = Array.isArray(expression.frontMatter) ? expression.frontMatter : []
    if (frontMatter.length === 0 || frontMatter.some(item => String(item ?? '').trim() === '')) {
      problems.push(`${prefix}.expression.frontMatter must be a non-empty array (封面/报告说明/目录/数据口径等前置结构)`)
    }
    if (typeof expression.hasExecutiveSummary !== 'boolean') {
      problems.push(`${prefix}.expression.hasExecutiveSummary must be true or false`)
    }
    if (typeof expression.hasChapterSummary !== 'boolean') {
      problems.push(`${prefix}.expression.hasChapterSummary must be true or false`)
    }
    for (const field of ['titleStyle', 'pagePattern', 'recommendationStyle', 'sourceStyle']) {
      if (String(expression[field] ?? '').trim() === '') {
        problems.push(`${prefix}.expression.${field} is empty`)
      }
    }
    const chartStyle = Array.isArray(expression.chartStyle) ? expression.chartStyle : []
    if (chartStyle.length === 0 || chartStyle.some(item => String(item ?? '').trim() === '')) {
      problems.push(`${prefix}.expression.chartStyle must be a non-empty array (图型/标注/行动标题/来源行等)`)
    }
  }
  const sections = Array.isArray(template.sections) ? template.sections : []
  sections.forEach((section, index) => {
    const label = `${prefix}.sections[${index}]`
    if (String(section?.argumentPath ?? '').trim() === '') {
      problems.push(`${label}.argumentPath is empty (本节论证路径)`)
    }
    const sources = Array.isArray(section?.dataSources) ? section.dataSources : []
    if (sources.length === 0 || sources.some(item => String(item ?? '').trim() === '')) {
      problems.push(`${label}.dataSources must be a non-empty array (本节论证数据来源)`)
    }
    if (String(section?.argumentResult ?? '').trim() === '') {
      problems.push(`${label}.argumentResult is empty (本节论证结果)`)
    }
    problems.push(...validateVisualRatio(section?.visualRatio, `${label}.visualRatio`))
  })
  return problems
}

/**
 * Validate the proposed template inside LOOP_COMPARE.json.
 *
 * `expectedKind` is supplied by the Host (review for W10, survey for W9). A template
 * that declares the wrong kind would audit a survey report against review sections.
 */
export function validateTemplateProposal(proposal, { expectedKind = null } = {}) {
  const problems = []
  if (proposal === null || typeof proposal !== 'object' || Array.isArray(proposal)) {
    return ['proposedTemplate must be a JSON object']
  }
  if (String(proposal.name ?? '').trim() === '') problems.push('proposedTemplate.name is empty')
  const kind = String(proposal.kind ?? '').trim()
  if (!TEMPLATE_KINDS.includes(kind)) problems.push('proposedTemplate.kind must be review, survey or both')
  if (expectedKind !== null && expectedKind !== undefined && kind !== expectedKind) {
    problems.push(`proposedTemplate.kind should be ${expectedKind}, got ${kind || 'empty'}`)
  }
  const sections = Array.isArray(proposal.sections) ? proposal.sections : []
  if (sections.length < 3) problems.push('proposedTemplate.sections needs at least 3 entries')
  sections.forEach((section, index) => {
    if (String(section?.title ?? '').trim() === '') problems.push(`proposedTemplate.sections[${index}] has no title`)
    if (String(section?.intent ?? '').trim() === '') problems.push(`proposedTemplate.sections[${index}] has no intent`)
  })
  const missing = missingTemplateMetadata(proposal.metadata)
  for (const field of missing) problems.push(`proposedTemplate.metadata.${field} must be a non-empty array`)
  problems.push(...validateTemplateDeep(proposal, 'proposedTemplate'))
  return problems
}

/**
 * Check one authority's full-text record: the downloaded original, the readable
 * extraction, their hashes, and that the extraction is real full text rather than an abstract.
 * Returns the extracted text (or null) so later checks can look quotes up in it.
 */
function validateFullText(work, index, folder) {
  const problems = []
  const label = `authoritativeWorks[${index}]`
  const full = work?.fullText
  if (full === null || typeof full !== 'object' || Array.isArray(full)) {
    return { problems: [`${label} has no fullText: 必须先下载原文并落盘，只有题名/摘要不计入比对`], text: null }
  }
  const textPath = String(full.textPath ?? '').trim()
  const originalPath = String(full.originalPath ?? '').trim()
  if (textPath === '') problems.push(`${label}.fullText.textPath is empty (原文抽取出的可读文本路径)`)
  if (originalPath === '') problems.push(`${label}.fullText.originalPath is empty (下载的原文文件路径)`)
  if (String(full.retrievedAt ?? '').trim() === '') problems.push(`${label}.fullText.retrievedAt is empty (取回时间)`)
  if (String(full.textSha256 ?? '').trim() === '') problems.push(`${label}.fullText.textSha256 is empty`)
  if (String(full.originalSha256 ?? '').trim() === '') problems.push(`${label}.fullText.originalSha256 is empty`)
  if (Number(full.chars) <= 0) problems.push(`${label}.fullText.chars must be the extracted text length`)
  if (folder !== null && folder !== undefined && String(folder).trim() !== '') {
    const loopDir = resolve(String(folder), '.research', 'loop')
    for (const [field, value] of [['textPath', textPath], ['originalPath', originalPath]]) {
      if (value === '') continue
      if (!isAbsolute(value) || !isInside(loopDir, value)) {
        problems.push(`${label}.fullText.${field} must be an absolute path inside the task's .research/loop directory`)
      }
    }
  }
  let text = null
  if (textPath !== '') {
    if (!existsSync(textPath)) {
      problems.push(`${label}.fullText.textPath file is missing: ${textPath}`)
    } else {
      try {
        if (!statSync(textPath).isFile()) {
          problems.push(`${label}.fullText.textPath is not a file`)
        } else {
          const bytes = readFileSync(textPath)
          text = bytes.toString('utf8')
          if (String(full.textSha256 ?? '').trim() !== '' && sha256Bytes(bytes) !== String(full.textSha256).trim().toLowerCase()) {
            problems.push(`${label} full text sha256 does not match fullText.textSha256 (文本被改动或哈希填错)`)
          }
          if (Number(full.chars) !== text.length) {
            problems.push(`${label}.fullText.chars should be ${text.length}, got ${String(full.chars)}`)
          }
          const compact = text.replace(/\s+/g, '')
          if (compact.length < LOOP_FULLTEXT_MIN_CHARS) {
            problems.push(`${label} full text has only ${compact.length} non-space chars (< ${LOOP_FULLTEXT_MIN_CHARS}); 摘要级内容不算原文`)
          }
        }
      } catch (error) {
        problems.push(`${label}.fullText.textPath is unreadable: ${String(error?.message ?? error)}`)
      }
    }
  }
  if (originalPath !== '') {
    if (!existsSync(originalPath)) {
      problems.push(`${label}.fullText.originalPath file is missing: ${originalPath}`)
    } else {
      try {
        const stat = statSync(originalPath)
        if (!stat.isFile() || stat.size <= 0) {
          problems.push(`${label}.fullText.originalPath must be a non-empty file`)
        } else if (String(full.originalSha256 ?? '').trim() !== ''
          && sha256Bytes(readFileSync(originalPath)) !== String(full.originalSha256).trim().toLowerCase()) {
          problems.push(`${label} original file sha256 does not match fullText.originalSha256 (原文被改动或哈希填错)`)
        }
      } catch (error) {
        problems.push(`${label}.fullText.originalPath is unreadable: ${String(error?.message ?? error)}`)
      }
    }
  }
  return { problems, text }
}

/**
 * Check one evidence entry: a reference to a selected work, a locator in that work, and a
 * verbatim quote that must appear in the work's own extracted full text. A verified quote
 * adds the work to `cited`, which is how "every downloaded text was actually compared" is
 * enforced. A missing full text (already reported) cannot verify a quote.
 */
function validateEvidence(evidence, label, workTexts, cited) {
  const problems = []
  if (evidence === null || typeof evidence !== 'object' || Array.isArray(evidence)) {
    return [`${label} needs an evidence object {workId, locator, quote} pointing at an original passage`]
  }
  const workId = String(evidence.workId ?? '').trim()
  if (workId === '') problems.push(`${label}.evidence.workId is empty`)
  else if (!workTexts.has(workId)) problems.push(`${label}.evidence.workId "${workId}" is not one of authoritativeWorks`)
  if (String(evidence.locator ?? '').trim() === '') problems.push(`${label}.evidence.locator is empty (原文的章节/页码/段落)`)
  const quote = String(evidence.quote ?? '').trim()
  const quoteKey = loopQuoteKey(quote)
  if (quoteKey.length < LOOP_MIN_QUOTE_CHARS) {
    problems.push(`${label}.evidence.quote is too short (< ${LOOP_MIN_QUOTE_CHARS} chars) to prove the original was read`)
  } else if (workTexts.has(workId)) {
    const text = workTexts.get(workId)
    if (text === null || text === undefined) {
      problems.push(`${label}.evidence.quote cannot be verified: ${workId}'s full text is missing or unreadable`)
    } else if (!text.includes(quoteKey)) {
      problems.push(`${label}.evidence.quote was not found verbatim in ${workId}'s full text`)
    } else {
      cited.add(workId)
    }
  }
  return problems
}

/** Validate the machine-readable comparison record (LOOP_COMPARE.json). */
export function validateLoopCompareRecord(record, {
  round = null,
  usedReferences = [],
  expectedKind = null,
  folder = null,
  fullTextAttemptLimit = null,
} = {}) {
  const problems = []
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    return ['LOOP_COMPARE.json must contain a JSON object']
  }
  const value = Number(record.round)
  if (!Number.isInteger(value) || value < 1) {
    problems.push('round must be a positive integer')
  } else if (round !== null && round !== undefined && value !== Number(round)) {
    problems.push(`round should be ${round}, got ${value}`)
  }
  const works = Array.isArray(record.authoritativeWorks) ? record.authoritativeWorks : []
  if (works.length < 3) problems.push('authoritativeWorks needs at least 3 entries')
  const workTexts = new Map()
  works.forEach((work, index) => {
    if (String(work?.title ?? '').trim() === '') problems.push(`authoritativeWorks[${index}] has no title`)
    const year = Number(work?.year)
    if (!Number.isFinite(year) || year < 1900 || year > 2100) problems.push(`authoritativeWorks[${index}] has no valid year`)
    const locator = String(work?.url ?? work?.doi ?? work?.arxivId ?? work?.arxiv ?? work?.link ?? '').trim()
    if (locator === '') problems.push(`authoritativeWorks[${index}] has neither URL nor DOI`)
    const id = String(work?.id ?? '').trim()
    if (id === '') {
      problems.push(`authoritativeWorks[${index}].id is empty (比对证据用 id 指向原文)`)
    } else if (workTexts.has(id)) {
      problems.push(`authoritativeWorks contains duplicate id ${id}`)
    }
    const full = validateFullText(work, index, folder)
    problems.push(...full.problems)
    if (id !== '') workTexts.set(id, full.text === null ? null : loopQuoteKey(full.text))
  })
  const used = new Set((Array.isArray(usedReferences) ? usedReferences : [])
    .map(item => (typeof item === 'string' ? item : String(item?.key ?? '')))
    .filter(key => key !== ''))
  const seen = new Set()
  for (const work of works) {
    const key = loopReferenceKey(work)
    if (key === '') continue
    const title = String(work?.title ?? key)
    if (used.has(key)) problems.push(`authoritativeWorks repeats an already used work: ${title}`)
    if (seen.has(key)) problems.push(`authoritativeWorks contains the same work twice: ${title}`)
    seen.add(key)
  }
  for (const field of ['deficiencies', 'templateDifferences', 'innovationAngles', 'higherLevelIntegration']) {
    if (!Array.isArray(record[field]) || record[field].length === 0) {
      problems.push(`${field} must be a non-empty array`)
    }
  }
  for (const field of ['innovationAngles', 'higherLevelIntegration']) {
    if (!Array.isArray(record[field])) continue
    record[field].forEach((item, index) => {
      if (String(item ?? '').trim() === '') problems.push(`${field}[${index}] is empty`)
    })
  }
  // Works are only counted as compared when a verbatim quote from their own full text
  // backs at least one deficiency or template difference.
  const cited = new Set()
  if (Array.isArray(record.deficiencies)) {
    record.deficiencies.forEach((item, index) => {
      const label = `deficiencies[${index}]`
      const location = String(item?.location ?? item?.section ?? item?.position ?? '').trim()
      const detail = String(item?.detail ?? item?.description ?? '').trim()
      if (location === '' && detail === '') problems.push(`deficiencies[${index}] has no location or detail`)
      if (String(item?.ourLocation ?? location).trim() === '') problems.push(`${label}.ourLocation is empty (当前成稿的章节或段落)`)
      if (detail === '') problems.push(`${label}.detail is empty`)
      problems.push(...validateEvidence(item?.evidence, label, workTexts, cited))
    })
  }
  if (Array.isArray(record.templateDifferences)) {
    record.templateDifferences.forEach((item, index) => {
      const label = `templateDifferences[${index}]`
      for (const field of ['dimension', 'ours', 'theirs', 'implication']) {
        if (String(item?.[field] ?? '').trim() === '') problems.push(`${label}.${field} is empty`)
      }
      problems.push(...validateEvidence(item?.evidence, label, workTexts, cited))
    })
  }
  works.forEach((work, index) => {
    const id = String(work?.id ?? '').trim()
    if (id !== '' && !cited.has(id)) {
      problems.push(`authoritativeWorks[${index}] (${id}) was never quoted from its full text in any deficiency or template difference`)
    }
  })
  // Full-text acquisition is a bounded retry: every candidate tried (including failures,
  // which stayed out of authoritativeWorks) is recorded, and the count may not exceed the
  // configured attempt limit. Running out of attempts is what lets the stage escalate;
  // giving up before the limit is a violation of the workflow rule.
  const attempts = Array.isArray(record.fullTextAttempts) ? record.fullTextAttempts : []
  if (attempts.length === 0) {
    problems.push('fullTextAttempts must be a non-empty array (每次候选文献的全文获取尝试都要记一条，成功与失败都计入)')
  }
  const limit = Number(fullTextAttemptLimit)
  if (fullTextAttemptLimit !== null && fullTextAttemptLimit !== undefined && Number.isFinite(limit) && limit > 0
    && attempts.length > limit) {
    problems.push(`fullTextAttempts has ${attempts.length} entries, exceeding the configured full-text attempt limit ${limit}`)
  }
  const obtainedWorkIds = new Set()
  const workKeys = new Set(works.map(work => loopReferenceKey(work)).filter(key => key !== ''))
  const workTitles = new Set(works
    .map(work => String(work?.title ?? '').replace(/\s+/g, ' ').trim().toLowerCase())
    .filter(title => title !== ''))
  attempts.forEach((attempt, index) => {
    const label = `fullTextAttempts[${index}]`
    if (String(attempt?.title ?? '').trim() === '') problems.push(`${label}.title is empty`)
    const locator = String(attempt?.url ?? attempt?.doi ?? attempt?.link ?? attempt?.arxivId ?? attempt?.arxiv ?? '').trim()
    if (locator === '') problems.push(`${label} has neither URL nor DOI`)
    const outcome = String(attempt?.outcome ?? '').trim().toLowerCase()
    if (outcome === 'obtained') {
      const workId = String(attempt?.workId ?? '').trim()
      if (workId === '') problems.push(`${label}.outcome is obtained but workId is empty`)
      else if (!workTexts.has(workId)) problems.push(`${label}.workId "${workId}" is not one of authoritativeWorks`)
      else obtainedWorkIds.add(workId)
    } else if (outcome === 'failed') {
      if (String(attempt?.reason ?? '').trim() === '') {
        problems.push(`${label}.outcome is failed but reason is empty (写清卡在哪：付费墙/无全文/扫描无文本层/打不开…)`)
      }
      const key = loopReferenceKey(attempt)
      const titleKey = String(attempt?.title ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
      if ((key !== '' && workKeys.has(key)) || (titleKey !== '' && workTitles.has(titleKey))) {
        problems.push(`${label} is marked failed but the same work is listed in authoritativeWorks`)
      }
    } else {
      problems.push(`${label}.outcome must be "obtained" or "failed"`)
    }
  })
  for (const [id] of workTexts) {
    if (id !== '' && !obtainedWorkIds.has(id)) {
      problems.push(`authoritativeWorks work "${id}" has no obtained record in fullTextAttempts`)
    }
  }
  problems.push(...validateTemplateProposal(record.proposedTemplate, { expectedKind }))
  return problems
}

/** Validate the receipt + ledger entry created by store_template (TEMPLATE_STORED.json). */
export function validateStoredTemplateReceipt({
  receipt,
  round,
  storedTemplates = [],
  metadataOf = null,
  templateRecord = null,
}) {
  const problems = []
  if (receipt === null || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return ['TEMPLATE_STORED.json must contain a JSON object']
  }
  const templateId = String(receipt.templateId ?? receipt.template?.id ?? '').trim()
  if (templateId === '') problems.push('TEMPLATE_STORED.json has no templateId')
  const value = Number(receipt.round)
  if (!Number.isInteger(value) || value < 1) problems.push('TEMPLATE_STORED.json has no valid round')
  else if (round !== null && round !== undefined && value !== Number(round)) {
    problems.push(`TEMPLATE_STORED.json round should be ${round}, got ${value}`)
  }
  const stored = Array.isArray(storedTemplates) ? storedTemplates : []
  const entry = stored.find(item => String(item?.id ?? '') === templateId)
  if (entry === undefined) problems.push('the template is not recorded on the task loop ledger')
  else if (Number(entry.round) !== Number(receipt.round)) problems.push('the task ledger round and the receipt round differ')
  const metaSource = metadataOf === null || metadataOf === undefined ? (receipt.template ?? receipt) : metadataOf
  const missing = missingTemplateMetadata(metaSource)
  for (const field of missing) problems.push(`stored template metadata.${field} must be a non-empty array`)
  if (templateRecord !== null && templateRecord !== undefined) {
    problems.push(...validateTemplateDeep(templateRecord, 'storedTemplate'))
  }
  return problems
}
