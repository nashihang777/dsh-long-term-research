/**
 * Debug marks: the user's corrections on a finished deliverable, and the lessons they
 * become.
 *
 * The same mistake usually appears many times — a wrong figure repeated in five
 * paragraphs, a table header repeated in every sheet. Marking each occurrence separately
 * would turn one lesson into fifteen complaints. So a mark owns a LIST of anchors (one per
 * occurrence) instead of a single block: one kind, one suggestion, many positions.
 *
 * Two things matter here and nowhere else:
 *
 *   1. every anchor must point at a real block, with the quoted text, so it can be
 *      re-found and so a fabricated position is impossible;
 *   2. a lesson must say WHAT kind of problem it was, because "格式问题" and "信息错误" lead
 *      to different improvements — one edits a skill's output contract, the other edits how
 *      it gathers evidence.
 *
 * Pure functions: no filesystem, no database, no model.
 */
import { createHash } from 'node:crypto'

/** The marks a user may apply, in the order the UI shows them. */
export const MARK_KINDS = [
  'info-error',   // 信息错误
  'needs-work',   // 需要改进
  'delete',       // 需要删除
  'format',       // 格式问题
  'table',        // 表格错误
  'image',        // 图片错误
  'missing',      // 内容缺失
  'other',        // 其他
]

/** Kinds that suggest a content/evidence problem rather than a presentation one. */
export const CONTENT_KINDS = new Set(['info-error', 'needs-work', 'delete', 'missing'])

/**
 * How a mark kind maps onto the part of a skill it implicates.
 *
 * This is the bridge from "the reader disliked this" to "this skill needs changing": a
 * format complaint usually means the export contract is underspecified, a table error
 * means the table spec is, and a fact error means the collection/verification step let
 * something through.
 */
export const KIND_IMPLICATION = {
  'info-error': { area: 'evidence', hint: '核查与取数环节放过了不成立的事实' },
  'needs-work': { area: 'content', hint: '产出内容达不到可交付水准' },
  'delete': { area: 'content', hint: '产出包含不该出现的内容' },
  'format': { area: 'format', hint: '成品导出契约没有约束住排版' },
  'table': { area: 'table', hint: '表格规范没有被明确要求' },
  'image': { area: 'image', hint: '图与图注规范没有被明确要求' },
  'missing': { area: 'coverage', hint: '验收断言漏掉了必需的内容块' },
  'other': { area: 'other', hint: '其他问题，需人工归类' },
}

const MAX_QUOTE = 600
const MAX_NOTE = 2000
/** A mark covering more places than this is a rewrite request, not a correction. */
export const MAX_ANCHORS = 60

const asArray = value => (Array.isArray(value) ? value : [])

function text(value, limit) {
  return String(value ?? '').trim().slice(0, limit)
}

/** A stable id for a mark so repeated saves stay idempotent in the UI. */
function markId(seed) {
  return `mk_${createHash('sha1').update(seed).digest('hex').slice(0, 12)}`
}

/**
 * Normalise the positions one mark covers.
 *
 * Accepts the current shape (`anchors: [{blockId, quote}]`) and the older one
 * (`blockId` + `quote`) so a mark file written by an earlier build still loads. Each
 * anchor is checked against the rendered document: an unknown block or a quote that is not
 * in its block is rejected rather than dropped, because silently dropping one occurrence
 * would leave the user believing they marked it.
 */
