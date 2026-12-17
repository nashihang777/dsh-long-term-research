/**
 * Loop comparison (W9/W10): comparison stage audit, non-repeating authorities,
 * template auto-store with five metadata marks, cycle rerun/reset, round limit,
 * and settings-page cap.
 *
 *   node test/loop-compare.mjs
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../lib/db.js'
import { ResearchService } from '../lib/service.js'
import * as seed from '../lib/seed/index.js'
import { validateLoopCompareRecord } from '../lib/loop.js'
import { WORKFLOWS } from '../lib/seed/workflows.js'

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const dir = mkdtempSync(join(tmpdir(), 'rw-loop-db-'))
const folder = mkdtempSync(join(tmpdir(), 'rw-loop-proj-'))
const store = openStore(dir, seed)
const service = new ResearchService({
  store,
  config: {},
  version: 'test',
  getLlm: () => ({ stream: () => (async function* empty() {})() }),
  getDefaultSelection: () => undefined,
  getCredentials: () => undefined,
})
service.updateSettings({ enabledGroups: ['core', 'search', 'writing', 'audit'] })

function entryFor(workflow) {
  const entry = {}
  for (const input of workflow.entryInputs ?? []) {
    if (input.required === true) entry[input.key] = `占位-${input.key}`
  }
  return entry
}

function sha256(text) {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
}

/**
 * An authority's full original and extraction, written under the task's own
 * .research/loop/round-<round>/sources directory. The extraction is real full-length
 * text (> 2500 non-space chars) and carries one unique sentence used as its quote.
 */
function works(prefix, { round = 1, folderPath = folder, offset = 0 } = {}) {
  return [0, 1, 2].map(index => {
    const id = `A${index + 1}`
    const title = `${prefix} authoritative review ${index + 1}`
    const quote = `${prefix} review ${index + 1} compares mechanisms across subfields and finds that unified metrics are needed.`
    const filler = Array.from({ length: 40 }, (_, row) =>
      `Paragraph ${row + 1}: ${prefix} authority ${index + 1} reports detailed evidence about scope, structure, data organisation and open problems in survey ${index + 1}.`).join('\n\n')
    const text = `# ${title}\n\nSection 1 Introduction. This authoritative review covers the field with a mechanism-first structure.\n\n## Section 2 Mechanism and evidence\n\n${quote}\n\n${filler}\n`
    const original = `<html><body><article><h1>${title}</h1><p>${quote}</p><p>${filler}</p></article></body></html>`
    const dir = join(folderPath, '.research', 'loop', `round-${round}`, 'sources')
    mkdirSync(dir, { recursive: true })
    const textPath = join(dir, `${id}-fulltext.md`)
    const originalPath = join(dir, `${id}-original.html`)
    writeFileSync(textPath, text, 'utf8')
    writeFileSync(originalPath, original, 'utf8')
    return {
      id,
      title,
      year: 2024 - index,
      venue: 'Journal of Testing',
      url: `https://example.org/${prefix.toLowerCase()}-${index + offset + 1}`,
      doi: `10.1000/${prefix.toLowerCase()}.${index + offset + 1}`,
      whyAuthoritative: 'highly cited in the field',
      quote,
      fullText: {
        originalPath,
        textPath,
        retrievedAt: '2026-12-17T00:00:00.000Z',
        chars: text.length,
        textSha256: sha256(text),
        originalSha256: sha256(original),
      },
    }
  })
}

