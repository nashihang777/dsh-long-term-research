/**
 * Render smoke test for the Client half.
 *
 * The Client module normally runs in the browser with the host's React. This
 * harness supplies a tiny React stand-in good enough to call every view once and
 * walk the produced element tree, which catches the two failure modes a syntax
 * check cannot see: a component that throws while reading props, and a table row
 * whose cell count does not match its header.
 */
import { readFileSync } from 'node:fs'

// The DSH Web port changes between installations; override with RW_API.
const API_BASE = process.env.RW_API ?? 'http://127.0.0.1:5412/dsh-research-workbench/api'
import { dirname, join } from 'node:path'

import { fileURLToPath } from 'node:url'


const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'client.js'), 'utf8')

let registered = null
const store = new Map()
let hookIndex = 0
let currentHooks = []

const React = {
  createElement(type, props, ...children) {
    const flat = children.flat(16).filter(child => child !== null && child !== undefined && child !== false && child !== true)
    // Real React exposes children on props as well; class components read it
    // there, so the stand-in has to provide both shapes.
    return {
      type,
      props: { ...(props ?? {}), children: flat },
      children: flat,
    }
  },
  Fragment: 'Fragment',
  // A minimal class base: enough for an error boundary that never has to catch
  // anything in this harness, and for React to accept the class as a component.
  Component: class Component {
    constructor(props) { this.props = props ?? {}; this.state = {} }
    setState(patch) { this.state = { ...this.state, ...(typeof patch === 'function' ? patch(this.state) : patch) } }
  },
  useState(initial) {
    const index = hookIndex
    hookIndex += 1
    if (currentHooks[index] === undefined) currentHooks[index] = typeof initial === 'function' ? initial() : initial
    if (process.env.RW_DEBUG === '1') console.log('   hook', index, '=', typeof currentHooks[index])
    return [currentHooks[index], value => { currentHooks[index] = typeof value === 'function' ? value(currentHooks[index]) : value }]
  },
  useEffect() {},
  useMemo(fn) { return fn() },
  useCallback(fn) { return fn },
  useRef(value) { return { current: value } },
}

const sandboxWindow = {
  __ModuleLoader__: {
    load(entry) { registered = entry },
  },
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() {},
  confirm: () => false,
  location: { hash: '' },
}
const globalWindow = globalThis.window
globalThis.window = sandboxWindow
globalThis.document = { addEventListener() {}, removeEventListener() {} }

new Function('window', 'require', 'fetch', source)(sandboxWindow, name => {
  if (name === 'react') return React
  throw new Error(`unexpected require: ${name}`)
}, globalThis.fetch)

if (registered === null) throw new Error('client.js did not register a module')

const moduleApi = registered.factory(name => {
  if (name === 'react') return React
  throw new Error(`unexpected require: ${name}`)
})

// The module exposes a small test seam for dialogs, whose state the harness
// cannot advance by clicking.
const seams = moduleApi.__test ?? {}

// Grab the internal components by re-entering the factory with a probe: the
// module object only exposes apply(), so drive it through the slots registry.
const registeredComponents = new Map()
const fakeCtx = {
  effect(fn) { const result = fn(); return () => { if (typeof result === 'function') result() } },
  locale: {
    register() {},
    bind() { return key => key },
  },
  slots: {
    inject(owner, factory) {
      const entry = factory()
      // A slot registration returns { key, component }: remember the component,
      // because this harness renders it directly instead of through the shell.
      registeredComponents.set(entry.key ?? entry.id, entry.component)
      return () => {}
    },
    register(definition, component) {
      return { name: definition.name, key: definition.key, id: definition.id, component }
    },
  },
}
moduleApi.apply(fakeCtx)

const App = registeredComponents.get('research')
// (seams already declared above from the module test hook)
if (typeof App !== 'function') throw new Error('main panel was not registered')

function render(component, props) {
  currentHooks = []
  hookIndex = 0
  return component(props)
}

/**
 * Walk the tree the way React would: an element whose type is a function is a
 * component, so call it (with its own hook scope) and walk what it returns.
 */
function walk(node, visit) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) { for (const child of node) walk(child, visit); return }
  if (typeof node === 'string' || typeof node === 'number') return
  if (typeof node.type === 'function') {
    const outer = currentHooks
    const outerIndex = hookIndex
    currentHooks = []
    hookIndex = 0
    let produced
    try {
      // Class components (the error boundary) must be constructed, not called.
      const isClass = node.type.prototype !== undefined
        && typeof node.type.prototype.render === 'function'
      if (isClass) {
        const instance = new node.type(node.props)
        produced = instance.render()
        if (produced !== null && produced !== undefined && instance.state?.error !== null && instance.state?.error !== undefined) {
          // The boundary caught something; surface it as a normal element walk.
          produced = instance.render()
        }
      } else {
        produced = node.type(node.props)
      }
    } finally {
      currentHooks = outer
      hookIndex = outerIndex
    }
    walk(produced, visit)
    return
  }
  visit(node)
  for (const child of node.children ?? []) walk(child, visit)
}

function tableReport(tree, label) {
  const problems = []
  let tables = 0
  walk(tree, node => {
    if (node.type !== 'table') return
    tables += 1
    const rows = []
    walk(node, inner => {
      if (inner.type === 'tr') rows.push(inner)
    })
    if (rows.length === 0) { problems.push(`${label}: 表格没有行`); return }
    const counts = rows.map(row => {
      const cells = []
      walk(row, inner => { if (inner.type === 'th' || inner.type === 'td') cells.push(inner) })
      return cells.length
    })
    const expected = counts[0]
    counts.forEach((count, index) => {
      if (count !== expected) problems.push(`${label}: 第 ${index + 1} 行有 ${count} 个单元格，表头是 ${expected}`)
    })
  })
  return { problems, tables }
}

const stateResponse = await fetch(`${API_BASE}/state`)
const data = await stateResponse.json()

let failures = 0

