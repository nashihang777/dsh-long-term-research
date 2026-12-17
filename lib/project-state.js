/**
 * Project-side persistence: the task's state also lives inside the research
 * folder, so a project can be copied to another machine or committed to git and
 * still carry its own history.
 *
 * Layout (design doc §6), under `<research folder>/.research/`:
 *
 *   run.json              the task record (stages, verdicts, audits, preflight)
 *   traces/events.jsonl   append-only event log, one JSON object per line
 *   verdicts/<n>.json     one file per accepted / skipped stage
 *   gate.log.jsonl        every validation, audit and acceptance decision
 *   capabilities.json     the capability snapshot taken at validation time
 *
 * The profile database stays the working index: it is authoritative for reads
 * (it is complete and cannot be half-written), while these files are the
 * durable, human-readable record. `loadProjectRun` lets a task be adopted from a
 * folder when the database does not have it.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const RESEARCH_DIR = '.research'

function researchDir(folder) {
  return join(folder, RESEARCH_DIR)
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true })
}

/** Write `value` to `path` atomically, so a crash never leaves half a JSON file. */
function writeJsonAtomic(path, value) {
  const temp = `${path}.tmp`
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(temp, path)
}

function appendJsonLine(path, value) {
  appendFileSync(path, `${JSON.stringify(value)}\n`, 'utf8')
}

/** Make sure the tree exists; returns the directory path or null on failure. */
export function ensureProjectDir(folder) {
  if (typeof folder !== 'string' || folder.trim() === '') return null
  try {
    const dir = researchDir(folder)
    ensureDir(dir)
    ensureDir(join(dir, 'traces'))
    ensureDir(join(dir, 'verdicts'))
    return dir
  } catch {
    return null
  }
}

/** The task shape written to disk: enough to rebuild it, no absolute noise. */
export function projectRunRecord(task, { pluginVersion } = {}) {
  return {
    kind: 'research-workbench/run',
    schema: 1,
    pluginVersion: pluginVersion ?? null,
    id: task.id,
    name: task.name,
    folder: task.folder,
    workflow: {
      id: task.workflowId,
      key: task.workflowKey,
      name: task.workflowName,
      skillKeys: task.workflowSnapshot?.skillKeys ?? [],
      contracts: task.workflowSnapshot?.contracts ?? {},
      signature: task.workflowSnapshot?.signature ?? '',
    },
    status: task.status,
    parentId: task.parentId ?? null,
    rootId: task.rootId ?? task.id,
    forkStage: task.forkStage ?? null,
    inheritedFrom: task.inheritedFrom ?? null,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    startedAt: task.startedAt ?? null,
    endedAt: task.endedAt ?? null,
    // Loop comparison ledger (W9/W10): rounds, used authorities and stored templates.
    loop: task.loop === null || task.loop === undefined
      ? null
      : {
        round: Number(task.loop.round ?? 0),
        maxRounds: Number(task.loop.maxRounds ?? 0) || null,
        fullTextAttemptLimit: Number(task.loop.fullTextAttemptLimit ?? 0) || null,
        usedReferences: Array.isArray(task.loop.usedReferences)
          ? task.loop.usedReferences.map(item => ({
            key: item.key,
            title: item.title,
            year: item.year ?? null,
            round: item.round ?? null,
          }))
          : [],
        storedTemplates: Array.isArray(task.loop.storedTemplates)
          ? task.loop.storedTemplates.map(item => ({
            id: item.id,
            name: item.name,
            round: item.round,
            at: item.at,
          }))
          : [],
        cycles: Array.isArray(task.loop.cycles)
          ? task.loop.cycles.map(cycle => ({
            round: cycle.round,
            at: cycle.at,
            templateId: cycle.templateId ?? null,
            templateName: cycle.templateName ?? '',
            archivedDir: cycle.archivedDir ?? '',
            comparisons: cycle.comparisonPath ?? '',
            directive: cycle.directivePath ?? '',
          }))
          : [],
      },
    stages: (task.stages ?? []).map(stage => ({
      index: stage.index,
      skillKey: stage.skillKey,
      title: stage.title,
      status: stage.status,
      summary: stage.summary ?? '',
      artifacts: (stage.artifacts ?? []).map(artifact => ({
        path: artifact.path,
        note: artifact.note ?? '',
        sha256: artifact.sha256 ?? null,
        at: artifact.at ?? null,
      })),
      verdict: stage.verdict ?? null,
      audit: stage.audit ?? null,
      inherited: stage.inherited === true,
      startedAt: stage.startedAt ?? null,
      endedAt: stage.endedAt ?? null,
    })),
    preflight: task.preflight === null || task.preflight === undefined
      ? null
      : {
        at: task.preflight.at,
        ok: task.preflight.ok,
        hardFail: task.preflight.hardFail === true,
        judgeFail: task.preflight.judgeFail === true,
        acknowledged: task.preflight.acknowledged === true,
        contracts: task.preflight.contracts ?? {},
        checks: (task.preflight.checks ?? []).map(check => ({
          id: check.id,
          label: check.label,
          status: check.status,
          detail: check.detail,
        })),
        warnings: task.preflight.warnings ?? [],
      },
  }
}

