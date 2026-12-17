/**
 * Chart budget: the proportion of figures and tables a report owes.
 *
 *   node test/chart-budget.mjs
 *
 * The rule is arithmetic, so the test is arithmetic:
 *
 *   Aquantity = Conclusion_N × AMethod_N
 *   Charts_N  = k × Aquantity × (1 ± tolerance)     with a 2+2 floor
 *
 * Two things must be impossible, and both are checked here rather than trusted:
 *
 *   - inventing charts to hit the ratio (every chart must cite evidence ids that
 *     exist in the declared universe);
 *   - padding the argument to justify more charts (the conclusion list is hash-bound
 *     to the stage that wrote it).
 *
 * The floor and the band can legitimately disagree for a thin report; then the floor
 * wins and the record has to say so.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import {
  COEFFICIENT_RANGE,
  FLOOR_FIGURES,
  FLOOR_TABLES,
  FLOOR_TOTAL,
  TOLERANCE_RANGE,
  computeBudget,
  verifyChartBudget,
} from '../lib/chart-budget.js'
import { auditStage } from '../lib/audit.js'

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const dir = mkdtempSync(join(tmpdir(), 'rw-budget-'))
const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex')

/** A conclusion list of `count` conclusions, each argued `methods` ways. */
function mapOf(count, methods) {
  return {
    conclusions: Array.from({ length: count }, (_, index) => ({
      id: `C${index + 1}`,
      text: `结论 ${index + 1}`,
      independence: 1,
      dependsOn: [],
      methods: Array.from({ length: methods }, (_, m) => `m${m + 1}`),
    })),
  }
}

/** Chart entries that cite real evidence. */
function charts(prefix, count, evidenceIds) {
  return Array.from({ length: count }, (_, index) => ({
    id: `${prefix}${index + 1}`,
    caption: `${prefix} ${index + 1} 的结论`,
    evidenceIds: [evidenceIds[index % evidenceIds.length]],
    dataSource: 'EVIDENCE.md',
  }))
}

/** Write an argument map plus a budget that claims to describe it. */
function writeCase(tag, { map, coefficient, tolerance, figures, tables, evidenceIds, override = {} }) {
  const root = join(dir, tag)
  mkdirSync(root, { recursive: true })
  const mapPath = join(root, 'ARGUMENT_MAP.json')
  writeFileSync(mapPath, JSON.stringify(map, null, 2), 'utf8')
  const computed = computeBudget({ conclusions: map.conclusions, coefficient, tolerance })
  const budget = {
    conclusions: map.conclusions.map(item => ({
      id: item.id,
      methods: item.methods,
      // The independence and its derivation edges are part of the argument volume, so
      // the budget has to carry them; dropping them here would make every fixture look
      // fully independent.
      independence: item.independence,
      dependsOn: item.dependsOn,
    })),
    evidenceIds,
    coefficient,
    tolerance,
    conclusionCount: computed.conclusionCount,
    averageMethods: computed.averageMethods,
    quantity: computed.quantity,
    charts: computed.planned,
    figureCount: figures.length,
    tableCount: tables.length,
    floorBound: computed.floorBound,
    figures,
    tables,
    argumentMapSha256: sha256(mapPath),
    ...override,
  }
  const budgetPath = join(root, 'CHART_BUDGET.json')
  writeFileSync(budgetPath, JSON.stringify(budget, null, 2), 'utf8')
  return { root, mapPath, budgetPath, budget, computed }
}

