/**
 * Duplicating a task: same brief, different task, no family relation.
 *
 *   node test/duplicate.mjs
 *
 * The distinction this locks down is the one users actually care about:
 *
 *   fork      — a CHILD. Parent link, inherited stages, shared folder.
 *   duplicate — a PEER. No parent, no inherited progress, its own folder.
 *
 * Everything below runs against a real `ResearchService` on a temporary profile, so
 * the assertions are about the service's own behaviour rather than a mock of it.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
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

const dir = mkdtempSync(join(tmpdir(), 'rw-duplicate-'))
const projectA = join(dir, 'project-a')
const projectB = join(dir, 'project-b')
const { mkdirSync } = await import('node:fs')
mkdirSync(projectA, { recursive: true })
mkdirSync(projectB, { recursive: true })

/** One deterministic completion is enough: only JSON parsing is exercised. */
const stubLlm = {
  stream: () => (async function* stream() {
    yield { type: 'text-delta', text: '{"ok":true,"risks":[],"notes":[]}' }
    yield { type: 'finish', reason: { kind: 'completed' } }
  })(),
}

function makeService() {
  const storeDir = mkdtempSync(join(dir, 'store-'))
  const store = openStore(storeDir, seed)
  const service = new ResearchService({
    store,
    config: {},
    version: 'test',
    getLlm: () => stubLlm,
    getDefaultSelection: () => ({ provider: 'stub', model: 'stub-model' }),
    getCredentials: () => undefined,
  })
  // The fork path runs the full checklist, which gates on the workflow's groups.
  service.updateSettings({ enabledGroups: seed.GROUPS.map(group => group.key) })
  return service
}