/**
 * Mirror one task into its folder. Never throws: a read-only or missing folder
 * must not break a mutation that already succeeded in the database.
 */
/**
 * Write the entry brief the first stage reads.
 *
 * A stage skill's "input contract" names upstream artefacts; when a workflow is
 * started from scratch those do not exist. The brief is where the user's answers
 * become a real file, so the first stage has something concrete to read instead
 * of guessing what the user meant.
 */
export function writeBrief(task, dir) {
  const target = dir ?? ensureProjectDir(task?.folder)
  if (target === null) return null
  const entries = task?.workflowSnapshot?.entryInputs ?? []
  const supplied = task?.entry ?? {}
  const lines = [
    `# 研究简报 · ${String(task?.name ?? '')}`,
    '',
    `工作流：${String(task?.workflowName ?? '')}`,
    `任务 id：${String(task?.id ?? '')}`,
    '',
    '## 用户提供的入口信息',
    '',
  ]
  let written = 0
  for (const definition of entries) {
    const value = String(supplied[definition.key] ?? '').trim()
    if (value === '') continue
    lines.push(`### ${definition.label}（${definition.key}）`, '', value, '')
    written += 1
  }
  if (written === 0) {
    lines.push('（本次启动没有需要用户填写的入口信息。）', '')
  }
  const blank = entries.filter(definition => String(supplied[definition.key] ?? '').trim() === '')
  if (blank.length > 0) {
    lines.push('## 未提供的可选项', '')
    for (const definition of blank) {
      lines.push(`- ${definition.label}（${definition.key}）：未提供${definition.hint === '' ? '' : `——${definition.hint}`}`)
    }
    lines.push('')
  }
  // The retrieval mode is a user decision, so the first stage reads it here rather
  // than deciding for itself whether to continue an earlier corpus.
  const retrieval = task?.retrieval
  if (retrieval !== null && typeof retrieval === 'object') {
    const mode = String(retrieval.mode ?? 'fresh')
    lines.push('## 检索运行模式（用户选定，不得更改）', '')
    if (mode === 'reuse') {
      lines.push(
        `- 模式：**沿用并补充**（reuse）`,
        `- 沿用的方案：\`${String(retrieval.reusedFrom ?? '')}\``,
        `- 已有语料：${Number(retrieval.base?.uniqueCount ?? 0)} 条；旧方案 sha256：\`${String(retrieval.base?.protocolSha256 ?? '')}\``,
        '',
        '本轮**原样保留**已有检索式与 `.research/EVIDENCE.json`，只把时间窗 `to` 推到今天并追加新的补充检索式；',
        '去重后的总量不得小于上一轮的条数（只能涨不能跌），并在方案里记 `mode: "reuse"`、`userChoice: true`、`reusedFrom` 与 `base`。',
        '',
      )
    } else {
      lines.push(
        '- 模式：**新建调研**（fresh）',
        '',
        '本轮从头开始，不并入项目里已有的旧语料；',
      )
      if (String(retrieval.supersedes ?? '') !== '') {
        lines.push(
          `旧方案 sha256：\`${String(retrieval.supersedes)}\`，用 \`supersedes\` 记下并以 \`supersedesReason\` 写明「${String(retrieval.supersedesReason ?? '')}」。`,
        )
      }
      lines.push('', '方案里记 `mode: "fresh"`、`userChoice: true`。', '')
    }
  }
  const loop = task?.loop
  if (loop !== null && loop !== undefined && typeof loop === 'object') {
    const round = Math.max(0, Math.floor(Number(loop.round ?? 0)))
    const maxRounds = Number(loop.maxRounds) > 0 ? Math.floor(Number(loop.maxRounds)) : 2
    const used = Array.isArray(loop.usedReferences) ? loop.usedReferences : []
    lines.push('## 循环比对与重跑（W9/W10）', '')
    lines.push(`- 已完成循环轮数：${round}；循环上限：${maxRounds}。`)
    if (round === 0) {
      lines.push('- 当前状态：尚未做过权威对标。原始流程照常产出首轮成稿；随后的循环比对环节会找权威综述/调研报告、产出新模板并入库，再触发一次按新模板的重跑。')
    } else if (round >= maxRounds) {
      lines.push(`- 当前状态：已到达循环上限（第 ${round} 轮）。正在/等待用第 ${round} 轮入库的新模板完成最后一次重跑；这次重跑之后不再开启新一轮比对。`)
    } else {
      lines.push(`- 当前状态：已完成 ${round} 轮循环比对。若你正在原始环节，本轮是用第 ${round} 轮新模板的重跑；若你正在循环比对环节，这是第 ${round + 1} 轮比对。`)
    }
    lines.push('- 重跑要求：原始环节按既有顺序重新执行，成稿要落实上一轮 RE_RUN_DIRECTIVE.md 与 LOOP_COMPARE.json 的要求；上一轮交付物已归档到 .research/loop/round-<n>/artifacts/，供对照，不得直接复制旧稿。')
    if (Array.isArray(loop.cycles) && loop.cycles.length > 0) {
      lines.push('- 已完成轮次的归档：')
      for (const cycle of loop.cycles) {
        lines.push(`  - 第 ${cycle.round} 轮：模板「${String(cycle.templateName ?? '')}」；归档目录 ${String(cycle.archivedDir ?? '')}；重跑指导 ${String(cycle.directivePath ?? '')}`)
      }
    }
    if (used.length > 0) {
      lines.push('- **本轮循环比对不得重复选用的权威文献**（DOI/arXiv id/URL/规范化题名任一相同即算重复）：')
      for (const item of used) {
        lines.push(`  - 第 ${Number(item.round ?? 0)} 轮已用：${String(item.title ?? item.key ?? '')}`)
      }
    } else {
      lines.push('- 尚无已用权威文献；本轮选用的几篇将写入 .research/loop/LOOP_STATE.json，供下一轮去重。')
    }
    const last = loop.lastComparison
    if (last !== null && last !== undefined && typeof last === 'object') {
      lines.push(`- 上一轮比对记录：${String(last.comparePath ?? '')}`)
      lines.push(`- 上一轮重跑指导：${String(last.directivePath ?? '')}`)
    }
    lines.push(`- 下一轮比对产物目录（由循环比对环节创建）：.research/loop/round-${round + 1}/`)
    lines.push('- 循环规则：每轮比对选用的权威文献不得重复；新模板由自动存储模板agent入库；到达上限后，最后一轮入库的新模板还会驱动一次重跑。')
    lines.push('- 原文要求：所选权威综述/调研报告必须取得原文全文（PDF/HTML/官方全文等）：把原文文件原样存到 .research/loop/round-<轮次>/sources/<id>-original.<ext>，并把从原文抽取的可读全文存为同目录 <id>-fulltext.md|txt（非空白字符不少于 2500；只有题名、摘要、目录或付费墙首页不算原文）。LOOP_COMPARE.json 的 authoritativeWorks[].fullText 要记录 originalPath、textPath、retrievedAt、chars、textSha256、originalSha256；每条不足 deficiencies 与模板差异 templateDifferences 都要带 evidence{workId,locator,quote}，quote 是原文全文中逐字出现的一段话（不少于 12 字符，不改写、不加省略号），三篇权威原文每篇至少被一条 evidence 引用。审计会复算哈希并在抽取全文中检索 quote。拿不到 3 篇全文时不要立即升级人工：按下方的全文获取尝试次数上限继续换候选文献尝试，把每次尝试（成功写 outcome:"obtained" 与 workId；失败写 outcome:"failed" 与 reason）记入 LOOP_COMPARE.json 的 fullTextAttempts；用尽上限仍不足 3 篇才可升级人工；始终不得用摘要级信息充数。')
    const fullTextAttemptLimit = Number(loop.fullTextAttemptLimit) > 0 ? Math.floor(Number(loop.fullTextAttemptLimit)) : null
    lines.push(`- 全文获取尝试次数上限：${fullTextAttemptLimit === null ? '见设置页（默认 10）' : fullTextAttemptLimit} 次（设置页「全文获取尝试次数上限」可改；成功与失败都计入）。`)
    lines.push('- 下载方式：先尝试直接抓取/下载。遇到跳转页、脚本渲染页、下载地址需要等待一段时间才显示，或研报站流程（搜索 → 进入条目 → 点击「下载地址」→ 跳转下载页 → 点击「点击此处，显示下载地址」并等待 → 点击带 .zip 后缀的下载按钮）时，改用浏览器自动化工具逐步点击并等待下载完成；下载到 .zip 等压缩包就解压，取其中的研报正文文件作为原文。fullText 里记 method（direct 或 browser）与 sourcePage（实际取得下载入口的页面 URL）；同一次尝试内可刷新/重试，最终结果才记一条 outcome。不要把跳转页、下载页 HTML 或摘要页当原文，也不要绕过验证码、登录或付费墙。')
    lines.push('- 模板深度解析：循环比对生成的新模板不只记章节结构；proposedTemplate 必须带 genres（适用报告品类，可自拟，如行业研究/舆情监控/用户画像/年度行业报告/投资并购数据等）、analysis{overallLogic（整体分析思路）, conclusionPath（整体结论的论证路径）, visualRatio{text,figures,tables}}，且每节 sections[] 必须有 argumentPath（本节论证路径）、dataSources（本节论证数据来源，非空数组）、argumentResult（本节论证结果）、visualRatio（本节文/图/表占比，三数在 0–1 且和为 1，容差 0.05）。这些字段会随模板一并入库，模板库页面可检索与查看。')
    lines.push('')
  }
  const template = task?.template
  if (template !== null && template !== undefined && Array.isArray(template.sections) && template.sections.length > 0) {
    lines.push(
      '## 本次的结构模板',
      '',
      `模板：**${String(template.name ?? '')}**（来源：${String(template.source ?? 'builtin')}）`,
      '',
    )
    if (String(template.notes ?? '') !== '') lines.push(String(template.notes), '')
    lines.push('| # | 章节 | 这一节要做什么 | 最少字数 | 必需 |', '|---|---|---|---|---|')
    template.sections.forEach((section, index) => {
      lines.push(`| ${index + 1} | ${String(section.title ?? '')} | ${String(section.intent ?? '')} | ${Number(section.minWords) > 0 ? Number(section.minWords) : '—'} | ${section.required === false ? '可选' : '必需'} |`)
    })
    lines.push(
      '',
      '成文要求：**模板里必需的每一节都要有对应内容**；章节名可以与模板不同，但模板要求的主题不能缺席。',
      '确有必要省略某节时，在 GAPS.md 记明缺哪一节、为什么；审计会核对模板命中率（不低于 70%）。',
      '',
    )
  }

  lines.push(
    '## 给第一个环节的要求',
    '',
    '1. 先读这份简报，把它当作本环节的输入契约；',
    '2. 简报里缺失的必填信息，先向用户确认，不要凭空假设或自行补全；',
    '3. 中间产物写到 `.research/`；**最终交付物（报告正文与导出成品）写到项目根目录，即 `.research/` 外面**，并在摘要里写明写到了哪里；',
    '4. 不要因为缺少某个可选信息就降低验收标准。',
    '',
  )
  const file = join(target, 'BRIEF.md')
  try {
    writeFileSync(file, lines.join('\n'), 'utf8')
    return file
  } catch {
    return null
  }
}

