/**
 * Chart budget: how many figures and tables a report owes, and the evidence for it.
 *
 * The rule a report has to satisfy is a proportion, not a fixed number:
 *
 *   Aquantity = Σ_j  Conclusion_I(j) × AMethod_N(j)
 *   Charts_N  = k × Aquantity × (1 ± tolerance)          Charts_N = figures + tables
 *
 * Why the sum rather than conclusions × methods:
 *
 *   - `AMethod_N(j)` is how many ways the j-th conclusion is argued. A claim that a
 *     material has a particular crystal structure is not established by one method —
 *     XRD, TEM, spectroscopy and high-energy XRD refinement together are the argument.
 *     So a conclusion argued four ways contributes four units, not one.
 *   - `Conclusion_I(j)` is that conclusion's independence. A corollary of another
 *     conclusion has already had part of its argument made for it upstream, so it
 *     counts for less than 1. Without this factor, splitting one claim into five
 *     corollaries would multiply the apparent argument volume by five.
 *
 * With a floor the proportion may not talk you out of: at least two figures and two
 * tables. A short report therefore lands on the floor, a long one on the band.
 *
 * Two failure modes this exists to stop:
 *
 *   1. inventing data to hit a ratio — so every chart must name evidence ids, and
 *      those ids must come from the universe the evidence table declares;
 *   2. padding the argument to justify more charts — so the conclusion list (including
 *      independences and their dependencies) is hash-bound to the stage that wrote it,
 *      and a conclusion that discounts its independence must name what it derives from.
 *
 * Nothing here calls a model: it is arithmetic plus a graph walk plus a hash.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'

/** The floor the proportion may not go below: two figures and two body tables. */
export const FLOOR_FIGURES = 2
export const FLOOR_TABLES = 2
export const FLOOR_TOTAL = FLOOR_FIGURES + FLOOR_TABLES

/** Declared parameters must sit in ranges a reader would accept. */
export const COEFFICIENT_RANGE = [0.3, 1.0]
export const TOLERANCE_RANGE = [0.05, 0.2]

/**
 * Independence must stay strictly above zero: a conclusion whose argument is entirely
 * contained in another's is not a conclusion, it is a restatement of one.
 */
export const INDEPENDENCE_RANGE = [0.1, 1.0]

function sha256OfFile(path) {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex')
  } catch {
    return null
  }
}

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const asArray = value => (Array.isArray(value) ? value : [])
const round1 = value => Math.round(value * 10) / 10
const round2 = value => Math.round(value * 100) / 100

/** The argumentation methods actually recorded for one conclusion. */
function methodsOf(conclusion) {
  return asArray(conclusion?.methods).filter(method => String(method ?? '').trim() !== '')
}

/**
 * Recompute the budget from its own inputs.
 *
 * Returns the numbers the report must actually hit, so a caller can compare the
 * document against the arithmetic instead of trusting the document's own claim.
 *
 * The floor and the band can disagree — a small argument volume puts the band below
 * the floor. When that happens the floor wins and the band check is waived, because
 * "this report argues little, so it deserves one chart" is not a quality argument;
 * an under-illustrated report is under-illustrated regardless of how thin its
 * reasoning is. The disagreement is reported as `floorBound` so the record shows why
 * the proportion was not applied.
 */