function compareRecord({ round, works: list, kind = 'review', className = 'review' }) {
  return {
    round,
    topic: 'a test topic',
    authoritativeWorks: list,
    // Every candidate tried (the obtained ones here; validator tests add failed ones).
    fullTextAttempts: list.map(work => ({
      title: work.title,
      year: work.year,
      url: work.url,
      doi: work.doi,
      outcome: 'obtained',
      workId: work.id,
      at: '2026-12-17T00:00:00.000Z',
    })),
    // Each authority's own original sentence backs a deficiency and a structure difference.
    deficiencies: list.map((work, index) => ({
      area: ['structure', 'mechanism', 'scope'][index % 3],
      ourLocation: `section ${index + 2}`,
      detail: 'missing mechanism discussion compared with the authority original',
      evidence: { workId: work.id, locator: `Section 2 paragraph ${index + 1}`, quote: work.quote },
    })),
    templateDifferences: list.map((work, index) => ({
      dimension: `sections-${index + 1}`,
      ours: '现状→方法',
      theirs: '现状→机制→方法',
      implication: 'add mechanism section',
      evidence: { workId: work.id, locator: 'Section 2', quote: work.quote },
    })),
    innovationAngles: ['unify metrics across subfields'],
    higherLevelIntegration: ['raise description to mechanism'],
    scopeDirection: 'broad',
    proposedTemplate: {
      name: `Loop template round ${round}`,
      kind,
      notes: 'derived from authoritative works',
      genres: kind === 'survey' ? ['行业研究', '年度重磅行业报告'] : ['理论方法综述'],
      analysis: {
        overallLogic: '从范围界定出发，按机制—证据—结构逐层推进',
        conclusionPath: '各节结论汇总后经对比得到总论，再回到研究空白',
        visualRatio: { text: 0.6, figures: 0.2, tables: 0.2 },
      },
      expression: {
        frontMatter: ['封面', '报告说明', '目录', '执行摘要'],
        hasExecutiveSummary: true,
        hasChapterSummary: true,
        titleStyle: '判断句：章节标题直接写结论',
        pagePattern: '每节：一句判断 + 2–4 条证据 + 一张图或表 + 页脚来源',
        chartStyle: ['每章一张关键图', '图上标注关键值与变化', '图注两行以内'],
        recommendationStyle: '行动卡 + P0/P1/P2 优先级矩阵',
        sourceStyle: '页脚来源行 + 文末参考文献',
      },
      sections: [
        { title: '引言', intent: '问题与范围', minWords: 500, required: true, argumentPath: '问题→范围→缺口', dataSources: ['权威期刊与官方统计'], argumentResult: '明确问题与边界', visualRatio: { text: 0.8, figures: 0.1, tables: 0.1 } },
        { title: '机制', intent: '解释为什么', minWords: 800, required: true, argumentPath: '现象→机制→证据', dataSources: ['行业数据库', '访谈记录'], argumentResult: '给出机制解释', visualRatio: { text: 0.7, figures: 0.2, tables: 0.1 } },
        { title: '证据', intent: '证据强度与口径', minWords: 800, required: true, argumentPath: '口径→证据分级→比较', dataSources: ['公开财报', '统计年鉴'], argumentResult: '确认证据强度与口径差异', visualRatio: { text: 0.6, figures: 0.2, tables: 0.2 } },
        { title: '展望', intent: '空白与下一步', minWords: 400, required: true, argumentPath: '空白→方向→验证', dataSources: ['领域专家共识'], argumentResult: '列出下一步研究方向', visualRatio: { text: 0.9, figures: 0.05, tables: 0.05 } },
      ],
      metadata: {
        topics: ['loop testing', 'literature review'],
        sourceReports: ['Authoritative Review A', 'Current human-readable review'],
        applicableProblems: ['how to structure a survey'],
        keywords: ['loop', 'template'],
        tags: [className],
      },
    },
  }
}

function artifactsFor(folderPath, round, record) {
  const loopDir = join(folderPath, '.research', 'loop', `round-${round}`)
  mkdirSync(loopDir, { recursive: true })
  const comparePath = join(loopDir, 'LOOP_COMPARE.json')
  const comparisonPath = join(loopDir, 'COMPARISON.md')
  const directivePath = join(loopDir, 'RE_RUN_DIRECTIVE.md')
  writeFileSync(comparePath, JSON.stringify(record, null, 2), 'utf8')
  writeFileSync(comparisonPath, '# 对比\n\n权威报告比当前成稿更重视机制解释。\n', 'utf8')
  writeFileSync(directivePath, '# 重跑指导\n\n下一轮先写机制，再写证据。\n', 'utf8')
  return { comparePath, comparisonPath, directivePath }
}

