/**
 * W9 survey-report quality upgrade: reader-first structure, primary-data option,
 * action cards, visual narrative, reader testing and export integrity.
 *
 * Static assertions over the seeded skills/workflow plus a source-level check that
 * the export verifier detects duplicate DOCX paragraphs (the failure measured on
 * the real W9 procurement report: one bullet repeated 44 times).
 */
import { readFileSync } from 'node:fs'
import { BUILTIN_SKILLS, BUILTIN_WORKFLOWS } from '../lib/seed/index.js'

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const skill = key => BUILTIN_SKILLS.find(item => item.key === key) ?? { content: '', description: '', whenToUse: '' }
const survey = BUILTIN_WORKFLOWS.find(item => item.key === 'survey')

// --- entry inputs: report type and audience are optional but asked ------------
check('W9 入口询问报告类型（案头/实地/混合）',
  (survey.entryInputs ?? []).some(input => input.key === 'reportType' && input.required !== true))
check('W9 入口询问读者对象', (survey.entryInputs ?? []).some(input => input.key === 'audience' && input.required !== true))

// --- survey design --------------------------------------------------------------
const design = skill('rh-survey-design').content
check('方案环节写明报告类型、读者与交付形态', /报告类型/.test(design) && /读者对象/.test(design) && /交付形态/.test(design))
check('方案环节要求一手数据通道与样本设计', /一手数据通道/.test(design) && /目标样本量/.test(design) && /采集方式/.test(design))
check('方案环节预先给出执行摘要与报告说明骨架', /一页纸执行摘要/.test(design) && /报告说明/.test(design))

// --- collection ---------------------------------------------------------------
const collect = skill('rh-survey-collect').content
check('采集环节要求 RESEARCH_METHOD.md 与 PRIMARY_DATA.md', collect.includes('RESEARCH_METHOD.md') && collect.includes('PRIMARY_DATA.md'))
check('采集环节写清案头/实地/混合与一手数据规则', /报告类型/.test(collect) && /一手数据通道/.test(collect) && /不得编造/.test(collect))
check('采集环节要求可外推边界与局限', /可外推边界/.test(collect) && /局限/.test(collect))

// --- report writing -------------------------------------------------------------
const write = skill('rh-survey-write').content
check('成文环节要求一页纸执行摘要的三件套', write.includes('一页纸执行摘要') && write.includes('3–5 条关键发现') && write.includes('3 条建议'))
check('成文环节要求判断式标题与章节小结', write.includes('判断式标题') && write.includes('本章结论') && write.includes('本章小结'))
check('成文环节给段落长度与结构约束', write.includes('200 字') && write.includes('一句判断 + 2–4 条证据'))
check('成文环节要求行动卡与 P0/P1/P2 排序', write.includes('行动卡') && write.includes('P0/P1/P2') && write.includes('30 天与 90 天') && write.includes('不做什么'))
check('成文环节隔离过程语言与内部编号', write.includes('正文不出现任务号') && write.includes('CHART_BUDGET.json') && write.includes('DATA_CALIBER.md'))
check('成文环节把引用改为短引并保留证据表', write.includes('短引') && write.includes('M、T、G、C'))
check('成文环节要求 3 分钟读者测试自检', write.includes('3 分钟读者测试'))

// --- figures --------------------------------------------------------------------
const figures = skill('rh-review-figures').content
check('图表环节要求每章关键图与调研报告主图下限', figures.includes('每章至少 1 张关键图') && figures.includes('正文主图不少于 4 张') && figures.includes('readerFloor'))
check('图表环节要求结论式标题与图上关键标注', figures.includes('标题写结论') && figures.includes('关键值、变化或基准') && figures.includes('注释气泡'))
check('图表环节要求主文图注表注不超过两行', figures.includes('不超过两行') && figures.includes('口径、证据数、哈希'))
check('图表环节要求长文本清单表放附录', figures.includes('长文本清单表') && figures.includes('放附录'))