export function computeBudget({ conclusions, coefficient, tolerance }) {
  const list = asArray(conclusions)
  const conclusionCount = list.length

  const methodCounts = list.map(item => methodsOf(item).length)
  // A missing independence is treated as 1 here so the arithmetic still returns a
  // number; `verifyChartBudget` is what refuses the omission, because silently
  // assuming full independence is exactly how derived conclusions inflate a budget.
  const independences = list.map(item => {
    const value = Number(item?.independence)
    return Number.isFinite(value) ? value : 1
  })

  const contributions = list.map((item, index) => round2(independences[index] * methodCounts[index]))
  const quantity = round1(contributions.reduce((sum, value) => sum + value, 0))
  const totalMethods = methodCounts.reduce((sum, count) => sum + count, 0)
  const averageMethods = conclusionCount === 0 ? 0 : round1(totalMethods / conclusionCount)
  const averageIndependence = conclusionCount === 0
    ? 0
    : round2(independences.reduce((sum, value) => sum + value, 0) / conclusionCount)
  // What the old, independence-blind formula would have said. Kept so the discount
  // that independence removed is visible rather than implied.
  const naiveQuantity = round1(conclusionCount * averageMethods)

  const trimmedCoefficient = Number(coefficient)
  const trimmedTolerance = Number(tolerance)
  const target = Number.isFinite(trimmedCoefficient) ? trimmedCoefficient * quantity : 0
  const rawBand = Number.isFinite(trimmedTolerance)
    ? [target * (1 - trimmedTolerance), target * (1 + trimmedTolerance)]
    : [target, target]

  const floorBound = FLOOR_TOTAL > rawBand[1]
  // Accepted integer counts: inside the band and never below the floor. When the floor
  // is above the whole band, the only acceptable count is the floor itself.
  const low = floorBound ? FLOOR_TOTAL : Math.max(FLOOR_TOTAL, Math.ceil(rawBand[0] - 1e-9))
  const high = floorBound ? FLOOR_TOTAL : Math.floor(rawBand[1] + 1e-9)
  const planned = floorBound ? FLOOR_TOTAL : Math.min(high, Math.max(low, Math.round(target)))

  return {
    conclusionCount,
    methodCounts,
    independences,
    contributions,
    totalMethods,
    averageMethods,
    averageIndependence,
    quantity,
    naiveQuantity,
    independenceDiscount: round1(naiveQuantity - quantity),
    coefficient: trimmedCoefficient,
    tolerance: trimmedTolerance,
    target: round1(target),
    band: [round1(rawBand[0]), round1(rawBand[1])],
    accepted: [low, Math.max(low, high)],
    floor: FLOOR_TOTAL,
    planned: Math.max(FLOOR_TOTAL, planned),
    floorBound,
  }
}

/**
 * Walk the derivation graph and report cycles and dangling references.
 *
 * A conclusion that claims independence below 1 says part of its argument was made
 * elsewhere, so it has to say where. Without the edge, the discount is an assertion
 * rather than a fact and nobody can check it.
 */
export function inspectDependencies(conclusions) {
  const problems = []
  const byId = new Map()
  for (const item of asArray(conclusions)) {
    const id = String(item?.id ?? '')
    if (id === '') continue
    if (byId.has(id)) problems.push(`duplicate conclusion id: ${id}`)
    byId.set(id, item)
  }
  const edges = new Map()
  for (const [id, item] of byId.entries()) {
    const independence = Number(item?.independence)
    const dependsOn = asArray(item?.dependsOn).map(value => String(value)).filter(Boolean)
    if (dependsOn.includes(id)) problems.push(`conclusion ${id} derives from itself`)
    const unknown = dependsOn.filter(target => !byId.has(target))
    if (unknown.length > 0) problems.push(`conclusion ${id} derives from unknown id(s): ${unknown.slice(0, 4).join(', ')}`)
    if (Number.isFinite(independence) && independence < 1 && dependsOn.filter(target => byId.has(target)).length === 0) {
      problems.push(`conclusion ${id} claims independence ${independence} but names nothing it derives from`)
    }
    if (Number.isFinite(independence) && independence === 1 && dependsOn.length > 0) {
      problems.push(`conclusion ${id} claims full independence yet names dependencies: ${dependsOn.slice(0, 4).join(', ')}`)
    }
    edges.set(id, dependsOn.filter(target => byId.has(target)))
  }
  // Depth-first cycle detection over the derivation edges.
  const state = new Map()
  const visit = id => {
    const status = state.get(id)
    if (status === 'done') return
    if (status === 'open') { problems.push(`derivation cycle through conclusion ${id}`); return }
    state.set(id, 'open')
    for (const target of edges.get(id) ?? []) visit(target)
    state.set(id, 'done')
  }
  for (const id of edges.keys()) visit(id)
  return { problems: [...new Set(problems)], ids: [...byId.keys()] }
}

