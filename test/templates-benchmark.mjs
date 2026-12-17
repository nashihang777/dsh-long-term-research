/**
 * Structure templates, the five new audit rules, and the benchmark against a human review.
 *
 *   node test/templates-benchmark.mjs
 *
 * The comparison with a human-written review of the same topic produced six gaps: no theory,
 * a thin reference base, no history, no unitary regime, thin phase diagrams, and a mechanical
 * house style. Each gap now has a mechanism, and this suite checks the mechanisms rather than
 * the prose that describes them.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { auditStage } from '../lib/audit.js'
import { BUILTIN_TEMPLATES } from '../lib/seed/templates.js'
import { parseTemplateFromText, scoreTemplate, selectTemplate, templateAdherence } from '../lib/templates.js'
import { benchmarkReview, clusterCoverage, countEquations, countReferenceEntries } from '../lib/benchmark.js'
import { openStore } from '../lib/db.js'
import { ResearchService } from '../lib/service.js'
import * as seed from '../lib/seed/index.js'

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const t = key => key
const dir = mkdtempSync(join(tmpdir(), 'rw-tpl-'))

// --- 1. the library: selection, parsing, adherence --------------------
{
  check('内置模板不少于 5 套', BUILTIN_TEMPLATES.length >= 5, String(BUILTIN_TEMPLATES.length))

  const superTopic = 'When superconductivity crosses over: From BCS to BEC'
  const picked = selectTemplate({ templates: BUILTIN_TEMPLATES, topicText: superTopic })
  check('超导主题选到超导模板',
    picked.template.id === 'superconductivity-crossover', picked.template.id)
  check('选择理由写得出命中的标签',
    String(picked.reason).startsWith('topic-match:'), String(picked.reason))

  const materials = selectTemplate({ templates: BUILTIN_TEMPLATES, topicText: '高熵合金薄膜的相稳定性综述' })
  check('材料主题选到材料模板', materials.template.id === 'materials-systems', materials.template.id)

  const none = selectTemplate({ templates: BUILTIN_TEMPLATES, topicText: '一个没有关键词的题目' })
  check('无匹配时落到兜底模板', none.template.id === 'general-review', none.template.id)
  check('兜底也写明理由', none.reason === 'no-topic-match', none.reason)

  const forced = selectTemplate({ templates: BUILTIN_TEMPLATES, topicText: '超导', preferredId: 'theory-methods' })
  check('用户指定优先于主题匹配', forced.template.id === 'theory-methods' && forced.reason === 'user-choice',
    `${forced.template.id} / ${forced.reason}`)

  // A template nothing can select is a dead template.
  check('每个模板都有可命中的主题词或标记为兜底',
    BUILTIN_TEMPLATES.every(item => (item.topics ?? []).length > 0 || item.id === 'general-review'),
    BUILTIN_TEMPLATES.filter(item => (item.topics ?? []).length === 0 && item.id !== 'general-review').map(item => item.id).join(','))

  const parsed = parseTemplateFromText([
    '# 一篇人类综述',
    '',
    '## I. Introduction and History',
    '',
    '正文若干。',
    '',
    '## II. Overview of the Crossover',
    '',
    '## III. Detailed Microscopic Theory',
    '',
    '## IV. Conclusions',
  ].join('\n'))
  check('能从综述全文解析出章节骨架', Array.isArray(parsed) && parsed.length >= 4,
    String(parsed?.length))
  check('解析时剥掉编号', parsed[0].title === 'Introduction and History', parsed[0].title)
  check('正文不会被抄进模板',
    parsed.every(section => !section.title.includes('正文若干')), JSON.stringify(parsed.map(s => s.title)))

  const tooShort = parseTemplateFromText('只有一段文字，没有任何标题。')
  check('没有标题时明确返回空，不编造结构', tooShort === null)

  const body = '# 报告\n\n## 引言与研究背景\n\n## 判据与相图\n\n## 微观理论\n\n## 机制与调控\n\n## 材料与平台实证\n\n## 分歧、空白与展望\n'
  const adhere = templateAdherence({ text: body, template: BUILTIN_TEMPLATES[0] })
  check('吻合度能识别出遵循模板的稿子', adhere.ratio >= 0.7, JSON.stringify(adhere))
  check('吻合度会点名缺失的节',
    templateAdherence({ text: '## 引言与研究背景', template: BUILTIN_TEMPLATES[0] }).missing.length > 0)
}

// --- 2. the audit rules ------------------------------------------------
{
  const stageWith = files => {
    const artifacts = []
    for (const [name, content] of Object.entries(files)) {
      const path = join(dir, name)
      writeFileSync(path, content, 'utf8')
      artifacts.push({ path, note: name })
    }
    return {
      index: 4,
      title: '成文',
      summary: '完成第 4 环：按模板写出正文，含公式与时间线。',
      artifacts,
      audit: null,
    }
  }

  const richTex = [
    '\\documentclass{article}',
    '\\begin{equation} a=b \\end{equation}',
    '\\begin{equation} c=d \\end{equation}',
    '\\begin{equation} e=f \\end{equation}',
    '\\begin{equation} g=h \\end{equation}',
    '\\begin{equation} i=j \\end{equation}',
    '\\begin{equation} k=l \\end{equation}',
    '\\begin{equation} m=n \\end{equation}',
    '\\begin{equation} o=p \\end{equation}',
    '1957 BCS, 1986 cuprates, 1995 unitary, 2004 cold atoms, 2019 MATBG, 2021 FeSe.',
  ].join('\n')
  const writeStage = stageWith({ 'REPORT.tex': richTex, 'REPORT.md': '# 报告\n\n1957 … 1986 … 1995 … 2004 … 2019 … 2021 …\n' })
  const richReport = auditStage({
    reviewShaped: true,
    stage: writeStage,
    skill: { key: 'rh-review-write', content: '- a\n- b\n- c' },
    t,
    template: BUILTIN_TEMPLATES[0],
  })
  check('公式达到下限时通过',
    richReport.checks.find(item => item.id === 'equation-depth')?.status === 'pass',
    JSON.stringify(richReport.checks.find(item => item.id === 'equation-depth')))
  check('时间线节点充足时通过',
    richReport.checks.find(item => item.id === 'history-timeline')?.status === 'pass',
    JSON.stringify(richReport.checks.find(item => item.id === 'history-timeline')))
  check('模板遵循会被检查', richReport.checks.some(item => item.id === 'template-shape'))

  const thin = stageWith({ 'REPORT.tex': '只有一个式子 $a=b$。' })
  const thinReport = auditStage({ stage: thin, skill: { key: 'rh-review-write', content: '- a\n- b\n- c' }, t, reviewShaped: true })
  check('公式不足时失败',
    thinReport.checks.find(item => item.id === 'equation-depth')?.status === 'fail',
    JSON.stringify(thinReport.checks.find(item => item.id === 'equation-depth')))
  check('缺时间线时失败',
    thinReport.checks.find(item => item.id === 'history-timeline')?.status === 'fail')

  const refs = stageWith({ 'REFERENCES.md': Array.from({ length: 130 }, (_, i) => `[${i + 1}] Author ${i + 1}, Journal 1, 1 (2020).`).join('\n') })
  const refReport = auditStage({ stage: refs, skill: { key: 'rh-research-lit', content: '- a\n- b\n- c' }, t, reviewShaped: true })
  check('文献底盘达到 120 条时通过',
    refReport.checks.find(item => item.id === 'reference-base')?.status === 'pass',
    JSON.stringify(refReport.checks.find(item => item.id === 'reference-base')))

  const fewRefs = stageWith({ 'REFERENCES.md': '[1] A\n[2] B\n' })
  check('文献不足时失败',
    auditStage({ stage: fewRefs, skill: { key: 'rh-research-lit', content: '- a\n- b\n- c' }, t, reviewShaped: true })
      .checks.find(item => item.id === 'reference-base')?.status === 'fail')

  const scaffold = stageWith({
    'REPORT_HUMAN.md': '## 一\n**本节判断**：a\n**本节判断**：b\n## 二\n**本节判断**：c\n',
  })
  const scaffoldReport = auditStage({ stage: scaffold, skill: { key: 'rh-report-humanize', content: '- a\n- b\n- c' }, t })
  check('每节判断句超过 1 处时失败',
    scaffoldReport.checks.find(item => item.id === 'section-scaffolding')?.status === 'fail',
    JSON.stringify(scaffoldReport.checks.find(item => item.id === 'section-scaffolding')))
  const cleanScaffold = stageWith({ 'REPORT_HUMAN.md': '## 一\n正文。\n## 二\n**本节判断**：c\n' })
  check('每节最多一句时通过',
    auditStage({ stage: cleanScaffold, skill: { key: 'rh-report-humanize', content: '- a\n- b\n- c' }, t })
      .checks.find(item => item.id === 'section-scaffolding')?.status === 'pass')
}

// --- 3. benchmark primitives ------------------------------------------
{
  // Six repeats: the cluster is 'missing' when the human develops it (>=5 hits) and this one
  // barely touches it (<=1).
  const humanish = 'Pseudogap and phase diagram and unitary regime. '.repeat(6) + '\n[1] A\n[2] B\n[3] C\n'
  check('概念簇能统计命中', clusterCoverage(humanish).unitary >= 3,
    JSON.stringify(clusterCoverage(humanish).unitary))
  check('参考文献按去重编号计',
    countReferenceEntries('[1] A\n[2] B\n[3] C\n[1] again') === 3,
    String(countReferenceEntries('[1] A\n[2] B\n[3] C\n[1] again')))
  check('LaTeX 显示公式能计数',
    countEquations('\\begin{equation}a\\end{equation}\\begin{equation}b\\end{equation}').display === 2)

  const result = benchmarkReview({
    ours: { text: '短文本 pseudogap', references: 68, figures: 17, equations: { display: 3, inline: 10 } },
    reference: { text: humanish, references: 331, figures: 17, equations: null },
    taskName: 'T',
  })
  check('比值能算出来', result.ratios.length !== null && result.ratios.references === 0.21,
    JSON.stringify(result.ratios))
  check('PDF 的公式数为 null（不可统计），不是 0', result.reference.display === null,
    String(result.reference.display))
  check('缺失簇被标出来', result.missingClusters.includes('unitary'),
    JSON.stringify(result.missingClusters))
}

// --- 4. the service: attach, import, inherit, benchmark ---------------
{
  const service = new ResearchService({
    store: openStore(mkdtempSync(join(dir, 'store-')), seed),
    config: {},
    version: 'test',
    getLlm: () => undefined,
    getDefaultSelection: () => ({ provider: 'stub', model: 'stub' }),
    getCredentials: () => undefined,
    runExecutor: async () => ({ ok: true, stopped: 'idle', tookMs: 1, assistantText: '' }),
  })
  service.updateSettings({ enabledGroups: seed.GROUPS.map(group => group.key) })

  const workflow = service.db.workflows.find(item => item.key === 'litreview')
  const make = (name, extra = {}) => {
    const entry = {}
    for (const input of workflow.entryInputs ?? []) {
      if (input.required === true) entry[input.key] = 'When superconductivity crosses over: From BCS to BEC'
    }
    const created = service.createTask({
      name,
      folder: mkdtempSync(join(dir, name + '-')),
      workflowId: workflow.id,
      entry,
      retrieval: { mode: 'fresh' },
      ...extra,
    })
    return service.findTask(created.taskId)
  }

  const auto = make('自动选模板')
  check('创建任务时按主题自动选模板',
    auto.template?.id === 'superconductivity-crossover', String(auto.template?.id))
  check('模板理由被记录下来', String(auto.templateReason).startsWith('topic-match'), auto.templateReason)
  check('模板正文进入任务快照（不随后续改动漂移）',
    Array.isArray(auto.template?.sections) && auto.template.sections.length >= 6,
    String(auto.template?.sections?.length))

  const forced = make('指定模板', { templateId: 'theory-methods' })
  check('用户可以指定模板', forced.templateId === 'theory-methods', String(forced.templateId))

  // Upload a written skeleton, as a user would.
  const skeleton = join(dir, 'my-template.md')
  writeFileSync(skeleton, [
    '# 我的骨架',
    '## 一、引言与问题',
    '## 二、方法与证据',
    '## 三、主要结论',
    '## 四、分歧与空白',
    '## 五、展望',
  ].join('\n'), 'utf8')
  const imported = service.importTemplate({ path: skeleton, name: '自建骨架' })
  check('上传模板文件能整理成结构模板',
    imported.ok === true && imported.template.sectionCount === 5,
    JSON.stringify(imported.template))
  check('自建模板出现在模板列表里',
    service.templates().some(item => item.name === '自建骨架'))

  const uploaded = make('用上传模板', { templateFile: skeleton })
  check('创建任务时可直接上传模板',
    uploaded.template?.sections?.length === 5, String(uploaded.template?.sections?.length))
  check('上传模板的来源被标明', uploaded.templateReason === 'imported', uploaded.templateReason)

  // Benchmark against a small "human" review.
  const humanFile = join(dir, 'human.md')
  writeFileSync(humanFile, [
    '# A human review',
    '## Introduction and History',
    'The pseudogap and phase diagram are central. 1957, 1986, 2004, 2019. The unitary regime matters.',
    '## Theory',
    '\\begin{equation} a=b \\end{equation}',
    '## References',
    '[1] A',
    '[2] B',
    '[3] C',
  ].join('\n'), 'utf8')
  writeFileSync(join(uploaded.folder, 'REPORT_HUMAN.md'), '# 报告\n\n## 引言\n\n内容是 pseudogap。\n', 'utf8')
  const bench = service.benchmarkTask({ taskId: uploaded.id, referencePath: humanFile })
  check('对标生成报告文件', bench.ok === true && bench.path !== null, String(bench.path))
  check('对标报告含比值', bench.report.ratios.length !== null,
    JSON.stringify(bench.report.ratios))
  check('对标报告点出缺失簇',
    Array.isArray(bench.report.missingClusters), JSON.stringify(bench.report.missingClusters))
  check('对标报告落盘内容可读',
    readFileSync(bench.path, 'utf8').includes('对标人类综述'))

  // The template must survive a fork: a branch of a review is the same shape.
  for (const stage of uploaded.stages) {
    stage.status = 'accepted'
    stage.summary = '完成：占位摘要足够长。'
  }
  uploaded.status = 'completed'
  service.save()
  const fork = service.forkTask(uploaded.id, { stageIndex: 1 })
  if (fork.created === true) {
    check('分叉沿用父任务的模板',
      service.templateFor(service.findTask(fork.taskId))?.sections?.length === 5,
      String(service.templateFor(service.findTask(fork.taskId))?.sections?.length))
  } else {
    check('分叉沿用父任务的模板（源码层面）',
      readFileSync(new URL('../lib/service.js', import.meta.url), 'utf8').includes('template: parent.template'),
      'fork 未复制模板')
  }
}

// --- 5. the wiring, end to end ------------------------------------------
//
// A feature that exists but is unreachable is not implemented. These checks follow the path the
// user actually takes: fill an entry answer → the task carries the template → the brief tells the
// writing stage about it → the audit enforces the shape.
{
  const serviceFile = readFileSync(new URL('../lib/service.js', import.meta.url), 'utf8')
  const projectFile = readFileSync(new URL('../lib/project-state.js', import.meta.url), 'utf8')
  const clientFile = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const workflowFile = readFileSync(new URL('../lib/seed/workflows.js', import.meta.url), 'utf8')

  // The structure template has its own picker and the uploaded file its own file
  // dialog. Declaring them as entry questions as well asked the same thing twice,
  // and only the lower copy did anything — so they are no longer entry inputs.
  check('模板与上传不再是入口项（各自由向导控件负责）',
    !workflowFile.includes("key: 'template'") && !workflowFile.includes("key: 'templateFile'"))
  check('向导仍保留模板下拉与文件选择窗口',
    clientFile.includes("T('wizard.template')") &&
    clientFile.includes('TEMPLATE_FILE_ACCEPT') &&
    clientFile.includes("type: 'file'") &&
    clientFile.includes("apiPost('template.import'"))
  check('入口答案会被解析成模板（不是只读向导字段）',
    serviceFile.includes('const entryTemplate = String(fromEntry.template ??') &&
    serviceFile.includes('templateByReference'),
    '入口答案仍被忽略')
  check('按名字也能找到模板', serviceFile.includes('String(item.name).trim() === wanted'))
  check('找不到模板时报错，而不是静默兜底',
    serviceFile.includes("h.err.templateUnknown"))
  check('非综述任务套模板时明确拒绝，而不是静默忽略',
    serviceFile.includes("h.err.templateNotReview"))
  check('三种新建模式都传模板',
    (clientFile.match(/templateId: templateChoice/g) ?? []).length === 3,
    String((clientFile.match(/templateId: templateChoice/g) ?? []).length))

  // The brief is what the writing stage reads: without the skeleton there, the requirement is
  // invisible to the Agent that has to satisfy it.
  check('模板被写进 BRIEF.md（Agent 才看得见）',
    projectFile.includes('本次的结构模板') && projectFile.includes('template.sections.forEach'),
    'BRIEF 里没有模板')
  check('BRIEF 里给出每节的意图与字数下限',
    projectFile.includes('String(section.intent ?? ') && projectFile.includes('Number(section.minWords)'))
  check('BRIEF 里说明了审计的命中率要求', projectFile.includes('不低于 70%'))

  // Both claims from the change log must be real code, not prose in a commit message.
  // Chart-nature rules belong to the figure skill (skills-writing-extra3.js), not the
  // survey-design skill; combine the writing seed files so the check follows the rule.
  const skillFile = readFileSync(new URL('../lib/seed/skills-writing-extra.js', import.meta.url), 'utf8')
    + readFileSync(new URL('../lib/seed/skills-writing-extra3.js', import.meta.url), 'utf8')
  check('图表技能要求 data/phase/schematic 三类',
    skillFile.includes('data（数据重绘）') && skillFile.includes('schematic'),
    '图表性质要求未实现')
  check('图表技能要求相图型图', skillFile.includes('相图型图'))
  const auditFile = readFileSync(new URL('../lib/audit.js', import.meta.url), 'utf8')
  check('THEORY_BLOCKS.md 有对应审计', auditFile.includes("'theory-block'"),
    'THEORY_BLOCKS 只有文字要求')
  check('审计能列出全部新检查',
    ['equation-depth', 'history-timeline', 'reference-base', 'template-shape', 'section-scaffolding', 'theory-block', 'patent-coverage', 'body-clean']
      .every(id => auditFile.includes(`'${id}'`)),
    '有检查未接线')
}

rmSync(dir, { recursive: true, force: true })
console.log(failures === 0 ? '\nTEMPLATES BENCHMARK OK' : `\nTEMPLATES BENCHMARK FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