// --- review ---------------------------------------------------------------------
const review = skill('rh-research-review').content
check('评审技能加入读者体验与视觉表达维度', review.includes('读者体验') && review.includes('视觉表达') && review.includes('15/10'))
check('评审技能加入一页纸测试与 3 分钟读者测试', review.includes('一页纸测试') && review.includes('3 分钟读者测试'))
check('评审技能把过程语言泄漏与行动卡缺项列为问题', review.includes('过程语言与内部编号泄漏') && review.includes('行动卡'))

// --- export ---------------------------------------------------------------------
const exporter = skill('rh-report-export').content
check('导出技能要求封面、目录域与页码域', exporter.includes('封面') && exporter.includes('TOC 域') && exporter.includes('PAGE 域'))
check('导出技能要求检测 DOCX 重复段落与空标题', exporter.includes('重复段落') && exporter.includes('20 字以上') && exporter.includes('空标题'))
check('导出校验模块会统计 DOCX 重复段落',
  readFileSync(new URL('../lib/export-verify.js', import.meta.url), 'utf8').includes('duplicates') &&
  readFileSync(new URL('../lib/export-verify.js', import.meta.url), 'utf8').includes('repeats a paragraph'))

// --- workflow contracts -----------------------------------------------------------
const reviewText = survey.contracts.review
check('W9 评审契约要求读者体验与读者测试', reviewText.includes('读者体验') && reviewText.includes('视觉表达') && reviewText.includes('3 分钟读者测试'))
const acceptance = survey.contracts.acceptance
check('第 1 环契约加入报告类型与一手数据计划', /报告类型（案头研究／实地调研／混合调研）/.test(acceptance) && acceptance.includes('一手通道'))
check('第 2 环契约要求 RESEARCH_METHOD.md 与一手数据记录', acceptance.includes('RESEARCH_METHOD.md') && acceptance.includes('一手数据记录'))
check('第 3 环契约要求执行摘要、判断句标题、章节小结与行动卡', acceptance.includes('一页纸执行摘要') && acceptance.includes('判断句') && acceptance.includes('本章小结') && acceptance.includes('行动卡'))
check('第 3 环契约要求过程语言与内部文件名不进入正文', acceptance.includes('BRIEF.md') && acceptance.includes('CHART_BUDGET.json') && acceptance.includes('DATA_CALIBER.md'))
check('第 4 环契约要求每章关键图与 readerFloor', acceptance.includes('正文主图不少于 4 张') && acceptance.includes('每章至少 1 张关键图') && acceptance.includes('readerFloor'))
check('第 5 环契约要求读者体验评分与读者测试结论', acceptance.includes('读者体验与视觉表达两个维度评分') && acceptance.includes('3 分钟读者测试'))
check('第 9 环契约要求封面/目录/页码与重复段落检查', acceptance.includes('报告说明页') && acceptance.includes('TOC') && acceptance.includes('PAGE') && acceptance.includes('重复出现 3 次及以上'))
check('W9 退出条件要求 3 分钟读者测试与成品一致性检查', survey.contracts.exit.includes('3 分钟读者测试') && survey.contracts.exit.includes('成品一致性检查'))
check('循环比对与自动存储模板技能解析并传递表达层 expression',
  skill('rh-loop-compare').content.includes('expression') && skill('rh-template-autostore').content.includes('expression')
  && acceptance.includes('expression 含非空 frontMatter'))
check('W9 契约仍在服务可存长度上限 20000 字符内',
  survey.contracts.acceptance.length <= 20000 && survey.contracts.review.length <= 20000 && survey.contracts.exit.length <= 20000,
  `${survey.contracts.acceptance.length}`)

// --- skills keep the seed audit invariants ----------------------------------------
for (const key of ['rh-survey-design', 'rh-survey-collect', 'rh-survey-write', 'rh-review-figures', 'rh-research-review', 'rh-report-export']) {
  const item = skill(key)
  check(`${key} 描述长度仍在 80–140`, item.description.length >= 80 && item.description.length <= 140, String(item.description.length))
  const assertions = (item.content.split('## 验收断言')[1] ?? '').split('## ')[0].split('\n').filter(line => line.trim().startsWith('- '))
  check(`${key} 验收断言 3–6 条`, assertions.length >= 3 && assertions.length <= 6, String(assertions.length))
}

console.log(failures === 0 ? '\nSURVEY QUALITY OK' : `\nSURVEY QUALITY FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
