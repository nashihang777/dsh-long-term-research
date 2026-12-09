/**
 * Debug marks: the user's corrections on a finished deliverable, and the lessons they
 * become.
 *
 * The loop this serves: a completed task's Word file is marked up in the task page, the
 * marks are compiled into lessons, and the lessons are handed to the WM self-improvement
 * workflow as its entry information. So two things matter here and nowhere else:
 *
 *   1. a mark must point at a real block, with the quoted text, so it can be re-found
 *      and so a fabricated location is impossible;
 *   2. a lesson must say WHAT kind of problem it was, because "格式问题" and "信息错误"
 *      lead to different improvements — one edits a skill's output contract, the other
 *      edits how it gathers evidence.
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
const asArray = value => (Array.isArray(value) ? value : [])

function text(value, limit) {
  return String(value ?? '').trim().slice(0, limit)
}

/** A stable id for a mark so repeated saves stay idempotent in the UI. */
function markId(seed) {
  return `mk_${createHash('sha1').update(seed).digest('hex').slice(0, 12)}`
}

/**
 * Validate and normalise one mark against the rendered document.
 *
 * `blocks` is the block index from `blockIndex()`: a mark whose block is not in the
 * document is rejected, and a mark whose quote is not present in that block is rejected
 * too — that is what stops a mark from describing text the file does not contain, which
 * would turn into a lesson about a phantom defect.
 */
export function normalizeMark(raw, { blocks, now }) {
  const blockId = text(raw?.blockId, 80)
  if (blockId === '') throw new Error('mark.blockRequired')
  const block = blocks.get(blockId)
  if (block === undefined) throw new Error('mark.blockMissing')

  const kind = text(raw?.kind, 40)
  if (!MARK_KINDS.includes(kind)) throw new Error('mark.kindInvalid')

  const quote = text(raw?.quote, MAX_QUOTE)
  const note = text(raw?.note, MAX_NOTE)

  // The quoted text has to exist in the block it claims. Table cells are their own
  // blocks, so this check is the same for paragraphs and cells.
  if (quote !== '') {
    const haystack = String(block.text ?? '')
    if (!haystack.includes(quote)) throw new Error('mark.quoteNotInBlock')
  }
  // A mark with neither a quote nor a note says nothing actionable.
  if (quote === '' && note === '') throw new Error('mark.empty')

  const at = String(now ?? '')
  return {
    id: text(raw?.id, 64) || markId(`${blockId}|${kind}|${quote}|${at}|${Math.random()}`),
    blockId,
    // Which deliverable the block belongs to. Without it, switching the previewed file
    // would leave existing marks pointing at ids in a document they were never about.
    file: text(raw?.file, 500),
    blockType: String(block.type ?? ''),
    kind,
    quote,
    note,
    status: raw?.status === 'resolved' ? 'resolved' : 'open',
    createdAt: at,
    updatedAt: at,
  }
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
    total: list.length,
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
 *   experiences — what was found, with its location and the user's own words;
 *   lessons     — the generalised rule, grouped by the area it implicates;
 *   pressures   — which area of which skill is under pressure, counted.
 *
 * The grouping is deliberate: handing a model 40 flat complaints produces 40 unrelated
 * tweaks, while grouping them by area produces a change to the contract that caused them.
 */
export function compileLessons({ marks, target }) {
  const list = asArray(marks).filter(mark => MARK_KINDS.includes(mark.kind))
  const experiences = list.map((mark, index) => ({
    index: index + 1,
    kind: mark.kind,
    blockId: mark.blockId,
    quote: mark.quote,
    suggestion: mark.note,
    status: mark.status,
    area: KIND_IMPLICATION[mark.kind]?.area ?? 'other',
  }))

  const byArea = new Map()
  for (const experience of experiences) {
    const area = experience.area
    if (!byArea.has(area)) byArea.set(area, [])
    byArea.get(area).push(experience)
  }
  const lessons = [...byArea.entries()].map(([area, items]) => ({
    area,
    count: items.length,
    // The rule, stated once, so the model improves the cause rather than restating each
    // complaint: this text is what reaches the workflow as entry information.
    rule: `${KIND_IMPLICATION[items[0].kind]?.hint ?? '其他问题'}（${items.length} 处：${items.slice(0, 4).map(item => item.quote || item.blockId).join('；')}${items.length > 4 ? ' 等' : ''}）`,
    kinds: [...new Set(items.map(item => item.kind))],
    quotes: items.slice(0, 12).map(item => item.quote).filter(Boolean),
    suggestions: items.map(item => item.note).filter(Boolean).slice(0, 12),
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
 * Written as text because that is what a workflow's entry input is: a brief the first
 * stage reads. Stating the deliverable, the target and one rule per area gives that stage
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
  lines.push(zh ? '## 用户的经验、总结与教训' : '## Experiences, summaries and lessons')
  lines.push('')
  for (const lesson of compiled.lessons) {
    lines.push(zh
      ? `### ${lesson.area}（${lesson.count} 处）`
      : `### ${lesson.area} (${lesson.count} marks)`)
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
    ? '2. 改进后的工作流与技能**不得覆盖原版**，要以新版本（带版本号与改进说明）落在同一个工作流/技能上；'
    : '2. The improved workflow and skills must NOT overwrite the originals: record them as new versions on the same workflow/skill, with a version number and a note;')
  lines.push(zh
    ? '3. 每条改进都要能追回上面的某条教训，追不回的不要写。'
    : '3. Every change must trace back to a lesson above; drop anything that cannot.')
  lines.push('')
  return lines.join('\n')
}
