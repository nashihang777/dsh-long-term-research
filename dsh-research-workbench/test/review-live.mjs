/** Live check: one real single-channel review against the running plugin. */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'

const API = 'http://127.0.0.1:2468/dsh-research-workbench/api'
const folder = 'F:\\trae_solo_data\\dsh-long-term-research\\rw-review2'
mkdirSync(folder, { recursive: true })

async function post(type, payload) {
  const r = await fetch(`${API}/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type, payload }),
  })
  return { status: r.status, ...(await r.json().catch(() => ({}))) }
}

try {
  const state = await (await fetch(`${API}/state`)).json()
  const wf = state.workflows.find(w => w.key === 'wm')
  const task = await post('task.create', { name: 'review live', folder, workflowId: wf.id })
  const v = await post('task.validate', { taskId: task.taskId })
  if (v.report.ok !== true) await post('task.acknowledge', { taskId: task.taskId })
  await post('task.start', { taskId: task.taskId })
  writeFileSync(`${folder}/r.md`, '# report\n\n42 records, accuracy 0.87, 3 datasets\n', 'utf8')
  await post('task.stage.complete', {
    taskId: task.taskId,
    index: 1,
    summary: '产出报告，42 条记录，准确率 0.87，覆盖 3 个数据集',
    artifacts: [{ path: `${folder}/r.md` }],
  })

  const review = await post('task.stage.review', { taskId: task.taskId, index: 1 })
  if (review.ok === true) {
    console.log('review ok:', review.review.score, review.review.verdict, review.review.reviewerFamily,
      'independent=' + review.review.independent, 'trace=' + (review.tracePath ? 'written' : 'none'))
    for (const w of review.review.weaknesses.slice(0, 4)) console.log('  [' + w.severity + '] ' + w.title)
    const accept = await post('task.stage.accept', {
      taskId: task.taskId,
      index: 1,
      reviewer: 'live-check',
      verdictId: 'review-live-01',
    })
    console.log('accept with review- id:', accept.ok === true ? 'accepted' : accept.error)
  } else {
    console.log('review failed:', review.status, review.error)
  }
  await post('task.delete', { taskIds: [task.taskId], force: true })
} finally {
  rmSync(folder, { recursive: true, force: true })
}
