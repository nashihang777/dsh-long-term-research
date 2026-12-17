/**
 * Structure templates for a literature review.
 *
 * A review's skeleton is not neutral: a superconductivity crossover paper is organised by
 * criteria → mechanism → theory → materials, while a materials survey is organised by
 * system families and a theory paper by derivation. The workflow used to impose one shape on
 * every topic, which is why its output read like a report rather than a review.
 *
 * A template is plain data: `{ id, name, topics[], notes, sections[] }`, where each section is
 * `{ title, intent, minWords?, required? }`. Built-ins ship with the plugin; the user can add
 * their own, either by writing one or by uploading a finished review, which is parsed into a
 * skeleton.
 *
 * Selection is deterministic and explainable: keyword overlap between the topic text and the
 * template's topics, with the winner's score recorded so the choice can be audited later.
 */

/** Words too common to discriminate between templates. */
const STOPWORDS = new Set([
  'the', 'and', 'of', 'in', 'to', 'a', 'an', 'for', 'on', 'with', 'from', 'by', 'at', 'as',
  'is', 'are', 'be', 'its', 'this', 'that', 'review', 'survey', 'study', 'research', 'overview',
])

/** Normalise a topic string into comparable tokens. */
export function topicTokens(text) {
  const raw = String(text ?? '').toLowerCase()
  const latin = raw.match(/[a-z][a-z0-9-]{2,}/g) ?? []
  const cjk = raw.match(/[\u4e00-\u9fff]{2,}/g) ?? []
  const tokens = [...latin, ...cjk]
    .map(token => token.trim())
    .filter(token => token !== '' && !STOPWORDS.has(token))
  return [...new Set(tokens)]
}

/**
 * Score one template against a topic.
 *
 * Topic tags are matched as substrings both ways (`超导` matches `高温超导`), because topical
 * vocabulary in a title is rarely an exact token match. The score is deliberately simple and
 * reproducible: overlapping tags, plus a small bonus when the topic text contains the
 * template name.
 */
export function scoreTemplate(template, topicText) {
  const topic = String(topicText ?? '').toLowerCase()
  const tags = Array.isArray(template?.topics) ? template.topics : []
  const hits = []
  for (const tag of tags) {
    const needle = String(tag ?? '').toLowerCase().trim()
    if (needle === '') continue
    if (topic.includes(needle)) hits.push(String(tag))
  }
  const nameHit = template?.name !== undefined && topic.includes(String(template.name).toLowerCase())
  return { score: hits.length + (nameHit ? 0.5 : 0), hits, nameHit }
}

/**
 * Pick the best template for a topic.
 *
 * Returns `{ template, reason, candidates }`: the winner, a sentence a human can check, and
 * every candidate with its score, so "why this skeleton" is answerable. `fallbackId` is used
 * when nothing matches — a review still needs a shape.
 */
export function selectTemplate({ templates, topicText, preferredId = null, fallbackId = 'general-review', kind = null }) {
  const all = (Array.isArray(templates) ? templates : []).filter(item => item !== null && typeof item === 'object' && item.id !== undefined)
  // A template may declare which kind of deliverable it shapes. Templates without `kind`
  // are legacy/user-made and are treated as usable by both, so nothing that worked before
  // disappears; an undeclared compatibility is never guessed narrower than it was.
  const list = kind === null || kind === undefined
    ? all
    : all.filter(item => {
      const declared = String(item.kind ?? 'both')
      return declared === 'both' || declared === kind
    })
  if (list.length === 0) return { template: null, reason: 'no-templates', candidates: [] }

  if (preferredId !== null && preferredId !== undefined && String(preferredId) !== '') {
    const preferred = list.find(item => String(item.id) === String(preferredId))
    if (preferred !== undefined) {
      return { template: preferred, reason: 'user-choice', candidates: [] }
    }
  }

  const candidates = list
    .map(template => ({ template, ...scoreTemplate(template, topicText) }))
    .sort((a, b) => b.score - a.score || String(a.template.id).localeCompare(String(b.template.id)))

  const best = candidates[0]
  if (best !== undefined && best.score > 0) {
    return {
      template: best.template,
      reason: `topic-match:${best.hits.join('、')}`,
      candidates: candidates.map(item => ({ id: item.template.id, name: item.template.name, score: item.score, hits: item.hits })),
    }
  }

  const fallback = list.find(item => String(item.id) === String(fallbackId)) ?? list[0]
  return {
    template: fallback,
    reason: 'no-topic-match',
    candidates: candidates.map(item => ({ id: item.template.id, name: item.template.name, score: item.score, hits: item.hits })),
  }
}

