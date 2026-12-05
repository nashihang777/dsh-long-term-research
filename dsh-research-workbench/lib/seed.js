// 内置种子数据：14 条技能（10 ★ 机制技能 + 4 条常规技能）与 6 个默认工作流。
// 纯数据模块，无 import、无副作用，仅供 index.js 注册时引用。

export const BUILTIN_SKILLS = [
  {
    key: 'rh-auto-review-loop',
    name: '评审收敛循环',
    description: '已有可评审产物、需要多轮修改直到达标时使用：由异族评审打分，按停止门决定继续或停轮，执行者只掌握轮次上限。首次构思选题、单次润色、或没有可评审文件的空对话不要用，否则会空转并浪费评审预算。',
    whenToUse: '输入=待评审产物路径+phase+已用轮次；触发=产物可读且需判定是否达标；不触发=无产物或评审后端不可用（转人工）',
    requires: ['llm', 'filesystem'],
    category: 'audit',
    recommended: true,
    content: `目标：把改到好为止变成硬规则循环，停止权归异族评审。

输入契约：待评审产物、phase、REVIEW_STATE.json。

步骤：
1. A 调 research_review（single）取分并落 trace；
2. B 解析弱点，B.5 更新评审者记忆；
3. B.5.1 调 research_gate，stop 才结束；
4. continue 则 C 修复、D 等结果、E 记录回 A；
5. escalate 停轮上报，不写成通过。

产物：REVIEW_STATE.json、AUTO_REVIEW.md、trace、gate.log.jsonl。

验收断言：
- 每轮记 score、verdict、reviewer_model、reviewer_family；
- stop 需 score>=6、verdict 为 ready 或 almost 且异族；
- MAX_ROUNDS=4，超限只能 escalate；
- backend_ok=false 即 fail-closed，不用同族。

失败处理：后端不可用即 escalate；断言未过则缩小范围重评。`,
  },
  {
    key: 'rh-research-pipeline',
    name: '研究阶段状态机',
    description: '跑多阶段研究项目、需要断点续跑和阶段验收时使用：把阶段从 running 推到 done 再到 accepted，done 与 accepted 严格分离。一次性问答、单文件审阅、或没有阶段产物的轻任务不要用，强行套状态机只会增加记账成本。',
    whenToUse: '输入=项目目标+阶段清单+已有 run.json；触发=多阶段且需断点续跑；不触发=单轮问答或阶段产物缺失',
    requires: ['filesystem', 'llm'],
    category: 'core',
    recommended: true,
    content: `目标：多阶段研究进度模型，done 可自判，accepted 需验收。

输入契约：run_id、阶段清单、产物；无 run.json 先 start。

步骤：
1. start 生成 run 目录与阶段；
2. 前置 running，落盘后置 done 并记 artifact；
3. 验收阶段调 research_review 取 verdict，再 accept 带 verdict_id、reviewer；
4. 中断后 resume 只跳过 accepted 与 skipped；
5. 收尾核对 accepted 与 failed。

产物：.research/run.json、阶段产物、verdict。

验收断言：
- set 写不出 accepted，只由 accept 产生；
- accept 必须带 verdict_id 与 reviewer；
- done 阶段未验收时 resume 必须重审；
- 每个 done 阶段记非空 artifact。

失败处理：置 failed 写原因；resume 缺产物回 running。`,
  },
  {
    key: 'rh-paper-writing',
    name: '论文验收契约写作',
    description: '从素材到可提交论文时使用：先固化 assurance 档位，再与评审者协商十到二十条可检验断言，最后按验证器退出码决定能否出终稿。只写某一节请用 rh-paper-write；选题未定或数据没跑完就开写不要用，会产出无法验收的草稿。',
    whenToUse: '输入=素材目录+目标会场+assurance 档位；触发=要出可提交终稿；不触发=只写单节或数据未就绪',
    requires: ['filesystem', 'llm', 'tex'],
    category: 'writing',
    recommended: true,
    content: `目标：先把完成定义成契约，再用外部验证器把关，避免边写边改标准。

输入契约：素材目录（结果、图、引文）、目标会场与篇幅、assurance 档位；缺素材先补，不先写正文。

步骤：
1. Phase 0 把 assurance 档位写入 paper/.research/assurance.txt，让严格度成为可读事实；
2. Phase 1.5 与评审者协商 10 到 20 条可检验断言，逐条写成可判定句；
3. 按断言写正文，每条断言对应可回溯的数字或文件；
4. Phase 6 跑验证器，退出码非 0 拒绝出终稿；
5. 断言表与通过情况随稿交付。

产物：assurance.txt、断言契约表、main.tex、main.pdf、审计结果 json。

验收断言：
- 断言条数在 10 到 20 之间且每条都能被脚本判定；
- 摘要中每个数字都能在结果目录找到出处；
- 每个引用键在数据库文件里存在；
- 验证器退出码为 0，且审计哈希与交付版本一致。

失败处理：断言不可判定就改写断言而不是删掉；验证器失败按报告逐条修，修不完不许出终稿。`,
  },
  {
    key: 'rh-meta-apply',
    name: '技能库落地门',
    description: '用户显式批准技能库修改提案后使用：在真实 staged diff 上重跑跨模型陪审，通过才落地，落地前必须有回滚点。禁止由提案生产者自行调用，也不要在没有人工批准时使用，它是唯一有权改写技能库的技能。',
    whenToUse: '输入=提案清单+staged diff+用户显式批准文本；触发=用户要求落地；不触发=无人批准或只查看提案',
    requires: ['filesystem', 'git', 'llm'],
    category: 'meta',
    recommended: true,
    content: `目标：把能提议的人不能落地、能落地的人不能自证这条边界变成可执行流程。

输入契约：提案清单、staged diff、用户显式批准文本；三者缺一不得开始。

步骤：
1. 核对 diff 与提案一一对应，发现夹带即拒绝；
2. 在真实 staged diff 上重新发起跨模型陪审，至少两名异族评审；
3. 忽略提案自带的 jury_verdict，只认本轮评审结果；
4. 通过后落地，落地前记录回滚点；
5. 写执行记录并附评审 trace 路径。

产物：staged diff、落地后文件、回滚点标识、trace 三件套、执行记录。

验收断言：
- 存在用户显式批准文本，否则视为未授权；
- 本轮陪审时间戳晚于 diff 生成时间；
- 至少一名评审者与提案生产者异族；
- 回滚点在落盘前已存在且可解析。

失败处理：diff 与提案不符、陪审未过、或回滚点缺失，一律拒绝落地并保留提案，不许分批偷偷落地。`,
  },
  {
    key: 'rh-meta-optimize',
    name: '外循环自我改进',
    description: '怀疑某个技能反复失败或参数总被覆盖时使用：读取事件日志，产出可审阅的修改提案清单与 staged diff，全程只读不落地。样本不足、没有失败证据、或用户只关心当次研究结果时不要用，它改进的是工具本身。',
    whenToUse: '输入=.research/meta/events.jsonl+失败样本数；触发=样本达标且要改进工具；不触发=样本不足或改的是研究结论',
    requires: ['filesystem', 'llm'],
    category: 'meta',
    recommended: true,
    content: `目标：把改进自己拆成采集、分析、提案、批准四段，每段权限不同。

输入契约：.research/meta/events.jsonl、失败样本数下限（默认 5）、时间窗；样本不足时只汇报不分析。

步骤：
1. 读事件日志，按技能统计失败率与被覆盖参数频次；
2. 只挑证据充分的 3 条以内问题，写明对应行号；
3. 为每条问题产出提案：改哪段文本、为什么、预期影响；
4. 生成 staged diff，但不写入任何技能文件；
5. 交人工批准，批准后转 rh-meta-apply。

产物：提案清单、证据行号表、staged diff、样本统计。

验收断言：
- 全程无写操作，技能目录文件哈希不变；
- 每条提案至少引用一条日志证据；
- 提案数不超过 3 条，避免一次改太多无法归因；
- 提案标注预期收益与风险，禁止自我评分通过。

失败处理：证据不足或日志缺失即停在分析前并说明缺口，不许为凑结论放宽阈值。`,
  },
  {
    key: 'rh-citation-crosscheck',
    name: '引文双盲核对',
    description: '论文或回复定稿前需要核对引文真实性时使用：本地 bib 抄录与网络盲取两条独立路径，再由确定性脚本比对字段差异。只需补几条参考文献、或引文为零时不要用；任何不确定结果必须 fail-closed 回主代理，不许放行。',
    whenToUse: '输入=.bib 路径+引文清单+目标会场；触发=定稿前核验；不触发=引文为空或只需补检索',
    requires: ['python', 'web', 'filesystem'],
    category: 'audit',
    recommended: true,
    content: `目标：用两个独立读取者加一个机械裁判，避免单一来源既当证据又当裁判。

输入契约：.bib 路径、正文引文清单、目标会场；会场决定格式要求。

步骤：
1. 代理甲逐条抄录本地 bib 字段，不改写；
2. 代理乙在不知道甲结果的前提下联网重取同一篇文献；
3. 机械比对字段，输出 MATCH、MINOR 或 MISMATCH，并附差异字段；
4. 由确定性脚本裁决，不确定项 fail-closed 回主代理；
5. 出逐条对照表（xlsx 用自带 openpyxl）。

产物：引文对照表、差异清单、裁决 json、trace 路径。

验收断言：
- 每个引文键在对照表中恰好一行；
- 代理乙的取得过程不包含代理甲的抄录结果；
- MISMATCH 项全部有处理结论；
- 存在任一未裁决项时整体不得标记通过。

失败处理：网络取不到就记 UNVERIFIED 并 fail-closed；不许用模型记忆补字段，也不许把不确定写成 MATCH。`,
  },
  {
    key: 'rh-integrity-forensics',
    name: '完整性取证台账',
    description: '提交或对外发布前做完整性取证时使用：扫描图片复用、数据异常与文字堆叠，产出只追加的取证台账，报警不等于赦免。没有可疑信号、或只想看一次统计摘要时不要用；查不出问题最多说明无新阻断，绝不等于认证通过。',
    whenToUse: '输入=待发布产物+数据与图目录；触发=提交前完整性取证；不触发=只要统计摘要或产物未定稿',
    requires: ['filesystem', 'git', 'llm'],
    category: 'audit',
    recommended: true,
    content: `目标：让审计只报警不认证，没查出问题不等于没问题。

输入契约：待发布产物、原始数据与图目录、历史发现清单；历史清单只追加。

步骤：
1. 扫描图片复用、异常平滑、数字与结论不符、文字堆叠等模式；
2. 每条发现登记编号、位置与证据，写入只追加台账；
3. 复扫时把无新发现映射为 NO_NEW_BLOCKER，绝不映射 PASS；
4. 历史发现本次消失时标 UNRESOLVED_DISAPPEARANCE，义务不关闭；
5. 输出阻断与警告分级清单交主代理。

产物：取证台账（追加式）、分级发现清单、复扫记录。

验收断言：
- 台账只增不删，行数单调不减；
- 无新发现时结论字段为 NO_NEW_BLOCKER；
- 消失的发现全部带 UNRESOLVED_DISAPPEARANCE 标记；
- 不存在任何把无发现写成 PASS 的行。

失败处理：工具或数据缺失时记 SKIPPED 并保留义务，不当作通过；扫描失败可重试，但不许删历史阻断。`,
  },
  {
    key: 'rh-proof-orchestrator',
    name: '证明攻坚编排',
    description: '证明类长任务跨会话推进时使用：以 run 目录组织状态，支持跨 run 续跑，卡住时生成可直接粘贴的交接包。一次性推导、或已有完整证明只需核查时不要用；它管理攻坚过程，不负责判断数学结论对错。',
    whenToUse: '输入=证明目标+run 目录+遗留义务；触发=跨会话长周期攻坚；不触发=一次性推导或证明已完整',
    requires: ['filesystem', 'llm'],
    category: 'core',
    recommended: true,
    content: `目标：把跨会话的证明攻坚变成有状态的长任务，卡住时能干净交接。

输入契约：证明目标陈述、run 目录（proof-runs/run_id/）、上一轮遗留义务清单。

步骤：
1. 建 run 目录，写目标、已知引理与义务台账 PROOF_LEDGER；
2. 每轮先做最小区块推进，成功即把结论与依据写进 run 目录；
3. 无进展时记录失败尝试，避免下一轮重复；
4. 达到本次上限或卡在关键引理时生成交接包；
5. 下一次运行从 run 目录恢复，不重头再来。

产物：run 目录、PROOF_LEDGER、逐轮尝试记录、交接包。

验收断言：
- 每条义务在台账里有状态，未关闭项不得标记完成；
- 每轮尝试有输入、结果与失败原因；
- 交接包能独立读懂，含目标、已证部分与待证部分；
- 续跑时不丢失上一轮已证结论。

失败处理：证明卡住不算失败，记 pending 并交接；不许把未验证的步骤写成已证。`,
  },
  {
    key: 'rh-experiment-bridge',
    name: '实验桥接',
    description: '实验计划已写好、需要变成可跑代码并拿到结果时使用：先跑最小 sanity 验环境，再全量，失败自动调试有次数上限，到上限停下报告。计划未定、或只需分析已有结果时不要用；跳过 sanity 直接全量是本技能明令禁止的做法。',
    whenToUse: '输入=EXPERIMENT_PLAN.md+代码入口；触发=计划要变成可跑实验；不触发=计划未定或只需分析已有结果',
    requires: ['filesystem', 'python'],
    category: 'experiment',
    recommended: true,
    content: `目标：先用最小代价验证环境与假设，再花大成本跑全量。

输入契约：EXPERIMENT_PLAN.md、代码入口、数据与输出目录、重试上限（默认 3）。

步骤：
1. 读计划，列出成功判据与最小可跑配置；
2. 先跑 sanity 小样本，检查数据加载、指标计算与日志；
3. sanity 通过才放全量，全量参数写进运行记录；
4. 失败进自动调试，每次记录假设与改动，最多 3 次；
5. 到上限停下并输出报告，不无限重试。

产物：代码与运行脚本、运行日志、EXPERIMENT_RESULTS.md、EXPERIMENT_TRACKER.md。

验收断言：
- sanity 记录早于全量运行且结论为通过；
- 全量配置与计划中的基线、指标一致；
- 重试次数不超过 3，超限有明确报告；
- 结果文件齐备且能被下游读取。

失败处理：sanity 不过直接停，禁止跳过；到重试上限仍未过，输出卡点与建议，交人工。`,
  },
  {
    key: 'rh-rebuttal',
    name: '审稿回复三重门',
    description: '收到审稿意见、要在有限篇幅内写回复时使用：每条论断过 provenance、每个承诺进台账并人工批准、每条意见过 coverage，三门全过才定稿。意见未解析、或需要补做实验本身时不要用，先走实验桥再接回复。',
    whenToUse: '输入=审稿意见原文+论文终稿+承诺台账；触发=要在篇幅内正式回复；不触发=意见未解析或需补实验',
    requires: ['filesystem', 'llm'],
    category: 'core',
    recommended: true,
    content: `目标：把不许编造、不许过度承诺从道德要求变成可检查的断言与台账。

输入契约：审稿意见原文、论文终稿、篇幅限制、承诺台账（首轮可空）。

步骤：
1. 逐条编号解析意见，区分误解、真问题与可补证据；
2. 定策略：每条给回应方向，需补实验的先排期；
3. 起草回复，每个论断标注可指回的来源；
4. 过三门：provenance、commitment、coverage；
5. 出双版本：带格式富文本与可直接粘贴的纯文本。

产物：REBUTTAL_DRAFT_rich.md、PASTE_READY.txt、承诺台账、意见覆盖表。

验收断言：
- 每条审稿意见在覆盖表中有对应回应或明确的不改理由；
- 每个承诺都有用户批准记录；
- 每条论断能指回论文、意见或用户确认的结果；
- 两版本内容一致且篇幅不超限。

失败处理：漏一条意见即不许定稿；承诺无法兑现时删承诺，不许改口径。`,
  },
  {
    key: 'rh-research-lit',
    name: '多源文献检索',
    description: '需要一次性摸清某方向现状时使用：多源检索后跨源去重，每条证据都带来源与检索时间，凑不满数量必须报告缺口。已有成熟综述、或只要单篇论文细节时不要用，改用网页抓取直接读原文更省成本。',
    whenToUse: '输入=研究问题+关键词+数量下限；触发=摸清方向现状；不触发=已有综述或只看单篇细节',
    requires: ['web', 'filesystem'],
    category: 'search',
    recommended: false,
    content: `目标：一次性摸清方向现状，并让每条证据都能被追溯。

输入契约：研究问题、关键词与同义词、时间窗、数量下限（默认 15）。

步骤：
1. 拆关键词并生成检索式，覆盖预印本、会议与综述；
2. 多源检索，记录来源、检索时间与命中位置；
3. 按 DOI 与规范化标题跨源去重，保留最完整记录；
4. 抽取结论与限制，标注与本研究的关系；
5. 凑不满下限时报告缺口与已用检索式。

产物：证据表、去重记录、缺口说明、检索式存档。

验收断言：
- 每条证据含来源 URL 或 DOI 与检索时间；
- 去重后条目数不少于下限，或缺额有说明；
- 每条结论有原文位置，不凭记忆概括；
- 检索式可复现，且写明时间窗。

失败处理：某源不可用就记不可用并继续，不许用记忆数据补；缺额未说明则整体不通过。`,
  },
  {
    key: 'rh-idea-creator',
    name: '候选想法生成',
    description: '方向已调研、需要一批可比较候选想法时使用：产出八到十二个想法，给出可行性排序与最小试跑信号，交评审交叉打分。还没有文献底子、或只要一个确定答案时不要用，它会明显发散而不收敛。',
    whenToUse: '输入=方向调研产物+约束条件；触发=要一批可比较候选；不触发=没有文献底子或只要单一答案',
    requires: ['llm', 'filesystem'],
    category: 'search',
    recommended: false,
    content: `目标：把模糊方向变成一批可比较的候选想法，而不是一个自嗨答案。

输入契约：方向调研产物（证据表）、约束条件（时间、算力、数据）、候选数（8 到 12）。

步骤：
1. 从证据表里找空白点、矛盾点与方法可迁移点；
2. 生成 8 到 12 个想法，每个写清问题、做法与最小验证；
3. 按可行性与试跑信号排序，给淘汰理由；
4. 交异族评审交叉打分，取分歧最大的两条补写细节；
5. 输出候选清单与推荐顺序。

产物：候选清单、排序表、最小试跑信号、评审意见。

验收断言：
- 候选数在 8 到 12 之间且每个都有最小验证方式；
- 排序表给出可行性、新颖性与代价三项，缺项须说明；
- 每个候选至少一条来自证据表的具体依据；
- 淘汰项保留在清单里，不静默删除。

失败处理：证据不足就降级为假设并标待验证，不许把没有依据的想法写成结论。`,
  },
  {
    key: 'rh-novelty-check',
    name: '新颖性裁决',
    description: '有了具体想法、需要判断是否已被做过时使用：为每个想法产出最近先行工作表，再给 novel、incremental 或 known 的裁决。想法尚未成形、或只要泛泛综述时不要用；检索不全时裁决必须 fail-closed 交人工，不许乐观放行。',
    whenToUse: '输入=具体想法描述+技术关键词；触发=判断是否已被做过；不触发=想法未成形或只要泛读',
    requires: ['web', 'llm', 'filesystem'],
    category: 'search',
    recommended: false,
    content: `目标：给具体想法一个可辩护的新颖性裁决，而不是一句看起来新。

输入契约：想法描述、关键技术词、时间窗、目标会场或期刊。

步骤：
1. 从想法抽出可检索的技术点与组合方式；
2. 检索最近先行工作，逐条登记标题、结论与差异；
3. 对照差异写出重叠部分与真正的空白；
4. 给裁决：novel、incremental 或 known，并附依据；
5. 检索不全或证据冲突时 fail-closed 交人工判定。

产物：先行工作表、差异分析、裁决 json、检索式存档。

验收断言：
- 每个想法至少 5 条最近先行工作，且各带来源；
- 裁决只能取三个枚举值之一，且附理由；
- 判 novel 时必须列出被排除的最近工作；
- 存在未裁决冲突时整体不得标记通过。

失败处理：检索失败记 UNVERIFIED 并停，不许用乐观推断放行；裁决降级要写清原因。`,
  },
  {
    key: 'rh-experiment-plan',
    name: '实验计划编写',
    description: '想法已定、要把验证方案写成可执行计划时使用：固定研究问题、假设、变量、基线、指标、消融与失败判据，每条实验都有可判定成功标准。结果已跑完或只想补一张图时不要用，那种情况直接写结果章节。',
    whenToUse: '输入=已定想法+可用资源与预算；触发=写可执行验证计划；不触发=结果已出或只想补图',
    requires: ['filesystem', 'llm'],
    category: 'experiment',
    recommended: false,
    content: `目标：把验证方案写成可执行、可判定的计划，而不是一堆步骤。

输入契约：已定想法、可用数据与算力、时间预算、目标指标。

步骤：
1. 写研究问题与可反驳的假设；
2. 定变量、控制组、基线方法与评价指标；
3. 定消融与稳健性检查，说明各自要排除的解释；
4. 定资源预算、运行顺序与失败判据；
5. 每条实验给出成功标准与判定方式。

产物：EXPERIMENT_PLAN.md、假设清单、预算表、失败判据。

验收断言：
- 每条假设都有可反驳的成功与失败判据；
- 每个指标有定义、单位与计算方式；
- 至少一个基线与一个消融，缺项须说明理由；
- 预算与运行顺序可执行，不含未定义资源。

失败处理：资源不足就缩小范围并写明，不许留待定；判据不可判定则改写判据而非跳过。`,
  },
]