/**
 * Verify a CHART_BUDGET.json against its own arithmetic and its upstream map.
 *
 * `argumentMapPath` is optional but strongly expected: when it is present the
 * conclusion list must hash-match, which is what makes "do not pad the argument to
 * get more charts" enforceable rather than advisory.
 */
export function verifyChartBudget(budgetPath, { argumentMapPath = null } = {}) {
  const problems = []
  const notes = []
  let budget = null
  try {
    budget = JSON.parse(readFileSync(budgetPath, 'utf8'))
  } catch (error) {
    return { ok: false, problems: [`chart budget unreadable: ${String(error?.message ?? error)}`] }
  }
  if (!isPlainObject(budget)) return { ok: false, problems: ['chart budget is not an object'] }

  const conclusions = asArray(budget.conclusions)
  const figures = asArray(budget.figures)
  const tables = asArray(budget.tables)
  const evidenceUniverse = new Set(asArray(budget.evidenceIds).map(id => String(id)))

  // --- the declared inputs must be usable --------------------------------
  if (conclusions.length === 0) problems.push('no conclusions recorded; a chart budget needs the argument it illustrates')

  const noMethods = conclusions.filter(item => methodsOf(item).length === 0)
  if (noMethods.length > 0) {
    problems.push(`${noMethods.length} conclusion(s) record no argumentation method: ${noMethods.slice(0, 4).map(item => String(item?.id ?? '?')).join(', ')}`)
  }

  // Independence is what makes the sum meaningful, so an omission is a failure and not
  // a default: assuming 1 would let a page of corollaries claim a full report's worth of
  // argument volume.
  const missingIndependence = conclusions.filter(item => !Number.isFinite(Number(item?.independence)))
  if (missingIndependence.length > 0) {
    problems.push(`${missingIndependence.length} conclusion(s) declare no independence: ${missingIndependence.slice(0, 4).map(item => String(item?.id ?? '?')).join(', ')}`)
  }
  const outOfRange = conclusions.filter(item => {
    const value = Number(item?.independence)
    return Number.isFinite(value) && (value < INDEPENDENCE_RANGE[0] || value > INDEPENDENCE_RANGE[1])
  })
  if (outOfRange.length > 0) {
    problems.push(`independence outside ${INDEPENDENCE_RANGE[0]}–${INDEPENDENCE_RANGE[1]}: ${outOfRange.slice(0, 4).map(item => `${item?.id ?? '?'}=${item?.independence}`).join(', ')}`)
  }

  const dependency = inspectDependencies(conclusions)
  problems.push(...dependency.problems)

  const coefficient = Number(budget.coefficient)
  const tolerance = Number(budget.tolerance)
  if (!Number.isFinite(coefficient) || coefficient < COEFFICIENT_RANGE[0] || coefficient > COEFFICIENT_RANGE[1]) {
    problems.push(`coefficient ${budget.coefficient} outside ${COEFFICIENT_RANGE[0]}–${COEFFICIENT_RANGE[1]}`)
  }
  if (!Number.isFinite(tolerance) || tolerance < TOLERANCE_RANGE[0] || tolerance > TOLERANCE_RANGE[1]) {
    problems.push(`tolerance ${budget.tolerance} outside ${TOLERANCE_RANGE[0]}–${TOLERANCE_RANGE[1]}`)
  }

  const computed = computeBudget({ conclusions, coefficient, tolerance })

  // --- the arithmetic in the file must be the arithmetic -----------------
  for (const [field, actual] of [
    ['conclusionCount', computed.conclusionCount],
    ['averageMethods', computed.averageMethods],
    ['averageIndependence', computed.averageIndependence],
    ['quantity', computed.quantity],
    ['charts', computed.planned],
  ]) {
    const declared = Number(budget[field])
    if (Number.isFinite(declared) && declared !== actual) {
      problems.push(`${field} declared ${budget[field]} but the recorded inputs give ${actual}`)
    }
  }

  // --- floor: two figures and two body tables ---------------------------
  const declaredFigures = Number(budget.figureCount ?? figures.length)
  const declaredTables = Number(budget.tableCount ?? tables.length)
  if (declaredFigures < FLOOR_FIGURES) problems.push(`only ${declaredFigures} figure(s); the floor is ${FLOOR_FIGURES}`)
  if (declaredTables < FLOOR_TABLES) problems.push(`only ${declaredTables} table(s); the floor is ${FLOOR_TABLES}`)
  if (figures.length !== declaredFigures) problems.push(`figureCount ${declaredFigures} but ${figures.length} figures listed`)
  if (tables.length !== declaredTables) problems.push(`tableCount ${declaredTables} but ${tables.length} tables listed`)

  const charts = figures.length + tables.length
  if (Number(budget.charts) !== charts) problems.push(`charts declared ${budget.charts} but ${charts} are listed`)

  // --- proportion, unless the floor already decided it -------------------
  const [acceptedLow, acceptedHigh] = computed.accepted
  if (charts < acceptedLow || charts > acceptedHigh) {
    problems.push(computed.floorBound
      ? `k×Aquantity = ${computed.target} leaves the floor in charge, so exactly ${FLOOR_TOTAL} charts are expected; found ${charts}`
      : `${charts} charts outside the accepted range ${acceptedLow}–${acceptedHigh} (k=${computed.coefficient}, tolerance=${computed.tolerance}, Aquantity=${computed.quantity}, band ${computed.band[0]}–${computed.band[1]})`)
  }
  if (computed.floorBound) {
    notes.push(`floor in charge: k×Aquantity = ${computed.target} is below the floor ${FLOOR_TOTAL}`)
  }
  if (computed.independenceDiscount > 0) {
    notes.push(`independence discount: ${computed.naiveQuantity} → ${computed.quantity} (${computed.independenceDiscount} units removed by low-independence conclusions)`)
  }

  // --- no invented data: every chart points at real evidence ------------
  for (const chart of [...figures, ...tables]) {
    const id = String(chart?.id ?? '?')
    const ids = asArray(chart?.evidenceIds).map(value => String(value))
    if (ids.length === 0) problems.push(`chart ${id} names no evidence ids`)
    if (evidenceUniverse.size > 0) {
      const unknown = ids.filter(value => !evidenceUniverse.has(value))
      if (unknown.length > 0) {
        problems.push(`chart ${id} cites evidence not in the table: ${unknown.slice(0, 4).join(', ')}`)
      }
    }
    if (String(chart?.dataSource ?? '').trim() === '') problems.push(`chart ${id} names no data source`)
  }

  // --- no padding the argument to justify more charts -------------------
  if (argumentMapPath !== null && existsSync(argumentMapPath)) {
    const recorded = String(budget.argumentMapSha256 ?? '')
    const actual = sha256OfFile(argumentMapPath)
    if (recorded === '') {
      problems.push('chart budget does not record the hash of the argument map it was built from')
    } else if (actual !== null && recorded !== actual) {
      problems.push('the argument map changed after the chart budget was computed')
    }
    try {
      const map = JSON.parse(readFileSync(argumentMapPath, 'utf8'))
      const signature = item => `${String(item?.id ?? '')}:${Number(item?.independence ?? NaN)}`
      const mapConclusions = asArray(map?.conclusions).map(signature)
      const budgetConclusions = conclusions.map(signature)
      if (mapConclusions.join('|') !== budgetConclusions.join('|')) {
        problems.push('the chart budget concludes differently from the stage that wrote the argument (ids or independences differ)')
      }
    } catch (error) {
      problems.push(`argument map unreadable: ${String(error?.message ?? error)}`)
    }
  } else {
    notes.push('no argument map found next to the budget; the conclusion list was not cross-checked')
  }

  return {
    ok: problems.length === 0,
    problems,
    notes,
    computed,
    charts,
    figures: declaredFigures,
    tables: declaredTables,
  }
}