/** Heading patterns that mark a section in a finished review. */
const NUMERIC_HEADING = /^(?:[IVXLC]+\.|\d+(?:\.\d+)*[.)]?)\s+([A-Z\u4e00-\u9fff].{2,80})$/
const MD_HEADING = /^(#{1,3})\s+(.{2,80})$/

/**
 * Derive a skeleton from a finished review's text.
 *
 * Only the outline is taken: titles, in document order, at the depth the document itself uses.
 * The point is a reusable shape, not a copy — so body text, numbers and citations are dropped.
 * A document with no recognisable headings yields null and the caller says so, rather than
 * inventing a structure.
 */
export function parseTemplateFromText(text, { maxSections = 24 } = {}) {
  const lines = String(text ?? '').split(/\r?\n/)
  const sections = []
  const seen = new Set()
  // A review's own title is a level-1 heading; when deeper headings exist, the outline starts
  // below the title. Otherwise the first "section" of every template would be its title.
  const hasDeepHeading = lines.some(line => /^##\s+/.test(line.trim()))
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.length > 120) continue
    const md = MD_HEADING.exec(trimmed)
    if (md !== null && hasDeepHeading && md[1].length === 1) continue
    const numeric = NUMERIC_HEADING.exec(trimmed)
    let title = md !== null ? md[2].trim() : (numeric !== null ? numeric[1].trim() : '')
    // Strip the ordinal a finished review uses ("I.", "1.", "2.3") so the template stores a
    // reusable name rather than one document's numbering.
    title = title.replace(/^(?:[IVXLC]+\.|\d+(?:\.\d+)*\.?)\s*/, '').trim()
    // A table of contents appends a page number; the heading it points to does not.
    title = title.replace(/\s+\d{1,3}$/, '').trim()
    if (title === '') continue
    // Keep real headings, drop labels. A single English word ("Conclusions") and a short
    // Chinese heading ("五、展望") are perfectly good sections; "图 3" is not.
    const compact = title.replace(/[\s、，,。.·:：-]+/g, '')
    if (compact.length < 2) continue
    if (/^(fig|figure|table|图|表|appendix|附录|参考文献|references|acknowledg)/i.test(title)) continue
    const key = title.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    sections.push({ title, intent: '', required: true })
    if (sections.length >= maxSections) break
  }
  if (sections.length < 3) return null
  return sections
}

/** A human-readable description of a template, for the picker. */
export function describeTemplate(template) {
  const sections = Array.isArray(template?.sections) ? template.sections : []
  return {
    id: String(template?.id ?? ''),
    name: String(template?.name ?? ''),
    source: String(template?.source ?? 'builtin'),
    kind: String(template?.kind ?? 'both'),
    topics: Array.isArray(template?.topics) ? template.topics.map(String) : [],
    sourceReports: Array.isArray(template?.sourceReports) ? template.sourceReports.map(String) : [],
    applicableProblems: Array.isArray(template?.applicableProblems) ? template.applicableProblems.map(String) : [],
    keywords: Array.isArray(template?.keywords) ? template.keywords.map(String) : [],
    tags: Array.isArray(template?.tags) ? template.tags.map(String) : [],
    genres: Array.isArray(template?.genres) ? template.genres.map(String) : [],
    // Whether the deep parse (overall analysis + per-section argumentation) is present;
    // the heavy content itself is fetched by detail so the list stays light.
    hasAnalysis: template?.analysis !== null && template?.analysis !== undefined && typeof template.analysis === 'object',
    hasExpression: template?.expression !== null && template?.expression !== undefined && typeof template.expression === 'object',
    createdBy: String(template?.createdBy ?? ''),
    sourceTaskId: String(template?.sourceTaskId ?? ''),
    sourceWorkflowKey: String(template?.sourceWorkflowKey ?? ''),
    sourceRound: Number.isFinite(Number(template?.sourceRound)) ? Number(template.sourceRound) : null,
    notes: String(template?.notes ?? ''),
    sectionCount: sections.length,
    sections: sections.map(section => String(section.title ?? '')),
    createdAt: String(template?.createdAt ?? ''),
    updatedAt: String(template?.updatedAt ?? ''),
  }
}

/** True when the outline of a document follows the template closely enough to accept. */
export function templateAdherence({ text, template, threshold = 0.7 }) {
  const sections = Array.isArray(template?.sections) ? template.sections : []
  if (sections.length === 0) return { ok: true, matched: 0, total: 0, missing: [], ratio: 1 }
  const body = String(text ?? '').toLowerCase()
  const missing = []
  for (const section of sections) {
    const title = String(section.title ?? '').toLowerCase().trim()
    if (title === '') continue
    // Compare on the first few characters: headings are often reworded but keep their subject.
    const probe = title.slice(0, Math.min(6, title.length))
    if (!body.includes(probe)) missing.push(String(section.title))
  }
  const total = sections.length
  const matched = total - missing.length
  const ratio = total === 0 ? 1 : matched / total
  return { ok: ratio >= threshold, matched, total, missing, ratio }
}