try {
  // --- schema validators: original full text, evidence, repeats, metadata -------------
  const valid = compareRecord({ round: 1, works: works('Alpha') })
  const validateWith = (record, extra = {}) => validateLoopCompareRecord(record, {
    round: 1,
    usedReferences: [],
    expectedKind: 'review',
    folder,
    fullTextAttemptLimit: 10,
    ...extra,
  })
  check('合法的比对记录没有校验问题', validateWith(valid).length === 0, validateWith(valid).join('; '))
  const repeatErrors = validateWith(valid, { usedReferences: [{ key: 'doi:10.1000/alpha.1' }] })
  check('已用过的权威文献被判定为重复', repeatErrors.some(item => item.includes('already used')), repeatErrors.join('; '))
  const badMetadata = JSON.parse(JSON.stringify(valid))
  badMetadata.proposedTemplate.metadata.tags = []
  check('模板元数据为空时校验失败',
    validateWith(badMetadata).some(item => item.includes('metadata.tags')),
    'tags empty did not fail')
  check('模板类型与工作流不符时校验失败',
    validateWith(valid, { expectedKind: 'survey' }).some(item => item.includes('kind should be survey')))

  // --- deep parse of the authority: genres, overall analysis, per-section argumentation ---
  const noGenres = JSON.parse(JSON.stringify(valid))
  noGenres.proposedTemplate.genres = []
  check('模板缺少适用品类 genres 时校验失败',
    validateWith(noGenres).some(item => item.includes('genres')), validateWith(noGenres).join('; '))
  const noAnalysis = JSON.parse(JSON.stringify(valid))
  delete noAnalysis.proposedTemplate.analysis
  check('模板缺少整体分析 analysis 时校验失败',
    validateWith(noAnalysis).some(item => item.includes('analysis')), validateWith(noAnalysis).join('; '))
  const badRatio = JSON.parse(JSON.stringify(valid))
  badRatio.proposedTemplate.analysis.visualRatio = { text: 0.5, figures: 0.5, tables: 0.5 }
  check('全文文/图表比例之和不等于 1 时校验失败',
    validateWith(badRatio).some(item => item.includes('should sum to 1')), validateWith(badRatio).join('; '))
  const noArgPath = JSON.parse(JSON.stringify(valid))
  delete noArgPath.proposedTemplate.sections[1].argumentPath
  check('章节缺少论证路径时校验失败',
    validateWith(noArgPath).some(item => item.includes('argumentPath')), validateWith(noArgPath).join('; '))
  const noDataSources = JSON.parse(JSON.stringify(valid))
  noDataSources.proposedTemplate.sections[0].dataSources = []
  check('章节缺少论证数据来源时校验失败',
    validateWith(noDataSources).some(item => item.includes('dataSources')), validateWith(noDataSources).join('; '))
  const noArgResult = JSON.parse(JSON.stringify(valid))
  noArgResult.proposedTemplate.sections[0].argumentResult = ''
  check('章节缺少论证结果时校验失败',
    validateWith(noArgResult).some(item => item.includes('argumentResult')), validateWith(noArgResult).join('; '))
  const badSectionRatio = JSON.parse(JSON.stringify(valid))
  badSectionRatio.proposedTemplate.sections[0].visualRatio = { text: 1.2, figures: 0, tables: 0 }
  check('章节文/图表比例越界时校验失败',
    validateWith(badSectionRatio).some(item => item.includes('between 0 and 1')), validateWith(badSectionRatio).join('; '))
  const noExpression = JSON.parse(JSON.stringify(valid))
  delete noExpression.proposedTemplate.expression
  check('模板缺少表达层解析 expression 时校验失败',
    validateWith(noExpression).some(item => item.includes('expression')), validateWith(noExpression).join('; '))
  const badExpression = JSON.parse(JSON.stringify(valid))
  badExpression.proposedTemplate.expression.chartStyle = []
  check('表达层 chartStyle 为空时校验失败',
    validateWith(badExpression).some(item => item.includes('chartStyle')), validateWith(badExpression).join('; '))

  const noFullText = JSON.parse(JSON.stringify(valid))
  delete noFullText.authoritativeWorks[0].fullText
  check('没有原文全文（只有题名/年份/链接）时校验失败',
    validateWith(noFullText).some(item => item.includes('has no fullText')), validateWith(noFullText).join('; '))
  const wrongHash = JSON.parse(JSON.stringify(valid))
  wrongHash.authoritativeWorks[0].fullText.textSha256 = '0'.repeat(64)
  check('原文抽取文本的 sha256 对不上时校验失败',
    validateWith(wrongHash).some(item => item.includes('sha256')), validateWith(wrongHash).join('; '))

  // A file that is only an abstract cannot pass as the original full text.
  const shortRecord = JSON.parse(JSON.stringify(valid))
  const shortWork = shortRecord.authoritativeWorks[0]
  const shortText = 'This is only the abstract of the review, about two hundred characters long.'
  writeFileSync(shortWork.fullText.textPath, shortText, 'utf8')
  shortWork.fullText.chars = shortText.length
  shortWork.fullText.textSha256 = sha256(shortText)
  check('只有摘要级别的内容不算原文',
    validateWith(shortRecord).some(item => item.includes('full text has only')), validateWith(shortRecord).join('; '))
  // Put the real original back for the remaining checks (same bytes, same hashes).
  works('Alpha')

  const quoteMissing = JSON.parse(JSON.stringify(valid))
  quoteMissing.deficiencies[0].evidence.quote = 'this sentence is definitely not present in the original review text'
  check('引文在原文全文中查不到时校验失败',
    validateWith(quoteMissing).some(item => item.includes('was not found verbatim')), validateWith(quoteMissing).join('; '))

  const uncited = JSON.parse(JSON.stringify(valid))
  uncited.deficiencies = [uncited.deficiencies[0]]
  uncited.templateDifferences = uncited.templateDifferences.filter(item => item.evidence.workId === uncited.authoritativeWorks[0].id)
  const uncitedErrors = validateWith(uncited)
  check('下载了原文却从未引用其原文证据的篇目被点名',
    uncitedErrors.some(item => item.includes('was never quoted')), uncitedErrors.join('; '))

  const outside = JSON.parse(JSON.stringify(valid))
  const outsideFile = join(dir, 'outside-fulltext.md')
  writeFileSync(outsideFile, readFileSync(outside.authoritativeWorks[1].fullText.textPath, 'utf8'), 'utf8')
  outside.authoritativeWorks[1].fullText.textPath = outsideFile
  check('原文文件必须放在 .research/loop 内',
    validateWith(outside).some(item => item.includes('inside the task')), validateWith(outside).join('; '))

  // --- full-text acquisition attempts: retry up to the configured limit -------------
  const noAttempts = JSON.parse(JSON.stringify(valid))
  noAttempts.fullTextAttempts = []
  check('没有尝试记录时校验失败',
    validateWith(noAttempts).some(item => item.includes('fullTextAttempts must be a non-empty array')),
    validateWith(noAttempts).join('; '))

  const failedAttempt = {
    title: 'A paywalled authoritative review',
    year: 2022,
    url: 'https://example.org/paywalled-review',
    outcome: 'failed',
    reason: 'paywall: only the abstract page is reachable',
  }
  const withFailed = JSON.parse(JSON.stringify(valid))
  withFailed.fullTextAttempts.push(failedAttempt)
  check('尝试次数在上限内且记录了失败候选时可以过',
    validateWith(withFailed).length === 0, validateWith(withFailed).join('; '))
  check('尝试次数超过设置上限时校验失败',
    validateWith(withFailed, { fullTextAttemptLimit: 3 }).some(item => item.includes('exceeding the configured full-text attempt limit')),
    validateWith(withFailed, { fullTextAttemptLimit: 3 }).join('; '))
  const failedNoReason = JSON.parse(JSON.stringify(withFailed))
  failedNoReason.fullTextAttempts[3].reason = ''
  check('失败的尝试必须写清原因',
    validateWith(failedNoReason).some(item => item.includes('outcome is failed but reason is empty')),
    validateWith(failedNoReason).join('; '))
  const failedButListed = JSON.parse(JSON.stringify(valid))
  failedButListed.fullTextAttempts.push({
    title: failedButListed.authoritativeWorks[0].title,
    year: failedButListed.authoritativeWorks[0].year,
    url: failedButListed.authoritativeWorks[0].url,
    outcome: 'failed',
    reason: 'scanned PDF without a text layer',
  })
  check('同一篇既失败又被列为权威文献时校验失败',
    validateWith(failedButListed).some(item => item.includes('marked failed but the same work is listed')),
    validateWith(failedButListed).join('; '))
  const unobtained = JSON.parse(JSON.stringify(valid))
  unobtained.fullTextAttempts[1] = {
    title: unobtained.authoritativeWorks[1].title,
    year: unobtained.authoritativeWorks[1].year,
    url: unobtained.authoritativeWorks[1].url,
    outcome: 'failed',
    reason: 'no full text found',
  }
  check('入选文献没有 obtained 尝试记录时校验失败',
    validateWith(unobtained).some(item => item.includes('has no obtained record')),
    validateWith(unobtained).join('; '))

  // --- the skill must allow browser-automation downloads, not only direct links -----------
  const loopSkill = seed.BUILTIN_SKILLS.find(skill => skill.key === 'rh-loop-compare')
  check('循环比对技能写明了研报站的浏览器下载、等待与 zip 解压流程',
    loopSkill !== undefined
    && loopSkill.content.includes('浏览器自动化')
    && loopSkill.content.includes('显示下载地址')
    && loopSkill.content.includes('.zip')
    && loopSkill.content.includes('解压')
    && loopSkill.content.includes('不要立即升级人工')
    && loopSkill.content.includes('fullTextAttempts'),
    loopSkill === undefined ? 'skill missing' : 'missing browser/zip/attempt guidance')
  check('W9/W10 契约写明可用浏览器自动化逐步取得原文（含压缩包解压）',
    WORKFLOWS.filter(item => ['survey', 'litreview'].includes(item.key))
      .every(item => item.contracts.acceptance.includes('浏览器自动化') && item.contracts.acceptance.includes('压缩包解压')),
    'contract missing browser guidance')

  // --- settings: default 2, configurable, rejects out-of-range -------------- 
  check('循环上限默认是 2', service.settingsView().loopMaxRounds === 2, String(service.settingsView().loopMaxRounds))
  check('循环上限可设为 3', service.updateSettings({ loopMaxRounds: 3 }).settings.loopMaxRounds === 3)
  let rejected = false
  try { service.updateSettings({ loopMaxRounds: 0 }) } catch { rejected = true }
  check('循环上限 0 被拒绝', rejected)
  service.updateSettings({ loopMaxRounds: 2 })
  check('全文获取尝试次数上限默认是 10', service.settingsView().loopFullTextAttempts === 10, String(service.settingsView().loopFullTextAttempts))
  check('尝试次数上限可设为 25', service.updateSettings({ loopFullTextAttempts: 25 }).settings.loopFullTextAttempts === 25)
  let attemptsZeroRejected = false
  try { service.updateSettings({ loopFullTextAttempts: 0 }) } catch { attemptsZeroRejected = true }
  check('尝试次数上限 0 被拒绝', attemptsZeroRejected)
  let attemptsBigRejected = false
  try { service.updateSettings({ loopFullTextAttempts: 101 }) } catch { attemptsBigRejected = true }
  check('尝试次数上限 101 被拒绝', attemptsBigRejected)
  service.updateSettings({ loopFullTextAttempts: 10 })

  // --- workflows carry the two new stages at the tail ----------------------
  for (const key of ['survey', 'litreview']) {
    const workflow = WORKFLOWS.find(item => item.key === key)
    check(`${key} 末尾是比对+自动存储模板`,
      workflow.skillKeys[workflow.skillKeys.length - 2] === 'rh-loop-compare'
      && workflow.skillKeys[workflow.skillKeys.length - 1] === 'rh-template-autostore',
      workflow.skillKeys.slice(-2).join(','))
    check(`${key} 签收人数与环节数一致`,
      workflow.stagePolicy.signers.length === workflow.skillKeys.length)
  }
  check('W9 也能自动选到调研模板',
    service.templates().some(item => item.id === 'general-survey' && item.kind === 'survey'))

  const workflow = service.snapshot().workflows.find(item => item.key === 'litreview')
  const created = service.createTask({
    name: '循环比对测试',
    folder,
    workflowId: workflow.id,
    entry: entryFor(workflow),
  })
  const taskId = created.taskId
  const task = service.findTask(taskId)
  check('W10 任务带 12 个环节',
    task.stages.length === 12, String(task.stages.length))
  check('新任务有循环状态且已用清单为空',
    task.loop !== null && task.loop.round === 0 && task.loop.usedReferences.length === 0)
  check('W10 任务自动挂了综述模板', task.template !== null && task.template.kind === 'review')
  const compareIndex = task.workflowSnapshot.skillKeys.indexOf('rh-loop-compare') + 1
  const storeIndex = task.workflowSnapshot.skillKeys.indexOf('rh-template-autostore') + 1
  check('比对与存储索引正确', compareIndex === 11 && storeIndex === 12, `${compareIndex}/${storeIndex}`)

  // A task that already carries the loop stages but froze an older contract (e.g. one
  // migrated before originals were required) is brought up to the current criteria as
  // long as no loop round has run and the user did not edit the contract.
  task.workflowSnapshot.contracts = {
    review: '旧',
    acceptance: '旧契约：每篇只需题名、年份、链接或 DOI。',
    exit: '旧',
  }
  task.workflowSnapshot.signature = 'old-signature'
  const refreshed = service.migrateLoopStages()
  check('未开始循环的旧任务同步到当前原文契约',
    refreshed >= 1 && task.workflowSnapshot.contracts.acceptance.includes('原文必须已实际取得并落盘'),
    `${refreshed} / ${task.workflowSnapshot.contracts.acceptance.slice(0, 60)}`)

  check('任务记录了全文获取尝试上限', task.loop.fullTextAttemptLimit === 10, String(task.loop.fullTextAttemptLimit))
  check('BRIEF 写明全文获取尝试上限（默认 10）并说明继续换候选',
    readFileSync(join(folder, '.research', 'BRIEF.md'), 'utf8').includes('全文获取尝试次数上限：10 次')
    && readFileSync(join(folder, '.research', 'BRIEF.md'), 'utf8').includes('不要立即升级人工'),
    readFileSync(join(folder, '.research', 'BRIEF.md'), 'utf8').slice(-500))
  // Changing the setting pushes the new budget to tasks whose brief the agent reads.
  service.updateSettings({ loopFullTextAttempts: 25 })
  check('改设置后任务与 BRIEF 的尝试上限同步',
    task.loop.fullTextAttemptLimit === 25
    && readFileSync(join(folder, '.research', 'BRIEF.md'), 'utf8').includes('全文获取尝试次数上限：25 次'),
    String(task.loop.fullTextAttemptLimit))
  service.updateSettings({ loopFullTextAttempts: 10 })

  // --- cycle 1: compare, audit, store, transition ---------------------------
  // Pretend the original ten stages have been accepted in an earlier run.
  for (const stage of task.stages) {
    if (stage.index >= compareIndex) continue
    stage.status = 'accepted'
    stage.summary = '前期环节已验收'
    stage.verdict = { id: 'test', reviewer: 'test', at: new Date().toISOString() }
  }
  task.status = 'running'

  const round1 = compareRecord({ round: 1, works: works('Alpha') })
  const files1 = artifactsFor(folder, 1, round1)
  let compareStage = task.stages.find(stage => stage.index === compareIndex)
  compareStage.status = 'running'
  service.completeStage(taskId, {
    index: compareIndex,
    summary: '完成首轮权威综述对标，产出比对报告、新模板草案与重跑指导。',
    artifacts: [
      { path: files1.comparePath, note: '机器可读比对结果' },
      { path: files1.comparisonPath, note: '人类可读比对报告' },
      { path: files1.directivePath, note: '重跑指导' },
    ],
  })
  const compareAccepted = service.acceptStage(taskId, { index: compareIndex, reviewer: 'test', verdictId: 'manual-compare-1' })
  check('比对环节可验收', compareAccepted.ok === true)
  const afterCompare = service.findTask(taskId)
  check('验收比对后记录了三篇已用权威文献',
    afterCompare.loop.usedReferences.length === 3, String(afterCompare.loop.usedReferences.length))
  check('验收比对后自动进入自动存储模板环节',
    afterCompare.stages.find(stage => stage.index === storeIndex).status === 'running',
    afterCompare.stages.find(stage => stage.index === storeIndex).status)

  // A store call without the five metadata marks must be refused.
  let metadataRejected = false
  try {
    service.autoStoreTemplate({
      taskId,
      round: 1,
      name: 'loop template round 1',
      kind: 'review',
      sections: round1.proposedTemplate.sections,
      topics: ['x'],
      sourceReports: ['a'],
      applicableProblems: ['b'],
      keywords: ['c'],
      tags: [],
    })
  } catch (error) {
    metadataRejected = /tags|元数据|metadata/i.test(String(error.message))
  }
  check('缺少 tags 的模板入库被拒绝', metadataRejected)

  const stored = service.autoStoreTemplate({
    taskId,
    round: 1,
    name: round1.proposedTemplate.name,
    kind: 'review',
    notes: round1.proposedTemplate.notes,
    genres: round1.proposedTemplate.genres,
    analysis: round1.proposedTemplate.analysis,
    expression: round1.proposedTemplate.expression,
    sections: round1.proposedTemplate.sections,
    topics: round1.proposedTemplate.metadata.topics,
    sourceReports: round1.proposedTemplate.metadata.sourceReports,
    applicableProblems: round1.proposedTemplate.metadata.applicableProblems,
    keywords: round1.proposedTemplate.metadata.keywords,
    tags: round1.proposedTemplate.metadata.tags,
  })
  check('模板入库返回模板 id 与回执路径',
    stored.ok === true && String(stored.templateId).startsWith('tpl_') && stored.path.endsWith('TEMPLATE_STORED.json'),
    JSON.stringify({ id: stored.templateId, path: stored.path }))
  const libraryTemplate = service.db.templates.find(item => item.id === stored.templateId)
  check('入库模板带齐五类标记与来源任务',
    libraryTemplate !== undefined
    && libraryTemplate.source === 'loop'
    && libraryTemplate.topics.length > 0
    && libraryTemplate.sourceReports.length > 0
    && libraryTemplate.applicableProblems.length > 0
    && libraryTemplate.keywords.length > 0
    && libraryTemplate.tags.length > 0
    && libraryTemplate.sourceTaskId === taskId
    && libraryTemplate.sourceWorkflowKey === 'litreview'
    && libraryTemplate.sourceRound === 1,
    JSON.stringify(libraryTemplate))
  check('新模板出现在模板列表',
    service.templates().some(item => item.id === stored.templateId && item.kind === 'review'))
  const storedAgain = service.autoStoreTemplate({
    taskId,
    round: 1,
    name: round1.proposedTemplate.name,
    kind: 'review',
    notes: round1.proposedTemplate.notes,
    genres: round1.proposedTemplate.genres,
    analysis: round1.proposedTemplate.analysis,
    expression: round1.proposedTemplate.expression,
    sections: round1.proposedTemplate.sections,
    topics: round1.proposedTemplate.metadata.topics,
    sourceReports: round1.proposedTemplate.metadata.sourceReports,
    applicableProblems: round1.proposedTemplate.metadata.applicableProblems,
    keywords: round1.proposedTemplate.metadata.keywords,
    tags: round1.proposedTemplate.metadata.tags,
  })
  check('同一轮重复入库复用模板、不产生第二份',
    storedAgain.templateId === stored.templateId
    && service.findTask(taskId).loop.storedTemplates.filter(item => item.round === 1).length === 1
    && service.db.templates.filter(item => item.source === 'loop').length === 1,
    JSON.stringify({ again: storedAgain.templateId, total: service.db.templates.filter(item => item.source === 'loop').length }))

  compareStage = service.findTask(taskId).stages.find(stage => stage.index === storeIndex)
  compareStage.status === 'running'
  service.completeStage(taskId, {
    index: storeIndex,
    summary: '已校验五类元数据并调用工具把新模板写入模板库，同时落盘入库回执。',
    artifacts: [
      { path: files1.comparePath, note: '模板草案来源' },
      { path: stored.path, note: '入库回执' },
      { path: files1.comparisonPath, note: '比对报告' },
    ],
  })
  const storeAccepted = service.acceptStage(taskId, { index: storeIndex, reviewer: 'audit', verdictId: 'audit-12' })
  check('自动存储模板环节可验收', storeAccepted.ok === true)
  const afterCycle1 = service.findTask(taskId)
  check('第一轮循环后 round 记为 1', afterCycle1.loop.round === 1, String(afterCycle1.loop.round))
  check('第一轮循环后新模板已挂到任务上',
    afterCycle1.templateId === stored.templateId && afterCycle1.template.name === round1.proposedTemplate.name)
  check('第一轮循环后原始环节被重置、循环环节也等待下一轮',
    afterCycle1.stages.filter(stage => stage.index < compareIndex).every(stage => stage.status === 'pending' || stage.status === 'running')
    && afterCycle1.stages.find(stage => stage.index === compareIndex).status === 'pending'
    && afterCycle1.stages.find(stage => stage.index === storeIndex).status === 'pending',
    JSON.stringify(afterCycle1.stages.map(stage => [stage.index, stage.status])))
  check('第一轮循环已归档', afterCycle1.loop.cycles.length === 1 && afterCycle1.loop.cycles[0].round === 1)
  const brief = readFileSync(join(folder, '.research', 'BRIEF.md'), 'utf8')
  check('BRIEF 写明循环轮次与已用权威文献',
    brief.includes('循环比对与重跑') && brief.includes('已完成循环轮数：1') && brief.includes('authoritative review 1'),
    brief.slice(0, 200))

  // --- cycle 2 (final): same works would fail the audit ----------------------
  for (const stage of afterCycle1.stages) {
    if (stage.index >= compareIndex) continue
    stage.status = 'accepted'
    stage.summary = '重跑后的前期环节已验收'
    stage.verdict = { id: 'test', reviewer: 'test', at: new Date().toISOString() }
  }
  afterCycle1.status = 'running'
  const round2Bad = compareRecord({ round: 2, works: works('Alpha', { round: 2, folderPath: folder }) })
  const badFiles = artifactsFor(folder, 2, round2Bad)
  const stage2 = afterCycle1.stages.find(stage => stage.index === compareIndex)
  stage2.status = 'running'
  service.completeStage(taskId, {
    index: compareIndex,
    summary: '第二轮对比误用了第一轮的权威文献。',
    artifacts: [
      { path: badFiles.comparePath, note: '机器可读比对结果' },
      { path: badFiles.comparisonPath, note: '人类可读比对报告' },
      { path: badFiles.directivePath, note: '重跑指导' },
    ],
  })
  const badAudit = service.auditStage(taskId, compareIndex)
  check('第二轮重复使用权威文献时审计失败',
    badAudit.report.ok === false && badAudit.report.checks.some(item => item.id === 'loop-compare' && item.status === 'fail'),
    JSON.stringify(badAudit.report.checks.filter(item => item.id === 'loop-compare')))

  // Replace the round-2 files with fresh authorities and rerun the audit.
  const round2 = compareRecord({ round: 2, works: works('Beta', { round: 2, folderPath: folder }) })
  const files2 = artifactsFor(folder, 2, round2)
  stage2.artifacts = []
  stage2.status = 'running'
  service.completeStage(taskId, {
    index: compareIndex,
    summary: '第二轮对比换用了新的权威文献并产出新的模板草案。',
    artifacts: [
      { path: files2.comparePath, note: '机器可读比对结果' },
      { path: files2.comparisonPath, note: '人类可读比对报告' },
      { path: files2.directivePath, note: '重跑指导' },
    ],
  })
  const accepted2 = service.acceptStage(taskId, { index: compareIndex, reviewer: 'test', verdictId: 'manual-compare-2' })
  check('换用新权威文献后第二轮比对可验收', accepted2.ok === true)
  check('已用权威文献累计到六篇',
    service.findTask(taskId).loop.usedReferences.length === 6,
    String(service.findTask(taskId).loop.usedReferences.length))
  const storeStage2 = service.findTask(taskId).stages.find(stage => stage.index === storeIndex)
  check('第二轮自动存储环节已开始', storeStage2.status === 'running', storeStage2.status)
  const stored2 = service.autoStoreTemplate({
    taskId,
    round: 2,
    name: round2.proposedTemplate.name,
    kind: 'review',
    notes: round2.proposedTemplate.notes,
    genres: round2.proposedTemplate.genres,
    analysis: round2.proposedTemplate.analysis,
    expression: round2.proposedTemplate.expression,
    sections: round2.proposedTemplate.sections,
    topics: round2.proposedTemplate.metadata.topics,
    sourceReports: round2.proposedTemplate.metadata.sourceReports,
    applicableProblems: round2.proposedTemplate.metadata.applicableProblems,
    keywords: round2.proposedTemplate.metadata.keywords,
    tags: round2.proposedTemplate.metadata.tags,
  })
  service.completeStage(taskId, {
    index: storeIndex,
    summary: '第二轮新模板已完成五类元数据校验并写入模板库，同时落盘入库回执文件。',
    artifacts: [
      { path: files2.comparePath, note: '模板草案来源' },
      { path: stored2.path, note: '入库回执' },
      { path: files2.comparisonPath, note: '比对报告' },
    ],
  })
  const acceptedStore2 = service.acceptStage(taskId, { index: storeIndex, reviewer: 'audit', verdictId: 'audit-12' })
  check('第二轮自动存储环节可验收', acceptedStore2.ok === true)
  const afterCycle2 = service.findTask(taskId)
  check('第二轮后 round 记为 2 且到达上限', afterCycle2.loop.round === 2, String(afterCycle2.loop.round))
  check('到达上限后只重跑原始环节，循环环节保持已验收',
    afterCycle2.stages.filter(stage => stage.index < compareIndex).every(stage => stage.status === 'pending' || stage.status === 'running')
    && afterCycle2.stages.find(stage => stage.index === compareIndex).status === 'accepted'
    && afterCycle2.stages.find(stage => stage.index === storeIndex).status === 'accepted',
    JSON.stringify(afterCycle2.stages.map(stage => [stage.index, stage.status])))
  check('第二轮归档已追加', afterCycle2.loop.cycles.length === 2)
  check('任务当前模板是第二轮的新模板', afterCycle2.templateId === stored2.templateId)

  // Finish the final rerun: no extra comparison cycle may start.
  for (const stage of afterCycle2.stages) {
    if (stage.index >= compareIndex) continue
    stage.status = 'accepted'
    stage.summary = '最终重跑环节已验收'
    stage.verdict = { id: 'test', reviewer: 'test', at: new Date().toISOString() }
  }
  const finished = service.advanceAfterStage(afterCycle2)
  check('最后一轮重跑结束后任务完成，不再开启第三轮',
    finished.task.status === 'completed' && afterCycle2.loop.round === 2,
    `${finished.task.status}/${afterCycle2.loop.round}`)
} catch (error) {
  failures += 1
  console.log(`FAIL  test threw: ${String(error?.stack ?? error)}`)
} finally {
  rmSync(dir, { recursive: true, force: true })
  rmSync(folder, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nLOOP COMPARE OK' : `\nLOOP COMPARE FAILURES ${failures}`)
