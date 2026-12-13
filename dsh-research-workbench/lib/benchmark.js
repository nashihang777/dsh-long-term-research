/**
 * Benchmark a workflow's review against a human-written review of the same topic.
 *
 * "Is this good enough" is otherwise an opinion. The benchmark turns it into numbers a user
 * can act on: how much shorter, how many fewer equations, how many fewer references, which
 * topical clusters the human covers and this one does not, and how many figures are data
 * plots versus schematics.
 *
 * It is a comparison, never a verdict: language, house style and audience differ, and the
 * report says so rather than implying the shorter document is worse in every respect.
 */

/** Clusters used to compare topical coverage. Keys are matched case-insensitively. */
export const BENCH_CLUSTERS = {
  history: ['history', 'early', 'historical', '历史', '早期', '起源'],
  criteria: ['criteria', 'criterion', '判据', 'crossover', 'phase diagram', '相图'],
  theory: ['gap equation', 'mean-field', 'mean field', 't-matrix', 'dmft', 'qmc', '变分', '方程', 'theory'],
  unitary: ['unitary', 'bertsch', '幺正'],
  fluctuation: ['fluctuation', 'pseudogap', '涨落', '赝能隙', 'bkt'],
  disorder: ['disorder', 'film', '2d', '无序', '薄膜', '二维'],
  materials: ['cuprate', 'fese', 'organic', 'heavy fermion', '铜氧', '有机', '重费米子', '材料'],
  platforms: ['cold atom', 'moiré', 'moire', 'interface', '冷原子', '摩尔', '界面', '石墨烯'],
}

/** Count how many clusters a text touches, and with what weight. */
export function clusterCoverage(text) {
  const body = String(text ?? '').toLowerCase()
  const result = {}
  for (const [cluster, needles] of Object.entries(BENCH_CLUSTERS)) {
    let count = 0
    for (const needle of needles) {
      const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')
      count += (body.match(pattern) ?? []).length
    }
    result[cluster] = count
  }
  return result
}

/**
 * Count the reference base.
 *
 * A .bib file states its own size. Otherwise the bibliography and the in-text citations share
 * one numbering, so the number of DISTINCT ids is the size of the base — layout-independent,
 * which is what a comparison needs. Counting occurrences would count citations instead, and
 * guessing a region breaks on two-column PDFs.
 */
