/**
 * The live run feed, and the stage rail following the run.
 *
 *   node test/run-feed.mjs
 *
 * Two requirements, both about not making the user poll by hand:
 *
 *   1. once the checklist is confirmed the pre-flight column is spent, so it becomes the
 *      run itself — one folded line per event, detail on demand. The feed must never slow
 *      the run down: every producer is fire-and-forget.
 *   2. the stage rail follows the run: whatever is running (or waiting for acceptance)
 *      becomes the selected stage, while a manual click is still honoured until the next
 *      state change.
 *
 * The stage rule is a pure function, so the interesting cases are tested directly rather
 * than through a rendered tree.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  FEED_KINDS,
  classifyTool,
  createStreamFold,
  rawEntriesFromFrame,
  entriesFromFrame,
  entryFromTool,
  feedPath,
  loadFeedFromDisk,
  pushFeed,
  readFeed,
  resetFeed,
} from '../lib/run-feed.js'

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const dir = mkdtempSync(join(tmpdir(), 'rw-feed-'))

try {
  // --- 1. the buffer and its cursor -------------------------------------
  resetFeed('t1')
  check('空任务的流是空的', readFeed('t1').entries.length === 0)
  pushFeed('t1', null, { kind: 'run', title: '开始' })
  pushFeed('t1', null, { kind: 'stage', title: '第 1 环' })
  const first = readFeed('t1')
  check('两条都记下了', first.entries.length === 2, String(first.entries.length))
  check('序号从 1 开始递增', first.entries.map(item => item.seq).join(',') === '1,2',
    first.entries.map(item => item.seq).join(','))
  check('游标停在最新', first.cursor === 2, String(first.cursor))

  pushFeed('t1', null, { kind: 'tool', title: '工具：read' })
  const delta = readFeed('t1', first.cursor)
  check('按游标只取增量', delta.entries.length === 1 && delta.entries[0].title === '工具：read',
    JSON.stringify(delta.entries.map(item => item.title)))
  check('增量后游标前进', delta.cursor === 3, String(delta.cursor))
  check('读同一游标不会再给旧条目', readFeed('t1', delta.cursor).entries.length === 0)

  // --- 2. levels and caps ----------------------------------------------
  pushFeed('t1', null, { kind: 'error', title: '失败' })
  const withError = readFeed('t1')
  const errorEntry = withError.entries.find(item => item.title === '失败')
  check('错误条目自带 error 级别', errorEntry?.level === 'error', String(errorEntry?.level))
  pushFeed('t1', null, { kind: 'not-a-kind', title: '未知' })
  const unknown = readFeed('t1').entries.find(item => item.title === '未知')
  check('未知类型回落成 other，不会写坏渲染', unknown?.kind === 'other', String(unknown?.kind))
  check('每种类型都声明了级别', Object.keys(FEED_KINDS).every(key => typeof FEED_KINDS[key] === 'string'))
  pushFeed('t1', null, { kind: 'audit', title: '长', detail: 'x'.repeat(9000) })
  const longEntry = readFeed('t1').entries.find(item => item.title === '长')
  check('详情被截断，流不会因一条长输出爆掉', longEntry.detail.length <= 4000, String(longEntry.detail.length))

  // A streaming row's detail duplicates its title; sending 4000 chars of it per sentence is
  // most of a multi-megabyte poll for text the page already has. Decision rows keep theirs.
  pushFeed('t1', null, { kind: 'thought', title: '思考：一段很长的推理', detail: 'y'.repeat(3000) })
  const streamRow = readFeed('t1').entries.find(item => item.title === '思考：一段很长的推理')
  check('流式行的详情被压到 400 字再上行', streamRow?.detail.length === 400, String(streamRow?.detail.length))
  check('决策行（audit）的详情不被压缩', longEntry?.detail.length > 400, String(longEntry?.detail.length))

  // --- 3. mirrored to disk, and rebuildable -----------------------------
  {
    const folder = join(dir, 'proj')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(join(folder, '.research'), { recursive: true })
    resetFeed('t2')
    pushFeed('t2', folder, { kind: 'stage', title: '磁盘一' })
    pushFeed('t2', folder, { kind: 'accept', title: '磁盘二' })
    const file = feedPath(folder)
    check('流被镜像到 .research', existsSync(file))
    const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
    check('镜像行数与推送一致', lines.length === 2, String(lines.length))

    // A restart loses memory but not the file.
    resetFeed('t2')
    check('重启后内存里没有', readFeed('t2').entries.length === 0)
    const rebuilt = loadFeedFromDisk('t2', folder)
    check('能从磁盘重建', rebuilt.entries.length === 2, String(rebuilt.entries.length))
    check('重建后序号连续', rebuilt.entries.map(item => item.seq).join(',') === '1,2',
      rebuilt.entries.map(item => item.seq).join(','))
    check('重建后游标可用', readFeed('t2', rebuilt.cursor).entries.length === 0)
  }

  // --- 4. a broken line does not lose the rest -------------------------
  {
    const folder = join(dir, 'broken')
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(join(folder, '.research'), { recursive: true })
    writeFileSync(join(folder, '.research', 'run-feed.jsonl'),
      `{"seq":1,"kind":"run","title":"好"}\n{不是合法 json }\n{"seq":3,"kind":"run","title":"也好"}\n`, 'utf8')
    resetFeed('t3')
    const rebuilt = loadFeedFromDisk('t3', folder)
    check('坏行被跳过而不是整份丢掉', rebuilt.entries.length === 2, String(rebuilt.entries.length))
  }

  // --- 5. everything noisy is aggregated -------------------------------
  //
  // Verbatim streaming measured ~1,500 rows a minute on a real stage, nearly all of it
  // tokens, partial JSON and protocol markers. Text and reasoning now come out one sentence
  // at a time, tool arguments one row per call, and usage/finish one summary per step.
  {
    const frames = []
    frames.push({ type: 'start' })
    for (const ch of '先看口径，再看数字。') frames.push({ type: 'chunk', chunk: { type: 'reasoning-delta', text: ch } })
    for (const ch of '第一句结论。第二句结论！第三句结论。') frames.push({ type: 'chunk', chunk: { type: 'text-delta', text: ch } })
    for (let index = 0; index < 30; index += 1) frames.push({ type: 'chunk', chunk: { type: 'tool-call-delta', id: 't1', name: 'pwsh', argumentsDelta: 'x' } })
    frames.push({ type: 'chunk', chunk: { type: 'block-end', block: { type: 'tool-call' } } })
    frames.push({ type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 8000, outputTokens: 400 } } })
    frames.push({ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'completed' } } })
    frames.push({ type: 'end' })

    const out = []
    const stream = createStreamFold({ onEntry: entry => out.push(entry) })
    for (const frame of frames) stream.push(frame)
    stream.flush()

    check('大量帧被压成少量行', out.length <= 8, `${frames.length} 帧 → ${out.length} 行`)
    const text = out.filter(entry => entry.kind === 'analysis')
    check('文本按句合并', text.map(entry => entry.title).join('') === '第一句结论。第二句结论！第三句结论。',
      JSON.stringify(text.map(entry => entry.title)))
    check('文本一句一行', text.length === 3, String(text.length))

    // Reasoning merges the same way, and must not vanish: it once did, because the buffer
    // only released on a terminator.
    const thought = out.filter(entry => entry.kind === 'thought')
    // One sentence (it ends with a single full stop), so one row.\n    check('思考按句合并', thought.length === 1, JSON.stringify(thought.map(entry => entry.title)))
    check('思考内容没有丢字', thought.map(entry => entry.title).join('').includes('先看口径'),
      JSON.stringify(thought.map(entry => entry.title)))
    check('思考以同一句读得通', thought.map(entry => entry.title.replace(/^思考：/, '')).join('') === '先看口径，再看数字。',
      JSON.stringify(thought.map(entry => entry.title)))

    check('工具参数 30 个碎片压成 1 行',
      out.filter(entry => entry.kind === 'tool').length === 1,
      String(out.filter(entry => entry.kind === 'tool').length))
    check('工具行带出工具名与参数',
      out.find(entry => entry.kind === 'tool').title.includes('pwsh'))

    const summary = out.find(entry => entry.title.startsWith('模型回合'))
    check('用量与结束原因合成一条', summary !== undefined, '没有回合摘要')
    check('回合摘要写明结束原因', summary.title.includes('completed'), summary.title)
    check('回合摘要写明用量', summary.title.includes('8000') && summary.title.includes('400'), summary.title)

    check('协议标记不再各占一行',
      out.every(entry => !/模型开始生成|模型结束本次生成|内容块开始/.test(entry.title)),
      JSON.stringify(out.map(entry => entry.title).filter(title => /模型开始|模型结束|内容块/.test(title))))

    // A long run without punctuation is still released by length.
    const longRun = []
    const longStream = createStreamFold({ onEntry: entry => longRun.push(entry), maxBuffered: 60 })
    for (let index = 0; index < 200; index += 1) {
      longStream.push({ type: 'chunk', chunk: { type: 'text-delta', text: '字' } })
    }
    check('无标点的长文本按长度冲出', longRun.length >= 2, String(longRun.length))

    // Narration is markdown the user reads, so its line structure must survive the fold:
    // a table row, a list item and a blank line between paragraphs are formatting, not noise.
    {
      const md = '## 做了什么\n\n- 第一项 **重点**\n- 第二项 `code`\n\n| 图 | 位置 |\n|---|---|\n| 图 1 | 2.1 |\n结论。'
      const rows = []
      const mdStream = createStreamFold({ onEntry: entry => rows.push(entry) })
      for (const ch of md) mdStream.push({ type: 'chunk', chunk: { type: 'text-delta', text: ch } })
      mdStream.flush()
      const pieces = rows.filter(entry => entry.kind === 'analysis')
      check('叙述保留换行与空行（Markdown 结构完整）',
        pieces.map(entry => entry.title).join('') === md,
        JSON.stringify(pieces.map(entry => entry.title)))
      check('思考仍按句合并、行首不留空白',
        rows.filter(entry => entry.kind === 'thought').every(entry => entry.title === entry.title.trim()))
    }

    // Unknown shapes are recorded, never dropped — but they are COUNTED, not enumerated:
    // a protocol the plugin does not model would otherwise add hundreds of identical rows.
    const unknown = []
    const unknownStream = createStreamFold({ onEntry: entry => unknown.push(entry) })
    for (let index = 0; index < 40; index += 1) unknownStream.push({ type: 'chunk', chunk: { type: 'mystery' } })
    unknownStream.push({ type: 'chunk', chunk: { type: 'another-shape' } })
    unknownStream.push({ type: 'chunk', chunk: { type: 'text-delta', text: '正文。' } })
    unknownStream.flush()
    const unknownRows = unknown.filter(entry => String(entry.title).includes('未识别的帧'))
    check('未识别帧被合并成一行', unknownRows.length === 1, String(unknownRows.length))
    check('合并行给出总数与分类',
      unknownRows[0].title.includes('40') && unknownRows[0].title.includes('mystery'),
      unknownRows[0].title)
    check('未识别帧不会挤掉正常行',
      unknown.some(entry => entry.kind === 'analysis' && entry.title === '正文。'))
    check('空帧不产出也不抛错',
      rawEntriesFromFrame(null).length === 0 && rawEntriesFromFrame(undefined).length === 0)
  }

  // --- 5b. tool calls become commands, writes and searches --------------
  {
    check('命令行走 command 类型', classifyTool('pwsh') === 'command')
    check('写入走 write 类型', classifyTool('write') === 'write')
    check('读取走 read 类型', classifyTool('read') === 'read')
    check('检索走 search 类型', classifyTool('web_search') === 'search')
    check('其他工具回落成 tool', classifyTool('something') === 'tool')

    const command = entryFromTool({ name: 'pwsh', arguments: { command: 'python analyse.py' }, ok: true })
    check('命令行带出命令文本', command.kind === 'command' && command.title.includes('python analyse.py'),
      command.title)
    const written = entryFromTool({ name: 'write', arguments: { path: 'REPORT.md', content: 'x' } })
    check('写入行带出路径', written.kind === 'write' && written.title.includes('REPORT.md'), written.title)
    check('参数折在详情里', written.detail.includes('REPORT.md'))
    check('失败的工具行是 error 级别',
      entryFromTool({ name: 'write', arguments: {}, ok: false }).level === 'error')
    check('未知成败时不下结论',
      entryFromTool({ name: 'write', arguments: {} }).level !== 'error')
    check('没有参数也不抛错', typeof entryFromTool({}).title === 'string')
  }

  // --- 6. the stage-following rule -------------------------------------
  //
  // Mirrors `pickRunStage` in the Client. Kept here as a contract: the same inputs must pick
  // the same stage, because the page moving on its own is only acceptable if it is right.
  {
    const pickRunStage = stages => {
      const list = Array.isArray(stages) ? stages : []
      const running = list.find(item => item.status === 'running')
      if (running !== undefined) return running.index
      const awaiting = list.find(item => item.status === 'done')
      if (awaiting !== undefined) return awaiting.index
      const open = list.find(item => item.status !== 'accepted' && item.status !== 'skipped')
      return open === undefined ? null : open.index
    }
    check('正在执行的环节优先',
      pickRunStage([
        { index: 1, status: 'accepted' },
        { index: 2, status: 'running' },
        { index: 3, status: 'pending' },
      ]) === 2)
    check('没有执行中时跳到等待验收的环节',
      pickRunStage([
        { index: 1, status: 'accepted' },
        { index: 2, status: 'done' },
        { index: 3, status: 'pending' },
      ]) === 2)
    check('执行中比等待验收更优先',
      pickRunStage([
        { index: 1, status: 'done' },
        { index: 2, status: 'running' },
      ]) === 2)
    check('都还没开始时停在第一个未完成环节',
      pickRunStage([
        { index: 1, status: 'accepted' },
        { index: 2, status: 'pending' },
      ]) === 2)
    check('全部完成后不再抢走选择',
      pickRunStage([
        { index: 1, status: 'accepted' },
        { index: 2, status: 'skipped' },
      ]) === null)
    check('空链返回 null', pickRunStage([]) === null && pickRunStage(null) === null)
  }

  // --- 8. the executor subscribes to the real events -------------------
  //
  // The feed was empty of agent work for two independent reasons: the renderer never mounted
  // (asserted in section 7) and the listener guessed the frame shape. Both are locked here.
  {
    const executor = readFileSync(new URL('../lib/executor.js', import.meta.url), 'utf8')
    check('执行器订阅了助手流', executor.includes("'agent/assistant-stream'"))
    check('执行器订阅了工具结果', executor.includes("'tools/result'"))
    check('执行器用折叠器而不是自己猜帧形状',
      executor.includes('createStreamFold') && executor.includes("entriesFromFrame") === false,
      '仍在用 entriesFromFrame 直接猜')
    check('订阅优先挂在 agent 自己的上下文上',
      /subscribe\(agent\.ctx, 'agent\/assistant-stream'/.test(executor))
    check('工具行按 agent 过滤，不会记到别的任务上',
      /exec\?\.agent !== undefined && exec\.agent !== agent[\s\S]{0,40}return/.test(executor))
    check('订阅失败会写进流而不是静默',
      executor.includes('无法订阅') && executor.includes('订阅'))
    check('结束时注销订阅，避免泄漏', executor.includes('for (const off of detach)'))
    check('结束时冲出缓冲的文本', executor.includes('streamFoldFlush'))
  }

  // --- 9. one column, one heading, a steady list ----------------------
  //
  // Three complaints, all visible only in the running app:
  //   - after a run started there were TWO "启动前校验" headings;
  //   - the row count jumped (2, 4, 2) and the page flashed;
  //   - it flashed worse after the run ended.
  // The last two share one cause: `poll` closed over `onDone`, which the parent recreates on
  // every render, so the mount effect re-ran, cleared the entries and reset the cursor.
  {
    const { readFileSync: readSource } = await import('node:fs')
    const text = readSource(new URL('../client.js', import.meta.url), 'utf8')

    // Exactly one heading may exist per branch, and the run branch must render only the feed.
    // The branch is located by walking BACK from the RunFeed call: the same condition now
    // appears twice (the checklist hides itself while the feed shows).
    const feedAt = text.indexOf('h(RunFeed, {')
    const branchAt = text.lastIndexOf("runStarted === true && showChecklist !== true", feedAt)
    const runBranch = branchAt < 0 ? '' : text.slice(branchAt, feedAt + 200)
    check('运行栏由运行记录决定，且只渲染实时流', branchAt > 0 && runBranch.includes('h(RunFeed'))
    check('运行流分支里不再出现校验标题', runBranch.slice(0, runBranch.indexOf('h(RunFeed')).includes('preflight.title') === false, '运行分支仍渲染了 preflight.title')


    // The poll callback must not depend on props: empty dependency array, state via a ref.
    const pollBody = /const poll = useCallback\(async \(\) => \{([\s\S]*?)\n      \}, \[([^\]]*)\]\)/.exec(text)
    check('轮询回调存在', pollBody !== null)
    if (pollBody !== null) {
      check('轮询回调的依赖数组为空（身份稳定）', pollBody[2].trim() === '', JSON.stringify(pollBody[2]))
      check('轮询通过 ref 读取 taskId 与 onDone',
        pollBody[1].includes('stateRef.current'), '仍在闭包里捕获 props')
    }
    check('重挂载只由 taskId 触发',
      /\}, \[taskId, poll\]\)/.test(text), 'effect 仍然依赖会变的回调')
    check('条目按 seq 合并，重叠轮询不会重复',
      text.includes('const seen = new Set(prev.map(entry => entry.seq))'))
    check('状态对象相同时不触发重渲染',
      text.includes('prev.running === next.running && prev.status === next.status'))
    check('运行结束后只通知一次',
      text.includes('doneRef.current === false') && text.includes('doneRef.current = true'))
    check('滚动状态只在变化时更新', text.includes('if (nearBottom !== pinned) setPinned(nearBottom)'))
  }

  // --- 8b. the run feed must actually be wired ------------------------
  //
  // The real defect behind "two rows that never change": `service` did not pass `onFeed` to
  // the executor at all, so the executor's whole subscription block was skipped in silence.
  // Nothing in the product, the logs or the feed said so. A wiring assertion is cheap; two
  // rounds of "it still shows two rows" were not.
  {
    const service = readFileSync(new URL('../lib/service.js', import.meta.url), 'utf8')
    const executor = readFileSync(new URL('../lib/executor.js', import.meta.url), 'utf8')

    check('service 把 onFeed 传给了执行器',
      /runExecutor\(\{[\s\S]{0,600}onFeed: entry => this\.feed\(/.test(service),
      'runExecutor 调用里没有 onFeed')
    check('执行器的 onFeed 是可选参数',
      /async function runStageExecutor\(\{[\s\S]{0,400}onFeed = null/.test(executor),
      'runStageExecutor 没有声明 onFeed')
    check('没有 onFeed 时执行器会告警而不是静默',
      executor.includes('run feed not wired') || executor.includes('onFeed missing'))
    check('助手流订阅挂在 agent 自己的上下文上',
      /subscribe\(agent\.ctx, 'agent\/assistant-stream'/.test(executor))
    check('订阅失败会写进流',
      executor.includes('无法订阅') || executor.includes('订阅'))
  }

  // --- 7. the Client actually uses them -------------------------------
  {
    const text = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    check('界面有实时流组件', text.includes('function RunFeed('))
    check('运行中用流替换校验栏', /runStarted === true && showChecklist !== true[\s\S]{0,700}h\(RunFeed/.test(text))
    check('判定依据是「运行已开始」而不是瞬时状态',
      text.includes('runStarted') && text.includes("detail.run?.startedAt"))
    check('运行期间会轮询任务详情', /if \(runLive !== true\) return undefined[\s\S]{0,120}setInterval/.test(text))
    check('校验清单仍可回看', text.includes('feed.showChecklist') && text.includes('feed.backToRun'))
    // Layout: the live run belongs to the RIGHT column, directly above the structure
    // template, while the pre-flight checklist stays under the stage card on the left.
    // It used to share one card with the checklist, which put the feed in the left column
    // below the stage — not where a reader looks for "what is happening now".
    const stageAt = text.indexOf("T('taskDetail.auditTitle')")
    const preflightAt = text.indexOf("T('preflight.title')")
    const feedAt = text.indexOf('h(RunFeed, {')
    const templateAt = text.indexOf("T('taskDetail.templateTitle')")
    check('布局顺序：环节 → 校验清单 → 执行实况 → 结构模板',
      stageAt > 0 && stageAt < preflightAt && preflightAt < feedAt && feedAt < templateAt,
      JSON.stringify({ stageAt, preflightAt, feedAt, templateAt }))
    check('右栏是一个 rw-col：执行实况与结构模板同栏（左栏一个）',
      (text.match(/h\('div', \{ className: 'rw-col', style: \{ gap: 12, minWidth: 0 \} \}/g) ?? []).length === 2)
    check('流用游标增量拉取', text.includes("apiPost('task.feed'"))
    check('轮询期间不阻塞运行（定时器而非 await 循环）', /setInterval\(poll, \d+\)/.test(text))
    check('自动跳转用的是同一个规则函数',
      text.includes('function pickRunStage(') && text.includes('pickRunStage(detail.stages)'))
    check('自动跳转只在有目标时生效', /if \(autoStageIndex === null\) return/.test(text))
    // The feed folds by unit, not by row: reasoning and tools alternate in a real stream,
    // so per-kind rows still left thousands of lines. One activity strip per gap between
    // narration/decision lines is what makes the column readable.
    check('按单元折叠：思考与工具合成活动条',
      text.includes('function groupFeed(') && text.includes("? 'activity'") && text.includes('feed.thoughtCount'))
    check('活动条默认折叠，点开才拉详情',
      text.includes("'data-open': open ? '1' : '0'") && text.includes('onClick: () => onToggle(unit.key)'))
    check('折叠态有视觉区分', text.includes('.rw-feed-row[data-open="1"]'))
    check('叙述行始终原样显示（当正文读，不当日志行）',
      text.includes("className: 'rw-feed-prose'") && text.includes("'data-kind': 'analysis'"))
    check('协议事件默认隐藏，并说明隐藏了多少',
      text.includes('FEED_NOISE_KINDS') && text.includes('feed.noiseHidden')
      && text.includes("T('feed.showDiagnostics')"))
    check('行内直接显示内容，不再折叠',
      text.includes("className: 'rw-feed-detail'") && text.includes('setExpanded') === false)
    check('时间按本地时区渲染，不切 ISO 字符串',
      text.includes('function formatFeedTime(') && text.includes('.slice(11, 23)') === false,
      text.includes('.slice(11, 23)') ? '仍在切 ISO 字符串' : '缺少 formatFeedTime')
    check('时间用 Date 换算成本地时钟',
      /formatFeedTime\(at\)[\s\S]{0,400}getHours\(\)/.test(text))
    check('毫秒也显示，便于区分同一秒的突发行',
      text.includes('getMilliseconds()'))
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
console.log(failures === 0 ? '\nRUN FEED OK' : `\nRUN FEED FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
