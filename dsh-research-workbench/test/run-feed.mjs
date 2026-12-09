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

  // --- 5. frames become folded entries ---------------------------------
  //
  // The first version of this file guessed that a frame's own `type` would be
  // 'text-delta'. It never is: DSH publishes `{ type: 'start'|'chunk'|'end', chunk }` and the
  // deltas live in `chunk.type`. So the feed showed the runner's bookkeeping and none of the
  // agent's work, while every assertion here passed — because the assertions used the same
  // wrong shape as the code. These use the real one.
  {
    const out = []
    const fold = createStreamFold({ onEntry: entry => out.push(entry) })
    fold.push({ type: 'start', attemptId: 'a:1', revision: 1, turn: 1, step: 1 })
    fold.push({ type: 'chunk', chunk: { type: 'reasoning-delta', text: '先核对台账口径' } })
    fold.push({ type: 'chunk', chunk: { type: 'text-delta', text: '我已读完材料，' } })
    fold.push({ type: 'chunk', chunk: { type: 'text-delta', text: '开始对账。' } })
    fold.push({ type: 'chunk', chunk: { type: 'tool-call-delta', argumentsDelta: '{"path"' } })
    fold.push({ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'completed' } } })
    fold.push({ type: 'end' })
    fold.flush()

    const analysis = out.filter(entry => entry.kind === 'analysis')
    check('真实帧里的文本增量被折叠成一条分析',
      analysis.length === 1 && analysis[0].detail === '我已读完材料，开始对账。',
      JSON.stringify(analysis.map(entry => entry.detail)))
    check('真实帧里的推理增量变成思考',
      out.some(entry => entry.kind === 'thought' && entry.detail.includes('台账')))
    check('模型开始与结束各有记录',
      out.filter(entry => entry.kind === 'other').length >= 2,
      String(out.filter(entry => entry.kind === 'other').length))
    check('工具调用的半截参数不单独出行',
      out.every(entry => !String(entry.detail ?? '').includes('{"path"')),
      '半截 JSON 被当成了一条')

    // Text buffered under the flush threshold must still arrive when the turn ends.
    const shortOut = []
    const shortFold = createStreamFold({ onEntry: entry => shortOut.push(entry) })
    shortFold.push({ type: 'chunk', chunk: { type: 'text-delta', text: '短' } })
    check('未达阈值的文本先不出行', shortOut.length === 0, String(shortOut.length))
    shortFold.flush()
    check('结束时会冲出缓冲', shortOut.length === 1 && shortOut[0].detail === '短')

    // Deltas delivered, then block-end: the paragraph must not appear twice.
    const twiceOut = []
    const twiceFold = createStreamFold({ onEntry: entry => twiceOut.push(entry) })
    twiceFold.push({ type: 'chunk', chunk: { type: 'text-delta', text: '甲乙' } })
    twiceFold.push({ type: 'chunk', chunk: { type: 'block-end', block: { type: 'text', text: '甲乙' } } })
    check('增量已发的文本不会因 block-end 再出现一次',
      twiceOut.filter(entry => entry.kind === 'analysis').length === 1,
      String(twiceOut.filter(entry => entry.kind === 'analysis').length))

    // No deltas, only the assembled block: it must still be shown.
    const blockOnly = []
    const blockFold = createStreamFold({ onEntry: entry => blockOnly.push(entry) })
    blockFold.push({ type: 'chunk', chunk: { type: 'block-end', block: { type: 'text', text: '只有终稿' } } })
    check('只有 block-end 时也要显示文本',
      blockOnly.length === 1 && blockOnly[0].detail === '只有终稿', JSON.stringify(blockOnly))

    // An unknown frame is recorded, never silently dropped.
    const unknownOut = []
    const unknownFold = createStreamFold({ onEntry: entry => unknownOut.push(entry) })
    unknownFold.push({ type: 'mystery', payload: 1 })
    check('未识别的帧被记为一条而不是丢弃',
      unknownOut.length === 1 && unknownOut[0].title.includes('未识别'),
      JSON.stringify(unknownOut.map(entry => entry.title)))
    check('空帧不抛错',
      createStreamFold({ onEntry: () => {} }).push(null) === undefined)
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
    check('执行器订阅了助手流', executor.includes("ctx.on('agent/assistant-stream'"))
    check('执行器订阅了工具结果', executor.includes("ctx.on('tools/result'"))
    check('执行器用折叠器而不是自己猜帧形状',
      executor.includes('createStreamFold') && executor.includes("entriesFromFrame") === false,
      '仍在用 entriesFromFrame 直接猜')
    check('工具行按 agent 过滤，不会记到别的任务上',
      /exec\.agent !== agent[\s\S]{0,80}return/.test(executor))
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

    // Exactly one heading may exist inside the card, and the run branch must not render it.
    // 只看分支本身：从判定行到 h(RunFeed) 的调用头部。
    const runBranch = text.slice(text.indexOf("runStarted === true && showChecklist !== true"), text.indexOf("runStarted === true && showChecklist !== true") + 700)
    check('运行栏由运行记录决定，且只渲染实时流', runBranch.includes('h(RunFeed'))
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

  // --- 7. the Client actually uses them -------------------------------
  {
    const text = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    check('界面有实时流组件', text.includes('function RunFeed('))
    check('运行中用流替换校验栏', /runStarted === true && showChecklist !== true[\s\S]{0,700}h\(RunFeed/.test(text))
    check('判定依据是「运行已开始」而不是瞬时状态',
      text.includes('runStarted') && text.includes("detail.run?.startedAt"))
    check('运行期间会轮询任务详情', /if \(runLive !== true\) return undefined[\s\S]{0,120}setInterval/.test(text))
    check('校验清单仍可回看', text.includes('feed.showChecklist') && text.includes('feed.backToRun'))
    check('流用游标增量拉取', text.includes("apiPost('task.feed'"))
    check('轮询期间不阻塞运行（定时器而非 await 循环）', /setInterval\(poll, \d+\)/.test(text))
    check('自动跳转用的是同一个规则函数',
      text.includes('function pickRunStage(') && text.includes('pickRunStage(detail.stages)'))
    check('自动跳转只在有目标时生效', /if \(autoStageIndex === null\) return/.test(text))
    check('折叠：详情默认收起（初始为空集合，按需展开）',
      text.includes('const [expanded, setExpanded] = useState(() => new Set())'))
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
console.log(failures === 0 ? '\nRUN FEED OK' : `\nRUN FEED FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)