export function countReferenceEntries(text) {
  const all = String(text ?? '')
  const bibEntries = (all.match(/^\s*@\w+\s*\{/gm) ?? []).length
  if (bibEntries > 0) return bibEntries
  const ids = new Set()
  for (const match of all.matchAll(/\[(\d{1,3})\]/g)) ids.add(match[1])
  return ids.size
}
/** Display equations in a text: environments, \[ \], and $$ blocks. */
export function countEquations(text) {
  const body = String(text ?? '')
  const display = (body.match(/\\begin\{equation\}|\\\[|\$\$/g) ?? []).length
  const inline = (body.match(/\$[^$\n]{2,}\$/g) ?? []).length
  return { display, inline }
}

/** Figure kinds from a manifest, if the stage produced one. */
export function figureMix(chartBudget) {
  const charts = Array.isArray(chartBudget?.charts) ? chartBudget.charts : []
  let data = 0
  let schematic = 0
  for (const chart of charts) {
    const kind = String(chart?.kind ?? '').toLowerCase()
    if (kind === 'data' || kind === 'phase') data += 1
    else schematic += 1
  }
  return { data, schematic, total: charts.length }
}

/**
 * Build the comparison report.
 *
 * `ours` and `reference` are `{ text, equations, references, figures, chars }`; every field is
 * optional so a partial read still produces a report instead of throwing.
 */
export function benchmarkReview({ ours, reference, taskName = '' }) {
  const ourText = String(ours?.text ?? '')
  const refText = String(reference?.text ?? '')
  const ourClusters = clusterCoverage(ourText)
  const refClusters = clusterCoverage(refText)
  const clusters = Object.keys(BENCH_CLUSTERS).map(cluster => ({
    cluster,
    ours: ourClusters[cluster] ?? 0,
    reference: refClusters[cluster] ?? 0,
    // "missing" means the human review discusses it and this one barely does.
    missing: (refClusters[cluster] ?? 0) >= 5 && (ourClusters[cluster] ?? 0) <= 1,
  }))
  const ourEq = ours?.equations ?? countEquations(ourText)
  // null means cannot be counted (a PDF has no LaTeX), which differs from zero.
  const refEq = reference?.equations === null ? null : (reference?.equations ?? countEquations(refText))
  return {
    taskName,
    our: {
      chars: ourText.length,
      display: ourEq.display,
      inline: ourEq.inline,
      references: Number(ours?.references ?? 0),
      figures: Number(ours?.figures ?? 0),
    },
    reference: {
      chars: refText.length,
      display: refEq === null ? null : refEq.display,
      inline: refEq === null ? null : refEq.inline,
      references: Number(reference?.references ?? 0),
      figures: Number(reference?.figures ?? 0),
    },
    ratios: {
      length: refText.length === 0 ? null : Number((ourText.length / refText.length).toFixed(2)),
      equations: refEq === null || refEq.display === 0 ? null : Number((ourEq.display / refEq.display).toFixed(2)),
      references: Number(reference?.references ?? 0) === 0
        ? null
        : Number((Number(ours?.references ?? 0) / Number(reference.references)).toFixed(2)),
    },
    clusters,
    missingClusters: clusters.filter(item => item.missing).map(item => item.cluster),
  }
}

/** Render the benchmark as Markdown, with the caveats kept visible. */
export function benchmarkMarkdown(result, { language = 'zh' } = {}) {
  const zh = language !== 'en'
  const lines = []
  lines.push(zh ? '# 对标人类综述：差异报告' : '# Benchmark against a human review')
  lines.push('')
  lines.push(zh
    ? `对比对象：任务「${result.taskName}」的成品 vs 人类综述全文。`
    : `Task "${result.taskName}" versus a human-written review.`)
  lines.push('')
  lines.push(zh
    ? '> 这是差异度量，不是质量裁决。语言、篇幅与读者不同，短不等于差；但**概念覆盖**与**可复算性**的缺口是可以行动的信号。'
    : '> A measurement, not a verdict. Language, length and audience differ; shorter is not automatically worse. Gaps in concept coverage and recomputability are actionable signals.')
  lines.push('')
  lines.push(zh ? '| 指标 | 本工作流 | 人类综述 | 比值 |' : '| Metric | Workflow | Human | Ratio |')
  lines.push('|---|---|---|---|')
  const r = result.ratios
  lines.push(zh ? `| 篇幅（字符） | ${result.our.chars} | ${result.reference.chars} | ${r.length ?? '—'} |`
    : `| Length (chars) | ${result.our.chars} | ${result.reference.chars} | ${r.length ?? '—'} |`)
  const refEqText = result.reference.display === null
    ? (zh ? '不可统计（PDF 无 LaTeX）' : 'n/a (PDF, no LaTeX)')
    : String(result.reference.display)
  lines.push(zh ? `| 显示公式 | ${result.our.display} | ${refEqText} | ${r.equations ?? '—'} |`
    : `| Display equations | ${result.our.display} | ${refEqText} | ${r.equations ?? '—'} |`)
  lines.push(zh ? `| 参考文献 | ${result.our.references} | ${result.reference.references} | ${r.references ?? '—'} |`
    : `| References | ${result.our.references} | ${result.reference.references} | ${r.references ?? '—'} |`)
  lines.push(zh ? `| 图 | ${result.our.figures} | ${result.reference.figures} | — |`
    : `| Figures | ${result.our.figures} | ${result.reference.figures} | — |`)
  lines.push('')
  lines.push(zh ? '## 概念簇覆盖（每 10 万字符归一化前的原始命中）' : '## Concept clusters (raw hits)')
  lines.push('')
  lines.push(zh ? '| 簇 | 本工作流 | 人类综述 | 判定 |' : '| Cluster | Workflow | Human | Verdict |')
  lines.push('|---|---|---|---|')
  for (const item of result.clusters) {
    const verdict = item.missing ? (zh ? '**未覆盖**' : '**missing**') : (zh ? '有' : 'covered')
    lines.push(`| ${item.cluster} | ${item.ours} | ${item.reference} | ${verdict} |`)
  }
  lines.push('')
  if (result.missingClusters.length > 0) {
    lines.push(zh
      ? `**优先补的三件事**：${result.missingClusters.slice(0, 3).join('、')} 这三簇人类综述在用、本工作流几乎没展开。`
      : `**Fix first**: ${result.missingClusters.slice(0, 3).join(', ')} — the human review develops these, this one barely touches them.`)
  } else {
    lines.push(zh ? '**没有整簇缺失**；差异主要在深度（公式与引文密度）而非覆盖面。'
      : '**No cluster is entirely missing**; the difference is depth (equations, citation density) rather than coverage.')
  }
  lines.push('')
  return lines.join('\n')
}