export function writeProjectState(task, { pluginVersion } = {}) {
  const dir = ensureProjectDir(task?.folder)
  if (dir === null) return { ok: false, dir: null, reason: 'folder-unavailable' }
  try {
    writeJsonAtomic(join(dir, 'run.json'), projectRunRecord(task, { pluginVersion }))
    writeBrief(task, dir)
    for (const stage of task.stages ?? []) {
      if (stage.status !== 'accepted' && stage.status !== 'skipped') continue
      writeJsonAtomic(join(dir, 'verdicts', `${String(stage.index).padStart(2, '0')}-${stage.skillKey}.json`), {
        kind: 'research-workbench/verdict',
        schema: 1,
        taskId: task.id,
        stageIndex: stage.index,
        skillKey: stage.skillKey,
        title: stage.title,
        status: stage.status,
        summary: stage.summary ?? '',
        artifacts: stage.artifacts ?? [],
        verdict: stage.verdict ?? null,
        audit: stage.audit ?? null,
      })
    }
    if (task.capabilitiesSnapshot !== undefined && task.capabilitiesSnapshot !== null) {
      writeJsonAtomic(join(dir, 'capabilities.json'), {
        at: task.capabilitiesSnapshotAt ?? task.updatedAt,
        capabilities: task.capabilitiesSnapshot,
      })
    }
    return { ok: true, dir, reason: null }
  } catch (error) {
    return { ok: false, dir, reason: String(error?.message ?? error) }
  }
}

