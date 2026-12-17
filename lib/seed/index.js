/**
 * Seed loader: 81 built-in skills in nine groups plus 10 default workflows.
 *
 * The per-group modules are plain data; this file only concatenates them and
 * checks the totals, so a group that loses or duplicates an entry fails loudly
 * at load time instead of silently shrinking the library.
 */
import { SKILLS as CORE } from './skills-core.js'
import { SKILLS as SEARCH } from './skills-search.js'
import { SKILLS as AUDIT } from './skills-audit.js'
import { SKILLS as EXPERIMENT } from './skills-experiment.js'
import { SKILLS as WRITING } from './skills-writing.js'
import { SKILLS as PATENTS } from './skills-patents.js'
import { SKILLS as TALKS } from './skills-talks.js'
import { SKILLS as META } from './skills-meta.js'
import { SKILLS as OPTIONAL } from './skills-optional.js'
import { SKILLS as CONTRACTS } from './skills-contracts.js'
import { SKILLS as SEARCH_PROTOCOL } from './skills-search-protocol.js'
import { SKILLS as SEARCH_EXTRA } from './skills-search-extra.js'
import { SKILLS as WRITING_EXTRA } from './skills-writing-extra.js'
import { SKILLS as WRITING_EXTRA2 } from './skills-writing-extra2.js'
import { SKILLS as WRITING_EXTRA3 } from './skills-writing-extra3.js'
import { SKILLS as WRITING_EXTRA4 } from './skills-writing-extra4.js'
import { SKILLS as DEBUG_REVIEW } from './skills-meta-extra.js'
import { WORKFLOWS } from './workflows.js'

/** Group keys in display order, with the expected member count. */
export const GROUPS = [
  { key: 'core', count: 13 },
  { key: 'search', count: 17 },
  { key: 'audit', count: 10 },
  { key: 'experiment', count: 9 },
  { key: 'writing', count: 25 },
  { key: 'patents', count: 10 },
  { key: 'talks', count: 3 },
  { key: 'meta', count: 7 },
  { key: 'optional', count: 1 },
]

/** Groups enabled out of the box (design doc §5.7: core only). */
export const DEFAULT_GROUPS = ['core']

/** Skills that ship disabled because they need an optional toolchain or key. */
export const DEFAULT_DISABLED_SKILLS = [
  'rh-lean-formalize',
  'rh-overleaf-sync',
  'rh-paper-illustration',
  'rh-paper-illustration-image2',
]

const BY_GROUP = {
  core: CORE,
  search: [...SEARCH, ...SEARCH_EXTRA],
  audit: AUDIT,
  experiment: EXPERIMENT,
  writing: [...WRITING, ...WRITING_EXTRA, ...WRITING_EXTRA2, ...WRITING_EXTRA3, ...WRITING_EXTRA4],
  patents: PATENTS,
  talks: TALKS,
  meta: [...META, ...DEBUG_REVIEW],
  optional: OPTIONAL,
}

function assemble() {
  const out = []
  const seen = new Set()
  for (const group of GROUPS) {
    const list = BY_GROUP[group.key]
    if (!Array.isArray(list)) throw new Error(`seed: group ${group.key} is not an array`)
    if (list.length !== group.count) {
      throw new Error(`seed: group ${group.key} has ${list.length} skills, expected ${group.count}`)
    }
    for (const skill of list) {
      if (seen.has(skill.key)) throw new Error(`seed: duplicate skill key ${skill.key}`)
      if (skill.category !== group.key) {
        throw new Error(`seed: ${skill.key} sits in ${group.key} but declares category ${skill.category}`)
      }
      seen.add(skill.key)
      out.push(skill)
    }
  }
  return out
}

export const BUILTIN_SKILLS = assemble()

/**
 * Auxiliary skills live outside the 81 (design doc §5.10).
 *
 * `rh-contracts` only carries the three cross-cutting rules, so it is published
 * like any other skill but never counted in the reconciliation table.
 */
export const AUXILIARY_SKILLS = [...CONTRACTS, ...SEARCH_PROTOCOL]

export const BUILTIN_WORKFLOWS = WORKFLOWS

/** Every workflow step must resolve, and every skill should be reachable. */
function verifyWorkflows() {
  const keys = new Set(BUILTIN_SKILLS.map(skill => skill.key))
  for (const workflow of BUILTIN_WORKFLOWS) {
    for (const skillKey of workflow.skillKeys) {
      if (!keys.has(skillKey)) throw new Error(`seed: workflow ${workflow.key} references unknown skill ${skillKey}`)
    }
    for (const field of ['review', 'acceptance', 'exit']) {
      if (String(workflow.contracts?.[field] ?? '').trim().length < 30) {
        throw new Error(`seed: workflow ${workflow.key} has a thin ${field} contract`)
      }
    }
  }
}

verifyWorkflows()
