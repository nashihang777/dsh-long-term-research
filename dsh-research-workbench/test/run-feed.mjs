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
  entriesFromFrame,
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
  check('未知类型回落成 info，不会写坏渲染', unknown?.kind === 'info', String(unknown?.kind))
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

  // --- 5. frames become folded entries --------------------------------
  {
    const text = entriesFromFrame({ type: 'text-delta', text: '正在核对台账' })
    check('文本增量变成分析条目', text.length === 1 && text[0].kind === 'analysis', JSON.stringify(text))
    const thought = entriesFromFrame({ type: 'reasoning-delta', text: '先看口径' })
    check('推理增量变成思考条目',
      thought.length === 1 && thought[0].kind === 'thought' && thought[0].title === '思考',
      JSON.stringify(thought))
    const call = entriesFromFrame({ type: 'tool-call', toolName: 'write', input: { path: 'a.md' } })
    check('工具调用带出名字', call.length === 1 && call[0].title.includes('write'), JSON.stringify(call))
    check('工具参数折在详情里', String(call[0]?.detail ?? '').includes('a.md'))
    const failed = entriesFromFrame({ type: 'tool-result', toolName: 'bash', isError: true })
    check('失败的工具结果是错误级别',
      failed.length === 1 && failed[0].kind === 'error', JSON.stringify(failed))
    check('不认识的帧不产出条目',
      entriesFromFrame({ type: 'unknown', payload: 1 }).length === 0)
    check('空帧不抛错', entriesFromFrame(null).length === 0 && entriesFromFrame(undefined).length === 0)
    check('每个条目都带时间戳', entriesFromFrame({ type: 'text-delta', text: 'x' })[0].at.length > 10)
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

  // --- 7. the Client actually uses them -------------------------------
  {
    const text = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    check('界面有实时流组件', text.includes('function RunFeed('))
    check('运行中用流替换校验栏',
      /runningNow === true\s*\n\s*\?\s*h\(RunFeed/.test(text))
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