export const SKILLS = [
  {
    key: 'rh-research-review',
    name: '深度批判评审',
    description: '对已有产物做一次高质量批判时使用：单个异族评审者按判据逐条打分，意见必须分为 blocking、important、minor 三级并附证据位置。需要多轮改到达标请用评审收敛循环；需要查数字真伪请用论文数字对账；无产物可读时不要调用，否则只能凭标题猜内容给分。',
    whenToUse: '输入=产物路径+评审判据清单；触发=需要单轮深度批判；不触发=要多轮迭代或产物不可读',
    category: 'audit',
    requires: ['llm'],
    recommended: false,
    rLevel: 'R2',
    content: `## 目标
一轮给出可执行的分级批判，不给笼统评价。

## 输入契约
待评审产物路径、评审判据清单、评审者身份标识；缺判据不得开工。

## 步骤
1. 声明评审者与判据来源，写进 trace；
2. 逐条对照判据找问题，每条标 blocking、important 或 minor；
3. 每条意见附证据位置（文件与行号或图号）；
4. 只做单轮，不改稿，输出 verdict 与分数。

## 调研报告类产物的读者体验检查（W9 必做）
当评审对象是调研报告时，除“情况实在、分析见规律、观点立得住、建议可执行、比较到位”外，还要单列**读者体验**与**视觉表达**两个评分维度（建议权重 15/10，总分 100），并执行以下检查：
1. **一页纸测试**：把执行摘要单独取出，不看正文与附录，判断是否含一句话决策答案、3–5 条带数字的关键发现、3 条建议且能独立读懂；缺项按 blocking 或 important 记。
2. **3 分钟读者测试**：让至少 3 位目标读者只看摘要与图表页，3 分钟后复述“核心结论、建议、边界”；复述不出一半按 important 记，完全抓不到主线按 blocking 记。
3. **标题与收束**：一级、二级标题是否为判断句；每章是否有开头“本章结论”和结尾不超过 3 条的“本章小结”；主题式标题、无章节收束按 important 记。
4. **过程语言与内部编号泄漏**：正文是否出现任务号、轮次、上一版或旧版、评审或审计过程、BRIEF.md、CHART_BUDGET.json、DATA_CALIBER.md、.research 等内部文件名；正文是否被 M/T/G/C 编号主导。出现按 important 记，大面积出现按 blocking 记。
5. **视觉表达**：每章是否有至少 1 张关键图；图题是否写结论；图上是否有最大值、变化、基准或注释等至少一处标注；主文图注表注是否超过两行；正文是否被长文本清单表占据；图表密度是否达到每 1000 字至少约 1 个图表或信息块。不达标按 important 记。
6. **行动导向**：建议是否按 P0/P1/P2 排序并写成行动卡（为什么现在做、30/90 天首步、主体、成本、成功指标、失败风险与停止条件、不做什么）；缺首步、缺指标或缺排序按 important 记。
评审意见照常分 blocking / important / minor，每条附位置；不得因为证据扎实就跳过读者体验维度。

## 产物
REVIEW.md、评审 trace、分级意见表。

## 验收断言
- 每条意见都归属 blocking、important、minor 之一；
- 每条意见附可定位的证据位置；
- 本技能只跑一轮，不自行开启第二轮；
- 自评产物不得作为唯一评审者；
- 调研报告评审必须给出读者体验与视觉表达两个维度的评分，并记录一页纸测试与 3 分钟读者测试结论；过程语言泄漏、缺失章节小结或行动卡缺项要按 important 或 blocking 记。

## 失败处理
产物不可读即 fail-closed 并说明缺口，不许凭标题猜内容给分。`,
  },
  {
    key: 'rh-experiment-audit',
    name: '实验造假审计',
    description: '体检实验代码与结果文件时使用：专查假 GT、自归一化、幽灵结果三类造假模式，每条疑点必须给出文件位置与判定。结果尚未产出、或只需算均值方差时不要用；它判断真实性，不做统计推断，也不替代结果分析技能。',
    whenToUse: '输入=实验代码+结果文件目录；触发=结果落地后验真实性；不触发=结果未产出或只做统计',
    category: 'audit',
    requires: ['llm', 'filesystem'],
    recommended: false,
    rLevel: 'R2',
    content: `## 目标
把三类造假模式做成固定检查表，发现即留痕。

## 输入契约
实验入口代码、结果文件目录、数据来源说明；缺数据来源视为不可审。

## 步骤
1. 查假 GT：核对标签是否来自独立来源，而非由模型输出回填；
2. 查自归一化：核对指标分母是否含被测方法自身的贡献；
3. 查幽灵结果：逐个结果文件比对运行日志，无对应运行即幽灵；
4. 每条疑点登记编号、位置、判定与处置建议。

## 产物
EXPERIMENT_AUDIT.md、疑点台账、判定 json。

## 验收断言
- 三类模式各有明确检查结论，不得到留空；
- 每条疑点附文件路径与行号或字段名；
- 幽灵结果判定必须引用运行日志时间戳；
- 存在未处置疑点时整体不得标记通过。

## 失败处理
数据来源缺失记不可审并交人工，不许默认合规放行。`,
  },
  {
    key: 'rh-result-to-claim',
    name: '结果到结论归因',
    description: '结果跑完、要把结果翻译成论文结论时使用：逐条判断哪些结论被结果支持、哪些只被部分支持、哪些缺证据，并写明缺什么。先定结论再找结果、或结果尚未统计时不要用；它不生成新实验，只做结论与证据的对齐。',
    whenToUse: '输入=结果表+候选结论清单；触发=判断结论是否被支持；不触发=结论已定稿或结果未统计',
    category: 'audit',
    requires: ['llm', 'filesystem'],
    recommended: false,
    rLevel: 'R2',
    content: `## 目标
让每条结论都能指回具体结果，缺证据的当场暴露。

## 输入契约
结果表或结果目录、候选结论清单、指标定义；结论须可判定真伪。

## 步骤
1. 把每条结论拆成可检验的数值命题；
2. 在结果表中定位支撑数据，记录位置与数值；
3. 判定 supported、partial 或 unsupported，并写缺口；
4. 为 partial 与 unsupported 给出补证据方案，不自行补实验；
5. 收尾登记知识库：若存在 research-wiki/，把每条结论登记为 experiment 与 claim 之间的支撑关系（supports 或 invalidates 边），不新建 claim 节点也不改 claim 的 status；知识库不存在时 warn-and-skip。

## 产物
CLAIM_MAP.md、支撑矩阵、缺口清单。

## 验收断言
- 每条结论在矩阵中恰有一行且状态为三个枚举值之一；
- supported 项都附结果位置与数值；
- unsupported 项都写明缺什么证据；
- 矩阵中不得出现无出处的结论。


## 可选配套
- 结果文件的真实性还没验过：先调 rh-experiment-audit 查造假模式，再判断支撑关系。
- 结论要落进论文并逐个数字对账：交给 rh-paper-claim-audit，本技能只做结论与证据的对齐。
- 要把结论登记进知识库：调 rh-research-wiki 建 supports / invalidates 边（warn-and-skip）。

## 失败处理
结果缺失即判 unsupported 而非默认支持，缺口不许靠改写结论口径掩盖。`,
  },
  {
    key: 'rh-paper-claim-audit',
    name: '论文数字对账',
    description: '论文定稿前核对正文每个数字时使用：以零上下文方式重读论文，逐个数字去结果目录找来源，找不到即 fail。只需要润色文字、或数字来源就是同一段正文时不要用；本技能不允许引用正文自证，也不接受四舍五入的近似值。',
    whenToUse: '输入=论文正文+结果目录；触发=定稿前逐数字对账、需要确认每个数字都有出处；不触发=只做润色，或结果目录缺失无法回溯',
    category: 'audit',
    requires: ['llm', 'filesystem'],
    recommended: false,
    rLevel: 'R2',
    content: `## 目标
让正文每个数字都能在结果目录落地，落不了地就 fail。

## 输入契约
论文正文（默认取上游产出的 paper/main.tex）、结果目录、图与表清单；对账时不读作者的解释性说明。

## 步骤
1. 抽取正文、表、图注中的全部数字，建成待核清单；
2. 逐个数字到结果目录检索同名指标与同值记录；
3. 找不到来源即标 fail，找到但数值不一致标 mismatch；
4. 输出逐数字对账表，单列 fail 与 mismatch 条目；
5. 写机器可读裁决 PAPER_CLAIM_AUDIT.json：verdict 只取 PASS、WARN、FAIL、NOT_APPLICABLE、BLOCKED、ERROR 之一，附 fail 数、mismatch 数与审计时的输入哈希。

## 产物
PAPER_CLAIM_AUDIT.json（含 verdict 与计数）、PAPER_CLAIM_AUDIT.md、逐数字对账表、fail 清单。

## 验收断言
- 每个数字在对账表中恰好一行；
- 每个数字的判定只能为 ok、mismatch 或 fail；
- 判定依据只允许结果目录文件，不得引用正文自证；
- 存在任一 fail 项时整体不得标记通过，JSON 里的 verdict 不得为 PASS 或 WARN；
- JSON 的计数与对账表逐项相加一致。

## 失败处理
结果目录缺失即整体 fail，不许用近似值或模型记忆补数。`,
  },
  {
    key: 'rh-citation-audit',
    name: '引用逐条核查',
    description: '核对参考文献真实性时使用：逐条查引用是否存在、元数据是否正确、引用语境是否与原文相符，三层任一层不成立即失败。只要补几条新文献、或引文清单为空时不要用；它与引文双盲核对的差别是本技能查语境，不只查字段。',
    whenToUse: '输入=bib 或引文清单+正文引用处；触发=定稿前核引用真实性；不触发=只需补检索或清单为空',
    category: 'audit',
    requires: ['llm', 'web'],
    recommended: false,
    rLevel: 'R2',
    content: `## 目标
把引用核对拆成存在性、元数据、语境三层，任一层不成立即失败。

## 输入契约
bib 文件（默认取上游产出的 paper/references.bib）或引文清单、正文引用位置、可用的网络检索通道。

## 步骤
1. 逐条检索确认文献存在，记 DOI 或稳定 URL；
2. 核对作者、年份、标题、会场四项元数据；
3. 读引用处上下文，核对被引文献是否支持该说法；
4. 每条给 pass、minor 或 fail 三级结论并写明依据；
5. 写机器可读裁决 CITATION_AUDIT.json：verdict 只取 PASS、WARN、FAIL、NOT_APPLICABLE、BLOCKED、ERROR 之一，附 fail 数、未核实数与审计时的输入哈希。

## 产物
CITATION_AUDIT.json（含 verdict 与计数）、CITATION_AUDIT.md、逐条结论表、fail 清单。

## 验收断言
- 每个引用键在结论表中恰好一行；
- 存在性结论必须附 DOI 或稳定 URL；
- 语境层结论须引用被引文献的具体位置；
- 任一 fail 项存在时整体不得标记通过，JSON 里的 verdict 不得为 PASS；
- 检索通道不可用时记 unverified 并让 verdict 为 BLOCKED，不得写 PASS。


## 可选配套
- 需要本地 bib 抄录与网络盲取两条独立路径再由确定性脚本比对：调 rh-citation-crosscheck（任何不确定结果 fail-closed）。
- 只需要补几条新文献而不是核全表：直接检索补齐即可，不必开本技能的三层核对。
两者差别是本技能查语境（被引文献是否支持该说法），交叉核对查字段一致性；语境层不通过时不能靠字段一致放行。

## 失败处理
检索通道不可用时记 unverified 并 fail-closed，不许靠记忆写元数据。`,
  },
  {
    key: 'rh-proof-checker',
    name: '证明义务台账',
    description: '核查证明与推导时使用：先把论断拆成证明义务台账，再逐条判定 closed 或 blocked，并跑反例红队，不允许静默丢弃义务。已有完整证明只需通读一遍、或命题本身还没成形时不要用；它管义务是否闭合，不管排版与数学写作风格。',
    whenToUse: '输入=证明或推导文本+命题陈述；触发=核查推理是否闭合；不触发=命题未成形或只需通读',
    category: 'audit',
    requires: ['llm', 'filesystem'],
    recommended: false,
    rLevel: 'R2',
    content: `## 目标
把证明拆成义务台账，每条义务要么 closed 要么 blocked。

## 输入契约
命题陈述、证明或推导文本（默认取上游产出的 proof.tex）、已知引理清单；引理须给出出处。缺证明文本时只做命题可证性判断，并在裁决里写 reason_code=no_proof_text。

## 步骤
1. 把论断拆成若干条证明义务，逐条编号写入台账；
2. 逐条判定 closed 或 blocked，closed 须指明依据行号；
3. 跑反例红队：为 blocked 义务构造最小反例或记录反例失败；
4. 输出台账与红队记录，禁止静默删除义务；
5. 写机器可读裁决 PROOF_AUDIT.json：verdict 只取 PASS、WARN、FAIL、NOT_APPLICABLE、BLOCKED、ERROR 之一，附 reason_code、open 义务数、审计时的输入哈希；
6. 收尾登记知识库：若存在 research-wiki/，把本次核查的结论登记为 claim（正是 claim 节点唯一的出生点），status 只取 verified / sound-modulo-imports / refuted / unproven / drafted / retracted，实验对结论的支持关系另建 supports / invalidates 边，不写进 status；知识库不存在时 warn-and-skip，不影响审计结论。

## 产物
PROOF_AUDIT.json（含 verdict 与 open 义务数）、PROOF_CHECK.md、义务台账、红队记录。

## 验收断言
- 台账中每条义务状态为 closed 或 blocked；
- 每条 closed 义务附具体依据位置；
- 反例红队覆盖全部 blocked 义务；
- 台账条目不因未闭合而被删除；
- 存在 open 的致命或严重义务时 PROOF_AUDIT.json 的 verdict 必为 FAIL，不得以 WARN 放行；
- 非理论稿件写 NOT_APPLICABLE 并给 reason_code，留空不算。


## 可选配套
- 需要把命题形式化并机器核验：调 rh-lean-formalize（要求本机 Lean 工具链，能力开关未开时不可用）。
- 证明还在攻坚阶段、需要跨会话推进：交给 rh-proof-orchestrator，本技能只做核查与裁决。
- 核查结论要入库：调 rh-research-wiki 登记 claim（本技能是 claim 唯一的出生点）。

## 失败处理
证据不足即标 blocked 并说明缺哪一步，不许把跳过写成已证。`,
  },
  {
    key: 'rh-kill-argument',
    name: '拒稿红队裁定',
    description: '定稿前做对抗性压测时使用：先写一封最强 200 词拒稿信，再由与写信方不同的独立裁判逐点回应并裁定。只想听鼓励、或稿子还没成文时不要用；裁判不得复用写信方的上下文，自评不算裁定，只能整轮作废重开。',
    whenToUse: '输入=论文或方案全文；触发=定稿前做对抗压测、想知道最强拒稿理由；不触发=稿未成文，或只想听鼓励意见',
    category: 'audit',
    requires: ['llm'],
    recommended: false,
    rLevel: 'R2',
    content: `## 目标
用最强拒稿理由压测稿件，再由独立裁判裁定是否站得住。

## 输入契约
论文或方案全文、评审者与裁判两个互不相邻的调用；裁判不得读写信过程。需要区分触发档位：提交场景必做，内部草稿按需做但必须在裁决里写 reason_code。

## 步骤
1. 评审者写一封不超过 200 词的最强拒稿信，只挑最致命理由；
2. 把拒稿信与全文交给独立裁判，裁判不复用写信方上下文；
3. 裁判逐点回应：成立、部分成立或不成立，各附证据位置；
4. 汇总裁定为 reject、borderline 或 defend，并列出必改项；
5. 写机器可读裁决 KILL_ARGUMENT.json：verdict 只取 PASS、WARN、FAIL、NOT_APPLICABLE、BLOCKED、ERROR 之一；每个被拆解的理由带 verdict 与 severity，未在提交场景跑时写 NOT_APPLICABLE 并给 reason_code，不能留空。

## 产物
KILL_ARGUMENT.json（含 verdict、逐点裁定与触发档位）、KILL_ARGUMENT.md、拒稿信、裁判逐点裁定、必改项清单。

## 验收断言
- 拒稿信词数不超过 200 且理由不超过三条；
- 裁判标识与评审者标识不同，且未读取写信过程；
- 每条拒稿理由都有对应裁定，JSON 里的条数与裁定表一致；
- 裁定为 defend 时须逐点给出反驳证据；
- 未在提交场景执行时 JSON 的 verdict 为 NOT_APPLICABLE 且 reason_code 非空，不得缺文件。

## 失败处理
裁判与写信方同一方即判本次无效，重开一次独立裁判。`,
  },
  {
    key: 'rh-auto-review-loop-llm',
    name: '通用兼容评审循环',
    description: '需要多轮评审收敛、且评审后端是任意 OpenAI 兼容模型时使用：停止门与轮次上限不变，只把评审者换成指定后端。没有可用后端配置、或只需一次性评审意见时不要用；换后端不等于放宽门槛，同族也不许顶替。',
    whenToUse: '输入=待评审产物+后端配置+已用轮次；触发=用指定后端迭代到达标；不触发=后端不可用或只要单次意见',
    category: 'audit',
    requires: ['llm'],
    recommended: false,
    rLevel: 'R2',
    content: `## 目标
把评审者换成指定 OpenAI 兼容后端，停止门与轮次上限一字不改。

## 输入契约
待评审产物、后端 base_url 与模型名、已用轮次与 REVIEW_STATE.json。

## 步骤
1. 校验后端可用性，不可用即 escalate，不用同族顶替；
2. 调评审取分数与 verdict，记录 reviewer_model 与族别；
3. 过停止门：score 不低于 6 且 verdict 为 ready 或 almost 才停；
4. 未过则修复后复评，MAX_ROUNDS 为 4，超限只许 escalate。

## 产物
REVIEW_STATE.json、AUTO_REVIEW.md、逐轮 trace、gate 日志。

## 验收断言
- 每轮记录 score、verdict、reviewer_model、reviewer_family；
- 停止需同时满足分数、verdict 与异族三项；
- 轮次不超过 4，超限只能 escalate；
- 后端不可用时整体 fail-closed，不得同族顶替。

## 失败处理
后端报错即重试一次，仍失败则 escalate 并保留已用轮次，不许偷偷换模型。`,
  },
  {
    key: 'rh-auto-review-loop-minimax',
    name: 'MiniMax 评审循环',
    description: '评审后端固定为 MiniMax 时使用：停止门、轮次上限与通用后端版完全一致，只是后端被钉死不许替换。未配置 MiniMax、或想用其他模型评审时不要用；它不提供第二套放宽标准，也不负责申请密钥。',
    whenToUse: '输入=待评审产物+MiniMax 配置+已用轮次；触发=固定 MiniMax 后端迭代；不触发=未配置该后端或要用别的模型',
    category: 'audit',
    requires: ['llm'],
    recommended: false,
    rLevel: 'R2',
    content: `## 目标
评审者固定 MiniMax 后端，停止门与轮次上限与其他后端版完全一致。

## 输入契约
待评审产物、MiniMax 的 key 与模型名、已用轮次与 REVIEW_STATE.json。

## 步骤
1. 校验 MiniMax 配置存在，缺 key 即 escalate；
2. 调评审取分数与 verdict，记录 reviewer_model 与族别；
3. 过停止门：score 不低于 6 且 verdict 为 ready 或 almost；
4. 未过则修复复评，MAX_ROUNDS 为 4，超限只许 escalate。

## 产物
REVIEW_STATE.json、AUTO_REVIEW.md、逐轮 trace、gate 日志。

## 验收断言
- reviewer_model 固定为 MiniMax 后端，不得静默替换；
- 每轮记录分数、verdict 与族别；
- 停止需同时满足分数、verdict 与异族三项；
- 轮次不超过 4，缺 key 时直接 fail-closed。

## 失败处理
后端不可用即 escalate，不许用其他模型冒名顶替记录。`,
  },
  {
    key: 'rh-auto-paper-improvement-loop',
    name: '论文定点提分循环',
    description: '已有论文初稿、评分偏低要定点提分时使用：两轮内容评审加一轮格式检查，只改被点名的位置，目标把 4 分推到 8.5 分。还没有初稿、或需要重构整个论证时不要用；它做定点修补，不做换题重写。',
    whenToUse: '输入=论文初稿+当前评分+评审意见；触发=按审核意见定点提分、需要逐条闭环；不触发=没有初稿，或需要重构论证结构',
    category: 'audit',
    requires: ['llm', 'filesystem'],
    recommended: false,
    rLevel: 'R2',
    content: `## 目标
按评审点名的位置定点修补，两轮内容一轮格式，把低分推到高分。

## 输入契约
论文初稿（paper/main.pdf 与对应 LaTeX 源）、当前评分与评审意见、目标分（默认 8.5）、允许改动的文件清单。评审意见可来自本技能内部的评审调用，不必由上游环节提供；改完必须重新编译，否则下游读到的是旧 PDF。

## 步骤
1. 第一轮内容评审：按意见定位段落，只改被点名处；
2. 每轮改动后重新编译：latexmk -C && latexmk -pdf -interaction=nonstopmode -halt-on-error main.tex，编译失败即回滚本轮改动并记录；
3. 第二轮内容评审：复核改动是否引入新问题，未引入才继续；
4. 格式检查：章节齐、图表编号连续、引用键都存在；
5. 记录每轮分数与编译结果，未达目标分则列出剩余差距。

## 产物
改后稿件、每轮编译产物 main_round1.pdf 与 main_round2.pdf、PAPER_IMPROVEMENT_LOG.md、逐轮评分与编译记录。

## 验收断言
- 仅改动被评审点名的位置，白名单外文件哈希不变；
- 内容评审恰好两轮，格式检查恰好一轮；
- 每轮都能给出该轮的编译产物，且其生成时间晚于该轮改动时间——PDF 与 tex 不得脱节；
- 每轮都记录评审分数与编译退出码，分数变化可追溯；
- 格式检查三项全过且末轮编译退出码为 0 才标记完成。

## 失败处理
两轮后仍未达目标分即停并报剩余差距，不许无限加轮。`,
  },
]
