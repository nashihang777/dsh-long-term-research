/**
 * The two audit rules that keep a deliverable readable and a patent promise honest.
 *
 *   node test/audit-rules.mjs
 *
 * Both came from one report: its body carried sentences like "两处空白必须留着……只能记为
 * 待验证问题，不作结论", and "专利库也没系统接入". Two separate defects:
 *
 *   1. the workflows never asked for a patent scan, although a patents skill group existed;
 *   2. nothing said where gap notes belong, so the model wrote them into the deliverable.
 *
 * `patent-coverage` fixes the first (a promise the stage must keep), `body-clean` the second.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { auditStage } from '../lib/audit.js'

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

/** Minimal dictionary: the checks only need their own keys present. */
const t = key => key

const dir = mkdtempSync(join(tmpdir(), 'rw-audit-rules-'))

function stageWith(files) {
  const artifacts = []
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name)
    writeFileSync(path, content, 'utf8')
    artifacts.push({ path, note: name })
  }
  return {
    stage: {
      index: 2,
      title: '采集',
      summary: '完成第 2 环：按冻结方案跑了 8 条检索式并建立台账，缺口记入 GAPS.md（G1、G2）。',
      artifacts,
      audit: null,
    },
    skill: { key: 'rh-survey-collect', content: '- 断言一\n- 断言二\n- 断言三' },
  }
}

const PATENTS_GOOD = `# 专利检索结果

| 公开号 | 标题 | 申请人 | 公开日 | 与本题关系 | 来源 |
|---|---|---|---|---|---|
| CN114523456A | 一种稀土分离方法 | 某公司 | 2021-05-25 | 同技术路线 | https://example.org/1 |
| US2022012345A1 | Rare earth separation | 某公司 | 2022-04-21 | 相邻路线 | https://example.org/2 |
`

const PATENTS_BAD = `# 专利检索结果

没有接入专利库，暂未查到。
`

const BODY_CLEAN = `# 稀土产业调研报告

## 一、情况

本地磁材产能利用率约 62%（见 G1）。两处空白必须留着，待后续补查（见 G2）。

## 二、建议

建议以园区为主体推进共享熔炼中心。
`

const BODY_DIRTY = `# 稀土产业调研报告

## 一、情况

项目立项证据没拿到，专利库也没系统接入——补检已经看到 2 件相关专利。
14 条缺口补核之前，"工业侧是不是已经在做"只能记为待验证问题，不作结论。
`

try {
  // --- patent-coverage ------------------------------------------------
  {
    const { stage, skill } = stageWith({ 'PATENTS.md': PATENTS_GOOD })
    const report = auditStage({ stage, skill, t, entry: { patentScan: '需要' } })
    const found = report.checks.find(item => item.id === 'patent-coverage')
    check('填了需要且给了合规 PATENTS.md → pass', found?.status === 'pass', JSON.stringify(found))
  }

  {
    const { stage, skill } = stageWith({ 'PATENTS.md': PATENTS_BAD, 'REPORT.md': BODY_CLEAN })
    const report = auditStage({ stage, skill, t, entry: { patentScan: '需要' } })
    const found = report.checks.find(item => item.id === 'patent-coverage')
    check('填了需要但 PATENTS.md 没有可识别记录 → fail', found?.status === 'fail', JSON.stringify(found))
  }

  {
    const { stage, skill } = stageWith({ 'REPORT.md': BODY_CLEAN })
    const report = auditStage({ stage, skill, t, entry: { patentScan: '需要' } })
    const found = report.checks.find(item => item.id === 'patent-coverage')
    check('填了需要却没交 PATENTS.md → fail', found?.status === 'fail', JSON.stringify(found))
  }

  {
    const { stage, skill } = stageWith({ 'REPORT.md': BODY_CLEAN })
    const report = auditStage({ stage, skill, t, entry: { patentScan: '不需要' } })
    const found = report.checks.find(item => item.id === 'patent-coverage')
    check('填了不需要 → 不产生这条检查（不强行要专利）', found === undefined, JSON.stringify(found))
  }

  {
    // A different skill has no patent obligation, even when the brief asks.
    const { stage } = stageWith({ 'REPORT.md': BODY_CLEAN })
    const report = auditStage({ stage, skill: { key: 'rh-survey-write', content: '- 断言一\n- 断言二\n- 断言三' }, t, entry: { patentScan: '需要' } })
    check('非采集环节不背专利义务',
      report.checks.every(item => item.id !== 'patent-coverage'))
  }

  // --- body-clean -----------------------------------------------------
  {
    const { stage } = stageWith({ 'REPORT.md': BODY_DIRTY, 'GAPS.md': 'G1 …\nG2 …\n' })
    const report = auditStage({ stage, skill: { key: 'rh-survey-write', content: '- 断言一\n- 断言二\n- 断言三' }, t, entry: null })
    const found = report.checks.find(item => item.id === 'body-clean')
    check('正文出现过程性自述 → fail', found?.status === 'fail', JSON.stringify(found))
    // The dictionary is stubbed, so the detail is the key; what matters is that the failure
    // names the phrase list rather than saying only "failed".
    check('失败详情指向具体的自述规则', String(found?.detail ?? '') === 'h.audit.bodyCleanFail',
      String(found?.detail))
  }

  {
    const { stage } = stageWith({ 'REPORT.md': BODY_CLEAN, 'GAPS.md': 'G1 …\nG2 …\n' })
    const report = auditStage({ stage, skill: { key: 'rh-survey-write', content: '- 断言一\n- 断言二\n- 断言三' }, t, entry: null })
    const found = report.checks.find(item => item.id === 'body-clean')
    check('正文只引用编号 → pass', found?.status === 'pass', JSON.stringify(found))
  }

  {
    // The gap ledger itself is allowed to say these things — that is its job.
    const { stage } = stageWith({ 'GAPS.md': BODY_DIRTY })
    const report = auditStage({ stage, skill: { key: 'rh-survey-write', content: '- 断言一\n- 断言二\n- 断言三' }, t, entry: null })
    const found = report.checks.find(item => item.id === 'body-clean')
    check('GAPS.md 里出现这些说法不算违规',
      found === undefined || found.status === 'pass', JSON.stringify(found))
  }

  {
    // Ordinary subject matter must not trip the scan: "人才缺口" is content.
    const { stage } = stageWith({ 'REPORT.md': '# 报告\n\n当地存在明显的人才缺口，需引进 200 人。\n' })
    const report = auditStage({ stage, skill: { key: 'rh-survey-write', content: '- 断言一\n- 断言二\n- 断言三' }, t, entry: null })
    const found = report.checks.find(item => item.id === 'body-clean')
    check('「人才缺口」这类正文内容不误判', found?.status === 'pass', JSON.stringify(found))
  }

  {
    const { stage } = stageWith({ 'REPORT.md': BODY_DIRTY })
    const report = auditStage({ stage, skill: { key: 'rh-research-lit', content: '- 断言一\n- 断言二\n- 断言三' }, t, entry: null })
    check('非正文类技能不做正文扫描（文献环节只交台账）',
      report.checks.every(item => item.id !== 'body-clean'))
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nAUDIT RULES OK' : `\nAUDIT RULES FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
