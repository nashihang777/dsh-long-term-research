/** Live check: one real single-channel review, with backoff for provider TPM limits. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The DSH Web port changes between installations; override with RW_API.
const API = process.env.RW_API ?? 'http://127.0.0.1:5412/dsh-research-workbench/api'
const folder = join(mkdtempSync(join(tmpdir(), 'rw-review-live-')), 'proj')
const ATTEMPTS = 4
const WAIT_MS = 25_000

mkdirSync(folder, { recursive: true })

async function post(type, payload) {
  const r = await fetch(`${API}/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type, payload }),
  })
  return { status: r.status, ...(await r.json().catch(() => ({}))) }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

let taskId = null
try {
  const state = await (await fetch(`${API}/state`)).json()
  const wf = state.workflows.find(w => w.key === 'wm')
  const task = await post('task.create', { name: 'review live', folder, workflowId: wf.id })
  taskId = task.taskId
  const v = await post('task.validate', { taskId })
  if (v.report.ok !== true) await post('task.acknowledge', { taskId })
  await post('task.start', { taskId })
  writeFileSync(`${folder}/report.md`, [
    '# 技能自改进提案',
    '',
    '## 证据',
    '- telemetry 记录 rh-auto-review-loop 近 30 天失败 12 次，其中 9 次停在 score 5',
    '- 参数 maxTokens 被用户手动覆盖 7 次，全部改为 4000',
    '',
    '## 提案',
    '- 把 rh-auto-review-loop 的默认 maxTokens 从 2000 提到 4000',
    '- 在 B.5.1 停止评估前增加一次 score=5 的降级路径说明',
    '',
    '## 结论',
    '命中 12 次失败记录，覆盖 1 个技能与 2 个参数。',
  ].join('\n'), 'utf8')
  await post('task.stage.complete', {
    taskId,
    index: 1,
    summary: '读遥测后产出提案：命中 12 次失败记录，覆盖 1 个技能与 2 个参数',
    artifacts: [{ path: `${folder}/report.md` }],
  })

  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    const review = await post('task.stage.review', { taskId, index: 1 })
    if (review.ok === true) {
      console.log(`attempt ${attempt}: review ok`)
      console.log('  score      ', review.review.score)
      console.log('  verdict    ', review.review.verdict)
      console.log('  reviewer   ', review.review.reviewerModel, '/', review.review.reviewerFamily)
      console.log('  independent', review.review.independent)
      console.log('  channel    ', review.review.channel)
      console.log('  trace      ', review.tracePath ?? '(none)')
      for (const w of review.review.weaknesses.slice(0, 5)) {
        console.log(`  [${w.severity}] ${w.title}`)
      }
      const accept = await post('task.stage.accept', {
        taskId,
        index: 1,
        reviewer: 'live-check',
        verdictId: 'review-live-01',
      })
      console.log('  accept with review- id ->', accept.ok === true ? 'accepted' : accept.error)
      break
    }
    console.log(`attempt ${attempt}: ${review.error}`)
    if (attempt < ATTEMPTS) {
      console.log(`  waiting ${WAIT_MS / 1000}s before retry...`)
      await sleep(WAIT_MS)
    }
  }
} finally {
  if (taskId !== null) await post('task.delete', { taskIds: [taskId], force: true })
  rmSync(folder, { recursive: true, force: true })
}
