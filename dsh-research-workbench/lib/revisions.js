/**
 * Revisions: several versions of one workflow or skill, without overwriting the base.
 *
 * The requirement this serves: a debugging pass produces lessons, the lessons produce an
 * improved workflow and improved skills, and the improved ones must live beside the
 * originals — labelled with a version number and an explanation — rather than replace
 * them. A user can then compare, and a finished task keeps running the definition it was
 * started on.
 *
 * Shape, deliberately the same for both kinds:
 *
 *   base fields            ← the shipped definition (built-in or user-created)
 *   revisions: [{ id, label, note, at, sourceTaskId, ...overrides }]
 *   activeRevisionId       ← null means "use the base"
 *
 * Only the fields a revision overrides are stored in it, so a revision stays readable as
 * a diff-like record instead of a full copy that silently drifts.
 *
 * Nothing here mutates its input: this module is pure so both the Host and the tests can
 * resolve a definition without touching the database.
 */

/** Fields a workflow revision may override. */
export const WORKFLOW_REVISION_FIELDS = [
  'name',
  'description',
  'skillKeys',
  'contracts',
  'requires',
  'entryInputs',
  'stagePolicy',
  'continuesFrom',
]

/** Fields a skill revision may override. */
export const SKILL_REVISION_FIELDS = [
  'name',
  'description',
  'whenToUse',
  'content',
]

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const asArray = value => (Array.isArray(value) ? value : [])

/** The revisions recorded on a record, oldest first. */
export function revisionsOf(record) {
  return asArray(record?.revisions).filter(revision => isPlainObject(revision) && String(revision.id ?? '') !== '')
}

/** The revision a record currently resolves to, or null for the base definition. */
export function activeRevision(record) {
  const id = String(record?.activeRevisionId ?? '')
  if (id === '') return null
  return revisionsOf(record).find(revision => String(revision.id) === id) ?? null
}

/**
 * Resolve a record to its effective definition.
 *
 * Unknown override keys are ignored on purpose: a revision written by an older or newer
 * version of the plugin must not be able to inject arbitrary fields into a live
 * definition.
 */
export function resolveRecord(record, fields) {
  const base = {}
  for (const field of fields) base[field] = record?.[field]
  const revision = activeRevision(record)
  const applied = { ...base }
  if (revision !== null) {
    for (const field of fields) {
      if (revision[field] !== undefined) applied[field] = revision[field]
    }
  }
  return {
    definition: applied,
    revision,
    revisionId: revision === null ? null : String(revision.id),
    label: revision === null ? String(record?.versionLabel ?? '') : String(revision.label ?? ''),
  }
}

/** Effective workflow definition (skillKeys, contracts, entryInputs, stagePolicy…). */
export function resolveWorkflow(workflow) {
  return resolveRecord(workflow, WORKFLOW_REVISION_FIELDS)
}

/** Effective skill definition (content, description, whenToUse…). */
export function resolveSkill(skill) {
  return resolveRecord(skill, SKILL_REVISION_FIELDS)
}

/** The content a skill publishes with: its active revision, else the base text. */
export function effectiveSkillContent(skill) {
  const resolved = resolveSkill(skill)
  return String(resolved.definition.content ?? '')
}

/**
 * Build the revision record from an improved definition.
 *
 * `overrides` is compared against the base so the revision keeps only what changed —
 * that keeps the list honest ("what did this improvement actually alter?") and stops a
 * stale copy of an unchanged field from travelling with it.
 */
export function buildRevision({ id, label, note, at, sourceTaskId, overrides, fields, derivedFrom = null }) {
  const revision = {
    id,
    label: String(label ?? ''),
    note: String(note ?? ''),
    at: String(at ?? ''),
    sourceTaskId: sourceTaskId === undefined ? null : sourceTaskId,
    derivedFromRevisionId: derivedFrom === null ? null : String(derivedFrom),
  }
  for (const field of asArray(fields)) {
    if (overrides?.[field] !== undefined) revision[field] = overrides[field]
  }
  return revision
}

/**
 * Next version label for a record.
 *
 * The first revision of a shipped workflow is "v2" — the base is v1 — and a skill's first
 * revision is "v1.1", because a skill's base text has never carried a version number.
 * Labels never reuse a number, so a later improvement cannot masquerade as an earlier one.
 */
export function nextVersionLabel(record, { kind }) {
  const existing = revisionsOf(record)
  if (kind === 'workflow') {
    // Base counts as v1.
    let highest = 1
    for (const revision of existing) {
      const match = /^v(\d+)(?:\.(\d+))?$/.exec(String(revision.label ?? ''))
      if (match === null) continue
      highest = Math.max(highest, Number(match[1]))
    }
    return `v${highest + 1}`
  }
  let major = 1
  let minor = 0
  for (const revision of existing) {
    const match = /^v(\d+)(?:\.(\d+))?$/.exec(String(revision.label ?? ''))
    if (match === null) continue
    const revMajor = Number(match[1])
    const revMinor = Number(match[2] ?? 0)
    if (revMajor > major || (revMajor === major && revMinor > minor)) {
      major = revMajor
      minor = revMinor
    }
  }
  return `v${major}.${minor + 1}`
}

/** Human summary for a revision list row. */
export function revisionSummary(revision) {
  const changed = []
  for (const [key, value] of Object.entries(revision ?? {})) {
    if (['id', 'label', 'note', 'at', 'sourceTaskId', 'derivedFromRevisionId'].includes(key)) continue
    if (Array.isArray(value)) changed.push(`${key}(${value.length})`)
    else if (isPlainObject(value)) changed.push(`${key}{${Object.keys(value).length}}`)
    else changed.push(key)
  }
  return changed.join(', ')
}