/** Shared assertion helper for the newer sections. */
function expect(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

// 1. App while loading (data null) must not throw.
try {
  render(App, { t: key => key })
  console.log('app-loading: ok')
} catch (error) {
  failures += 1
  console.log('app-loading: THREW', error.message)
}

// 2. Every view with real data. App's children are produced after data loads,
//    so call the exported views through the same App with data already set.
const views = [
  ['tasks', data],
  ['skills', data],
  ['workflows', data],
  ['status', data],
  ['settings', data],
]

// Re-render App and let the state settle: initial state is set from `useState`
// defaults, so pass data by replacing the hook value the first time. Hook order:
// data, error, loading, section, taskId, toastState, mode, selected, lang.
for (const [name] of views) {
  try {
    currentHooks = [data, null, false, name, null, null, 'list', new Set(), 'zh']
    hookIndex = 0
    const tree = React.createElement('div', null, App({ t: key => key }))
    const report = tableReport(tree, name)
    const kinds = new Set()
    walk(tree, node => { if (typeof node.type === 'string') kinds.add(node.type) })
    if (report.problems.length > 0) {
      failures += 1
      console.log(`${name}: TABLE PROBLEMS`)
      for (const problem of report.problems) console.log('   ', problem)
    } else {
      const root = tree.children[0]
      const rootChildren = root?.children?.map(child => (typeof child.type === 'string' ? child.type : String(child.type?.name ?? child.type)))
      console.log(`${name}: ok (tables=${report.tables}, elements=${kinds.size}: ${[...kinds].slice(0, 14).join(',')}) root=${root?.props?.className} children=${JSON.stringify(rootChildren)}`)
    }
  } catch (error) {
    failures += 1
    console.log(`${name}: THREW`, error.message)
  }
}

// 2b. The workflow "view" dialog, which blanked the panel by reading `versions`
//     off a list row. Render it both ways: with only a list row (must not crash)
//     and with the real detail (must show the version history).
try {
  const row = data.workflows[0]
  const detailRes = await (await fetch(`${API_BASE}/workflow?id=${encodeURIComponent(row.id)}`)).json()
  const detail = detailRes.workflow

  const noop = () => {}
  const bothTrees = [
    ['list-row-only', seams.WorkflowDetailDialog({ workflow: row, detail: null, onCopy: noop, onEdit: noop, onClose: noop, onRefresh: noop, toast: noop })],
    ['with-detail', seams.WorkflowDetailDialog({ workflow: row, detail, onCopy: noop, onEdit: noop, onClose: noop, onRefresh: noop, toast: noop })],
  ]
  for (const [label, tree] of bothTrees) {
    const kinds = new Set()
    walk(tree, node => { if (typeof node.type === 'string') kinds.add(node.type) })
    const text = []
    walk(tree, node => { for (const child of node.children ?? []) if (typeof child === 'string') text.push(child) })
    const joined = text.join(' ')
    const hasVersions = joined.includes('workflows.versionHistory')
    console.log(`workflow-view-dialog/${label}: ok (elements=${kinds.size}, versions=${hasVersions})`)
    if (label === 'with-detail' && !hasVersions) {
      failures += 1
      console.log('workflow-view-dialog/with-detail: 版本历史区没有渲染出来')
    }
  }
} catch (error) {
  failures += 1
  console.log('workflow-view-dialog: THREW', error.message)
}

// 2c. The settings page must offer a save button for skill groups (separate from
//     languages) and a credential field for every capability that needs one.
try {
  const fakeRows = [
    { key: 'tex.compile', kind: 'probe', label: 'TeX', hint: 'h', state: 'ready', enabled: true, canEnable: true, capability: 'tex', probeDetail: null, credential: null, credentialRef: null, credentialReady: false, credentialInfo: null, affects: [], nextStep: '可以直接打开。' },
    { key: 'search.exa', kind: 'opt-in', label: 'Exa', hint: 'h', state: 'needs-credential', enabled: false, canEnable: false, capability: null, probeDetail: null, credential: 'exa', credentialRef: 'EXA_API_KEY', credentialReady: false, credentialInfo: { configured: false, masked: null, source: null, writable: true }, affects: [], nextStep: '下一步：在下面填入 EXA_API_KEY 并保存。' },
  ]
  const tree = seams.SettingsView({
    data,
    toast: () => {},
    onSaved: async () => true,
    dirtyRef: { current: false },
    initialToggleRows: fakeRows,
  })
  const text = []
  const inputs = []
  walk(tree, node => {
    for (const child of node.children ?? []) if (typeof child === 'string') text.push(child)
    if (node.type === 'input') inputs.push(node.props)
  })
  const joined = text.join(' ')
  const expect = (label, condition, detail) => {
    if (condition) console.log(`PASS  ${label}`)
    else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
  }
  expect('设置页有独立的「保存分组」按钮', joined.includes('settings.groupsSave'))
  expect('设置页有循环上限输入与 token 成倍消耗警告',
    joined.includes('settings.loopMaxRounds')
    && joined.includes('settings.loopMaxRoundsWarn')
    && joined.includes('settings.loopMaxRoundsSave'))
  expect('设置页有全文获取尝试次数上限输入（默认 10，可调）',
    joined.includes('settings.loopFullTextAttempts')
    && joined.includes('settings.loopFullTextAttemptsHint')
    && joined.includes('settings.loopFullTextAttemptsSave'))
  expect('设置页的语言保存按钮单独存在', joined.includes('settings.languageSave') || joined.includes('settings.saveAndSwitch'))
  expect('能力开关区说明了怎么改', joined.includes('settings.togglesHowTo'))
  expect('每行能力都显示下一步提示', joined.includes('可以直接打开。')
    && joined.includes('下一步：在下面填入 EXA_API_KEY 并保存。'))
  expect('凭据型能力带出要填的 ref 名', joined.includes('EXA_API_KEY'))
  expect('提示未配置状态', joined.includes('settings.credentialNone'))

  // The security card must state both cases a request can take, and must not claim the data
  // never leaves the machine — a model call is exactly that.
  expect('设置页用「数据安全」而不是「数据留在本机」',
    joined.includes('settings.privacyTitle')
    && joined.includes('settings.privacyCloudTitle')
    && joined.includes('settings.privacyLocalTitle'))
  expect('云端模型：说明走 DSH 架构、与 DSH 一致',
    joined.includes('settings.privacyCloudBody'))
  expect('私有/本地模型：说明更进一步',
    joined.includes('settings.privacyLocalBody'))
  expect('可选外发（能力开关）单独说明',
    joined.includes('settings.privacyOutboundTitle') && joined.includes('settings.privacyOutboundBody'))
  expect('语言作用域说明挪到了语言卡片',
    joined.includes('settings.localeScopeHint'))

  // A missing capability gets the install button; a present one must not, and a missing one
  // no agent can install (a DSH service such as llm) must not either.
  const withInstaller = {
    ...data,
    capabilities: {
      git: { ok: true, detail: 'git version 2.0' },
      lean: { ok: false, detail: 'spawnSync lean ENOENT' },
      llm: { ok: false, detail: 'llm service missing in this profile' },
    },
    capabilityInstall: {
      catalog: [{ key: 'lean', label: 'Lean', weight: 'heavy' }],
      states: {},
    },
  }
  const installTree = seams.SettingsView({
    data: withInstaller,
    toast: () => {},
    onSaved: async () => true,
    dirtyRef: { current: false },
    initialToggleRows: [],
  })
  const installText = []
  const installButtons = []
  walk(installTree, node => {
    for (const child of node.children ?? []) if (typeof child === 'string') installText.push(child)
    if (node.type === 'button') installButtons.push(node)
  })
  // A label may sit inside a <span> (that is how it keeps itself on one line), so collect a
  // button's whole text rather than only its direct string children.
  const installLabels = installButtons.map(button => {
    const parts = []
    walk(button, node => { for (const child of node.children ?? []) if (typeof child === 'string') parts.push(child) })
    return parts.join('')
  })
  const installJoined = installText.join(' ')
  const installCount = installLabels.filter(label => label === 'settings.installCapability').length
  expect('缺失能力后面有安装按钮', installCount === 1, JSON.stringify(installLabels))
  expect('可用的能力不显示安装按钮（git 已 ok）',
    installJoined.includes('git version 2.0') && installCount === 1)
  expect('服务型能力（llm 缺失）不显示安装按钮', installJoined.includes('llm service missing') && installCount === 1)
  expect('重体积能力提示了代价', installJoined.includes('settings.installHeavy'))
  expect('页面说明了安装由智能体执行', installJoined.includes('settings.installHint'))
  // Layout contract: the install controls must be nested inside the row's text column. As a
  // third flex child of `.rw-check` (a no-wrap row with a dot) they were squeezed into a
  // narrow strip and the long label wrapped onto several lines.
  const rows = []
  walk(installTree, node => { if (node.props?.className === 'rw-check') rows.push(node) })
  const contains = (node, needle) => {
    let found = false
    walk(node, inner => { for (const child of inner.children ?? []) if (child === needle) found = true })
    return found
  }
  const installRow = rows.find(node => contains(node, 'settings.installCapability')) ?? null
  expect('安装控件在能力行的文本列里，不是第三个 flex 子项',
    installRow !== null && (installRow.children ?? []).length === 2,
    JSON.stringify((installRow?.children ?? []).length))
  let nowrapLabel = false
  walk(installTree, node => {
    if (node.type === 'span' && node.props?.style?.whiteSpace === 'nowrap') nowrapLabel = true
  })
  expect('安装按钮的标签不换行', nowrapLabel)
} catch (error) {
  failures += 1
  console.log('settings-render: THREW', error.message)
}

// 2d. The entry questions must render on the step whose gate requires them.
//
// They used to live on step 3 while step 2 refused to advance until they were
// filled, so every workflow with a required input was stuck: the user could not
// reach the form and could not pass the gate. Render each step and look.
try {
  const w2 = data.workflows.find(workflow => workflow.key === 'w2')
  if (w2 === undefined) {
    failures += 1
    console.log('FAIL  wizard-entry: 找不到 w2')
  } else {
    const renderWizard = initial => {
      currentHooks = []
      hookIndex = 0
      return seams.CreateTaskWizard({
        data,
        onClose: () => {},
        onCreated: () => {},
        toast: () => {},
        initial,
      })
    }
    const textOf = tree => {
      const out = []
      walk(tree, node => { for (const child of node.children ?? []) if (typeof child === 'string') out.push(child) })
      return out.join(' ')
    }
    const buttonState = (tree, label) => {
      let found = null
      walk(tree, node => {
        if (node.type !== 'button' || found !== null) return
        if ((node.children ?? []).some(child => child === label)) found = node.props.disabled === true
      })
      return found
    }

    const requiredLabels = w2.entryInputs.filter(input => input.required === true).map(input => input.label)
    const empty = renderWizard({ step: 1, mode: 'builtin', workflowId: w2.id, name: 'x', folder: 'C:\\x' })
    const emptyText = textOf(empty)
    expect('wizard-entry: 第 2 步显示必填入口字段', requiredLabels.every(label => emptyText.includes(label)),
      requiredLabels.filter(label => !emptyText.includes(label)).join(','))
    expect('wizard-entry: 未填必填时「下一步」不可点', buttonState(empty, 'wizard.next') === true,
      String(buttonState(empty, 'wizard.next')))
    expect('wizard-entry: 第 2 步提示缺哪一项', emptyText.includes('wizard.entryMissing'))

    const filledEntry = {}
    for (const input of w2.entryInputs) if (input.required === true) filledEntry[input.key] = '填好的值'
    const filled = renderWizard({ step: 1, mode: 'builtin', workflowId: w2.id, name: 'x', folder: 'C:\\x', entry: filledEntry })
    expect('wizard-entry: 填了必填后「下一步」可点', buttonState(filled, 'wizard.next') === false,
      String(buttonState(filled, 'wizard.next')))
    expect('wizard-entry: 第 2 步不再提示缺项', !textOf(filled).includes('wizard.entryMissing'))

    const confirm = renderWizard({ step: 2, mode: 'builtin', workflowId: w2.id, name: 'x', folder: 'C:\\x', entry: filledEntry })
    expect('wizard-entry: 确认页回顾已填的值', textOf(confirm).includes('填好的值'))
    expect('wizard-entry: 确认页说明会写成 BRIEF.md', textOf(confirm).includes('wizard.entryWillWrite'))

    // A workflow with no required inputs must not be blocked either.
    const wm = data.workflows.find(workflow => workflow.key === 'wm')
    const wmTree = renderWizard({ step: 1, mode: 'builtin', workflowId: wm.id, name: 'x', folder: 'C:\\x' })
    expect('wizard-entry: 零必填的工作流不被拦', buttonState(wmTree, 'wizard.next') === false,
      String(buttonState(wmTree, 'wizard.next')))

    // Each question is asked exactly once. The structure template and the uploaded
    // file used to be rendered twice — once as a free-text entry question and again as
    // its own control below — so the upper copy looked editable but was ignored.
    const leavesOf = tree => {
      const out = []
      walk(tree, node => { for (const child of node.children ?? []) if (typeof child === 'string') out.push(child) })
      return out
    }
    const hasNode = (tree, predicate) => {
      let found = false
      walk(tree, node => { if (found !== true && predicate(node) === true) found = true })
      return found
    }
    const review = data.workflows.find(workflow => workflow.key === 'litreview')
      ?? data.workflows.find(workflow => (workflow.skillKeys ?? []).includes('rh-review-write'))
    if (review === undefined) {
      failures += 1
      console.log('FAIL  综述向导: 找不到综述工作流')
    } else {
      const reviewTree = renderWizard({
        step: 1,
        mode: 'builtin',
        workflowId: review.id,
        name: 'x',
        folder: 'C:\\x',
        entry: { topic: 't', purpose: 'p' },
      })
      const reviewLeaves = leavesOf(reviewTree)
      expect('综述向导: 结构模板只出现一次',
        reviewLeaves.filter(text => text === 'wizard.template').length === 1,
        String(reviewLeaves.filter(text => text === 'wizard.template').length))
      expect('综述向导: 上传模板只出现一次',
        reviewLeaves.filter(text => text === 'wizard.templateFile').length === 1,
        String(reviewLeaves.filter(text => text === 'wizard.templateFile').length))
      expect('综述向导: 上传是一个文件选择控件（不是输入框）',
        hasNode(reviewTree, node => node.type === 'input' && node.props !== undefined && node.props.type === 'file'))
      expect('综述向导: 入口列表里不再重复问答模板与上传',
        reviewLeaves.includes('结构模板') === false && reviewLeaves.includes('上传模板或范文') === false,
        reviewLeaves.filter(text => text === '结构模板' || text === '上传模板或范文').join(','))
      // patentScan is a decision, so it renders as a switch rather than a text box the
      // user would have to fill with one of two exact Chinese words.
      expect('综述向导: 是否检索专利渲染成开关',
        hasNode(reviewTree, node => node.type === 'button' && node.props !== undefined && node.props.role === 'switch'))

      // A paper or report pipeline cannot carry a review skeleton — the service refuses
      // one — so the picker is not offered there at all.
      const w1 = data.workflows.find(workflow => workflow.key === 'w1')
      const paperTree = renderWizard({ step: 1, mode: 'builtin', workflowId: w1.id, name: 'x', folder: 'C:\\x', entry: { topic: 't' } })
      expect('非综述工作流不显示结构模板与上传',
        leavesOf(paperTree).includes('wizard.template') === false
        && leavesOf(paperTree).includes('wizard.templateFile') === false)
    }
  }
} catch (error) {
  failures += 1
  console.log('wizard-entry: THREW', error.message)
}

// 2d-2. The run feed must read like a transcript, not a wire log.
//
// One real stage produced 19,167 rows: 16,417 reasoning, 1,856 tool/command/file rows,
// 259 narration rows and 589 protocol frames. Drawn one row each, that is a wall that
// hides the two things worth reading — what the agent says it is doing, and what the run
// decided. The fold must leave a handful of lines.
try {
  const { groupFeed, FeedUnits } = moduleApi.__test ?? {}
  if (typeof groupFeed !== 'function' || typeof FeedUnits !== 'function') {
    failures += 1
    console.log('FAIL  feed: groupFeed / FeedUnits 没有导出')
  } else {
    const entries = []
    let seq = 0
    const push = (kind, title, detail = '') => {
      seq += 1
      entries.push({ seq, at: '2026-12-15T00:00:00.000Z', kind, title, detail, level: 'info' })
    }
    push('stage', '第 4 环节开始')
    push('analysis', 'I will draft the review.')
    for (let index = 0; index < 500; index += 1) push('thought', '思考：先判断再引用。', '先判断再引用。')
    for (let index = 0; index < 40; index += 1) push(index % 4 === 0 ? 'read' : 'tool', `发起工具调用：read ${index}`, '{}')
    push('analysis', 'Now I will write the file.')
    for (let index = 0; index < 20; index += 1) push('other', '未识别的帧：stream-x')
    push('accept', '第 4 环节已验收')

    const units = groupFeed(entries)
    // Reasoning and tool rows alternate in a real stream, so the fold merges them into one
    // "activity" strip between two narration lines rather than per kind.
    const activities = units.filter(unit => unit.type === 'activity')
    expect('feed: 思考与工具合成活动条', activities.length === 2, String(activities.length))
    const firstActivity = activities[0] ?? { entries: [] }
    expect('feed: 活动条同时装了思考与工具',
      firstActivity.entries.filter(entry => entry.kind === 'thought').length === 500
      && firstActivity.entries.filter(entry => entry.kind === 'tool' || entry.kind === 'read').length === 40,
      JSON.stringify(firstActivity.entries.reduce((acc, entry) => ({ ...acc, [entry.kind]: (acc[entry.kind] ?? 0) + 1 }), {})))
    expect('feed: 叙述与决策各自保留',
      units.filter(unit => unit.type === 'text').length === 2
      && units.filter(unit => unit.type === 'event').length === 2,
      JSON.stringify({
        text: units.filter(unit => unit.type === 'text').length,
        event: units.filter(unit => unit.type === 'event').length,
      }))

    const strings = tree => {
      const out = []
      walk(tree, node => { for (const child of node.children ?? []) if (typeof child === 'string') out.push(child) })
      return out.join(' ')
    }
    const lines = tree => {
      const out = []
      walk(tree, node => {
        const className = node.props?.className
        if (className === 'rw-feed-row' || className === 'rw-feed-prose') out.push(node)
      })
      return out
    }

    const closed = FeedUnits({ units, openKeys: new Set(), onToggle: () => {}, diagnostics: false })
    const closedText = strings(closed)
    expect('feed: 562 条原始事件折后不超过 10 行', lines(closed).length <= 10, String(lines(closed).length))
    expect('feed: 叙述原文可见（不截断成关键词）',
      closedText.includes('I will draft the review.') && closedText.includes('Now I will write the file.'))
    expect('feed: 决策行始终可见', closedText.includes('第 4 环节已验收') && closedText.includes('第 4 环节开始'))
    expect('feed: 思考与工具折成带计数的行',
      closedText.includes('feed.thoughtCount') && closedText.includes('feed.toolsCount'),
      closedText.slice(0, 200))
    expect('feed: 协议事件默认不出现，只报被隐藏的条数',
      closedText.includes('未识别的帧') === false && closedText.includes('feed.noiseHidden'))

    const thoughtKey = activities[0]?.key
    const opened = FeedUnits({
      units,
      openKeys: new Set([thoughtKey]),
      onToggle: () => {},
      diagnostics: false,
    })
    expect('feed: 展开思考能看到原文', strings(opened).includes('先判断再引用。'))
    expect('feed: 展开后多出一条详情框',
      lines(opened).length > lines(closed).length
      || (() => {
        let found = false
        walk(opened, node => { if (node.props?.className === 'rw-feed-detail') found = true })
        return found
      })())

    const diagnosed = FeedUnits({ units, openKeys: new Set(), onToggle: () => {}, diagnostics: true })
    expect('feed: 打开诊断后协议事件可见',
      strings(diagnosed).includes('feed.noiseCount') && strings(diagnosed).includes('feed.noiseHidden') === false,
      strings(diagnosed).slice(0, 200))
  }
} catch (error) {
  failures += 1
  console.log('feed: THREW', error.message)
}

// 2d-3. Narration is model markdown and must read like it: headings, a real table (not a
//       line of pipes), lists, bold and inline code. Legacy stream rows lost the newline
//       at each split, so the join restores block breaks; newer rows carry them already.
try {
  const { groupFeed, FeedUnits, renderFeedMarkdown, feedText } = moduleApi.__test ?? {}
  if (typeof renderFeedMarkdown !== 'function' || typeof feedText !== 'function') {
    failures += 1
    console.log('FAIL  feed-md: renderFeedMarkdown / feedText 没有导出')
  } else {
    const markdown = [
      '## 做了什么',
      '**1. 论证量核算**',
      '从成文环节取 22 条结论，`ARGUMENT_MAP.json` 一致。',
      '| 图 | 位置 | 结论 | N |',
      '|---|---|---|---|',
      '| 图 1 | 2.1 | 刚度类 **99** 条 | 362 |',
      '| 合计 | — | 见上 | 362 |',
      '- 第一项：`evidenceIds` 非空',
      '- 第二项：[规范链接](https://example.org/a) 与 <https://example.org/b>',
    ]
    // Old rows: one piece per sentence/line, newline gone.
    const legacyUnit = {
      type: 'text',
      key: 'md-legacy',
      entries: markdown.map((title, index) => ({
        seq: index + 1,
        at: '2026-12-15T00:00:00.000Z',
        kind: 'analysis',
        title,
        detail: title,
        level: 'info',
      })),
    }
    const legacyText = feedText(legacyUnit)
    expect('feed-md: 旧记录按块边界补回换行',
      legacyText.includes('\n| 图 | 位置 | 结论 | N |\n') && legacyText.includes('\n- 第一项')
      && legacyText.startsWith('## 做了什么\n'),
      JSON.stringify(legacyText.slice(0, 120)))

    const tree = FeedUnits({ units: [legacyUnit], openKeys: new Set(), onToggle: () => {}, diagnostics: false })
    const types = []
    const texts = []
    const links = []
    const nodesByClass = new Map()
    walk(tree, node => {
      if (typeof node.type === 'string') types.push(node.type)
      if (node.type === 'a') links.push(node.props)
      for (const key of ['rw-md', 'rw-md-tablewrap', 'rw-md-list']) {
        if (node.props?.className === key) nodesByClass.set(key, node)
      }
      for (const child of node.children ?? []) if (typeof child === 'string') texts.push(child)
    })
    const joined = texts.join(' ')
    expect('feed-md: 管道表被渲染成真正的表格',
      nodesByClass.has('rw-md-tablewrap') && types.includes('table')
      && types.filter(type => type === 'th').length === 4
      && types.filter(type => type === 'td').length === 8,
      JSON.stringify(types.filter(type => ['table', 'th', 'td'].includes(type))))
    expect('feed-md: 标题、粗体、行内代码、列表都成了对应元素',
      types.includes('h2') && types.includes('strong') && types.includes('code')
      && types.includes('li') && nodesByClass.has('rw-md-list'),
      JSON.stringify([...new Set(types)]))
    expect('feed-md: 表格源码不再以纯文本出现',
      joined.includes('|---') === false && joined.includes('**1. 论证量核算**') === false
      && joined.includes('刚度类') && joined.includes('99') && joined.includes('条'),
      joined.slice(0, 160))
    expect('feed-md: 链接带安全属性，<url> 自动链接也可点',
      links.some(props => props.href === 'https://example.org/a' && props.target === '_blank' && /noopener/.test(String(props.rel)))
      && links.some(props => props.href === 'https://example.org/b'),
      JSON.stringify(links.map(props => props.href)))

    // New rows: the line break travels in the title, so the join is lossless.
    const raw = '## 标题\n正文第一段。\n\n第二段。\n'
    const modernUnit = { type: 'text', key: 'md-modern', entries: raw.match(/[^\n]*\n|[^\n]+$/g).map((title, index) => ({ seq: index + 1, title })) }
    expect('feed-md: 新记录原样还原换行与空行', feedText(modernUnit) === raw, JSON.stringify(feedText(modernUnit)))

    // A long narration stays a whole markdown document when collapsed; only its height is
    // clamped (the old code sliced the source, cutting tables and code fences in half).
    const longText = Array.from({ length: 80 }, (_, index) => `- 第 ${index + 1} 条：${'说明'.repeat(8)}`).join('\n')
    expect('feed-md: 长叙述超过折叠阈值', longText.length > 900, String(longText.length))
    const longUnit = { type: 'text', key: 'md-long', entries: [{ seq: 1, title: longText }] }
    const findClamped = result => {
      let found = null
      walk(result, node => {
        if (found === null && node.props?.className === 'rw-md') found = node
      })
      return found
    }
    const closedMd = findClamped(FeedUnits({ units: [longUnit], openKeys: new Set(), onToggle: () => {}, diagnostics: false }))
    const openMd = findClamped(FeedUnits({ units: [longUnit], openKeys: new Set(['md-long']), onToggle: () => {}, diagnostics: false }))
    expect('feed-md: 折叠态按高度收起而不是截断源码',
      closedMd?.props?.['data-clamped'] === '1' && openMd?.props?.['data-clamped'] === '0'
      && (closedMd.children?.length ?? 0) === (openMd.children?.length ?? 0),
      JSON.stringify({ closed: closedMd?.props?.['data-clamped'], open: openMd?.props?.['data-clamped'] }))
  }
} catch (error) {
  failures += 1
  console.log('feed-md: THREW', error.message)
}

// 2d-4. The template library renders its search/filter/paging surface and the nav places
//       it between the skill library and the workflow library (the source check for that
//       order lives in test/templates-library.mjs).
try {
  const { TemplatesView } = moduleApi.__test ?? {}
  if (typeof TemplatesView !== 'function') {
    failures += 1
    console.log('FAIL  templates-view: TemplatesView 没有导出')
  } else {
    const tree = render(TemplatesView, { data, toast: () => {}, onRefresh: () => {} })
    const text = []
    const placeholders = []
    walk(tree, node => {
      if (typeof node.props?.placeholder === 'string') placeholders.push(node.props.placeholder)
      for (const child of node.children ?? []) if (typeof child === 'string') text.push(child)
    })
    const joined = text.join(' ')
    expect('模板库视图: 有搜索与筛选控件',
      placeholders.includes('templates.searchPlaceholder')
      && joined.includes('templates.kind')
      && joined.includes('templates.genre')
      && joined.includes('templates.tag'))
    expect('模板库视图: 有分页控件与加载/空态',
      joined.includes('templates.prevPage') && joined.includes('templates.nextPage')
      && (joined.includes('templates.loading') || joined.includes('templates.empty')))
    const { TemplateLibraryRow } = moduleApi.__test ?? {}
    if (typeof TemplateLibraryRow !== 'function') {
      failures += 1
      console.log('FAIL  templates-row: TemplateLibraryRow 没有导出')
    } else {
      const row = render(TemplateLibraryRow, {
        template: {
          id: 'tpl_x', name: '示例模板', kind: 'survey', source: 'loop', sourceRound: 1,
          genres: ['行业研究'], topics: ['稀土'], tags: ['年度'], notes: '说明',
          sectionCount: 4, hasAnalysis: true, updatedAt: '2026-12-15T00:00:00.000Z',
        },
        onView: () => {},
        onRemove: () => {},
      })
      const rowTypes = []
      walk(row, node => { if (typeof node.type === 'string') rowTypes.push(node.type) })
      expect('模板库行: 是表格行（tr + 8 个单元格）',
        rowTypes.includes('tr') && rowTypes.filter(type => type === 'td').length === 8
        && rowTypes.includes('table') === false,
        JSON.stringify([...new Set(rowTypes)]))
    }
  }
} catch (error) {
  failures += 1
  console.log('templates-view: THREW', error.message)
}

// 2e. Clicking a toolbar primary button must actually change the view.
//
// "新建工作流" used to call setEditing(null), which is the same value that means
// "no editor open" — the click was a no-op and nothing appeared. The harness keeps
// the hook array between renders, so invoking the handler and re-rendering shows
// whether the click had any effect.
try {
  const renderView = (component, props) => {
    hookIndex = 0
    return component(props)
  }
  currentHooks = []
  const before = renderView(seams.WorkflowsView, { data, toast: () => {}, onRefresh: () => {} })
  let clicked = null
  walk(before, node => {
    if (clicked !== null || node.type !== 'button') return
    if ((node.children ?? []).some(child => child === 'workflows.new')) clicked = node.props.onClick
  })
  expect('workflows-new: 页面上有「新建工作流」按钮', clicked !== null)
  if (clicked !== null) {
    clicked()
    const after = renderView(seams.WorkflowsView, { data, toast: () => {}, onRefresh: () => {} })
    const text = []
    walk(after, node => { for (const child of node.children ?? []) if (typeof child === 'string') text.push(child) })
    const joined = text.join(' ')
    expect('workflows-new: 点击后打开新建编辑器', joined.includes('workflowEditor.newTitle'), joined.slice(0, 160))
    expect('workflows-new: 编辑器里出现名称、技能链与三段契约',
      joined.includes('workflowEditor.name')
      && joined.includes('chain.available')
      && joined.includes('workflowEditor.contractsTitle'))
  }
} catch (error) {
  failures += 1
  console.log('workflows-new: THREW', error.message)
}

// 2f. The guided tour. It is the first thing a new user opens, and its whole job is
// to point at real controls — so the assertions are about structure, not prose: the
// step list must be ordered, every step must have a title and a line, and a step that
// names a `data-tour` anchor must actually have that anchor in the DOM or fall back to
// an illustration rather than spotlighting nothing.
try {
  const steps = seams.tutorialSteps(key => {
    const dict = data.dictionary ?? {}
    return dict[key] ?? key
  })
  expect('tour: 至少 8 步（覆盖到建任务为止）', steps.length >= 8, String(steps.length))
  expect('tour: 第一步指向任务页签', steps[0]?.spot === 'tab-tasks', String(steps[0]?.spot))
  // Steps 3-9 must point at real wizard controls, not at diagrams: the user asked for
  // spotlight throughout, and a diagram cannot be trusted to match the real form.
  expect('tour: 第三到第九步都指向真实控件',
    steps.slice(2, 9).every(step => typeof step.spot === 'string' && step.spot.startsWith('wizard-')),
    steps.slice(2, 9).map(step => step.spot).join(','))
  expect('tour: 第三到第九步都落在向导里',
    steps.slice(2, 9).every(step => step.wizard !== undefined && step.wizard !== null))
  expect('tour: 向导步骤覆盖三个表单页',
    new Set(steps.slice(2, 9).map(step => step.wizard.step)).size === 3,
    steps.slice(2, 9).map(step => step.wizard.step).join(','))
  expect('tour: 第二步指向新建任务按钮', steps[1]?.spot === 'new-task', JSON.stringify(steps[1]?.spot))
  expect('tour: 最后一步在设置页', steps[steps.length - 1]?.tab === 'settings')
  expect('tour: 每一步都有标题与说明',
    steps.every(step => typeof step.title === 'string' && step.title !== ''
      && typeof step.line === 'string' && step.line !== ''))
  expect('tour: 每一步都有聚光锚点',
    steps.every(step => typeof step.spot === 'string' && step.spot !== ''),
    steps.filter(step => !step.spot).map(step => step.id).join(','))
  expect('tour: 锚点不重复', new Set(steps.map(step => step.spot).filter(Boolean)).size
    === steps.map(step => step.spot).filter(Boolean).length)

  // Every anchor a step names must exist in the client source, otherwise that step
  // would silently spotlight nothing and look broken.
  const clientSource = (await import('node:fs')).readFileSync(
    new URL('../client.js', import.meta.url), 'utf8')
  // Anchors are written either as `'data-tour': 'x'` or as `'data-tour': `tab-${key}``.
  const declared = new Set(
    [...clientSource.matchAll(/'data-tour':\s*[`'"]([a-zA-Z${}-]+)/g)].map(match => match[1]))
  // `tab-<key>` anchors are built from the nav list, so accept them by prefix.
  const missing = steps
    .map(step => step.spot)
    .filter(Boolean)
    .filter(spot => !declared.has(spot) && !/^tab-[a-z]+$/.test(spot))
  expect('tour: 所有锚点都在源码里声明过', missing.length === 0, missing.join(','))

  // Layout must never put the card off a short panel: that is what traps a user
  // mid-tour with no visible buttons.
  const snug = seams.tourLayout({ rect: { left: 10, top: 10, width: 80, height: 30 }, cardHeight: 340, panelWidth: 900, panelHeight: 700 })
  expect('tour: 有余量时浮在目标旁边', snug.mode === 'floating', snug.mode)
  const short = seams.tourLayout({ rect: { left: 10, top: 10, width: 80, height: 30 }, cardHeight: 340, panelWidth: 900, panelHeight: 330 })
  expect('tour: 上下都放不下时停靠到底部', short.mode === 'docked', short.mode)
  const tiny = seams.tourLayout({ rect: null, cardHeight: 340, panelWidth: 300, panelHeight: 280 })
  expect('tour: 面板过小时铺满', tiny.mode === 'sheet', tiny.mode)
  const centred = seams.tourLayout({ rect: null, cardHeight: 340, panelWidth: 900, panelHeight: 700 })
  expect('tour: 没有目标时居中', centred.mode === 'centred', centred.mode)

  // Render the first step and check the frame a user sees.
  hookIndex = 0
  currentHooks = []
  const tourRenderSteps = seams.tutorialSteps(key => key)
  const tour = seams.TutorialModal({
    steps: tourRenderSteps,
    index: 0,
    onIndex: () => {},
    activeTab: 'tasks',
    onGo: () => {},
    onClose: () => {},
  })
  const text = []
  walk(tour, node => { for (const child of node.children ?? []) if (typeof child === 'string') text.push(child) })
  const joined = text.join(' ')
  expect('tour: 渲染出步骤序号', /\b1\s*\/\s*\d+/.test(joined), joined.slice(0, 80))
  expect('tour: 渲染出第一步标题与说明',
    joined.includes(steps[0].title) && joined.includes(steps[0].line))
  expect('tour: 有上一步/下一步按钮', joined.includes('tour.prev') && joined.includes('tour.next'))
  // The art lives inside the callout, so walk the tree rather than only looking at
  // the top-level children.
  const artClasses = []
  walk(tour, node => {
    const cls = String(node.props?.className ?? '')
    if (cls.includes('rw-tour-art')) artClasses.push(cls)
  })
  // No diagrams at all now: every step is a spotlight, so an illustration would mean
  // the tour fell back to a picture of a form it should be pointing at.
  expect('tour: 不再有任何示意图容器', artClasses.length === 0, artClasses.join(','))
  expect('tour: 有遮罩层', tour.children?.some?.(child => String(child?.props?.className ?? '').includes('rw-tour-dim')) === true)
} catch (error) {
  failures += 1
  console.log('tour: THREW', error.message)
}

// 3. The task pages need a task. Create one through the real API, render the
//    list + detail with it, then remove it again so the database stays clean.
/** Required entry answers for a workflow, filled with placeholder values. */
function entryFor(workflow) {
  const entry = {}
  for (const input of workflow?.entryInputs ?? []) {
    if (input.required === true) entry[input.key] = `占位-${input.key}`
  }
  return entry
}
const API = API_BASE
const { mkdtempSync, rmSync } = await import('node:fs')
const { tmpdir } = await import('node:os')
const folder = mkdtempSync(join(tmpdir(), 'rw-smoke-'))
let createdId = null
try {
  const workflow = data.workflows.find(item => item.key === 'w1') ?? data.workflows[0]
  const created = await (await fetch(`${API}/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'task.create', payload: { name: '冒烟任务', folder, workflowId: workflow.id, entry: entryFor(workflow) } }),
  })).json()
  createdId = created.taskId
  const withTask = await (await fetch(`${API}/state`)).json()

  // --- the flow canvas must actually contain its cards --------------------
  //
  // This shipped broken once: the closing parenthesis of `<svg>` was missing, so
  // `nodes.map(...)` became the svg's third argument and every card was rendered
  // INSIDE the svg. A browser drops `<div>` inside `<svg>`, so the canvas showed an
  // empty dashed box and nothing else — and no test noticed, because the smoke test
  // only ever rendered the list view. Assert the cards exist AND that they are
  // siblings of the svg rather than its children.
  {
    const { TaskFlow } = moduleApi.__test ?? {}
    const tasksForFlow = withTask.tasks
    if (typeof TaskFlow !== 'function') {
      failures += 1
      console.log('flow: TaskFlow is not exported through __test')
    } else {
      currentHooks = []
      hookIndex = 0
      const noop = () => {}
      const flow = TaskFlow({
        tasks: tasksForFlow,
        activeId: null,
        onOpen: noop,
        selectable: true,
        selected: new Set(),
        onToggleSelect: noop,
      })
      const inner = flow.children?.[0]
      const kids = (inner?.children ?? []).flat(4)
      // lat only unwraps arrays, so nodes nested inside the <svg> need a real walk.
      const collect = (node, predicate, out = []) => {
        if (!node || typeof node !== 'object') return out
        if (Array.isArray(node)) { node.forEach(child => collect(child, predicate, out)); return out }
        if (predicate(node)) out.push(node)
        for (const child of node.children ?? []) collect(child, predicate, out)
        return out
      }
      const isConnector = node => node.type === 'path'
        && String(node.props?.className ?? '').includes('rw-flow-edge')
        && typeof node.props?.d === 'string'
      const isCard = node => node.props && String(node.props.className ?? '').includes('rw-flow-card')
      const cards = collect(inner, isCard)
      const svgNode = kids.find(child => child && child.type === 'svg')
      expect('flow: 每个任务都渲染出一张卡片', cards.length === tasksForFlow.length,
        `${cards.length} cards vs ${tasksForFlow.length} tasks`)

      // Walk the svg: an HTML card inside it would never be displayed.
      const insideSvg = []
      if (svgNode !== undefined) {
        const walkSvg = node => {
          if (!node || typeof node !== 'object') return
          if (Array.isArray(node)) { node.forEach(walkSvg); return }
          if (node.props && String(node.props.className ?? '').includes('rw-flow-card')) insideSvg.push(node)
          for (const child of node.children ?? []) walkSvg(child)
        }
        walkSvg(svgNode)
      }
      expect('flow: 卡片不在 <svg> 里面（否则浏览器不渲染）', insideSvg.length === 0, `${insideSvg.length} inside svg`)

      // The canvas needs a real size, or the cards sit in a zero-height box.
      const canvasHeight = Number(String(flow.props?.style?.minHeight ?? '').replace('px', ''))
      expect('flow: 画布有高度', Number.isFinite(canvasHeight) && canvasHeight > 80, String(canvasHeight))
      expect('flow: 卡片有定位', cards.every(card => card.props.style?.left !== undefined && card.props.style?.top !== undefined))
      expect('flow: 卡片自带尺寸（不依赖样式表）',
        cards.every(card => Number(card.props.style?.width) > 100 && Number(card.props.style?.height) > 40),
        JSON.stringify(cards.map(card => [card.props.style?.width, card.props.style?.height])))

      // No two cards may overlap: the layout used to assume a 232px card while the
      // stylesheet drew 248px, so neighbours touched and hid the connector.
      const boxes = cards.map(card => ({
        left: Number(card.props.style.left),
        top: Number(card.props.style.top),
        width: Number(card.props.style.width),
        height: Number(card.props.style.height),
        name: card.props.title?.split('\n')[0] ?? '',
      }))
      const overlaps = []
      for (let a = 0; a < boxes.length; a += 1) {
        for (let b = a + 1; b < boxes.length; b += 1) {
          const A = boxes[a]
          const B = boxes[b]
          if (A.left < B.left + B.width && B.left < A.left + A.width
            && A.top < B.top + B.height && B.top < A.top + A.height) {
            overlaps.push(`${A.name} × ${B.name}`)
          }
        }
      }
      expect('flow: 卡片之间不重叠', overlaps.length === 0, overlaps.join(', '))

      // A connector must run in the gap between two cards, from one card's right edge
      // to the other's left edge. Its endpoints being inside a card is what made the
      // line invisible even after the cards appeared.
      const paths = collect(inner, isConnector)
      const connectorProblems = []
      for (const path of paths) {
        const numbers = String(path.props.d).match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? []
        const [x1, y1] = [numbers[0], numbers[1]]
        const x2 = numbers[numbers.length - 2]
        const y2 = numbers[numbers.length - 1]
        const startCard = boxes.find(box => x1 > box.left && x1 < box.left + box.width && y1 > box.top && y1 < box.top + box.height)
        const endCard = boxes.find(box => x2 > box.left && x2 < box.left + box.width && y2 > box.top && y2 < box.top + box.height)
        if (startCard !== undefined) connectorProblems.push(`start inside ${startCard.name}`)
        if (endCard !== undefined) connectorProblems.push(`end inside ${endCard.name}`)
        if (!(x2 - x1 >= 40)) connectorProblems.push(`run too short: ${(x2 - x1).toFixed(1)}px`)
      }
      expect('flow: 没有连线时跳过几何断言（全是根节点）', paths.length === 0 || connectorProblems.length === 0,
        connectorProblems.join('; '))
      expect('flow: 连线长度足够看清（≥40px）',
        paths.every(path => {
          const numbers = String(path.props.d).match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? []
          return (numbers[numbers.length - 2] - numbers[0]) >= 40
        }),
        `${paths.length} connector(s)`)

      // --- a fork is the only thing that draws a connector, and the live database
      // may have none, so the geometry is exercised with a synthetic parent + children.
      const forked = [
        { id: 'fp', name: '父任务', workflowName: 'W9', folder: 'F:/x', parentId: null, forkStage: null, status: 'completed', progress: { done: 9, total: 9 }, createdAt: '2026-12-08' },
        { id: 'fk1', name: '子一', workflowName: 'W9', folder: 'F:/x', parentId: 'fp', forkStage: 2, status: 'running', progress: { done: 3, total: 9 }, createdAt: '2026-12-08' },
        { id: 'fk2', name: '子二', workflowName: 'W9', folder: 'F:/x', parentId: 'fp', forkStage: 5, status: 'draft', progress: { done: 0, total: 9 }, createdAt: '2026-12-08' },
        { id: 'fg1', name: '孙', workflowName: 'W9', folder: 'F:/x', parentId: 'fk1', forkStage: 4, status: 'completed', progress: { done: 9, total: 9 }, createdAt: '2026-12-08' },
      ]
      currentHooks = []
      hookIndex = 0
      const forkFlow = TaskFlow({ tasks: forked, activeId: 'fk1', onOpen: noop, selectable: false, selected: new Set(), onToggleSelect: noop })
      const forkInner = forkFlow.children?.[0]
      const forkCards = collect(forkInner, isCard)
      const forkPaths = collect(forkInner, isConnector)
      expect('flow: 分叉后有连线', forkPaths.length === 3, `${forkPaths.length} connector(s) for 3 parent-child pairs`)
      expect('flow: 分叉的卡片数正确', forkCards.length === 4, String(forkCards.length))

      const forkBoxes = forkCards.map(card => ({
        left: Number(card.props.style.left),
        top: Number(card.props.style.top),
        width: Number(card.props.style.width),
        height: Number(card.props.style.height),
        name: card.props.title?.split('\n')[0] ?? '',
      }))
      const forkIssues = []
      for (const path of forkPaths) {
        const numbers = String(path.props.d).match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? []
        const x1 = numbers[0]
        const y1 = numbers[1]
        const x2 = numbers[numbers.length - 2]
        const y2 = numbers[numbers.length - 1]
        const startsIn = forkBoxes.find(box => x1 > box.left && x1 < box.left + box.width && y1 > box.top && y1 < box.top + box.height)
        const endsIn = forkBoxes.find(box => x2 > box.left && x2 < box.left + box.width && y2 > box.top && y2 < box.top + box.height)
        if (startsIn !== undefined) forkIssues.push(`起点落在卡片「${startsIn.name}」内部`)
        if (endsIn !== undefined) forkIssues.push(`终点落在卡片「${endsIn.name}」内部`)
        if (!(x2 - x1 >= 40)) forkIssues.push(`可见段只有 ${(x2 - x1).toFixed(1)}px`)
      }
      expect('flow: 连线两端都在卡片外，且可见段 ≥40px', forkIssues.length === 0, forkIssues.join('; '))

      // Cards in different columns must not touch, or the connector has nowhere to go.
      const touching = []
      for (let a = 0; a < forkBoxes.length; a += 1) {
        for (let b = 0; b < forkBoxes.length; b += 1) {
          if (a === b) continue
          const A = forkBoxes[a]
          const B = forkBoxes[b]
          if (A.left < B.left && A.left + A.width > B.left
            && A.top < B.top + B.height && B.top < A.top + A.height) {
            touching.push(`${A.name} 压住 ${B.name}`)
          }
        }
      }
      expect('flow: 同层卡片之间留有列间距', touching.length === 0, touching.join('; '))

      const forkCanvasHeight = Number(String(forkFlow.props?.style?.minHeight ?? '').replace('px', ''))
      const lowest = Math.max(...forkBoxes.map(box => box.top + box.height))
      expect('flow: 画布高度容得下最下方的卡片', forkCanvasHeight >= lowest, `${forkCanvasHeight} vs ${lowest}`)
    }
  }

  // --- the duplicate dialog renders and defaults to a NEW folder -----------
  //
  // Two tasks in one folder share one .research record and every save re-mirrors both,
  // so they would overwrite each other before either runs. The default must therefore
  // be a sibling folder, not the original's.
  {
    const { DuplicateDialog, suggestCopyFolder } = moduleApi.__test ?? {}
    if (typeof DuplicateDialog !== 'function') {
      failures += 1
      console.log('duplicate: DuplicateDialog is not exported through __test')
    } else {
      currentHooks = []
      hookIndex = 0
      const dialog = DuplicateDialog({
        task: {
          id: 'task_x',
          name: '原始任务',
          folder: 'F:\\proj\\alpha',
          workflowName: 'W9 自动调研',
          entry: { topic: 't', goals: 'g', vision: 'v', principles: 'p' },
        },
        onClose: () => {},
        onDone: () => {},
        toast: () => {},
      })
      expect('duplicate: 对话框渲染出标题', dialog !== null && dialog !== undefined)
      // `walk` only visits element objects, so collect the text nodes separately: the
      // entry-summary line is a bare string child.
      const texts = []
      const collectText = node => {
        if (typeof node === 'string') { texts.push(node); return }
        if (node === null || node === undefined || typeof node !== 'object') return
        if (Array.isArray(node)) { node.forEach(collectText); return }
        const value = node.props?.value
        if (typeof value === 'string') texts.push(value)
        for (const child of node.children ?? []) collectText(child)
      }
      collectText(dialog)
      // In this harness T() returns the key, so the assertions are about structure and
      // about the one value that is computed rather than translated: the folder.
      const inputs = []
      walk(dialog, node => { if (node.type === 'input') inputs.push(node.props?.value) })
      expect('duplicate: 有名称输入框', inputs.length >= 1, JSON.stringify(inputs))
      expect('duplicate: 默认目录是原目录的兄弟目录，不是原目录本身',
        inputs.some(value => String(value).includes('副本') && value !== 'F:\\proj\\alpha'),
        JSON.stringify(inputs))
      expect('duplicate: 渲染了「将复制几项入口信息」那一行',
        texts.includes('duplicate.entrySummary'), texts.filter(text => typeof text === 'string').slice(0, 10).join(' | '))
      expect('duplicate: 目录不同时不弹共用警告',
        texts.includes('duplicate.shareWarning') === false, 'shareWarning 出现了')
      expect('suggestCopyFolder 在原目录旁生成新目录',
        suggestCopyFolder('F:\\proj\\alpha') === 'F:\\proj\\alpha - 副本',
        suggestCopyFolder('F:\\proj\\alpha'))
    }
  }

  // --- the group switcher sits under the failed check ----------------------
  //
  // The user should not have to leave the task page, find Settings, switch a group
  // on and come back. The switches are the same switches; only the route changed.
  {
    const { GroupSwitcher, ReportView } = moduleApi.__test ?? {}
    if (typeof GroupSwitcher !== 'function' || typeof ReportView !== 'function') {
      failures += 1
      console.log('groups: GroupSwitcher / ReportView is not exported through __test')
    } else {
      const report = {
        ok: false,
        kind: 'workflow',
        hardFail: true,
        judgeFail: false,
        at: '2026-12-08T00:00:00Z',
        warnings: [],
        judge: { used: false, ok: true, risks: [], error: 'skip', model: null },
        contracts: { review: 'r', acceptance: 'a', exit: 'e' },
        checks: [
          {
            id: 'groups-enabled',
            label: '需要的分组已启用',
            status: 'fail',
            detail: '这些分组还没启用：写作与图, 检索与选题',
          },
          { id: 'skill-loop', label: '技能齐全', status: 'pass', detail: 'ok' },
        ],
        groupNeeds: [
          { key: 'writing', label: '写作与图', skillCount: 4, enabled: false, skills: ['方案', '成文', '修订', '对账'] },
          { key: 'search', label: '检索与选题', skillCount: 1, enabled: false, skills: ['材料采集'] },
          { key: 'core', label: '核心编排', skillCount: 3, enabled: true, skills: ['范围', '归纳', '成文'] },
        ],
      }
      const data = {
        groups: [
          { key: 'core', label: '核心编排', count: 13, enabled: true },
          { key: 'search', label: '检索与选题', count: 17, enabled: false },
          { key: 'writing', label: '写作与图', count: 23, enabled: false },
        ],
        settings: { enabledGroups: ['core'] },
      }

      currentHooks = []
      hookIndex = 0
      const switcher = GroupSwitcher({ report, data, busy: false, onSave: async () => {}, toast: () => {} })
      expect('groups: 渲染出分组开关', switcher !== null && switcher !== undefined)
      const boxes = []
      const labels = []
      const collectAll = node => {
        if (typeof node === 'string') { labels.push(node); return }
        if (node === null || node === undefined || typeof node !== 'object') return
        if (Array.isArray(node)) { node.forEach(collectAll); return }
        if (node.type === 'input' && node.props?.type === 'checkbox') boxes.push(node)
        for (const child of node.children ?? []) collectAll(child)
      }
      collectAll(switcher)
      expect('groups: 每个分组一个勾选框', boxes.length === data.groups.length, `${boxes.length} vs ${data.groups.length}`)
      expect('groups: 只有已启用的分组被勾上',
        boxes.filter(box => box.props.checked === true).length === 1,
        String(boxes.filter(box => box.props.checked === true).length))
      expect('groups: 标出了本工作流需要的分组',
        labels.includes('groups.neededBy') || labels.includes('groups.neededOff'),
        labels.slice(0, 12).join(' | '))
      expect('groups: 显示了缺几个',
        labels.includes('groups.missing'), labels.slice(0, 12).join(' | '))
      expect('groups: 有「启用缺少的」与「保存并重新校验」两个动作',
        labels.includes('groups.enableRequired') && labels.includes('groups.save'),
        labels.filter(text => text.startsWith('groups.')).join(' | '))

      // And it must be reachable: rendered by ReportView directly under that check.
      currentHooks = []
      hookIndex = 0
      const view = ReportView({
        report,
        busy: false,
        confirmed: false,
        acknowledged: false,
        groupSwitcher: 'SWITCHER_PLACEHOLDER',
        onConfirm: async () => {},
      })
      const seen = []
      const findMarker = node => {
        if (node === null || node === undefined) return
        if (node === 'SWITCHER_PLACEHOLDER') { seen.push(node); return }
        if (typeof node !== 'object') return
        if (Array.isArray(node)) { node.forEach(findMarker); return }
        for (const child of node.children ?? []) findMarker(child)
      }
      findMarker(view)
      expect('groups: 校验报告里嵌入了分组开关', seen.length === 1, String(seen.length))
    }
  }


  // --- the debugging panes -------------------------------------------------
  //
  // Two columns are replaced for the debug stage: the review list on the left and the
  // rendered document on the right. Neither had render coverage, and a pane that throws
  // would only show up as an empty column in the browser.
  {
    const { DebugDocPane, DebugReviewPane, renderMarkedText, MARK_KINDS } = moduleApi.__test ?? {}
    if (typeof DebugDocPane !== 'function' || typeof DebugReviewPane !== 'function') {
      failures += 1
      console.log('debug: the panes are not exported through __test')
    } else {
      // Marked text: the marked span must wrap exactly its quote and nothing else.
      // `renderMarkedText` now takes anchor views (one per place inside this block), so the
      // fixture names `markId` rather than a whole mark.
      const spans = renderMarkedText('覆盖 12 个社区，使用率 17.8%。', [
        { markId: 'm1', kind: 'info-error', quote: '17.8%', note: '缺口径' },
      ], 'm1', () => {})
      const flat = Array.isArray(spans) ? spans : [spans]
      const marked = flat.filter(item => item && item.props && String(item.props.className ?? '').includes('rw-mark'))
      expect('debug: 标记把引文包成可点的片段', marked.length === 1, String(marked.length))
      expect('debug: 标记带上类型与选中态',
        marked[0]?.props?.['data-kind'] === 'info-error' && marked[0]?.props?.['data-selected'] === '1',
        JSON.stringify(marked[0]?.props?.['data-kind']))
      const joined = flat.map(item => (typeof item === 'string' ? item : String(item?.children?.[0] ?? ''))).join('')
      expect('debug: 包上标记后文字不丢不重', joined === '覆盖 12 个社区，使用率 17.8%。', joined)
      expect('debug: 没有批注时原样返回',
        renderMarkedText('原文', [], null, () => {}) === '原文')

      // The document pane.
      currentHooks = []
      hookIndex = 0
      const state = {
        blocks: [
          { id: 'p0', type: 'heading', level: 1, text: '调研报告' },
          { id: 'p1', type: 'paragraph', text: '覆盖 12 个社区。' },
          { id: 't0', type: 'table', text: '', rows: [[{ id: 't0r0c0', text: '指标' }, { id: 't0r0c1', text: '数值' }]] },
          { id: 'p2', type: 'image', text: '图 1 分布' },
        ],
        marks: [{ id: 'm1', blockId: 'p1', kind: 'needs-work', quote: '12 个社区', note: '' }],
        files: [{ path: '/x.docx', name: 'x.docx', ext: 'docx', size: 1000 }],
        file: '/x.docx',
        warning: null,
        onPickFile: () => {},
      }
      const doc = DebugDocPane({ state, marks: state.marks, selectedMarkId: null, onSelectMark: () => {}, onAddMark: async () => true, busy: false, toast: () => {} })
      const classes = []
      const texts2 = []
      const walk2 = node => {
        if (typeof node === 'string') { texts2.push(node); return }
        if (node === null || node === undefined || typeof node !== 'object') return
        if (Array.isArray(node)) { node.forEach(walk2); return }
        const cls = String(node.props?.className ?? '')
        if (cls !== '') classes.push(cls)
        for (const child of node.children ?? []) walk2(child)
      }
      walk2(doc)
      expect('debug: 文档栏渲染出标题层级', classes.some(name => name.includes('rw-doc-h1')), classes.slice(0, 6).join(' '))
      expect('debug: 文档栏渲染出表格', classes.some(name => name.includes('rw-doc-table')))
      expect('debug: 图片块有占位', texts2.some(text => String(text).includes('[图片]')), texts2.slice(0, 8).join(' | '))
      expect('debug: 已有批注的块被标出',
        classes.some(name => name.includes('rw-mark')))

      // The review pane.
      currentHooks = []
      hookIndex = 0
      const review = DebugReviewPane({
        taskId: 'task_x',
        marks: [
          { id: 'm1', blockId: 'p1', kind: 'info-error', quote: '17.8%', note: '缺口径', status: 'open' },
          { id: 'm2', blockId: 'p2', kind: 'format', quote: '', note: '', status: 'resolved' },
        ],
        lessons: { lessons: [{ area: 'evidence', count: 1, rule: '核查环节放过了不成立的事实' }], improvement: null },
        selectedMarkId: 'm1',
        onSelectMark: () => {},
        onChange: async () => {},
        onLaunch: async () => true,
        busy: false,
        toast: () => {},
      })
      const reviewTexts = []
      const reviewClasses = []
      const walk3 = node => {
        if (typeof node === 'string') { reviewTexts.push(node); return }
        if (node === null || node === undefined || typeof node !== 'object') return
        if (Array.isArray(node)) { node.forEach(walk3); return }
        const cls = String(node.props?.className ?? '')
        if (cls !== '') reviewClasses.push(cls)
        for (const child of node.children ?? []) walk3(child)
      }
      walk3(review)
      expect('debug: 批改栏列出每条标记', reviewClasses.filter(name => name.includes('rw-mark-row')).length === 2,
        String(reviewClasses.filter(name => name.includes('rw-mark-row')).length))
      expect('debug: 批改栏显示标记类型标签', reviewTexts.includes('mark.infoError'), reviewTexts.slice(0, 10).join(' | '))
      expect('debug: 批改栏显示引文与建议',
        reviewTexts.some(text => String(text).includes('17.8%')) && reviewTexts.some(text => String(text).includes('缺口径')))
      expect('debug: 批改栏有「整理教训」按钮', reviewTexts.includes('debug.prepareImprove'), reviewTexts.filter(t => String(t).startsWith('debug.')).join(' | '))
      expect('debug: 已处理的标记单独标注', reviewTexts.includes('mark.resolved'))
      expect('debug: 列出了整理出的教训',
        reviewTexts.some(text => typeof text === 'string' && text.includes('evidence')),
        reviewTexts.slice(-6).join(' | '))
      expect('debug: 标记种类齐全', MARK_KINDS.length === 8, String(MARK_KINDS.length))
    }
  }


  // --- no dialog state may be set but never rendered -----------------------
  //
  // A `useState(null)` assigned by a button but never read is a button that does nothing:
  // the 调试 action shipped exactly like that, and no render assertion noticed, because
  // the component it should have shown was never reached. This scans the source instead.
  //
  // Comments are stripped first. Without that, a word in a comment ("the debugging pass")
  // counts as a read and the check passes on the very bug it is meant to catch.
  {
    const { readFileSync: readSource } = await import('node:fs')
    const raw = readSource(new URL('../client.js', import.meta.url), 'utf8')
    const text = raw
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map(line => line.replace(/\/\/.*$/, ''))
      .join('\n')
    const declarations = [...text.matchAll(/const \[(\w+), (set\w+)\] = useState\(/g)]
      .map(match => ({ name: match[1], setter: match[2] }))
    const unread = []
    for (const item of declarations) {
      const withoutDeclaration = text
        .split('\n')
        .filter(line => !line.includes('const [' + item.name + ', ' + item.setter + ']'))
        .join('\n')
      // The setter also contains the state name (capitalised), so blank it out first.
      const withoutSetter = withoutDeclaration.split(item.setter).join('setX')
      const hits = withoutSetter.match(new RegExp('(^|[^\\w$.])' + item.name + '(?![\\w$])', 'g'))
      const assigns = withoutDeclaration.includes(item.setter + '(')
        || new RegExp(item.setter + '\\s*\\(').test(withoutDeclaration)
        || new RegExp('on[A-Z]\\w*:\\s*' + item.setter).test(withoutDeclaration)
      if (assigns === true && (hits === null || hits.length === 0)) unread.push(item.name)
    }
    expect('没有「设了却从不读」的界面状态', unread.length === 0, unread.join(', '))
  }


  // --- the Client must not read payload fields the server never sends ------
  //
  // The debug layout looked dead because the Client asked for
  // `detail.workflowSnapshot.debugStage`, a field a task detail payload does not carry: the
  // lookup silently produced null and every stage kept the ordinary layout. The server test
  // now asserts the marker exists; this side asserts the Client reads the field that does.
  {
    const { readFileSync: readSource } = await import('node:fs')
    const text = readSource(new URL('../client.js', import.meta.url), 'utf8')
    expect('界面从 detail.debugStage 取调试环节',
      text.includes('detail?.debugStage?.index'),
      '找不到读取点')
    expect('界面不再从 workflowSnapshot 取调试环节',
      /detail\?\.workflowSnapshot\?\.debugStage/.test(text) === false,
      '仍在读不存在的字段')
    // The two panes have to be reachable from the branch, not merely defined.
    expect('调试环节的分支里挂了两栏',
      /debugIndex[\s\S]{0,4000}DebugReviewPane[\s\S]{0,4000}DebugDocPane/.test(text),
      '没找到左右两栏的挂载')
    expect('批改栏在左、文档栏在右',
      text.indexOf('DebugReviewPane') < text.indexOf('h(DebugDocPane, {'),
      '顺序不对')
  }


  // --- a mark spanning several blocks is one mark, not an error ------------
  //
  // The pane used to refuse a selection that crossed paragraphs, so the same mistake in five
  // paragraphs had to be marked five times — one lesson, five complaints. It now splits the
  // selection per block and keeps them as anchors of a single mark.
  {
    const { DebugReviewPane } = moduleApi.__test ?? {}
    if (typeof DebugReviewPane !== 'function') {
      failures += 1
      console.log('anchors: DebugReviewPane is not exported through __test')
    } else {
      currentHooks = []
      hookIndex = 0
      const marks = [
        { id: 'm1', kind: 'info-error', note: '数字没有出处', status: 'open', blockId: 'p1', quote: '120 亿元', anchorCount: 3, anchors: [{ blockId: 'p1', quote: '120 亿元' }, { blockId: 'p2', quote: '120 亿元' }, { blockId: 'p5', quote: '120 亿元' }] },
        { id: 'm2', kind: 'format', note: '', status: 'open', blockId: 'p3', quote: '标题', anchorCount: 1, anchors: [{ blockId: 'p3', quote: '标题' }] },
      ]
      const review = DebugReviewPane({
        taskId: 'task_x', marks,
        lessons: { lessons: [{ area: 'evidence', count: 3, markCount: 1, rule: '核查环节放过了不成立的事实' }], improvement: null },
        selectedMarkId: 'm1', onSelectMark: () => {}, onChange: async () => {}, onLaunch: async () => true, busy: false, toast: () => {},
      })
      const texts2 = []
      const walk4 = node => {
        if (typeof node === 'string') { texts2.push(node); return }
        if (node === null || node === undefined || typeof node !== 'object') return
        if (Array.isArray(node)) { node.forEach(walk4); return }
        for (const child of node.children ?? []) walk4(child)
      }
      walk4(review)
      expect('多锚点：列表里标出这条标记覆盖几处', texts2.includes('mark.positions'), texts2.slice(0, 12).join(' | '))
      expect('多锚点：一条标记只占一行标记', texts2.filter(text => text === 'mark.infoError').length === 1,
        String(texts2.filter(text => text === 'mark.infoError').length))

      // The launch button is named after the agent it starts.
      expect('按钮叫「工作流与工具自改进」', texts2.includes('debug.prepareImprove'),
        texts2.filter(text => String(text).startsWith('debug.')).join(' | '))
      expect('按钮旁说明了它启动哪个智能体', texts2.includes('debug.agentHint'))
    }

    // Source-level: the pane must split a selection instead of refusing it.
    const { readFileSync: readSource } = await import('node:fs')
    const text = readSource(new URL('../client.js', import.meta.url), 'utf8')
    expect('跨段选区不再被拒绝', /mark\.multiBlock/.test(text) === false, '仍在拒绝跨段选区')
    expect('选区按块拆成多个锚点', text.includes('collectAnchors'))
    expect('可以给已有标记追加位置', text.includes("debug.mark.extend"))
  }


  // --- marks are coloured highlights, painted the way the reference pane does it ------
  //
  // Two defects are locked down here. The first build used color-mix(in oklab, …), which does
  // not compute in this Chromium: the rule existed, the highlight painted nothing. The second
  // put the kind picker in a toolbar above the document; the reference puts it beside the
  // selection instead, so the user never looks away from the text.
  {
    const { readFileSync: readSource } = await import('node:fs')
    const text = readSource(new URL('../client.js', import.meta.url), 'utf8')

    const kinds = ['info-error', 'needs-work', 'delete', 'format', 'table', 'image', 'missing', 'other']
    const backgrounds = kinds.map(kind => {
      const rule = new RegExp('\\.rw-mark\\[data-kind="' + kind + '"\\] \\{([^}]*)\\}').exec(text)
      if (rule === null) return null
      const background = /background:\s*([^;]+);/.exec(rule[1])
      return background === null ? null : background[1].trim()
    })
    expect('每种标记都有自己的底色规则', backgrounds.every(item => item !== null),
      kinds.filter((kind, index) => backgrounds[index] === null).join(', '))
    expect('底色用 srgb 混色（oklab 在本 Chromium 不生效）',
      text.includes('color-mix(in srgb') && /color-mix\(in oklab/.test(text) === false,
      text.includes('in oklab') ? '仍在使用 oklab' : '缺少 srgb 混色')
    expect('底色不是 transparent', backgrounds.every(item => item !== null && item !== 'transparent'))
    expect('底色至少 5 种不同',
      new Set(backgrounds.filter(Boolean)).size >= 5,
      String(new Set(backgrounds.filter(Boolean)).size))
    expect('被选中的标记保留自己的颜色，只加描边',
      /\.rw-mark\[data-selected="1"\]\s*\{[^}]*outline:/.test(text)
      && /\.rw-mark\[data-selected="1"\]\s*\{[^}]*background:/.test(text) === false,
      '选中态覆盖了底色')

    // The picker lives at the selection, not in a bar above the page.
    expect('标记面板是浮动的', /\.rw-markbar\s*\{[^}]*position:\s*fixed/.test(text))
    expect('顶部标记条已移除', /\.rw-mark-toolbar\s*\{/.test(text) === false, '仍存在 .rw-mark-toolbar')
    expect('面板里有类型网格', /\.rw-markbar-cats\s*\{[^}]*grid/.test(text))
    expect('面板定位来自选区', text.includes('getBoundingClientRect') && text.includes('setPending({ anchors, at })'))
    expect('面板不会落到视口外', text.includes('window.innerWidth - half - 8'))

    // One colour table feeds both the highlight and the swatches.
    const legend = /const MARK_LEGEND_COLOR = \{([\s\S]*?)\n    \}/.exec(text)
    expect('配色表存在', legend !== null)
    if (legend !== null) {
      const entries = [...legend[1].matchAll(/'([a-z-]+)':\s*'([^']+)'/g)]
      expect('配色表覆盖全部 8 种标记', entries.length === 8, String(entries.length))
      expect('配色表里没有退化成单色',
        new Set(entries.map(entry => entry[2])).size >= 5,
        String(new Set(entries.map(entry => entry[2])).size))
    }
  }


  // --- a mark covering eight paragraphs must colour all eight --------------
  //
  // Selecting eight paragraphs produced ONE coloured paragraph: the pane looked a mark up by
  // `mark.blockId`, which is only its first anchor. The other seven blocks never found the
  // mark, so they painted nothing. A mark is now found through its anchors, per block.
  {
    const { readFileSync: readSource } = await import('node:fs')
    const text = readSource(new URL('../client.js', import.meta.url), 'utf8')
    expect('渲染按锚点查表，不再按 mark.blockId',
      text.includes('anchorsInBlock') && /String\(mark\.blockId\) === String\(blockId\)/.test(text) === false,
      '仍在按第一个锚点查表')

    const { DebugDocPane } = moduleApi.__test ?? {}
    if (typeof DebugDocPane !== 'function') {
      failures += 1
      console.log('anchors: DebugDocPane is not exported through __test')
    } else {
      // Eight blocks, one mark anchored in every one of them, the same phrase each time.
      const blocks = Array.from({ length: 8 }, (_, index) => ({
        id: `p${index}`,
        type: 'paragraph',
        text: `第 ${index + 1} 段：规模达到 120 亿元。`,
      }))
      const anchors = blocks.map(block => ({ blockId: block.id, quote: '120 亿元' }))
      const mark = {
        id: 'm1', kind: 'info-error', note: '没有出处', status: 'open',
        blockId: blocks[0].id, quote: '120 亿元', anchorCount: anchors.length, anchors,
      }
      currentHooks = []
      hookIndex = 0
      const pane = DebugDocPane({
        state: { blocks, marks: [mark], files: [], file: null, warning: null, onPickFile: () => {} },
        marks: [mark],
        selectedMarkId: 'm1',
        onSelectMark: () => {},
        onAddMark: async () => true,
        busy: false,
        toast: () => {},
      })

      const painted = []
      const markedBlocks = []
      const walkPainted = (node, blockId) => {
        if (node === null || node === undefined) return
        if (typeof node !== 'object') return
        if (Array.isArray(node)) { node.forEach(child => walkPainted(child, blockId)); return }
        const id = node.props?.['data-block-id']
        const current = typeof id === 'string' ? id : blockId
        const cls = String(node.props?.className ?? '')
        if (cls.includes('rw-mark')) painted.push({ blockId: current, kind: node.props?.['data-kind'] })
        if (cls.includes('rw-doc-block') && node.props?.['data-marked'] === '1') markedBlocks.push(current)
        for (const child of node.children ?? []) walkPainted(child, current)
      }
      walkPainted(pane, null)

      expect('八段全部着色', painted.length === 8, `${painted.length} coloured of 8`)
      expect('每一处都带着自己的块', new Set(painted.map(item => item.blockId)).size === 8,
        JSON.stringify([...new Set(painted.map(item => item.blockId))]))
      expect('着色用的是标记的类型', painted.every(item => item.kind === 'info-error'),
        JSON.stringify([...new Set(painted.map(item => item.kind))]))
      expect('八个块都被标为已标记', markedBlocks.length === 8, String(markedBlocks.length))

      // The same phrase twice inside one block must be painted twice.
      const twice = {
        id: 'm2', kind: 'needs-work', note: '', status: 'open',
        blockId: 'q0', quote: '重复', anchorCount: 1,
        anchors: [{ blockId: 'q0', quote: '重复' }],
      }
      currentHooks = []
      hookIndex = 0
      const pane2 = DebugDocPane({
        state: {
          blocks: [{ id: 'q0', type: 'paragraph', text: '重复的表述，还是重复。' }],
          marks: [twice], files: [], file: null, warning: null, onPickFile: () => {},
        },
        marks: [twice], selectedMarkId: null,
        onSelectMark: () => {}, onAddMark: async () => true, busy: false, toast: () => {},
      })
      const twicePainted = []
      const walkTwice = node => {
        if (node === null || node === undefined || typeof node !== 'object') return
        if (Array.isArray(node)) { node.forEach(walkTwice); return }
        if (String(node.props?.className ?? '').includes('rw-mark')) twicePainted.push(node)
        for (const child of node.children ?? []) walkTwice(child)
      }
      walkTwice(pane2)
      expect('同一段里重复出现的文字全部着色', twicePainted.length === 2, String(twicePainted.length))

      // Neither anchor of a two-place mark may be skipped when the phrase differs.
      const mixed = {
        id: 'm3', kind: 'format', note: '', status: 'open',
        blockId: 'r0', quote: '甲说法', anchorCount: 2,
        anchors: [{ blockId: 'r0', quote: '甲说法' }, { blockId: 'r1', quote: '乙说法' }],
      }
      currentHooks = []
      hookIndex = 0
      const pane3 = DebugDocPane({
        state: {
          blocks: [
            { id: 'r0', type: 'paragraph', text: '这里是甲说法。' },
            { id: 'r1', type: 'paragraph', text: '那里是乙说法。' },
          ],
          marks: [mixed], files: [], file: null, warning: null, onPickFile: () => {},
        },
        marks: [mixed], selectedMarkId: null,
        onSelectMark: () => {}, onAddMark: async () => true, busy: false, toast: () => {},
      })
      const mixedPainted = []
      const walkMixed = node => {
        if (node === null || node === undefined || typeof node !== 'object') return
        if (Array.isArray(node)) { node.forEach(walkMixed); return }
        if (String(node.props?.className ?? '').includes('rw-mark')) mixedPainted.push(String(node.children?.[0] ?? ''))
        for (const child of node.children ?? []) walkMixed(child)
      }
      walkMixed(pane3)
      expect('两处引文不同也能各自着色', mixedPainted.length === 2, JSON.stringify(mixedPainted))
      expect('各按其引文着色',
        mixedPainted.includes('甲说法') && mixedPainted.includes('乙说法'),
        JSON.stringify(mixedPainted))
    }
  }

  // --- nothing may say cross-block selection is refused (kept from before) ---
  {
    const { readFileSync: readSource } = await import('node:fs')
    const source = readSource(new URL('../client.js', import.meta.url), 'utf8')
    const zh = readSource(new URL('../lib/locale/ui.zh.json', import.meta.url), 'utf8')
    const en = readSource(new URL('../lib/locale/ui.en.json', import.meta.url), 'utf8')
    const forbidden = ['跨段', '一段一段', 'multiBlock', 'spanning paragraphs', 'one paragraph per mark']
    for (const [label, blob] of [['源码', source], ['中文文案', zh], ['英文文案', en]]) {
      const found = forbidden.filter(word => blob.includes(word))
      expect(label + '里没有「跨段不允许」之类的旧说法', found.length === 0, found.join(', '))
    }
    expect('提示文案说明了可以跨段', /跨多段|跨段选中|多次选中/.test(zh))
    expect('英文提示同样说明可以跨段', /span several paragraphs|may span/i.test(en))
    expect('选区收集不依赖 NodeFilter 全局', source.includes('typeof NodeFilter !==') || source.includes('collectTextNodes'))
  }

  for (const [label, hooks] of [


    ['tasks-with-row', [withTask, null, false, 'tasks', null, null]],
    ['task-detail', [withTask, null, false, 'tasks', createdId, null]],
    ['skills-with-custom', [withTask, null, false, 'skills', null, null]],
  ]) {
    currentHooks = hooks
    hookIndex = 0
    const tree = React.createElement('div', null, App({ t: key => key }))
    const report = tableReport(tree, label)
    const kinds = new Set()
    walk(tree, node => { if (typeof node.type === 'string') kinds.add(node.type) })
    if (report.problems.length > 0) {
      failures += 1
      console.log(`${label}: TABLE PROBLEMS`)
      for (const problem of report.problems) console.log('   ', problem)
    } else {
      console.log(`${label}: ok (tables=${report.tables}, elements=${kinds.size})`)
    }
  }
} catch (error) {
  failures += 1
  console.log('task pages: THREW', error.message)
} finally {
  if (createdId !== null) {
    await fetch(`${API}/action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'task.delete', payload: { taskIds: [createdId], force: true } }),
    })
  }
  rmSync(folder, { recursive: true, force: true })
}

globalThis.window = globalWindow
console.log(failures === 0 ? 'SMOKE OK' : `SMOKE FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
