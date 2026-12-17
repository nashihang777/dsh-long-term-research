/**
 * Template library: deep-parse storage, server-side search/filter/sort/paging,
 * facets, detail, and the UI surface (nav order, page, API calls).
 *
 *   node test/templates-library.mjs
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../lib/db.js'
import { ResearchService } from '../lib/service.js'
import * as seed from '../lib/seed/index.js'

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const dir = mkdtempSync(join(tmpdir(), 'rw-tpl-lib-'))
const store = openStore(dir, seed)
const service = new ResearchService({
  store,
  config: {},
  version: 'test',
  getLlm: () => ({ stream: () => (async function* empty() {})() }),
  getDefaultSelection: () => undefined,
  getCredentials: () => undefined,
})

try {
  // --- the library starts with the built-in templates ---------------------------
  const initial = service.queryTemplates({ limit: 100 })
  check('模板库初始包含 6 套内置模板',
    initial.totalAll === 6 && initial.total === 6 && initial.items.length === 6
    && initial.items.every(item => item.source === 'builtin'),
    JSON.stringify({ totalAll: initial.totalAll, total: initial.total }))

  // --- deep parse persists and comes back unchanged ------------------------------
  const ratio = { text: 0.7, figures: 0.2, tables: 0.1 }
  const created = service.saveTemplate({
    name: '行业研究深度模板',
    kind: 'survey',
    source: 'loop',
    genres: ['行业研究', '年度重磅行业报告'],
    topics: ['稀土', '新能源'],
    tags: ['行业', '年度'],
    keywords: ['行业研究', '年度报告'],
    sourceReports: ['某权威年度报告2025'],
    applicableProblems: ['如何组织年度行业报告'],
    notes: '由循环比对生成',
    analysis: {
      overallLogic: '需求—供给—价格—趋势的四段式分析思路',
      conclusionPath: '从年度数据到趋势判断再到建议的整体结论路径',
      visualRatio: { text: 0.6, figures: 0.25, tables: 0.15 },
    },
    expression: {
      frontMatter: ['封面', '报告说明', '目录', '一页纸执行摘要'],
      hasExecutiveSummary: true,
      hasChapterSummary: true,
      titleStyle: '判断句：标题直接写结论',
      pagePattern: '每节一句判断 + 2–4 条证据 + 一图一表 + 页脚来源',
      chartStyle: ['每章一张关键图', '标注关键值与变化', '图注不超过两行'],
      recommendationStyle: '行动卡 + 优先级矩阵',
      sourceStyle: '页脚来源行 + 文末参考文献',
    },
    sections: [
      {
        title: '行业概况', intent: '交代研究对象与范围', minWords: 800, required: true,
        argumentPath: '独特论证标识：规模数据→结构拆分→趋势判断',
        dataSources: ['国家统计局', '行业协会'],
        argumentResult: '给出行业规模与结构的判断',
        visualRatio: ratio,
      },
      {
        title: '竞争格局', intent: '比较主要参与者', minWords: 900, required: true,
        argumentPath: '份额数据→集中度→头部企业比较',
        dataSources: ['上市公司财报', '第三方数据库'],
        argumentResult: '给出竞争格局判断',
        visualRatio: { text: 0.5, figures: 0.3, tables: 0.2 },
      },
      {
        title: '趋势与建议', intent: '给出前瞻判断与建议', minWords: 900, required: true,
        argumentPath: '驱动因素→情景推演→落地建议',
        dataSources: ['专家访谈', '公开政策文件'],
        argumentResult: '给出趋势与建议',
        visualRatio: { text: 0.65, figures: 0.15, tables: 0.2 },
      },
    ],
  })
  check('保存模板保留品类与深度解析',
    created.ok === true
    && created.record.genres.length === 2
    && created.record.analysis !== null
    && created.record.analysis.visualRatio.text === 0.6
    && created.record.expression !== null
    && created.record.expression.hasExecutiveSummary === true
    && created.record.expression.chartStyle.length === 3
    && created.record.sections[0].argumentPath.includes('独特论证标识')
    && created.record.sections[0].dataSources.length === 2
    && created.record.sections[0].argumentResult !== ''
    && created.record.sections[0].visualRatio.figures === 0.2,
    JSON.stringify({ genres: created.record.genres, analysis: created.record.analysis, section0: created.record.sections[0] }))

  const detail = service.templateDetail(created.template.id)
  check('模板详情返回完整深度解析（不是列表的轻量描述）',
    detail.analysis.overallLogic.includes('四段式')
    && detail.analysis.conclusionPath.includes('整体结论路径')
    && detail.sections[1].dataSources.includes('上市公司财报')
    && detail.sections[1].visualRatio.tables === 0.2)

  // --- server-side search / filters ---------------------------------------------
  const byArgument = service.queryTemplates({ query: '独特论证标识' })
  check('搜索能命中逐节论证路径（深度解析可检索）',
    byArgument.total === 1 && byArgument.items[0].id === created.template.id,
    JSON.stringify(byArgument.items.map(item => item.id)))
  const byExpression = service.queryTemplates({ query: '优先级矩阵 页脚来源行' })
  check('搜索能命中表达层解析（标题/建议/来源风格可检索）',
    byExpression.total === 1 && byExpression.items[0].id === created.template.id,
    JSON.stringify(byExpression.items.map(item => item.id)))

  const multiTerm = service.queryTemplates({ query: '行业 年度', kind: 'survey', source: 'loop' })
  check('多词 AND 搜索 + 类型 + 来源过滤命中新模板',
    multiTerm.total === 1 && multiTerm.items[0].id === created.template.id, String(multiTerm.total))

  const byGenre = service.queryTemplates({ genre: '行业研究', tag: '年度' })
  check('按品类与标签过滤命中新模板', byGenre.total === 1 && byGenre.items[0].id === created.template.id)

  const bySource = service.queryTemplates({ source: 'builtin' })
  check('按来源过滤：内置模板 6 套', bySource.total === 6 && bySource.items.every(item => item.source === 'builtin'))

  const none = service.queryTemplates({ query: '绝对不存在的检索词xyz' })
  check('搜不到时返回空结果而不是全部', none.total === 0 && none.items.length === 0)

  const facets = service.queryTemplates({ limit: 1 })
  check('品类/标签 facets 带计数',
    facets.genres.find(item => item.value === '行业研究')?.count === 1
    && facets.genres.find(item => item.value === '年度重磅行业报告')?.count === 1
    && facets.tags.find(item => item.value === '年度')?.count === 1,
    JSON.stringify({ genres: facets.genres, tags: facets.tags }))

  // --- paging -------------------------------------------------------------------
  const page1 = service.queryTemplates({ limit: 2, offset: 0, sort: 'name' })
  const page2 = service.queryTemplates({ limit: 2, offset: 2, sort: 'name' })
  check('分页每页 2 条、两页不重复、总数仍为 7',
    page1.items.length === 2 && page2.items.length === 2
    && new Set([...page1.items, ...page2.items].map(item => item.id)).size === 4
    && page1.total === 7 && page1.totalAll === 7 && page2.offset === 2,
    JSON.stringify({ p1: page1.items.map(i => i.id), p2: page2.items.map(i => i.id) }))
  const beyond = service.queryTemplates({ limit: 2, offset: 100 })
  check('超出范围的页返回空数组但总数不变', beyond.items.length === 0 && beyond.total === 7)

  // --- stats --------------------------------------------------------------------
  check('状态快照列出模板总数与自建数',
    service.snapshot().stats.templates === 7 && service.snapshot().stats.customTemplates === 1,
    JSON.stringify({ templates: service.snapshot().stats.templates, custom: service.snapshot().stats.customTemplates }))

  // --- delete removes it from the library ---------------------------------------
  service.deleteTemplate(created.template.id)
  check('删除后模板库查询同步减少', service.queryTemplates({ limit: 100 }).total === 6)

  // --- source-level checks of the page and nav ---------------------------------
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const skillsAt = client.indexOf("['skills', T('nav.skills')]")
  const templatesAt = client.indexOf("['templates', T('nav.templates')]")
  const workflowsAt = client.indexOf("['workflows', T('nav.workflows')]")
  check('导航中模板库位于技能库与工作流库之间',
    skillsAt >= 0 && templatesAt > skillsAt && workflowsAt > templatesAt,
    `${skillsAt}/${templatesAt}/${workflowsAt}`)
  check('界面有模板库视图并调用服务端检索/详情接口',
    client.includes('function TemplatesView(')
    && client.includes("apiPost('template.query'")
    && client.includes("apiPost('template.get'"))
  const rowAt = client.indexOf('function TemplateLibraryRow(')
  const rowSource = rowAt < 0 ? '' : client.slice(rowAt, rowAt + 4000)
  const cardsAt = client.indexOf('function TemplateLibraryCard(')
  check('模板库用列表/表格呈现（不是卡片网格）',
    rowAt >= 0 && rowSource.includes("h('tr', null")
    && cardsAt < 0
    && !client.includes("gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))'"),
    '模板库仍在使用卡片布局')
  check('模板库视图包含搜索、筛选、分页与详情展示',
    client.includes('TEMPLATE_PAGE_SIZE')
    && client.includes("T('templates.searchPlaceholder')")
    && client.includes("T('templates.prevPage')")
    && client.includes("T('templates.analysisOverallLogic')")
    && client.includes("T('templates.sectionArgumentPath')")
    && client.includes("T('templates.analysisVisualRatio')"))
  const zh = JSON.parse(readFileSync(new URL('../lib/locale/ui.zh.json', import.meta.url), 'utf8'))
  const en = JSON.parse(readFileSync(new URL('../lib/locale/ui.en.json', import.meta.url), 'utf8'))
  check('模板库文案中英齐全', ['nav.templates', 'templates.searchPlaceholder', 'templates.pageInfo', 'templates.analysisTitle', 'templates.sectionArgumentPath', 'templates.noDeepParse'].every(key => typeof zh[key] === 'string' && typeof en[key] === 'string'))
  const spec = seed.BUILTIN_SKILLS.find(skill => skill.key === 'rh-template-autostore')
  check('自动存储模板技能要求深度解析字段与品类',
    spec.content.includes('genres') && spec.content.includes('argumentPath') && spec.content.includes('visualRatio') && spec.content.includes('overallLogic'))
  const workflow = seed.BUILTIN_WORKFLOWS.find(item => item.key === 'survey')
  check('工作流契约要求模板带深度解析与品类',
    workflow.contracts.acceptance.includes('argumentPath') && workflow.contracts.acceptance.includes('genres') && workflow.contracts.acceptance.includes('overallLogic'))
} catch (error) {
  failures += 1
  console.log(`FAIL  test threw: ${String(error?.stack ?? error)}`)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nTEMPLATES LIBRARY OK' : `\nTEMPLATES LIBRARY FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