export function normalizeAnchors(raw, blocks) {
  const list = []
  for (const candidate of asArray(raw?.anchors)) {
    const blockId = text(candidate?.blockId, 80)
    const quote = text(candidate?.quote, MAX_QUOTE)
    if (blockId === '') throw new Error('mark.blockRequired')
    const block = blocks.get(blockId)
    if (block === undefined) throw new Error('mark.blockMissing')
    if (quote !== '' && !String(block.text ?? '').includes(quote)) {
      throw new Error('mark.quoteNotInBlock')
    }
    list.push({ blockId, blockType: String(block.type ?? ''), quote })
  }
  // The single-position shape, kept for older mark files and for callers that only have
  // one block at hand.
  if (list.length === 0 && text(raw?.blockId, 80) !== '') {
    const blockId = text(raw.blockId, 80)
    const quote = text(raw.quote, MAX_QUOTE)
    const block = blocks.get(blockId)
    if (block === undefined) throw new Error('mark.blockMissing')
    if (quote !== '' && !String(block.text ?? '').includes(quote)) {
      throw new Error('mark.quoteNotInBlock')
    }
    list.push({ blockId, blockType: String(block.type ?? ''), quote })
  }
  if (list.length === 0) throw new Error('mark.blockRequired')

  // The same position twice in one mark is a UI slip, not a second occurrence.
  const seen = new Set()
  const unique = []
  for (const anchor of list) {
    const key = `${anchor.blockId}|${anchor.quote}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(anchor)
  }
  if (unique.length > MAX_ANCHORS) throw new Error('mark.anchorsTooMany')
  return unique
}

/**
 * Validate and normalise one mark against the rendered document.
 *
 * `blocks` is the block index from `blockIndex()`: a mark whose block is not in the
 * document is rejected, and a mark whose quote is not present in that block is rejected
 * too — that is what stops a mark from describing text the file does not contain, which
 * would turn into a lesson about a phantom defect.
 */
export function normalizeMark(raw, { blocks, now, file = '' }) {
  const kind = text(raw?.kind, 40)
  if (!MARK_KINDS.includes(kind)) throw new Error('mark.kindInvalid')

  const anchors = normalizeAnchors(raw, blocks)
  const note = text(raw?.note, MAX_NOTE)
  // A mark with neither a quote nor a note says nothing actionable.
  if (anchors.every(anchor => anchor.quote === '') && note === '') throw new Error('mark.empty')

  const at = String(now ?? '')
  const first = anchors[0]
  return {
    id: text(raw?.id, 64) || markId(`${kind}|${note}|${at}|${Math.random()}`),
    // Which deliverable the anchors belong to. Without it, switching the previewed file
    // would leave existing marks pointing at ids in a document they were never about.
    file: text(raw?.file ?? file, 500),
    kind,
    note,
    anchors,
    anchorCount: anchors.length,
    // Denormalised from the first anchor so a list row can show something without walking
    // the array; `anchors` stays the source of truth.
    blockId: first.blockId,
    blockType: first.blockType,
    quote: first.quote,
    status: raw?.status === 'resolved' ? 'resolved' : 'open',
    createdAt: at,
    updatedAt: at,
  }
}

/**
 * Read the anchors of a mark, tolerating the single-position shape.
 *
 * Every reader goes through this so a mark written by an older build behaves the same as a
 * new one.
 */
export function anchorsOf(mark) {
  const list = asArray(mark?.anchors)
    .filter(anchor => anchor !== null && typeof anchor === 'object')
    .map(anchor => ({
      blockId: String(anchor.blockId ?? ''),
      blockType: String(anchor.blockType ?? ''),
      quote: String(anchor.quote ?? ''),
    }))
    .filter(anchor => anchor.blockId !== '')
  if (list.length > 0) return list
  const blockId = String(mark?.blockId ?? '')
  if (blockId === '') return []
  return [{ blockId, blockType: String(mark?.blockType ?? ''), quote: String(mark?.quote ?? '') }]
}

/** How many places a mark covers. */
export function anchorCountOf(mark) {
  return anchorsOf(mark).length
}

/** Counts per kind, and the split the improvement pass cares about. */
export function markStats(marks) {
  const list = asArray(marks)
  const byKind = {}
  for (const kind of MARK_KINDS) byKind[kind] = 0
  for (const mark of list) {
    if (byKind[mark.kind] === undefined) byKind[mark.kind] = 0
    byKind[mark.kind] += 1
  }
  const content = list.filter(mark => CONTENT_KINDS.has(mark.kind)).length
  return {
    // `total` counts marks; `positions` counts every place they cover, which is the number
    // that says how widespread a problem was.
    total: list.length,
    positions: list.reduce((sum, mark) => sum + anchorCountOf(mark), 0),
    open: list.filter(mark => mark.status !== 'resolved').length,
    resolved: list.filter(mark => mark.status === 'resolved').length,
    byKind,
    contentMarks: content,
    presentationMarks: list.length - content,
  }
}

/**
 * Compile marks into the three things a self-improvement pass needs.
 *
 *   experiences — what was found, one entry per POSITION, with its location and the user's
 *                 own words;
 *   lessons     — the generalised rule, grouped by the area it implicates;
 *   pressures   — which area of which skill is under pressure, counted.
 *
 * The grouping is deliberate: handing a model 40 flat complaints produces 40 unrelated
 * tweaks, while grouping them by area produces a change to the contract that caused them.
 * Counting positions rather than marks is what shows "this number is wrong in 9 places"
 * instead of "one complaint about a number".
 */
export function compileLessons({ marks, target }) {
  const list = asArray(marks).filter(mark => MARK_KINDS.includes(mark.kind))
  const experiences = []
  for (const mark of list) {
    const anchors = anchorsOf(mark)
    const places = anchors.length === 0 ? [{ blockId: '', quote: '' }] : anchors
    for (const anchor of places) {
      experiences.push({
        index: experiences.length + 1,
        markId: mark.id,
        kind: mark.kind,
        blockId: anchor.blockId,
        quote: anchor.quote,
        suggestion: mark.note,
        status: mark.status,
        area: KIND_IMPLICATION[mark.kind]?.area ?? 'other',
      })
    }
  }

  const byArea = new Map()
  for (const experience of experiences) {
    const area = experience.area
    if (!byArea.has(area)) byArea.set(area, [])
    byArea.get(area).push(experience)
  }
  const lessons = [...byArea.entries()].map(([area, items]) => ({
    area,
    // How many distinct marks asked for this, and across how many positions.
    count: items.length,
    markCount: new Set(items.map(item => item.markId)).size,
    kinds: [...new Set(items.map(item => item.kind))],
    quotes: [...new Set(items.map(item => item.quote).filter(Boolean))].slice(0, 12),
    suggestions: [...new Set(items.map(item => item.suggestion).filter(Boolean))].slice(0, 12),
    // The rule, stated once, so the model improves the cause rather than restating each
    // complaint: this text is what reaches the workflow as entry information.
    rule: `${KIND_IMPLICATION[items[0].kind]?.hint ?? '其他问题'}（${items.length} 处：${[...new Set(items.map(item => item.quote || item.blockId))].slice(0, 4).join('；')}）`,
  }))

  return {
    target: {
      taskId: target?.taskId ?? null,
      taskName: String(target?.taskName ?? ''),
      workflowId: target?.workflowId ?? null,
      workflowKey: String(target?.workflowKey ?? ''),
      workflowName: String(target?.workflowName ?? ''),
      workflowVersion: String(target?.workflowVersion ?? ''),
      skillKeys: asArray(target?.skillKeys).map(String),
      deliverable: String(target?.deliverable ?? ''),
    },
    stats: markStats(list),
    experiences,
    lessons,
  }
}

/**
 * The entry information handed to the WM workflow.
 *
 * Written as text because that is what a workflow's entry input is: a brief the first stage
 * reads. Stating the deliverable, the target and one rule per area gives that stage
 * something to improve against instead of a pile of complaints.
 */
export function lessonsToEntry(compiled, { language = 'zh' } = {}) {
  const zh = language !== 'en'
  const lines = []
  const target = compiled.target
  lines.push(zh ? '# 待改进对象' : '# Target')
  lines.push('')
  lines.push(zh
    ? `- 任务：${target.taskName}（${target.taskId ?? '—'}）`
    : `- Task: ${target.taskName} (${target.taskId ?? '—'})`)
  lines.push(zh
    ? `- 工作流：${target.workflowName}（${target.workflowKey}${target.workflowVersion === '' ? '' : `，当前 ${target.workflowVersion}`}）`
    : `- Workflow: ${target.workflowName} (${target.workflowKey}${target.workflowVersion === '' ? '' : `, current ${target.workflowVersion}`})`)
  if (target.skillKeys.length > 0) {
    lines.push(zh
      ? `- 涉及技能：${target.skillKeys.join('、')}`
      : `- Skills: ${target.skillKeys.join(', ')}`)
  }
  if (target.deliverable !== '') {
    lines.push(zh ? `- 被批改的成品：${target.deliverable}` : `- Marked deliverable: ${target.deliverable}`)
  }
  lines.push('')
  lines.push(zh
    ? `共 ${compiled.stats.total} 条标记，覆盖 ${compiled.stats.positions} 处。`
    : `${compiled.stats.total} mark(s) covering ${compiled.stats.positions} position(s).`)
  lines.push('')
  lines.push(zh ? '## 用户的经验、总结与教训' : '## Experiences, summaries and lessons')
  lines.push('')
  for (const lesson of compiled.lessons) {
    lines.push(zh
      ? `### ${lesson.area}（${lesson.markCount} 条标记 / ${lesson.count} 处）`
      : `### ${lesson.area} (${lesson.markCount} marks / ${lesson.count} places)`)
    lines.push(lesson.rule)
    if (lesson.quotes.length > 0) {
      lines.push('')
      lines.push(zh ? '被标记的原文：' : 'Marked text:')
      for (const quote of lesson.quotes) lines.push(zh ? `- 「${quote}」` : `- "${quote}"`)
    }
    if (lesson.suggestions.length > 0) {
      lines.push('')
      lines.push(zh ? '用户给的修改建议：' : 'User suggestions:')
      for (const suggestion of lesson.suggestions) lines.push(`- ${suggestion}`)
    }
    lines.push('')
  }
  lines.push(zh ? '## 要求' : '## Requirements')
  lines.push('')
  lines.push(zh
    ? '1. 逐条判断这些教训该落到哪个环节的哪个技能上，以及是改验收断言、改步骤还是改产物契约；'
    : '1. For each lesson decide which stage and skill it belongs to, and whether the fix is an assertion, a step or an output contract;')
  lines.push(zh
    ? '2. 同一教训在多处重复出现时，要改的是产生它们的规则，不是逐处打补丁；'
    : '2. When one lesson repeats in several places, fix the rule that produced them, not each place;')
  lines.push(zh
    ? '3. 改进后的工作流与技能**不得覆盖原版**，要以新版本（带版本号与改进说明）落在同一个工作流/技能上；'
    : '3. The improved workflow and skills must NOT overwrite the originals: record them as new versions on the same workflow/skill, with a version number and a note;')
  lines.push(zh
    ? '4. 每条改进都要能追回上面的某条教训，追不回的不要写。'
    : '4. Every change must trace back to a lesson above; drop anything that cannot.')
  lines.push('')
  return lines.join('\n')
}