export const BUILTIN_WORKFLOWS = [
  {
    key: 'w1',
    name: 'W1 想法发现与方案精炼',
    description: '从模糊方向出发，先做文献扫描，再生成候选想法，最后过新颖性裁决，产出证据表与候选清单。适合项目起步或换方向；不适合已有明确想法只差写作，也不适合没有文献底子的空想，那只会得到一堆无法辩护的结论。',
    skillKeys: ['rh-research-lit', 'rh-idea-creator', 'rh-novelty-check'],
    contracts: {
      review: '新颖性裁决由异族评审承担：score>=6 且裁决为 novel 才算过，同族只记建议不改状态；每阶段最多 2 轮，第 3 轮起必须升级人工；候选全被判 known 时必须回到想法生成重做，不许降低标准放行。',
      acceptance: '逐步校验：第一步产出证据表，每条含来源与检索时间，去重后不少于 15 条；第二步产出 8 到 12 个候选并按可行性排序；第三步为每个候选给出最近先行工作表；三步产物都写进 .research/run.json 对应阶段再置 done。',
      exit: '三步都 accepted 才结束；任一阶段 2 轮评审仍不过、检索条数不足下限、或评审后端不可用，立即停轮并把缺口写进未完成清单，由人工决定是否降级为单点调研。',
    },
    requires: ['web', 'llm'],
  },
  {
    key: 'w2',
    name: 'W2 自动科研循环',
    description: '有初稿或阶段性结论、想让它自己跑到达标时使用：评审、修复、复评循环，停止门把关，适合过夜。适合已有可评审产物的迭代；不适合从零选题，也不适合没有异族评审路由的离线环境，那种情况只能降级为人工复核。',
    skillKeys: ['rh-auto-review-loop', 'rh-research-pipeline'],
    contracts: {
      review: '每轮由 research_review 的异族通道打分，单轮只允许一个评审者，同族评分只作参考不作裁决依据；MAX_ROUNDS=4，同族连续两轮必须换族复核；评审者身份由插件记录，不采信模型自报；trace 缺失的一轮作废重评。',
      acceptance: '每步须落 REVIEW_STATE.json 与 step.jsonl；research-pipeline 负责把 phase 从 running 推到 done，再凭 verdict_id 与 reviewer 推 accepted；缺 trace、缺 verdict、或 phase 仍为 done 时不得标记 accepted。',
      exit: 'gate 判 stop 且 audit 校验通过才算完成；判 escalate（含轮次用尽、后端不可用）必须停轮上报并写明卡在哪条断言；过夜运行前先确认评审预算与最大轮次，避免无人值守空转。',
    },
    requires: ['llm'],
  },
  {
    key: 'w3',
    name: 'W3 论文写作流水线',
    description: '从实验计划到可提交论文时使用：先写可判定计划，再按验收契约写正文，最后过引文双盲核对与完整性取证。适合已有结果与图的项目；不适合选题阶段，也不适合只想写单节或只补一版参考文献的轻任务。',
    skillKeys: ['rh-experiment-plan', 'rh-paper-writing', 'rh-citation-crosscheck', 'rh-integrity-forensics'],
    contracts: {
      review: '写作质量由异族评审按验收断言打分，断言必须可检验（数字可回溯、引文存在、章节齐备），每条断言对应一次判定；正文最多 3 轮整体评审，单节最多 2 轮；引文与取证两步不做主观打分，只认确定性裁决结果。',
      acceptance: '四步产物齐备：计划含基线与成功判据；main.tex 与 main.pdf 存在且非空，审计哈希与交付版本一致；引文对照表逐条给出 MATCH、MINOR 或 MISMATCH；取证台账已留档。任一产物缺失即停在该步。',
      exit: '全部审计通过且验证器退出码为 0 才能出终稿；出现未被澄清的 MISMATCH、取证台账有未关闭阻断、或编译失败且本机无 TeX，一律停轮并列出待修清单，不许以部分通过结项。',
    },
    requires: ['llm', 'tex', 'python', 'git'],
  },
  {
    key: 'w4',
    name: 'W4 Rebuttal 回复',
    description: '收到审稿意见后要在篇幅内写正式回复时使用：解析意见、定策略、起草并按 provenance、commitment、coverage 三门检查，最后出双版本。适合意见已成文的情况；不适合意见未解析或需要补实验本身，那应先走实验桥。',
    skillKeys: ['rh-rebuttal', 'rh-citation-crosscheck'],
    contracts: {
      review: '意见解析由主代理完成，回复文本由异族评审按三门逐条核对，评审者不得与起草者同族；每条未覆盖意见必须显式回应或声明不改并给理由；最多 2 轮，第 3 轮起交人工；涉及引文的段落必须同时过 citation-crosscheck。',
      acceptance: 'PASTE_READY.txt 与 REBUTTAL_DRAFT_rich.md 同时存在且内容一致；承诺台账里每条承诺有用户批准记录；每条审稿意见有编号对应回应；引文核对无 MISMATCH；篇幅与会场限制一致。',
      exit: '三门全过且引文核对通过才允许定稿；缺任一门、超出篇幅、或存在未经批准的承诺，一律停轮；承诺无法兑现时必须删承诺而不是改口径。',
    },
    requires: ['none'],
  },
  {
    key: 'wiki',
    name: 'Research Wiki 知识库维护',
    description: '长期项目需要把论文、想法、实验与结论沉淀成可检索知识库时使用：先检索入库，再用失败证据改进流程。适合贯穿式维护；不适合一次性检索，也不适合没有历史记录的新项目，空库入库只会得到重复条目。',
    skillKeys: ['rh-research-lit', 'rh-meta-optimize'],
    contracts: {
      review: '入库条目由异族评审抽检，抽检比例不低于 20%，检查来源可回溯与结论不越界；条目与来源冲突时以来源为准并标冲突；每轮最多抽 20 条，抽检不通过则整批退回重录，不做逐条放行。',
      acceptance: '目录结构齐备（papers、ideas、experiments、claims、graph）；每条条目含来源、日期与置信度；graph 无悬挂边；lint 通过且覆盖率不低于 80%；meta-optimize 只产出提案清单，不改动任何条目原文。',
      exit: 'lint 通过且抽检通过即算完成；出现悬挂边、来源缺失或覆盖率不足 80% 就停轮补录；meta-optimize 的提案未经人工批准不得落地。',
    },
    requires: ['llm'],
  },
  {
    key: 'wm',
    name: 'W M Meta-Optimize 工具自改进',
    description: '发现某技能老失败或参数总被覆盖、想改工具本身时使用：先采遥测产出提案，人工批准后由落地门在真实 diff 上重跑陪审。不适合当次研究任务卡壳，也不适合无人值守运行，落地必须有人在场确认。',
    skillKeys: ['rh-meta-optimize', 'rh-meta-apply'],
    contracts: {
      review: '提案生产者只读，评审由异族陪审在真实 staged diff 上重跑，不接受提案自带的 jury_verdict；每份提案至少 2 名异族评审者，同族只作参考；落地评审最多 2 轮，第 2 轮仍不过则退回提案阶段并记录原因。',
      acceptance: '提案清单含证据行号与失败样本数；staged diff 与提案一一对应；落地前有用户显式批准文本；落地后回滚点已存在；meta-optimize 全程无写操作。缺任一项即拒绝落地。',
      exit: '人工批准、异族陪审通过、审计通过三件齐备才算完成；任一件缺失即停在落地门前并保留提案；本工作流不可睡眠运行，必须人工触发。',
    },
    requires: ['llm', 'git'],
  },
]