/** Append one event to `traces/events.jsonl`; never throws. */
export function appendProjectEvent(task, event) {
  const dir = ensureProjectDir(task?.folder)
  if (dir === null) return false
  try {
    appendJsonLine(join(dir, 'traces', 'events.jsonl'), {
      at: event?.at ?? new Date().toISOString(),
      kind: event?.kind ?? 'event',
      text: event?.text ?? '',
    })
    return true
  } catch {
    return false
  }
}

/** Append one decision to `gate.log.jsonl`; never throws. */
export function appendGateLog(task, entry) {
  const dir = ensureProjectDir(task?.folder)
  if (dir === null) return false
  try {
    appendJsonLine(join(dir, 'gate.log.jsonl'), { at: new Date().toISOString(), ...entry })
    return true
  } catch {
    return false
  }
}

/** Read a run.json back, or null when the folder has none. */
export function loadProjectRun(folder) {
  if (typeof folder !== 'string' || folder.trim() === '') return null
  const file = join(folder, RESEARCH_DIR, 'run.json')
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return null
    if (parsed.kind !== 'research-workbench/run') return null
    return parsed
  } catch {
    return null
  }
}

/** Whether a folder already holds a run (used to warn before overwriting). */
export function projectHasRun(folder) {
  return loadProjectRun(folder) !== null
}