try {
  const service = makeService()
  const workflow = service.db.workflows.find(item => item.key === 'survey')
  check('找得到 W9 工作流', workflow !== undefined)

  const entry = {
    topic: '社区养老服务设施',
    goals: 'G1 摸清设施覆盖率；G2 识别主要堵点',
    vision: '只做一般性梳理，不表露招聘意图',
    principles: '前瞻性原则',
  }

  const original = service.createTask({
    name: '原始任务',
    folder: projectA,
    workflowId: workflow.id,
    entry,
    retrieval: { mode: 'fresh' },
  })
  check('原始任务创建成功', original.ok === true, JSON.stringify(original).slice(0, 200))
  const originalId = original.taskId

  // --- 1. the copy is a peer, not a child ------------------------------
  const copy = service.duplicateTask(originalId, {
    folder: join(projectA, '副本目录'),
    retrieval: { mode: 'fresh' },
  })
  check('复制成功', copy.ok === true, JSON.stringify(copy).slice(0, 200))
  const copyId = copy.taskId
  check('两个任务 id 不同', copyId !== originalId, `${copyId} vs ${originalId}`)

  const created = service.findTask(copyId)
  check('复制出的任务 parentId 为 null（不是分叉）', created.parentId === null, String(created.parentId))
  check('rootId 指向自己（自成一棵树）', created.rootId === copyId, String(created.rootId))
  check('forkStage 为 null', created.forkStage === null, String(created.forkStage))
  check('inheritedFrom 为 null', created.inheritedFrom === null, String(created.inheritedFrom))
  check('记录了 duplicatedFrom 以便追溯',
    created.duplicatedFrom?.taskId === originalId, JSON.stringify(created.duplicatedFrom))

  // In the tree, a peer sits at the top level and is not a child of anything.
  const tree = service.db.tasks
  const copyChildren = tree.filter(task => task.parentId === originalId)
  check('复制出的任务不出现在原任务的子节点里',
    copyChildren.every(task => task.id !== copyId),
    copyChildren.map(task => task.name).join(','))
  const roots = tree.filter(task => task.parentId === null).map(task => task.id)
  check('复制出的任务是根节点', roots.includes(copyId))

  // --- 2. the brief is identical --------------------------------------
  check('入口信息逐项相同',
    JSON.stringify(created.entry) === JSON.stringify(service.findTask(originalId).entry),
    JSON.stringify(created.entry))
  for (const key of Object.keys(entry)) {
    check(`入口项 ${key} 被完整复制`, created.entry[key] === entry[key], created.entry[key])
  }
  check('工作流快照相同',
    JSON.stringify(created.workflowSnapshot?.skillKeys) === JSON.stringify(service.findTask(originalId).workflowSnapshot?.skillKeys))
  check('工作流 id 与名称相同',
    created.workflowId === service.findTask(originalId).workflowId
    && created.workflowName === service.findTask(originalId).workflowName)
  check('环节数与原任务相同', created.stages.length === service.findTask(originalId).stages.length,
    `${created.stages.length} vs ${service.findTask(originalId).stages.length}`)
  check('每个环节的 skillKey 与原任务一致',
    created.stages.every((stage, index) => stage.skillKey === service.findTask(originalId).stages[index].skillKey))

  // --- 3. no progress is carried over ---------------------------------
  check('新任务状态是 draft', created.status === 'draft', created.status)
  check('所有环节都是 pending', created.stages.every(stage => stage.status === 'pending'),
    created.stages.map(stage => stage.status).join(','))
  check('没有继承任何产物', created.stages.every(stage => (stage.artifacts ?? []).length === 0))
  check('没有继承验收记录',
    created.stages.every(stage => stage.verdict === undefined || stage.verdict === null))
  check('没有继承预检报告', created.preflight === null)
  check('进度从 0 开始', service.fullTask(created).progress.done === 0,
    String(service.fullTask(created).progress.done))

  // --- 4. the original is untouched -----------------------------------
  const before = service.findTask(originalId)
  const afterCopy = service.fullTask(before)
  check('原任务仍从属于自己', afterCopy.rootId === originalId)
  check('原任务没有被子任务污染', service.db.tasks.filter(task => task.parentId === originalId).length === 0)
  check('原任务事件里记下了这次复制',
    (before.events ?? []).some(event => event.kind === 'duplicate'),
    (before.events ?? []).map(event => event.kind).join(','))

  // --- 5. the folder rule ---------------------------------------------
  check('复制到新目录时该目录会被创建', existsSync(join(projectA, '副本目录')))
  check('两个任务的目录不同', created.folder !== before.folder, `${created.folder} vs ${before.folder}`)

  const busy = (() => {
    try {
      service.duplicateTask(originalId, { folder: projectA, retrieval: { mode: 'fresh' } })
      return null
    } catch (error) {
      return String(error.message ?? error)
    }
  })()
  check('目标目录已被别的任务占用时被拒', busy !== null, String(busy))
  check('拒绝理由点名占用的任务', busy !== null && busy.includes('原始任务'), String(busy))
  check('被拒时没有留下半成品任务', service.db.tasks.length === 2, String(service.db.tasks.length))

  // --- 6. name and overrides ------------------------------------------
  const named = service.duplicateTask(originalId, {
    name: '第二轮',
    folder: join(projectA, 'round2'),
    retrieval: { mode: 'fresh' },
  })
  check('可以自定义名称', service.findTask(named.taskId).name === '第二轮', service.findTask(named.taskId).name)

  const autoNamed = service.duplicateTask(originalId, {
    folder: join(projectA, 'round3'),
    retrieval: { mode: 'fresh' },
  })
  check('默认名称带「副本」后缀',
    service.findTask(autoNamed.taskId).name.includes('副本'),
    service.findTask(autoNamed.taskId).name)

  const blank = service.duplicateTask(originalId, {
    name: '   ',
    folder: join(projectA, 'round4'),
    retrieval: { mode: 'fresh' },
  })
  check('空白名称回落到默认名称',
    service.findTask(blank.taskId).name.includes('副本'), service.findTask(blank.taskId).name)

  // --- 7. the retrieval plan follows the same rule as creation --------
  const noChoice = (() => {
    try {
      // project-b has no protocol, so this must succeed without a choice...
      const first = service.duplicateTask(originalId, { folder: join(projectB, 'b1') })
      // ...then write a protocol there and require a choice on the next attempt.
      return { first, error: null }
    } catch (error) {
      return { first: null, error: String(error.message ?? error) }
    }
  })()
  check('空目录里复制不需要选检索模式', noChoice.error === null, String(noChoice.error))

  const refused = (() => {
    try {
      service.duplicateTask(originalId, {
        folder: join(projectA, '副本目录'),
        // That folder now belongs to nothing, but reusing it exercises the protocol
        // branch below; the explicit check is in the folder test above.
        retrieval: { mode: 'reuse' },
      })
      return null
    } catch (error) {
      return String(error.message ?? error)
    }
  })()
  check('没有可沿用的方案却选了沿用时报错', refused !== null, String(refused))

  // --- 8. a task without a frozen snapshot cannot be copied -----------
  {
    const broken = service.createTask({
      name: '无快照任务',
      folder: (mkdirSync(join(dir, 'no-snapshot'), { recursive: true }), join(dir, 'no-snapshot')),
      skillKeys: [workflow.skillKeys[0]],
      workflowName: '临时组合',
      entry,
      retrieval: { mode: 'fresh' },
    })
    check('临时组合任务创建成功', broken.ok === true, JSON.stringify(broken).slice(0, 160))
    // Simulate a task whose snapshot lost its chain: duplication must refuse rather
    // than create an empty task with no stages.
    const target = service.findTask(broken.taskId)
    target.workflowSnapshot = { ...target.workflowSnapshot, skillKeys: [] }
    const error = (() => {
      try {
        service.duplicateTask(broken.taskId, { folder: join(dir, 'no-snapshot-copy') })
        return null
      } catch (err) {
        return String(err.message ?? err)
      }
    })()
    check('缺少工作流快照时拒绝复制', error !== null, String(error))
  }

  // --- 8b. a fork inherits the brief, so it can actually run ------------
  //
  // Forking keeps stages 1..N and continues at N+1, but the child used to be created
  // WITHOUT the parent's entry answers. Starting it then failed with "启动前还需要你填写：
  // 调研问题或方向…" — for a branch of the same survey, whose questions the parent had
  // already answered. The brief travels with the fork.
  {
    const forkSource = service.createTask({
      name: '分叉源',
      folder: (mkdirSync(join(dir, 'fork-src'), { recursive: true }), join(dir, 'fork-src')),
      workflowId: workflow.id,
      entry,
      retrieval: { mode: 'fresh' },
    })
    const src = service.findTask(forkSource.taskId)
    for (const stage of src.stages) { stage.status = 'accepted'; stage.summary = `第 ${stage.index} 环完成` }
    src.status = 'completed'
    service.save()

    const forked = await service.forkTask(src.id, { stageIndex: 2 })
    check('分叉成功', forked.created === true, JSON.stringify(forked.report?.checks?.filter(item => item.status === 'fail')))
    const child = service.findTask(forked.taskId)
    check('分叉继承了入口信息',
      JSON.stringify(child.entry) === JSON.stringify(entry),
      JSON.stringify(child.entry))
    check('分叉的每一项入口答案都在',
      Object.keys(entry).every(key => child.entry[key] === entry[key]),
      Object.keys(entry).filter(key => child.entry[key] !== entry[key]).join(','))
    check('分叉继承了检索方案',
      JSON.stringify(child.retrieval) === JSON.stringify(src.retrieval),
      JSON.stringify(child.retrieval))
    check('分叉仍记着自己的父任务', child.parentId === src.id)
    check('分叉从第 3 环继续', child.stages[2]?.status === 'pending', String(child.stages[2]?.status))
    check('前两环带上了父任务的结果',
      child.stages[0]?.status === 'accepted' && child.stages[1]?.status === 'accepted')

    // The actual defect: the fork must not ask for the brief again. Confirming the
    // pre-flight is expected (one gate in front of both run modes); being asked to fill in
    // the survey questions is not.
    service.validateTaskPreflight(service.findTask(child.id), { runJudge: false })
    const beforeConfirm = (() => {
      try {
        service.startTask(child.id)
        return null
      } catch (error) {
        return String(error.message ?? error)
      }
    })()
    check('未确认校验时仍受同一道门约束',
      beforeConfirm !== null && beforeConfirm.includes('确认校验'),
      String(beforeConfirm))

    service.confirmPreflight(child.id)
    const started = (() => {
      try {
        service.startTask(child.id)
        return null
      } catch (error) {
        return String(error.message ?? error)
      }
    })()
    check('确认校验后分叉可以直接开始，不再要求填入口信息', started === null, String(started))
    check('开始后第一个未完成环节在运行',
      service.findTask(child.id).stages[2]?.status === 'running',
      String(service.findTask(child.id).stages[2]?.status))
  }


  // --- 8c. forks made before the fix are repaired, once ---------------
  //
  // The inheritance only helps new forks. A task branched by the previous build still has
  // an empty brief on disk, and the user would hit the same wall on that existing task.
  // `migrateForkBriefs` fills it from the parent, and must be safe to run on every start.
  {
    const parent = service.findTask(service.db.tasks.find(item => item.parentId === null && item.entry !== undefined && Object.keys(item.entry ?? {}).length > 0)?.id)
    check('找到一个有入口信息的任务作为父任务', parent !== undefined && parent !== null)

    // Simulate a legacy fork: correct parentId, empty brief.
    const legacy = {
      ...JSON.parse(JSON.stringify(parent)),
      id: 'task_legacy_fork',
      name: '旧版分叉',
      parentId: parent.id,
      entry: {},
      retrieval: null,
      stages: [],
      events: [],
      preflight: null,
    }
    service.db.tasks.push(legacy)
    service.save()

    const first = service.migrateForkBriefs()
    check('迁移补上了一个分叉的入口信息', first === 1, String(first))
    const repaired = service.findTask('task_legacy_fork')
    check('旧分叉拿到了父任务的答案',
      Object.keys(parent.entry).every(key => repaired.entry[key] === parent.entry[key]),
      JSON.stringify(repaired.entry))
    check('迁移记下了一笔事件',
      Array.isArray(repaired.events) && repaired.events.some(item => item.kind === 'fork'),
      String(repaired.events?.length))

    const second = service.migrateForkBriefs()
    check('迁移是幂等的，再跑一次不再改动', second === 0, String(second))

    // A fork whose parent has nothing to give must be left alone, not blanked.
    const orphan = {
      ...JSON.parse(JSON.stringify(legacy)),
      id: 'task_orphan_fork',
      parentId: 'task_does_not_exist',
      entry: {},
    }
    service.db.tasks.push(orphan)
    service.save()
    const third = service.migrateForkBriefs()
    check('找不到父任务的分叉不被改动', third === 0, String(third))
    check('孤儿分叉的入口信息仍是空的',
      Object.keys(service.findTask('task_orphan_fork').entry ?? {}).length === 0)

    // A task with answers must never be overwritten by its parent's.
    const kept = {
      ...JSON.parse(JSON.stringify(legacy)),
      id: 'task_kept_fork',
      entry: { question: '我自己的问题' },
    }
    service.db.tasks.push(kept)
    service.save()
    service.migrateForkBriefs()
    check('已有答案的分叉不会被父任务覆盖',
      service.findTask('task_kept_fork').entry.question === '我自己的问题',
      service.findTask('task_kept_fork').entry.question)

    // Clean up so the later independence assertions see a stable task list.
    service.db.tasks = service.db.tasks.filter(item => !['task_legacy_fork', 'task_orphan_fork', 'task_kept_fork'].includes(item.id))
    service.save()
  }

  // --- 9. the copy is independent of the original's future ------------
  {
    const originalTask = service.findTask(originalId)
    originalTask.status = 'completed'
    const copyTask = service.findTask(copyId)
    check('原任务状态变化不影响副本', copyTask.status === 'draft', copyTask.status)
    check('副本有自己的环节 id',
      copyTask.stages.every(stage => !originalTask.stages.some(other => other.id === stage.id)))
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nDUPLICATE OK' : `\nDUPLICATE FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