try {
  // --- 1. the arithmetic follows the published formula -------------------
  {
    const computed = computeBudget({ conclusions: mapOf(6, 3).conclusions, coefficient: 0.7, tolerance: 0.1 })
    check('Conclusion_N 与 AMethod_N 的乘积就是论证量',
      computed.quantity === computed.conclusionCount * computed.averageMethods,
      `${computed.conclusionCount} × ${computed.averageMethods} = ${computed.quantity}`)
    check('区间等于 k×Aquantity×(1±tolerance)',
      Math.abs(computed.band[0] - computed.target * 0.9) < 0.15
      && Math.abs(computed.band[1] - computed.target * 1.1) < 0.15,
      JSON.stringify(computed.band))
    check('论证量足够时不被下限接管', computed.floorBound === false)
    check('计划数落在可接受区间内',
      computed.planned >= computed.accepted[0] && computed.planned <= computed.accepted[1],
      `${computed.planned} in ${computed.accepted.join('~')}`)
    // The user's two examples of parameters must both be usable.
    const a = computeBudget({ conclusions: mapOf(6, 3).conclusions, coefficient: 0.5, tolerance: 0.05 })
    const b = computeBudget({ conclusions: mapOf(6, 3).conclusions, coefficient: 0.7, tolerance: 0.1 })
    check('k=0.5 与 tol=0.05 的组合可用', a.floorBound === false && a.planned >= FLOOR_TOTAL, JSON.stringify(a.accepted))
    check('k=0.7 与 tol=0.1 的组合可用', b.floorBound === false && b.planned >= FLOOR_TOTAL, JSON.stringify(b.accepted))
  }

  // --- 2. the floor wins for a thin report, and says so -----------------
  {
    const computed = computeBudget({ conclusions: mapOf(2, 2).conclusions, coefficient: 0.7, tolerance: 0.1 })
    check('论证量太小时由下限接管', computed.floorBound === true)
    check('下限接管时计划数就是 4', computed.planned === FLOOR_TOTAL, String(computed.planned))
    check('下限为 2 图 2 表', FLOOR_FIGURES === 2 && FLOOR_TABLES === 2 && FLOOR_TOTAL === 4)
  }

  // --- 3. parameter ranges are enforced --------------------------------
  check('系数范围是 0.3–1.0', COEFFICIENT_RANGE[0] === 0.3 && COEFFICIENT_RANGE[1] === 1.0)
  check('容差范围是 0.05–0.2', TOLERANCE_RANGE[0] === 0.05 && TOLERANCE_RANGE[1] === 0.2)

  // --- 4. a well-formed bundle passes ----------------------------------
  const evidenceIds = ['E1', 'E2', 'E3', 'E4', 'E5', 'E6']
  const good = writeCase('good', {
    map: mapOf(6, 3),
    coefficient: 0.7,
    tolerance: 0.1,
    figures: charts('F', 2, evidenceIds),
    tables: charts('T', 2, evidenceIds),
    evidenceIds,
    override: {},
  })
  // Six conclusions argued three ways is a quantity of 18, k=0.7 targets 12.6; four
  // charts is far below that band, so this bundle must FAIL — which proves the band is
  // actually enforced rather than decorative.
  const goodReport = verifyChartBudget(good.budgetPath, { argumentMapPath: good.mapPath })
  check('图表数远低于配比区间时失败', goodReport.ok === false, JSON.stringify(goodReport.problems))
  check('失败原因点名区间',
    goodReport.problems.some(text => /outside the accepted range/.test(text)),
    JSON.stringify(goodReport.problems))

  // --- 5. a bundle that matches the proportion passes ------------------
  const target = computeBudget({ conclusions: mapOf(6, 3).conclusions, coefficient: 0.7, tolerance: 0.1 })
  const matched = writeCase('matched', {
    map: mapOf(6, 3),
    coefficient: 0.7,
    tolerance: 0.1,
    figures: charts('F', Math.ceil(target.planned / 2), evidenceIds),
    tables: charts('T', Math.floor(target.planned / 2), evidenceIds),
    evidenceIds,
  })
  const matchedReport = verifyChartBudget(matched.budgetPath, { argumentMapPath: matched.mapPath })
  check('按配比出图时通过', matchedReport.ok === true, JSON.stringify(matchedReport.problems))
  check('通过的包报告了张数与论证量',
    matchedReport.charts === target.planned && matchedReport.computed.quantity === 18,
    `${matchedReport.charts} / ${matchedReport.computed.quantity}`)

  // --- 6. the floor-only case passes with exactly 4 --------------------
  const thin = writeCase('thin', {
    map: mapOf(2, 2),
    coefficient: 0.7,
    tolerance: 0.1,
    figures: charts('F', 2, evidenceIds),
    tables: charts('T', 2, evidenceIds),
    evidenceIds,
  })
  const thinReport = verifyChartBudget(thin.budgetPath, { argumentMapPath: thin.mapPath })
  check('论证量薄但凑够下限时通过', thinReport.ok === true, JSON.stringify(thinReport.problems))
  check('并记录了下限接管',
    thinReport.notes.some(text => /floor in charge/.test(text)),
    JSON.stringify(thinReport.notes))

  // --- 7. below the floor fails even if the proportion is satisfied ----
  {
    const broken = writeCase('below-floor', {
      map: mapOf(2, 2),
      coefficient: 0.7,
      tolerance: 0.1,
      figures: charts('F', 1, evidenceIds),
      tables: charts('T', 1, evidenceIds),
      evidenceIds,
    })
    const report = verifyChartBudget(broken.budgetPath, { argumentMapPath: broken.mapPath })
    check('低于下限失败（只有 1 图 1 表）', report.ok === false)
    check('失败原因点名图数不足', report.problems.some(text => /figure\(s\)/.test(text)), JSON.stringify(report.problems))
  }

  // --- 8. invented evidence fails --------------------------------------
  {
    const fabricated = writeCase('fabricated', {
      map: mapOf(6, 3),
      coefficient: 0.7,
      tolerance: 0.1,
      figures: charts('F', 6, evidenceIds),
      tables: charts('T', 7, evidenceIds),
      evidenceIds,
      override: { figures: [...charts('F', 6, evidenceIds), { id: 'F7', evidenceIds: ['E-ghost'], dataSource: 'X' }] },
    })
    // figureCount now disagrees with the list, which is itself a failure.
    const report = verifyChartBudget(fabricated.budgetPath, { argumentMapPath: fabricated.mapPath })
    check('图表引用不存在的证据时失败', report.ok === false)
    check('失败原因点名幽灵证据',
      report.problems.some(text => /evidence not in the table/.test(text)),
      JSON.stringify(report.problems))
  }
  {
    const noEvidence = writeCase('no-evidence', {
      map: mapOf(6, 3),
      coefficient: 0.7,
      tolerance: 0.1,
      figures: [...charts('F', 6, evidenceIds), { id: 'F7', evidenceIds: [], dataSource: 'X' }],
      tables: charts('T', 7, evidenceIds),
      evidenceIds,
      override: { figureCount: 7 },
    })
    const report = verifyChartBudget(noEvidence.budgetPath, { argumentMapPath: noEvidence.mapPath })
    check('图表没有证据 id 时失败',
      report.problems.some(text => /names no evidence ids/.test(text)),
      JSON.stringify(report.problems))
  }

  // --- 9. padding the argument to justify more charts fails ------------
  {
    // The budget claims twelve conclusions; the map it was built from says six.
    const padded = writeCase('padded', {
      map: mapOf(6, 3),
      coefficient: 0.7,
      tolerance: 0.1,
      figures: charts('F', 6, evidenceIds),
      tables: charts('T', 7, evidenceIds),
      evidenceIds,
      override: {
        conclusions: mapOf(12, 3).conclusions.map(item => ({ id: item.id, methods: item.methods })),
        conclusionCount: 12,
        averageMethods: 3,
        quantity: 36,
        charts: 25,
        figureCount: 6,
        tableCount: 7,
      },
    })
    const report = verifyChartBudget(padded.budgetPath, { argumentMapPath: padded.mapPath })
    check('事后加结论抬高配比时失败', report.ok === false)
    check('失败原因点名结论与上游不一致',
      report.problems.some(text => /concludes differently/.test(text)),
      JSON.stringify(report.problems))
  }
  {
    // Editing the map itself after the budget was computed must also be caught.
    const drifted = writeCase('drifted', {
      map: mapOf(6, 3),
      coefficient: 0.7,
      tolerance: 0.1,
      figures: charts('F', 6, evidenceIds),
      tables: charts('T', 7, evidenceIds),
      evidenceIds,
    })
    const extra = mapOf(9, 3)
    writeFileSync(drifted.mapPath, JSON.stringify(extra, null, 2), 'utf8')
    const report = verifyChartBudget(drifted.budgetPath, { argumentMapPath: drifted.mapPath })
    check('论证地图被改过时失败',
      report.problems.some(text => /argument map changed/.test(text)),
      JSON.stringify(report.problems))
  }

  // --- 10. bad parameters fail -----------------------------------------
  {
    const wild = writeCase('wild-k', {
      map: mapOf(6, 3),
      coefficient: 3.0,
      tolerance: 0.1,
      figures: charts('F', 6, evidenceIds),
      tables: charts('T', 7, evidenceIds),
      evidenceIds,
    })
    check('系数超出范围时失败',
      verifyChartBudget(wild.budgetPath, { argumentMapPath: wild.mapPath })
        .problems.some(text => /coefficient/.test(text)))
  }
  {
    const wild = writeCase('wild-tol', {
      map: mapOf(6, 3),
      coefficient: 0.7,
      tolerance: 0.9,
      figures: charts('F', 6, evidenceIds),
      tables: charts('T', 7, evidenceIds),
      evidenceIds,
    })
    check('容差超出范围时失败',
      verifyChartBudget(wild.budgetPath, { argumentMapPath: wild.mapPath })
        .problems.some(text => /tolerance/.test(text)))
  }
  {
    const bogus = writeCase('bogus-math', {
      map: mapOf(6, 3),
      coefficient: 0.7,
      tolerance: 0.1,
      figures: charts('F', 6, evidenceIds),
      tables: charts('T', 7, evidenceIds),
      evidenceIds,
      override: { quantity: 999 },
    })
    check('自报论证量与输入不符时失败',
      verifyChartBudget(bogus.budgetPath, { argumentMapPath: bogus.mapPath })
        .problems.some(text => /quantity declared/.test(text)))
  }

  // --- 11. a conclusion with no method fails ---------------------------
  {
    const empty = {
      conclusions: [
        { id: 'C1', methods: ['m1'] },
        { id: 'C2', methods: [] },
      ],
    }
    const broken = writeCase('no-method', {
      map: empty,
      coefficient: 0.5,
      tolerance: 0.05,
      figures: charts('F', 2, evidenceIds),
      tables: charts('T', 2, evidenceIds),
      evidenceIds,
    })
    check('结论没有论证方式时失败',
      verifyChartBudget(broken.budgetPath, { argumentMapPath: broken.mapPath })
        .problems.some(text => /no argumentation method/.test(text)))
  }

  // --- 11b. the argument volume is a weighted sum, not a product --------
  //
  //   Aquantity = Σ_j Conclusion_I(j) × AMethod_N(j)
  //
  // A claim that a material has a given crystal structure is argued by XRD, TEM,
  // spectroscopy and high-energy XRD refinement together; a corollary of another
  // conclusion has had part of its argument made upstream, so it counts for less.
  {
    const mixed = {
      conclusions: [
        // Four independent methods for the structural claim.
        { id: 'C1', independence: 1.0, methods: ['XRD', 'TEM', '光谱', '高能XRD精修'], dependsOn: [] },
        // A corollary: two methods, but only 40% of the argument is its own.
        { id: 'C2', independence: 0.4, methods: ['XRD', 'TEM'], dependsOn: ['C1'] },
        { id: 'C3', independence: 1.0, methods: ['统计', '对照'], dependsOn: [] },
      ],
    }
    const computed = computeBudget({ conclusions: mixed.conclusions, coefficient: 0.7, tolerance: 0.1 })
    check('论证量是逐条独立性×方法数的加权和',
      computed.quantity === 6.8,
      `${computed.contributions.join('+')} = ${computed.quantity}`)
    check('逐条贡献 = 独立性 × 方法数',
      computed.contributions[0] === 4 && computed.contributions[1] === 0.8 && computed.contributions[2] === 2,
      computed.contributions.join(','))
    check('朴素乘积会高估，差值被记录下来',
      computed.naiveQuantity === 8.1 && computed.independenceDiscount === 1.3,
      `${computed.naiveQuantity} → ${computed.quantity}`)
    check('平均独立性被报告', computed.averageIndependence === 0.8, String(computed.averageIndependence))

    // The whole point of the factor: splitting one claim into corollaries must not
    // manufacture argument volume.
    const padded = {
      conclusions: [
        { id: 'C1', independence: 1.0, methods: ['m1', 'm2'], dependsOn: [] },
        { id: 'C2', independence: 0.1, methods: ['m1'], dependsOn: ['C1'] },
        { id: 'C3', independence: 0.1, methods: ['m1'], dependsOn: ['C1'] },
        { id: 'C4', independence: 0.1, methods: ['m1'], dependsOn: ['C1'] },
      ],
    }
    const paddedVolume = computeBudget({ conclusions: padded.conclusions, coefficient: 0.7, tolerance: 0.1 })
    check('拆出一堆低独立性推论不会抬高论证量',
      paddedVolume.quantity < paddedVolume.naiveQuantity,
      `${paddedVolume.quantity} < ${paddedVolume.naiveQuantity}`)
  }

  // --- 11c. independence must be auditable -----------------------------
  {
    const base = mapOf(6, 3)
    const run = (tag, conclusions, extra = {}) => {
      const map = { conclusions }
      const built = writeCase(tag, {
        map,
        coefficient: 0.7,
        tolerance: 0.1,
        figures: charts('F', 6, evidenceIds),
        tables: charts('T', 7, evidenceIds),
        evidenceIds,
        override: { conclusionCount: conclusions.length, ...extra },
      })
      return verifyChartBudget(built.budgetPath, { argumentMapPath: built.mapPath })
    }

    const missing = run('no-independence', base.conclusions.map(({ independence, ...rest }) => rest))
    check('省略独立性会失败（不许默默当作 1）',
      missing.problems.some(text => /declare no independence/.test(text)),
      JSON.stringify(missing.problems))

    const tooLow = run('independence-low', base.conclusions.map((item, index) => index === 0
      ? { ...item, independence: 0.01, dependsOn: ['C2'] }
      : item))
    check('独立性低于 0.1 会失败',
      tooLow.problems.some(text => /independence outside/.test(text)),
      JSON.stringify(tooLow.problems))

    const noEdge = run('derived-without-edge', base.conclusions.map((item, index) => index === 0
      ? { ...item, independence: 0.5 }
      : item))
    check('声明低独立性却不说从哪里派生会失败',
      noEdge.problems.some(text => /names nothing it derives from/.test(text)),
      JSON.stringify(noEdge.problems))

    const fullButDerived = run('full-with-edge', base.conclusions.map((item, index) => index === 0
      ? { ...item, independence: 1, dependsOn: ['C2'] }
      : item))
    check('声明完全独立却又给依赖会失败',
      fullButDerived.problems.some(text => /full independence yet names dependencies/.test(text)),
      JSON.stringify(fullButDerived.problems))

    const dangling = run('dangling-edge', base.conclusions.map((item, index) => index === 0
      ? { ...item, independence: 0.5, dependsOn: ['C99'] }
      : item))
    check('依赖不存在的结论会失败',
      dangling.problems.some(text => /unknown id/.test(text)),
      JSON.stringify(dangling.problems))

    const selfRef = run('self-edge', base.conclusions.map((item, index) => index === 0
      ? { ...item, independence: 0.5, dependsOn: ['C1'] }
      : item))
    check('自称从自己派生会失败',
      selfRef.problems.some(text => /derives from itself/.test(text)),
      JSON.stringify(selfRef.problems))

    const cyclic = run('cyclic', base.conclusions.map((item, index) => {
      if (index === 0) return { ...item, independence: 0.5, dependsOn: ['C2'] }
      if (index === 1) return { ...item, independence: 0.5, dependsOn: ['C1'] }
      return item
    }))
    check('派生关系成环会失败',
      cyclic.problems.some(text => /cycle/.test(text)),
      JSON.stringify(cyclic.problems))

    const duplicate = run('duplicate', [...base.conclusions, { ...base.conclusions[0] }])
    check('重复的结论 id 会失败',
      duplicate.problems.some(text => /duplicate conclusion id/.test(text)),
      JSON.stringify(duplicate.problems))
  }

  // --- 11d. a derived conclusion cannot be swapped for an independent one ---
  //
  // Editing only the independence of a conclusion after the budget was computed has to
  // fail too, otherwise the hash would match while the arithmetic was built on a
  // different value.
  {
    const derived = {
      conclusions: [
        { id: 'C1', independence: 1, methods: ['m1', 'm2', 'm3'], dependsOn: [] },
        { id: 'C2', independence: 0.5, methods: ['m1', 'm2'], dependsOn: ['C1'] },
      ],
    }
    const built = writeCase('swapped', {
      map: derived,
      coefficient: 0.7,
      tolerance: 0.1,
      figures: charts('F', 2, evidenceIds),
      tables: charts('T', 2, evidenceIds),
      evidenceIds,
    })
    const swappedMap = {
      conclusions: [
        { id: 'C1', independence: 1, methods: ['m1', 'm2', 'm3'], dependsOn: [] },
        { id: 'C2', independence: 1, methods: ['m1', 'm2'], dependsOn: [] },
      ],
    }
    writeFileSync(built.mapPath, JSON.stringify(swappedMap, null, 2), 'utf8')
    const report = verifyChartBudget(built.budgetPath, { argumentMapPath: built.mapPath })
    check('只改独立性也会被发现（哈希漂移）',
      report.problems.some(text => /argument map changed/.test(text)),
      JSON.stringify(report.problems))
  }

  // --- 12. the audit surfaces it as a check, not a warning -------------
  {
    const t = (key, params) => {
      if (key === 'h.audit.chartBudgetOk') return `ok ${params.charts} charts / volume ${params.quantity}`
      if (key === 'h.audit.chartBudgetFail') return `fail ${params.list}`
      return key
    }
    const skill = { content: '## 验收断言\n- a\n- b\n- c\n' }

    const passStage = {
      index: 4,
      title: '正文图表',
      skillKey: 'rh-review-figures',
      artifacts: [{ path: matched.budgetPath }, { path: matched.mapPath }],
      summary: '按论证量 18 出 13 张图表，图 7 张表 6 张，全部指回证据条目。',
    }
    const passAudit = auditStage({ stage: passStage, skill, t, previous: null })
    const passCheck = (passAudit.checks ?? []).find(item => item.id === 'chart-budget')
    check('审计里出现 chart-budget 检查项', passCheck !== undefined)
    check('合规配比在审计里是 pass', passCheck?.status === 'pass', JSON.stringify(passCheck))

    const failStage = { ...passStage, artifacts: [{ path: good.budgetPath }, { path: good.mapPath }] }
    const failAudit = auditStage({ stage: failStage, skill, t, previous: null })
    const failCheck = (failAudit.checks ?? []).find(item => item.id === 'chart-budget')
    check('不合规配比在审计里是 fail', failCheck?.status === 'fail', JSON.stringify(failCheck))
    check('fail 会让整个审计不通过', failAudit.ok === false)

    const plainStage = {
      index: 3,
      title: '报告成文',
      skillKey: 'rh-survey-write',
      artifacts: [{ path: join(matched.root, 'ARGUMENT_MAP.json') }],
      summary: '产出报告正文，结论六条，每条三种论证方式。',
    }
    const plainAudit = auditStage({ stage: plainStage, skill, t, previous: null })
    check('没有配比文件的环节不做这项检查',
      (plainAudit.checks ?? []).every(item => item.id !== 'chart-budget'))
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nCHART BUDGET OK' : `\nCHART BUDGET FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