/** The last `limit` lines of one append-only file, or an empty array. */
export function readJsonLines(folder, name, limit = 20) {
  if (typeof folder !== 'string' || folder.trim() === '') return []
  const file = join(folder, RESEARCH_DIR, name)
  if (!existsSync(file)) return []
  try {
    const lines = readFileSync(file, 'utf8').split('\n').filter(line => line.trim() !== '')
    const tail = lines.slice(-limit)
    return tail.map(line => {
      try {
        return JSON.parse(line)
      } catch {
        return { raw: line }
      }
    })
  } catch {
    return []
  }
}

/** A compact view of what a project's `.research/` directory currently holds. */
export function projectStateSummary(folder) {
  const dir = typeof folder === 'string' ? join(folder, RESEARCH_DIR) : null
  if (dir === null || !existsSync(dir)) return { present: false, dir, files: [], gateLog: [], events: 0 }
  const files = []
  for (const name of ['run.json', 'capabilities.json', 'gate.log.jsonl', join('traces', 'events.jsonl')]) {
    const path = join(dir, name)
    if (!existsSync(path)) continue
    try {
      files.push({ name, bytes: statSync(path).size, at: statSync(path).mtime.toISOString() })
    } catch {
      // A file that vanished between the checks is simply not reported.
    }
  }
  let verdictFiles = 0
  try {
    verdictFiles = readdirSync(join(dir, 'verdicts')).filter(name => name.endsWith('.json')).length
  } catch {
    verdictFiles = 0
  }
  const events = (() => {
    try {
      return readFileSync(join(dir, 'traces', 'events.jsonl'), 'utf8').split('\n').filter(line => line.trim() !== '').length
    } catch {
      return 0
    }
  })()
  return {
    present: true,
    dir,
    files,
    verdicts: verdictFiles,
    events,
    gateLog: readJsonLines(folder, 'gate.log.jsonl', 10),
  }
}
