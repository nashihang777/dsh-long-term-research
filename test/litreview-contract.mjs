/**
 * W10 (自动文献综述) contract consistency.
 *
 *   node test/litreview-contract.mjs
 *
 * A judge review of one real W10 task found five blocking contradictions in this workflow's
 * contracts. Each one is pinned here, because a contract that contradicts itself is worse
 * than a missing one: the runner and the reviewer can both be right while the task stalls.
 *
 *   1. exit condition defined completion two ways, and "accepted or skipped" would have let
 *      stage 6 (citation cross-check) and stage 10 (export) be skipped;
 *   2. review contract contradicted its own stage-7 criterion about blocking, misnumbered the
 *      stages, and described rounds as shared between 7 and 8;
 *   3. the citation verdict predated revision, so a revised manuscript shipped unchecked;
 *   4. stage-1 asserted "reproducible in the specified database" with no database specified,
 *      and stages 5/9 relied on human judgement and an undefined word list;
 *   5. references.bib and ARGUMENT_MAP.json were consumed downstream but produced by nobody.
 */
import { BUILTIN_SKILLS, BUILTIN_WORKFLOWS } from '../lib/seed/index.js'

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const wf = BUILTIN_WORKFLOWS.find(item => item.key === 'litreview')
if (wf === undefined) { console.log('FAIL  找不到 W10'); process.exit(1) }

const review = String(wf.contracts.review ?? '')
const exit = String(wf.contracts.exit ?? '')
const acceptance = String(wf.contracts.acceptance ?? '')
const skill = key => BUILTIN_SKILLS.find(item => item.key === key) ?? { content: '' }

// --- 1. completion has ONE definition, and skipping is constrained ----
// The canonical sentence must come first: another suite pins the wording against the real
// stage count, so the policy is stated after it rather than instead of it.
// The count is derived from the chain rather than written here: W10 gained stages after this
// suite was written, and a hardcoded "十个" turns an intentional extension into a red test.
const CN_NUMERALS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二']
const stageCount = (wf.skillKeys ?? []).length
const countWord = CN_NUMERALS[stageCount] ?? String(stageCount)
check('完成态只有一个定义（全部环节 accepted，且环数与链一致）',
  exit.startsWith(`${countWord}个环节全部 accepted 才结束`) && exit.includes('完成态只有这一个定义'),
  `want "${countWord}个环节", got "${exit.slice(0, 40)}"`)
check('skip 由机器可判的策略约束，不靠文档约定',
  exit.includes('skipPolicy 为 escalates') && exit.includes('skip 动作会被插件直接拒绝'),
  'exit 仍靠 SKILL_LOG 之类的人工约定')
check('通用协议只在 counts 策略下才把 skipped 算完成',
  exit.includes('取 counts（默认）时 skipped 视同通过'),
  '通用协议仍无条件把 skipped 当完成')
check('第 6 环与第 10 环因策略而不可能被跳过',
  exit.includes('第 6 环') && exit.includes('第 10 环') && exit.includes('不可能被跳过'))

// --- 2. review rule: one statement, right numbers, per-stage rounds ---
check('评审用第 7 环、修订用第 8 环的编号',
  review.includes('第 7 环「批判评审」') && review.includes('第 8 环「修订与复评收敛」'),
  review.slice(0, 120))
check('不再出现把评审说成第 6 环的错编号',
  review.includes('第 6 环评审') === false)
check('第 7 环 accepted 不要求 blocking 闭环（与逐环节判据一致）',
  review.includes('不要求 blocking 闭环') && acceptance.includes('不要求 blocking 已闭环'),
  '两处说法不一致')
check('轮次按环节独立计数，不再共享',
  review.includes('reviewRounds') && review.includes('reviseRounds') && review.includes('不存在两环共享'),
  '轮次规则仍含糊')

// --- 3. the citation verdict must cover the final text ----------------
check('exit 要求修订后重跑双盲核对',
  exit.includes('第 8 环改稿后必须重跑第 6 环'),
  '缺少重跑要求')
check('存在 8→6 的回退边',
  wf.stagePolicy.backEdges.some(edge => edge.from === 8 && edge.to === 6),
  JSON.stringify(wf.stagePolicy.backEdges))
check('第 6 环裁决绑定 bib 与引文集合的哈希',
  acceptance.includes('CITATION_AUDIT.json') && acceptance.includes('sha256') && acceptance.includes('引用集合的最终状态'),
  '裁决仍未绑定到具体比特')
check('第 9 环不得改动引用，否则裁决失效',
  acceptance.includes('第 9 环只改表达、不许增删引用'))

// --- 4. machine-checkable assertions --------------------------------
check('第 1 环的数据库由入口或默认三通道确定',
  acceptance.includes('databases') && acceptance.includes('arXiv、OpenAlex、Semantic Scholar'),
  '「指定数据库」仍悬空')
check('入口确实有 databases 项',
  (wf.entryInputs ?? []).some(item => item.key === 'databases'))
check('第 1 环不依赖第 2 环的产物（无环）',
  acceptance.includes('第 1 环在第 2 环之前，不能依赖后者的产物'),
  '第 1 环仍在引用检索结果')
check('「尚无综述」这类断言被推迟到检索之后',
  acceptance.includes('「尚无综述」这类断言本环不许写'))
check('第 5 环去掉目视判断',
  acceptance.includes('无方框') === false && acceptance.includes('50% 缩放') === false,
  '仍有目视类断言')
check('第 5 环改为字体/字号/字数的确定性检查',
  acceptance.includes('fontTools') || acceptance.includes('缺字形'))
check('第 9 环给出固定词表',
  acceptance.includes('词表固定为：首先/其次') && acceptance.includes('词表固定为：首创/首次'),
  '词表未定义，计数不可复现')
check('第 9 环的输入不再引用不存在的数字对账环节',
  acceptance.includes('W10 没有独立的数字对账环节'))

// --- 5. every downstream artifact has a producer --------------------
check('第 2 环产出 references.bib',
  skill('rh-research-lit').content.includes('references.bib'),
  'bib 无人产出')
check('references.bib 的生成方式被写明',
  skill('rh-research-lit').content.includes('从 EVIDENCE.json 机械生成'))
check('第 3 环产出 ARGUMENT_MAP.json',
  skill('rh-review-synthesize').content.includes('ARGUMENT_MAP.json'),
  'ARGUMENT_MAP 无人产出')
check('第 5 环只读 ARGUMENT_MAP，不自己生成',
  acceptance.includes('第 3 环产出的 ARGUMENT_MAP.json') && acceptance.includes('本环只读'))

// --- the stage chain the numbers refer to is still the documented one ---
const keys = wf.skillKeys ?? []
check('环节链不少于十个环节（允许追加循环比对等环节）', keys.length >= 10, String(keys.length))
check('第 6 环是引文核对', keys[5] === 'rh-citation-crosscheck', String(keys[5]))
check('第 7 环是评审', keys[6] === 'rh-research-review', String(keys[6]))
check('第 8 环是修订', keys[7] === 'rh-doc-revise', String(keys[7]))
check('第 10 环是导出', keys[9] === 'rh-report-export', String(keys[9]))

console.log(failures === 0 ? '\nLITREVIEW CONTRACT OK' : `\nLITREVIEW CONTRACT FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
