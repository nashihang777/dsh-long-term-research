/**
 * The structure templates that ship with the plugin.
 *
 * Each one encodes a genuine organising principle rather than a list of headings: the
 * `intent` of a section says what that section is FOR, which is what the writing stage needs.
 * `topics` are the tags used to match a task's subject; they are checked by the template test,
 * so a template that can never be selected is a failure, not a decoration.
 */
export const BUILTIN_TEMPLATES = [
  {
    id: 'superconductivity-crossover',
    name: '超导 BCS–BEC 跨越式综述',
    source: 'builtin',
    kind: 'review',
    topics: ['超导', 'superconduct', 'BCS', 'BEC', 'crossover', '跨越', '赝能隙', 'pseudogap', '铜氧', 'cuprate', 'FeSe', '配对', 'pairing'],
    notes: '面向超导/强关联配对类主题：以判据、机制、理论、材料四级展开，理论章必须有公式推导，材料章按体系家族逐个判定。',
    sections: [
      { title: '引言与研究背景', intent: '历史脉络与问题由来，至少六个年代节点，落到本综述要回答的问题', minWords: 1500, required: true },
      { title: '判据与相图', intent: '给出可操作判据及其定义量、常用探针、适用边界，并给出全局相图', minWords: 2500, required: true },
      { title: '微观理论', intent: '弱耦合端、强耦合端与跨越区的理论构造，每一步给出显式方程与符号表', minWords: 3000, required: true },
      { title: '机制与调控', intent: '什么量被压缩/放大导致跨越，分有证据的路径与仅有提示的路径', minWords: 2000, required: true },
      { title: '材料与平台实证', intent: '按体系家族逐个核对判据，明确哪些成立、哪些不成立、缺什么', minWords: 3000, required: true },
      { title: '无序与低维效应', intent: '无序、界面、二维涨落如何改变判据的读数', minWords: 1200, required: false },
      { title: '分歧、空白与展望', intent: '把分歧归因到口径而非立场；空白区分"没人做"与"没做成"', minWords: 1200, required: true },
      { title: '判决实验建议', intent: '给出能在同一体系上联测多条判据的可执行方案', minWords: 600, required: false },
    ],
  },
  {
    id: 'general-review',
    name: '通用专题综述（兜底）',
    source: 'builtin',
    kind: 'review',
    topics: [],
    notes: '任何主题都可用的骨架：背景→现状→方法→证据→分歧→展望。没有主题匹配时用它，并在报告里说明是兜底。',
    sections: [
      { title: '引言', intent: '问题是什么、为什么现在值得综述', minWords: 1000, required: true },
      { title: '研究现状', intent: '按问题或方法组织已有工作，而不是按年份罗列', minWords: 2500, required: true },
      { title: '方法与证据', intent: '主流方法、可复现的判据、证据强度分级', minWords: 2000, required: true },
      { title: '主要结论与分歧', intent: '共识、分歧、以及分歧的来源', minWords: 2000, required: true },
      { title: '空白与展望', intent: '区分"没人做"与"没做成"', minWords: 800, required: true },
    ],
  },
  {
    id: 'materials-systems',
    name: '材料体系综述',
    source: 'builtin',
    kind: 'review',
    topics: ['材料', 'materials', '合金', 'alloy', '陶瓷', 'ceramic', '相图', 'phase', '合成', 'synthesis', '薄膜', 'film'],
    notes: '面向材料类主题：按体系家族与制备路线展开，性能对比必须同口径。',
    sections: [
      { title: '引言与需求背景', intent: '应用牵引与材料瓶颈', minWords: 1000, required: true },
      { title: '体系分类与相图', intent: '按家族分类，给出相图与稳定性边界', minWords: 2000, required: true },
      { title: '制备与工艺', intent: '合成路线、工艺窗口、可重复性', minWords: 2000, required: true },
      { title: '性能与测试口径', intent: '同一性能指标在不同文献里的口径差异', minWords: 2000, required: true },
      { title: '代表体系对比', intent: '表格化对比，注明数据来源与测试条件', minWords: 2000, required: true },
      { title: '瓶颈与展望', intent: '工程化瓶颈与研究空白', minWords: 800, required: true },
    ],
  },
  {
    id: 'theory-methods',
    name: '理论与方法综述',
    source: 'builtin',
    kind: 'review',
    topics: ['理论', 'theory', '方法', 'method', '算法', 'algorithm', '证明', 'proof', '模型', 'model', 'approximation'],
    notes: '面向理论/算法类主题：以定义、假设、推导、复杂度或误差界为主线。',
    sections: [
      { title: '引言与问题形式化', intent: '把问题写成可讨论的形式，给出记号表', minWords: 1200, required: true },
      { title: '基础框架与假设', intent: '各框架的假设与适用范围', minWords: 2000, required: true },
      { title: '推导与主要结果', intent: '关键定理/公式的推导链', minWords: 2500, required: true },
      { title: '方法比较与复杂度', intent: '同口径比较，给出误差界或复杂度', minWords: 2000, required: true },
      { title: '开放问题', intent: '尚未解决的问题与可能的路径', minWords: 800, required: true },
    ],
  },
  {
    id: 'policy-industry',
    name: '政策与产业调研式综述',
    source: 'builtin',
    kind: 'both',
    topics: ['政策', 'policy', '产业', 'industry', '治理', 'governance', '规划', '规划建议', '市场', 'market'],
    notes: '面向政策/产业类主题：情况—分析—观点—建议，数字必须回到台账。',
    sections: [
      { title: '引言与问题背景', intent: '决策者关心的问题与时间窗', minWords: 1000, required: true },
      { title: '现状与数据', intent: '用台账数字描述现状，标明口径与来源', minWords: 2000, required: true },
      { title: '机制与成因分析', intent: '解释为什么是这样，而不是再列一遍数据', minWords: 2000, required: true },
      { title: '国内外对比', intent: '同口径对比，指出不可比之处', minWords: 1500, required: false },
      { title: '问题与风险', intent: '可核实的问题清单与风险等级', minWords: 1500, required: true },
      { title: '建议与可行性', intent: '每条建议都要有落地条件与代价', minWords: 1500, required: true },
    ],
  },
  {
    id: 'general-survey',
    name: '通用调研报告（兜底）',
    source: 'builtin',
    kind: 'survey',
    topics: ['调研', '调查', '专项', '行业', '民生', '治理', '工作', 'survey', 'investigation'],
    notes: '面向政策、行业、专项工作类调研报告的兜底骨架：背景—情况—问题—建议—风险。成文仍按调研工作流自身的「十个有」标准执行；模板只约束章节骨架，不替代证据与数字对账。',
    sections: [
      { title: '调研背景与目标', intent: '讲清为什么调研、要回答哪几个编号目标、时间窗与范围', minWords: 800, required: true },
      { title: '基本情况与数据', intent: '用材料台账里的数字描述现状，每个数字带口径与来源编号', minWords: 2000, required: true },
      { title: '问题与成因', intent: '把问题写成可核实的清单，并解释成因而不是重复现象', minWords: 2000, required: true },
      { title: '对策建议与可行性', intent: '每条建议对应一个目标编号，写清实施主体、依据、成本与失败风险', minWords: 2000, required: true },
      { title: '风险与保障', intent: '列清执行风险、前置条件与需要继续核实的事项', minWords: 800, required: true },
    ],
  },
]

/** All built-in templates, by id. */
export function builtinTemplate(id) {
  return BUILTIN_TEMPLATES.find(template => template.id === id) ?? null
}
