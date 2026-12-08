/**
 * 横切辅助技能：检索协议。
 *
 * W9 的「情况与材料采集」与 W10 的「多源文献检索」都要用它。单独成技能而不是在两处
 * 各写一遍，是因为它判的是「有没有跑够、有没有跑重」，这两件事在不同专业的调研里
 * 一个字都不该改。
 */
export const SKILLS = [
  {
    key: 'rh-search-protocol',
    name: '检索协议（多式检索 · 饱和 · 去重合并）',
    description: '动手检索之前先读这一条：它规定要跑哪几类检索式、怎么判饱和、怎么把同一事实的不同来源并成一条。W9 采集与 W10 文献检索都按它执行；只查一个已知网址时不要用。',
    whenToUse: '输入=调研问题或综述主题；触发=要用检索证明没漏信息；不触发=只取单个已知链接',
    category: 'search',
    requires: ['none'],
    // Published like the main ledger but outside the 92-skill count: it carries
    // cross-cutting retrieval rules, not research content.
    auxiliary: true,
    recommended: false,
    rLevel: 'R2',
    content: `## 为什么要有这一条
同一主题两次调研用不同检索式，两次的语料就不可比。读者看到两次结果不一样，没法判断是「世界变了」还是「这次没搜到」——而一份漏掉材料的调研没有价值。所以要三件事同时成立：

1. 检索式不是一条，是一组，覆盖文献的不同形状；
2. 停下来的理由不是「够了」，是「再搜也不出新的」；
3. 同一事实的不同来源要并成一条，不能因为它是预印本、正式版、专利、新闻稿就数四遍。

## 一、多式检索：七类策略，至少用四类

单一「主题词 AND 方法词」只能捞到一种写法。把下面这些叠起来才算覆盖：

| 策略 | 找的是别的策略找不到的什么 | 例子 |
|---|---|---|
| concept-intersection | 两条线直接交叉的核心文献 | 稀土 AND 机器学习 |
| synonym-expansion | 换个说法的同一件事（缩写、旧称、化学式、商品名） | NdFeB／钕铁硼／neodymium-iron-boron |
| enumeration | 逐项枚举才能穷尽的对象 | 逐个环节名、逐种材料、逐家机构 |
| citation-chaining | 从种子文献向前（谁引它）与向后（它引谁） | 以 3 篇关键论文为种子 |
| author-institution | 从人或机构反查其全部产出 | 前 20 位作者、前 30 家机构 |
| language-split | 中文库里有而英文库里没有的 | 中文期刊、地方政策、企业公告 |
| review-trawl | 顺着综述的参考文献回到原始文献 | 先捞 2–3 篇综述再回溯 |

数量上：**检索式不少于 6 条、策略不少于 4 类、通道不少于 2 个**（如 OpenAlex + arXiv + Crossref + 中文库 + 网页）。每条检索式写清策略类型、通道、表达式与它想覆盖什么。

## 二、冻结：先写方案，再执行

检索式在动手前一次定好，写进 RETRIEVAL_PROTOCOL.json 并冻结：

- 方案里每条查询有稳定的 id（Q01、Q02…）、策略、通道、表达式；
- 时间窗写死（from / to），语料没有时间窗就不可复现；
- 记录方案的 sha256，后续任何产物都对着这个哈希；
- **同一主题再次调研时，先查项目文件夹里已有的 RETRIEVAL_PROTOCOL.json。有就原样沿用**——同样的检索式、同样的时间窗起点，只把 to 推到当天，并在 reusedFrom 里记下来源。要改检索式必须另起一版，用 supersedes 记下旧版哈希并在 supersedesReason 写明为什么改。这样两次结果的差异只能来自世界或日期，不会来自你这次换了个说法。

## 三、饱和：停下来的证据

每执行一条检索式，就在 SEARCH_LOG.jsonl 追加一行：queryId、批次、策略、通道、命中量 hits、**去重后新增量 uniqueNew**、取回时间、URL。

饱和的判据是可算的：**最后三条检索式各自的新增量都低于最终去重总量的 5%**，就算到了平台期。达不到就继续加检索式——加新的策略类型，不是把同一条式的同义词再凑三遍。这样的记录才能回答「你怎么知道没漏」：因为换了几种找法，最后三种都只捞出个位数的补充。

对照要求：
- 计划里的每条查询都必须跑过（日志里缺一条即不通过）；
- 计划外临时想到的检索式可以跑，但要在日志里标 exploratory:true，且不超过总数的 20%，否则说明方案没定好、边搜边改。

## 四、去重与合并：一条事实只算一条

先按强标识精确去重，再按语义合并，规则要写下来：

| 规则 | 什么情况下用 |
|---|---|
| exact-doi / exact-arxiv / exact-patent | 同一 DOI、同一 arXiv id、同一专利号 |
| preprint-published | 预印本与其正式发表版，保留正式版为主条目，预印本信息并入 |
| same-report-different-format | 同一份报告或统计的 PDF、网页、新闻稿三种形态 |
| normalized-title-year | 题名归一化（去标点、统一大小写、去副标题）后一致且同年 |
| same-dataset | 同一数据集的不同发布页 |

写进 DEDUPE.json：rawCount（原始条数）、uniqueCount（去重后条数）、merges 数组。每组给出成员列表、主条目、所用规则、以及**为什么判定为同一事实的理由**。三条算式必须自洽：

    rawCount − uniqueCount = Σ(每组成员数 − 1)

同一条目不许出现在两个合并组里；被删掉的条数必须都能被某个组合计出来。只写「已去重」而不给分组的记录不算数。

## 五、产物
- RETRIEVAL_PROTOCOL.json：通道、时间窗、七类策略的使用情况、每条查询、门槛参数（minQueries / minStrategies / minChannels / tailWindow / noveltyThreshold）、方案 sha256、若沿用时记 reusedFrom；
- SEARCH_LOG.jsonl：逐条执行记录，含 uniqueNew；
- DEDUPE.json：原始数、去重后数、逐组合并与理由；
- EVIDENCE.json 或证据表：去重后的最终条目，每条一个标识符，条数与 uniqueCount 一致。

## 失败处理
- 某个通道不可用：记不可用、换通道、在缺口里写明，不许拿记忆补数；
- 跑完仍不饱和：再加不同策略的检索式，不许把阈值调高来「达到」饱和；
- 想改已冻结的检索式：另起一版并写明理由，不许原地改；
- 去重算不平：说明分组漏了或重了，回去重算，不许把差额记成「其他」。`,
  },
]
