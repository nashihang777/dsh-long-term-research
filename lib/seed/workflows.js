// 10 个默认工作流（设计文档 §5.11）。纯数据模块，无 import、无副作用。
// 每个工作流的三份契约（review / acceptance / exit）会被启动校验逐条检查，
// 所以写得越具体越好：谁裁决、几轮、产物是什么、什么时候必须停。

const BASE_WORKFLOWS = [
  {
    key: 'w1',
    name: 'W1 想法发现与方案精炼',
    description: '从文献现状出发，产出可执行的研究方向：多源检索→候选想法→查新→评审→精化→实验计划。适合还没有明确题目的阶段。',
    skillKeys: ['rh-research-lit', 'rh-idea-creator', 'rh-novelty-check', 'rh-research-review', 'rh-research-refine', 'rh-experiment-plan'],
    requires: ['web', 'llm'],
    contracts: {
      review: '新颖性裁决由异族评审承担：score>=6 且裁决为 novel 才算过；同族评审只写建议、不改变阶段状态。每阶段最多 2 轮评审，第 3 轮起必须升级人工。回退到想法生成也算一轮，累计到 2 轮仍不过就停。',
      acceptance: '第一步产出证据表，每条含来源与检索时间，去重后不少于 15 条；第二步产出 8 到 12 个候选并按可行性排序，每个候选含一句可检验的核心假设，且交付 PILOT_LOG.md：每个候选预估耗时、实际耗时、是否因超预算放弃；第三步为每个候选给出最近先行工作表；第四步评审意见分 blocking/important/minor 三档；第五步精化后的问题陈述含明确的失败判据；第六步实验计划里每条 claim 至少对应一个实验与判据。试跑预算：单候选最多 2 小时、硬超时 3 小时、并行最多 3 个、累计不超过 8 GPU 小时；任何一项触顶都要在记录里写明哪些候选因此没跑，最终排序必须按试跑信号给出，没有试跑的候选须标注依据是判断而非证据。',
      exit: '六个环节全部 accepted 才结束。任一阶段 2 轮评审仍不过、证据条数不足下限、试跑预算耗尽且无候选拿到正向信号、或评审后端不可用，立即停轮，把缺口写进未完成清单，由人工决定是否降级为单点调研。预算耗尽不等于失败，但不得在无试跑证据时声称候选已被验证。',
    },
  },
  {
    key: 'w1-5',
    name: 'W1.5 实验桥接',
    description: '把实验计划变成能跑的代码并拿到结果：先搭可跑骨架，再 sanity 验证，再全量，最后做结果分析与消融。前提是已有 EXPERIMENT_PLAN。',
    skillKeys: ['rh-research-implement-feature', 'rh-experiment-bridge', 'rh-analyze-results', 'rh-ablation-planner'],
    requires: ['llm', 'python', 'filesystem'],
    contracts: {
      review: '代码评审与结果评审都用异族模型；评审只对「是否可运行、是否有结果落地」负责，不对想法好坏负责。每个环节最多 2 轮，超过则升级人工。消融环节的评审额外看一条：每条消融是否对应一个会被审稿人追问的反问，且是否已回写进计划与跟踪文件。',
      acceptance: '实现环节必须给出可执行入口与一次真实运行的日志；sanity 环节必须在小样本上跑通并记录耗时与显存；结果环节产出 EXPERIMENT_RESULTS.md（由 bridge 产出并负全责，analyze-results 只读不写），含每个实验的随机种子、轮次与指标；批量运行必须有 QUEUE_MANIFEST.json，写明 max_parallel、oom_retry、depends_on 与每作业 GPU 小时预估，且并发与总小时不超预算；消融环节的条目必须回写进 EXPERIMENT_PLAN.md 与 EXPERIMENT_TRACKER.md，不得只产一份没人读的计划文件。',
      exit: 'sanity 未通过不得进入全量；全量跑完且结果文件齐备才算完成。重试上限 3 次、OOM 重试不超过清单里的 oom_retry、累计 GPU 小时不超计划预算；任一触顶必须停下报告失败原因与未跑作业清单，不允许无限重试。结论到证据的对齐不属本工作流：需要 claim 级判定时另跑 rh-result-to-claim。',
    },
  },
  {
    key: 'w2',
    name: 'W2 自动科研循环',
    description: '评审→解析→修复→复评的自动循环，直到达标或到轮次上限。适合已有初稿/初版结果、需要反复打磨的场景，可以过夜跑。只做打磨，不负责把结果翻译成结论。',
    skillKeys: ['rh-auto-review-loop'],
    requires: ['llm'],
    // 该工作流自身的停止门就是 MAX_ROUNDS=4，插件层面的评审上限与之一致。
    stagePolicy: { maxRounds: 4, maxAttempts: 3 },
    contracts: {
      review: '停止门为三者取与：score>=6、verdict∈{ready, almost}、评审者为异族。MAX_ROUNDS=4，到上限只能 escalate，不允许把「轮次用完」当成通过。评审后端不可用时 fail-closed，不得退回同族自评。',
      acceptance: '每轮必须落盘 score、verdict、reviewer_model、reviewer_family；每轮修复必须留下改动清单；循环结束后产出 AUTO_REVIEW.md，冲突项逐条列出。待评审产物必须是已存在的初稿或初版结果——本工作流不生成初稿，也不把实验结果翻译成结论。',
      exit: '满足停止门 → 完成；达到 MAX_ROUNDS → 停轮并升级人工；评审后端不可用 → 立即停并报错。需要「结果→结论」对齐时改用 rh-result-to-claim 单独跑：它与本循环没有数据依赖，硬串在循环之后只会让两条链都失去判据。',
    },
  },
  {
    key: 'w3',
    name: 'W3 论文写作流水线',
    description: '从结论到可投递 PDF：结构规划→图表→逐节写作→编译→数字对账→改进循环→终稿对账→拒稿压测→引用核查→双盲核对→取证。需要本机 TeX。',
    // Order follows the original paper-writing pipeline: the claim audit runs once
    // before the improvement loop (so the loop fixes wrong numbers instead of
    // polishing them) and again as the mandatory submission gate; the adversarial
    // review sits before the citation checks, not after them.
    skillKeys: [
      'rh-paper-plan',
      'rh-paper-figure',
      'rh-paper-write',
      'rh-paper-compile',
      'rh-paper-claim-audit',
      'rh-auto-paper-improvement-loop',
      'rh-paper-claim-audit',
      'rh-kill-argument',
      'rh-citation-audit',
      'rh-integrity-forensics',
    ],
    requires: ['tex', 'python', 'llm', 'git'],
    contracts: {
      review: '动笔前先谈 10–20 条可检验断言，谈不拢不开写；每轮评审由异族模型执行，产出 blocking/important/minor 分档意见。改进循环最多 2 轮；拒稿压测由异族写最强拒稿理由、再由互不相邻的裁判逐点裁定；双盲核对由确定性脚本裁决，不确定即 fail-closed。',
      acceptance: '摘要中每个数字都能在结果目录找到出处；每个引用键在 .bib 中存在且元数据与网络来源一致；图表数据可从结果文件重算；编译退出码为 0 且无未定义引用；取证台账里没有未关闭的 blocking 项；数字对账跑两次（改进循环前一次定位错误、提交门一次确认没有引入新数字），两次都不得有未裁决的 fail 项。四份机器可读裁决必须齐备：PROOF_AUDIT.json、PAPER_CLAIM_AUDIT.json、CITATION_AUDIT.json、KILL_ARGUMENT.json，各自的 verdict 只能取 PASS / WARN / FAIL / NOT_APPLICABLE / BLOCKED / ERROR 六值之一。',
      exit: '出终稿的唯一判据是验证器认账，不是「人都看过了」：跑 verify_paper_audits.sh（或本插件等价校验）针对 paper/ 目录，要求退出码为 0、overall_assurance 为 accepted、四份裁决 JSON 齐备且无 FAIL / BLOCKED / ERROR、审计记录里的输入哈希重算后与当前文件一致（哈希不符即 STALE，一律阻断）、forensics gate.json 未过期。理论稿缺失 PROOF_AUDIT 时不得声称可投；非理论稿须写 NOT_APPLICABLE 并给 reason_code，留空不算。任一条件不满足即停止并列出缺口，不允许「先出稿再说」。',
    },
  },
  {
    key: 'w4',
    name: 'W4 Rebuttal 回复',
    description: '解析审稿意见、定策略、起草回复，并过 provenance / commitment / coverage 三道门，输出可直接粘贴的双版本回复。引文防伪在技能内部完成，不额外挂论文层面的引文核对。',
    // No citation-audit step: that skill audits the paper's .bib against the
    // network, while a rebuttal's own anti-fabrication duty is DBLP → CrossRef →
    // [VERIFY] inside the skill. Appending it checked the wrong artifact.
    skillKeys: ['rh-rebuttal'],
    requires: ['llm'],
    contracts: {
      review: '三重门由异族评审与用户共同裁决：provenance 要求每个论断能指回论文/审稿意见/用户确认的结果；commitment 要求每个承诺经用户批准并进台账；coverage 要求每条审稿意见都有对应回应。任一门不过即不许定稿。',
      acceptance: '产出 PASTE_READY.txt（纯文本版）与 REBUTTAL_DRAFT_rich.md（带格式版）；承诺台账里每条承诺标注「已批准 / 待批准」；覆盖表逐条列出审稿意见编号与回应位置；回复中新增的每一条文献都经过 DBLP → CrossRef → [VERIFY] 三级核验并留下记录。',
      exit: '三门全过才定稿。出现无法回溯的论断、未经批准的承诺、或未被回应的审稿意见，停止并交回用户。回复里如果需要引用论文层面引用数据的真伪，另跑 rh-citation-audit（它针对 .bib 与正文，不针对回复草稿）。',
    },
  },
  {
    key: 'w5',
    name: 'W5 Resubmit 换场重投',
    description: '把已成稿论文按「只改文本」移植到另一个会场：工作树隔离→匿名检查→内部三审计→白名单微改→拒稿压测→重新编译并出差异报告。不加实验、不改引用结论。',
    // The original resubmit-pipeline is not a chain of four skills: it runs three
    // audits in parallel inside itself (proof-checker / paper-claim-audit /
    // citation-audit --soft-only), then the whitelisted micro-edits, then its own
    // adversarial gate (which IS /kill-argument), then the final compile. Appending
    // kill-argument and paper-compile again re-ran the same two phases.
    skillKeys: ['rh-resubmit-pipeline'],
    requires: ['tex', 'llm', 'python', 'git'],
    contracts: {
      review: '改动必须落在白名单内（.tex/.bib/.sty 的文本改动）；越界即停并报告。内部三审计（proof restatement、数字对账、引文语境）全部 detect-only、零改动，其中引文核对必须用「只改句子、不改 bib」的软改口径——用会要求改 bib 的口径与白名单约束冲突。拒稿压测在内部跑一次，由异族写最强拒稿理由、再由独立裁判判定哪些能在纯文本约束下修掉、哪些必须交人。',
      acceptance: '产生 RESUBMIT_REPORT.json，含 7 态台账（每个改动文件的状态）；匿名检查无作者/单位/致谢泄漏；引用核对无非 MISMATCH 项；新会场模板编译通过；拒稿压测的裁定表里每条 critical 项都已归入「可在文本内修复」或「需人工升级」之一。',
      exit: '白名单越界、匿名泄漏、引用不一致、或编译失败，任一项出现即停止，不允许带着已知问题投出去。裁定的「需人工升级」项非空时必须先把清单交回用户，不允许自行决定投递。全部通过即完成。',
    },
  },
  {
    key: 'w6',
    name: 'W6 会议报告',
    description: '把论文变成一场报告：大纲→Beamer 与 PPTX→逐页打磨→断言审计（slides 不得引入论文没有的结论）。需要本机 TeX。',
    skillKeys: ['rh-paper-talk', 'rh-paper-slides', 'rh-slides-polish'],
    requires: ['tex', 'llm', 'filesystem'],
    contracts: {
      review: '逐页评审由异族模型执行，只判「是否清晰、是否超载、是否与论文一致」三件事；每页最多 2 轮修改。',
      acceptance: '正文字号不小于 18pt；每页要点不超过 6 行；无未替换的占位（XXX / TODO / 作者信息）；每个结论都能在论文里找到出处；讲稿与幻灯片页数一致。',
      exit: '逐页评审通过且断言审计无违规才算完成。出现「slides 引入论文没有的结论」立即回退该页并重写。',
    },
  },
  {
    key: 'w7',
    name: 'W7 证明攻坚',
    description: '长周期的数学证明：run 目录组织、跨 run 续跑、义务台账清零、必要时生成交接包升级给人或更强的模型。以天计。',
    skillKeys: ['rh-proof-orchestrator', 'rh-proof-writer', 'rh-proof-checker'],
    requires: ['llm', 'filesystem'],
    contracts: {
      review: '证明核查由异族模型执行，且必须做反例红队：先试图证伪，再确认证明。每条证明义务要么 closed，要么 blocked 并写明缺什么。',
      acceptance: '每个 run 目录含命题陈述、当前证明状态、义务台账；引用的定理必须给出出处；补步处不得留「显然」而无依据；台账无静默丢弃项。',
      exit: '义务台账清零才算完成。连续 3 轮无进展、或需要外部工具链（如 Lean 形式化）而本机不具备时，生成交接包并停止。',
    },
  },
  {
    key: 'w8',
    name: 'W8 专利撰写与递交',
    description: '从技术方案到属地递交件：现有技术检索→发明披露→权利要求→新颖性核对→具体实施方式→附图说明→说明书→审查视角复核→属地格式化。不加实验、不改技术方案。',
    // Order: the novelty check needs a claims draft, so it sits after drafting;
    // the figure descriptions produce the numbering table the specification
    // assembles; the examiner-style review comes before jurisdiction formatting so
    // a rejection-level defect is found before the filing package is produced.
    skillKeys: [
      'rh-prior-art-search',
      'rh-invention-structuring',
      'rh-claims-drafting',
      'rh-patent-novelty-check',
      'rh-embodiment-description',
      'rh-figure-description',
      'rh-specification-writing',
      'rh-patent-review',
      'rh-jurisdiction-format',
    ],
    requires: ['llm', 'filesystem', 'web'],
    contracts: {
      review: '权利要求的新颖性由异族评审承担：每条区别特征都要指出现有技术中的对应公开内容与公开日；同族或同一检索者只写建议、不改变结论。审查视角复核（rh-patent-review）必须复用审查意见表的分档结论，风险为阻断级时不得进入属地格式化。每环节最多 2 轮，超过升级人工。',
      acceptance: '检索清单不少于 10 件且每条带来源与公开日；发明披露书含必要技术特征清单与术语表；权利要求书含条数与引用关系表、并通过反模式检查；新颖性结论表每条权利要求都有 novel / anticipated / unclear 三值之一；具体实施方式含参数范围表与特征对应表；附图说明与标号对照表双向核对一致；说明书术语一致性检查表无未解决冲突；审查意见表的风险分档为阻断级的条目数为 0；属地递交件包的缺件清单为空。',
      exit: '九个环节全部 accepted 才结束。出现「阻断级风险未关闭」「标号与附图不一致」「缺件清单非空」任一项即停止，不允许带着已知缺陷递交。检索数量不足下限、或目标属地不在 CN/US/EP 之内时，先停下向用户确认属地与检索范围。',
    },
  },
  {
    key: 'survey',
    name: 'W9 自动调研（调研报告）',
    description: '从调研任务到一份可直接上报的调研报告：调研方案→材料采集→成文→评审→修订收敛→数字对账→润色人格化→双版本成品导出→循环比对与权威报告对标→自动存储新模板→按新模板重跑，默认循环 2 轮。适合政策、行业、专项工作类的调查研究，不是学术论文。',
    // 调研报告是「情况—分析—观点—建议」的体裁。关键结构决定：
    //   评审（第 5 环）之后必须有修订环节（第 6 环）把 blocking 意见变成改稿，
    //   否则评审只能产出意见、没人负责改，流程会在成文与评审之间反复而轮次失控；
    //   数字对账（第 7 环）用台账生成的 DATA_SOURCES.md 而非论文 .bib，
    //   因为调研报告通常没有 references.bib，它的核查对象是台账条目与正文数字。
    skillKeys: [
      'rh-survey-design',
      'rh-survey-collect',
      'rh-survey-write',
      'rh-review-figures',
      'rh-research-review',
      'rh-doc-revise',
      'rh-survey-cite',
      'rh-report-humanize',
      'rh-report-export',
      'rh-loop-compare',
      'rh-template-autostore',
    ],
    requires: ['llm', 'web', 'filesystem'],
    // 回退边：数字对不上台账退回补材料；修订判定材料够但分析不到位时退回到成文重写。
    stagePolicy: {
      maxRounds: 2,
      maxAttempts: 3,
      // 每环由谁签收：audit=确定性审计（机械产物，不花评审额度），
      // review=异族评审（内容产物，需要一次真实评审）。自动驾驶按这个决定验收方式。
      signers: ['audit', 'audit', 'review', 'audit', 'review', 'review', 'audit', 'review', 'audit', 'review', 'audit'],
      backEdges: [
        { from: 6, to: 2, when: '正文数字在材料台账里找不到出处，需要补采集' },
        { from: 7, to: 3, when: '润色时发现原稿本身有内容残缺或图表缺失，需要重新成文（润色不许补内容）' },
        { from: 8, to: 7, when: '两版数字或引文对不上，需要回到润色环节重写该段' },
        { from: 5, to: 3, when: '材料够但分析不到位、观点立不住或建议不可执行，需要重写成文' },
      ],
    },
    contracts: {
      review: '评审由异族模型执行，只按调研报告的标准判事：情况是否实在、分析是否见规律、观点是否立得住、建议是否可执行、比较是否到位；当对象为调研报告时还必须评审读者体验与视觉表达（一页纸执行摘要、判断式标题、章节小结、过程语言泄漏、图表标题与标注、行动卡与优先级），并执行一页纸测试与 3 分钟读者测试；证据扎实不得跳过读者体验维度。同族评审只写建议不改变阶段状态。评审意见分 blocking / important / minor 三档，blocking 必须指明是哪一段、哪一条建议、缺什么依据。评审本身只出意见与分档，改稿由第 6 环修订环节负责；blocking 未闭环时第 5 环不得 accepted。循环比对环节的原文真实性也要抽查：权威报告/综述的原文文件应来自可信来源且内容与该文献一致，逐字引文不得是编造或改写。',
      // 逐环节判据：每个环节都由它自己的验收断言判 accepted。
      acceptance: [
        '第 1 环「调研方案与提纲」判据：调研目标逐条编号且编号稳定；四条原则各自的落地做法可检查、四条齐全；每个分节都写了要回答的问题与证据清单，空节数为零；调研设想被标为待验证而非结论；报告类型（案头研究／实地调研／混合调研）与读者对象明确，写清数据来源计划（案头研究只用公开材料；实地／混合调研至少一条一手通道，含目标样本量、对象、时间与采集方式），并给出一页纸执行摘要与报告说明的骨架。全过才 accepted。签收人：确定性审计（reviewer=audit，verdictId=audit-1），提纲是机械产物不消耗评审轮次；判定记录落 verdicts/01-rh-survey-design.json。',
        '第 2 环「情况与材料采集」判据：运行模式与用户在创建时选的一致且记了 userChoice:true（reuse 保留已有语料、记 reusedFrom 与 base 且去重后总量不小于 base.uniqueCount；fresh 时旧方案被 supersedes 记录并写明理由）；检索方案不少于 6 条检索式、不少于 4 类策略、不少于 2 个通道且带时间窗与 sha256；计划内每条查询都在日志里跑过，计划外临时检索标了 exploratory 且不超过 20%；每条日志都有 reviewed>0 与 offTopic，单条跑题率超过 50% 的检索式都改写了并用 revisedBy 指向新式且改写链收敛；已证明饱和且**四条判据同时成立**——尾部每条检索式的新增量低于 min(5%×最终去重总量, 5 条)，每一类用过的策略各自收敛（其最后一条也在阈值以下），经改写后留下的检索式合并跑题率不高于 15%，已知锚点召回不低于 90%（方案里必须有 5 条以上锚点，不可得的要标 available:false 并写理由）；未用到的策略在 skippedStrategies 里逐条写明理由；终局状态写明是 saturated / exhausted-with-drift / not-saturated，若是 exhausted-with-drift 必须有 driftAcknowledgment（谁确认、为什么接受）；去重算式自洽（rawCount − uniqueCount = Σ(每组成员数−1)）且每组有规则与合并理由，同一标识符不重复；材料台账每条带来源名称与取回时间、且每条有编号并能指回是哪条检索式拿到的（编号是第 7 环对账的前提）；提纲每个问题至少一条材料或已列入证据缺口；数据表每列标注口径与单位，口径不明的单列；案例每条含主体、地点、时间；台账里没有「据了解」「相关人士称」这类无法回溯的来源；RESEARCH_METHOD.md 写明报告类型、各类来源数量、样本或覆盖范围、可外推边界与局限；实地／混合调研至少一条一手数据记录（样本量、对象、时间、采集方式、原始记录路径），案头研究则明示未设计一手通道。全过才 accepted。签收人：确定性审计（reviewer=audit，verdictId=audit-2），检索与台账是机械产物不消耗评审轮次；记录落 verdicts/02-rh-survey-collect.json。',
        '第 3 环「报告成文」判据：采用十个有标准；报告主文含封面、报告说明、目录、一页纸执行摘要（1 个决策答案 + 3–5 条带数字的关键发现 + 3 条建议）与四部分正文；每个一级／二级标题是判断句，每章开头有“本章结论”、结尾有不超过 3 条“本章小结”；正文段落默认不超过 200 字（列表／表格／引文除外）；每个数字能在台账找到出处，结论与调研目标编号一一对应；至少一处同口径横向或纵向比较并说明定位；每条建议为行动卡（为什么现在做、30／90 天首步、实施主体、依据、成本或资源、前置条件、成功指标、失败风险与停止条件、不做什么）并按 P0／P1／P2 排序，至少一条明确不做或以后做；正文不含任务号、轮次、上一版／旧版、评审或审计过程、BRIEF.md、CHART_BUDGET.json、DATA_CALIBER.md、.research 等内部文件名，内部编号只在证据表或附录；无无信息量过渡句；每章预留至少 1 个关键图位。全过才 accepted。签收人：异族评审（reviewer=异族评审:<模型名>，verdictId=review-<时间戳>），报告是内容产物，消耗评审轮次；记录落 verdicts/03-rh-survey-write.json。',
        '第 4 环「正文图表」判据：图不少于 2 张、调研报告正文主图不少于 4 张且每章至少 1 张关键图（配比公式图数低于该下限时以该下限为准，并在 CHART_BUDGET.json 记 readerFloor=true 与原因）、正文表不少于 2 张（附录的引文编号对照表不计入），Charts_N 等于图数与表数之和；Aquantity_N 恰好等于 Σ 独立性×方法数，且结论清单（含各自的 independence 与 dependsOn）与 ARGUMENT_MAP.json 完全一致（哈希比对），没有为了多配图而新增结论或调高独立性；k 落在 0.3–1.0、tolerance 落在 0.05–0.2，未触发下限时 Charts_N 落在 k×Aquantity×(1±tolerance) 内，触发下限时等于 4 并标注 floorBound；每张图表的 evidenceIds 都来自材料台账且非空，任一数值能在台账里数出来；每张图有结论式标题与至少一处关键值／变化／基准标注，主文图注表注不超过两行，长文本清单表不占主文。全过才 accepted。签收人：确定性审计（reviewer=audit，verdictId=audit-4），图表是机械产物不消耗评审轮次；记录落 verdicts/04-rh-review-figures.json。',
        '第 5 环「深度批判评审」判据：评审记录含 reviewer 与 verdict，意见分三档且每条 blocking 都指明位置与缺失依据；当对象为调研报告时，评审必须给出读者体验与视觉表达两个维度评分，并记录一页纸测试与 3 分钟读者测试结论；过程语言泄漏、缺失章节小结或行动卡缺项按 important／blocking 记；本环节 accepted 的条件是「评审已完成并产出分档意见」，不要求 blocking 已闭环——闭环是第 6 环的判据。签收人：异族评审（reviewer=异族评审:<模型名>，verdictId=review-<时间戳>）；记录落 verdicts/05-rh-research-review.json。',
        '第 6 环「修订与复评收敛」判据：每条 blocking 都有对应修订位置或明确的 escalate 理由，未处理数为零；修订只落在意见点名的位置（未被点名段落哈希不变）；复评记录含 reviewer 与逐条 closed / still-open 结论；REVISION_LOG.md 记录的轮次与插件计数一致；仍有 blocking 时不得标记完成。全过才 accepted。签收人：异族评审（reviewer=异族评审:<模型名>，verdictId=review-<时间戳>），修订稿是内容产物；记录落 verdicts/06-rh-doc-revise.json。',
        '第 7 环「数字对账」判据：台账每条都进入 DATA_SOURCES.md 且带编号，漏项数为零；正文每个数字在对账表中恰好一行；判定只取 ok / mismatch / missing 并写明依据条目编号；SURVEY_CITE_AUDIT.json 的三值计数与对账表相加一致，且记录的报告哈希可用于判断此后是否被改动。全过才 accepted。签收人：确定性审计（reviewer=audit，verdictId=audit-7），对账表是机械产物不消耗评审轮次；记录落 verdicts/07-rh-survey-cite.json。',
        '全部环节共同约束：证据缺口、未验证的判断、以及本次没做的事（含「未检索专利」）一律写进 GAPS.md，一条一段、带编号（G1、G2…）；正文只允许引用编号（如「见 G1」），不得出现「待验证问题」「不作结论」「本次未接入」「缺口补核」这类过程性自述——确定性审计会扫正文并判 fail。',
      '第 8 环「润色与人格化」判据：两份正文都落在项目根目录（路径不含 .research）；REPORT_STIFF.md 的 sha256 与动手前一致（证明原稿未被改动）；两版 Markdown 的数字多重集合与引文编号集合完全相同；章节标题与顺序一致、表格与图注数量一致；HUMANIZE_PARITY.json 的 verdict 为 ok 并记录两版 sha256；每千字模板连接词不超过八处、平均句长 18 到 36 字、十五字以内短句（不超过 20 字，按中文标点切句）占比不低于一成五；查不到具体所指的评价词残留数为零。全过才 accepted。签收人：异族评审（reviewer=异族评审:<模型名>，verdictId=review-<时间戳>），润色稿是内容产物；记录落 verdicts/08-rh-report-humanize.json。',
        '第 9 环「双版本成品导出」判据：润色稿与僵硬原稿各出 tex / pdf / docx，共六份都存在且字节数大于零、且都落在项目根目录（路径不含 .research，.research 只放工作记录），缺任一份即不通过；每份成品有封面、报告说明页、目录与页码（PDF 目录页；DOCX 目录域 TOC 与页码域 PAGE）及页眉页脚；参考文献条目总数等于带链接数加显式标注无链接数，没有静默缺链接的条目，带链接比例不低于六成；LaTeX 的 \\href 超链接命令个数、docx 的外部超链接关系数、PDF 的 URI 动作数三者都等于带链接条目数；两版的数字与引文集合一致；每版 docx 能被 python-docx 重新打开且标题数、表格数、图数一致；同一段 20 字以上在 docx 中不得重复出现 3 次及以上，空标题段落数为零。全过才 accepted。签收人：确定性审计（reviewer=audit，verdictId=audit-9），导出是机械产物不消耗评审轮次；记录落 verdicts/09-rh-report-export.json。',
        '第 10 环「循环比对与权威调研报告对标」判据：本轮对标的权威调研报告或同方向权威综述不少于 3 篇，每篇有 id、题名、年份、可访问链接或 DOI，且与 .research/loop/LOOP_STATE.json 及任务已用清单无重复（DOI、URL、规范化题名任一相同即算重复）；每篇的原文必须已实际取得并落盘（可直接下载，也可用浏览器自动化按站点流程逐步取得，含等待一段时间才显示的下载地址与 .zip 等压缩包解压；只拿到跳转页或下载页 HTML、摘要页不算原文）：.research/loop/round-<轮次>/sources/ 下有原样下载的 original 文件与从原文抽取的可读全文文本，LOOP_COMPARE.json 的 fullText 记录 originalPath、textPath、retrievedAt、chars、textSha256、originalSha256，审计复算哈希一致且抽取文本非空白字符不少于 2500（只有题名、摘要、目录或付费墙首页不算原文）；fullTextAttempts 记录本轮每一次候选尝试（成功 outcome:obtained 且带 workId，失败 outcome:failed 且写 reason），条数不超过设置页的「全文获取尝试次数上限」，入选的每篇都有 obtained 记录且没有任何 failed 候选同时被列为权威文献，拿到 3 篇可读全文前应继续换候选、只有用尽上限仍不足 3 篇才允许升级；deficiencies 与 templateDifferences 每条都带 evidence{workId,locator,quote}，quote 不少于 12 个字符且逐字出现在对应 work 的抽取全文中，三篇权威文献每篇至少被一条 evidence 引用（这是用原文比对而不是只下载）；LOOP_COMPARE.json 的 round 等于当前循环轮次，deficiencies、templateDifferences、innovationAngles、higherLevelIntegration 四个数组均非空，且每条不足落到当前报告的章节或段落；proposedTemplate 至少 3 节、每节有 title、intent、非空 argumentPath、非空 dataSources 数组、非空 argumentResult 与 visualRatio（text/figures/tables 在 0–1 且和为 1，容差 0.05），metadata 的 topics、sourceReports、applicableProblems、keywords、tags 五个字段均非空，genres 非空，analysis 含非空 overallLogic、conclusionPath 与 visualRatio，expression 含非空 frontMatter、hasExecutiveSummary、hasChapterSummary、titleStyle、pagePattern、chartStyle、recommendationStyle、sourceStyle；COMPARISON.md 与 RE_RUN_DIRECTIVE.md 已落盘；比对里没有把权威报告的原文或数据复制进模板。全过才 accepted。签收人：异族评审（reviewer=异族评审:<模型名>，verdictId=review-<时间戳>），比对结论是内容产物；记录落 verdicts/10-rh-loop-compare.json。',
        '第 11 环「自动存储新模板」判据：研究工具返回 templateId 且模板库中该模板确实存在；sections 至少 3 节且每节带非空 argumentPath、非空 dataSources 数组、非空 argumentResult 与合法 visualRatio（深度解析齐全）；topics、sourceReports、applicableProblems、keywords、tags 五个数组均非空；genres 非空；analysis 含非空 overallLogic、conclusionPath 与 visualRatio，expression 含非空 frontMatter、hasExecutiveSummary、hasChapterSummary、titleStyle、pagePattern、chartStyle、recommendationStyle、sourceStyle；模板记录带 sourceTaskId、sourceWorkflowKey、sourceRound 三个来源标记；.research/loop/round-<轮次>/TEMPLATE_STORED.json 已落盘，且 templateId 与 round 和任务记录一致；没有通过直接写 db.json 绕过工具。全过才 accepted。签收人：确定性审计（reviewer=audit，verdictId=audit-11），模板入库是机械产物不消耗评审轮次；记录落 verdicts/11-rh-template-autostore.json。',
      ].join(''),
      exit: '十一个环节全部 accepted 才结束；循环重跑时，每一轮的原始九个环节与第 10、11 环都要重新 accepted。循环上限取设置页的「循环比对轮数上限」（默认 2，范围 1–10）：第 11 环 accepted 后若累计完成的循环轮数小于上限，插件自动把原始九个环节与（还有下一轮时）第 10、11 环重置为待执行，并把刚入库的新模板挂到任务上按原有顺序重跑；到达上限后只重跑原始九个环节一次（仍然使用最后一轮入库的新模板），不再开启新一轮比对。每一轮用来对标的权威调研报告/综述都不得与 .research/loop/LOOP_STATE.json 中已用过的重复；每轮选用的原文必须取得全文并落盘到 .research/loop/round-<轮次>/sources/，只用题名、摘要或链接比对不通过（审计复算原文与抽取文本的哈希并在抽取全文中核对逐字引文）；拿不到某篇原文时按设置页的「全文获取尝试次数上限」继续换候选并把每次尝试记入 fullTextAttempts（用尽上限仍不足 3 篇才升级人工）；未入库新模板或元数据不全时第 11 环不得 accepted。第 4 环按论证量配比出图与正文表（下限两图两表，调研报告正文主图不少于 4 张且每章至少 1 张关键图，不许造数据也不许加结论凑数）；第 8 环只改表达不改事实，第 9 环把润色稿与原稿各导出为 tex / pdf / docx 共六份成品，每份有封面、报告说明、目录、页码与页眉页脚，任一份缺失、两版对不上、任一参考文献链接在某种格式里退化成纯文本、DOCX 出现同一段 20 字以上重复 3 次及以上、或存在空标题，都算未完成。出现以下任一项立即停轮并列出缺口：检索未达到饱和、检索式未冻结或与上一版不一致而未说明理由、报告里有数字找不到出处（第 7 环判 missing）、建议缺实施主体或成本、调研目标编号与结论对不上、第 6 环仍有未闭环 blocking、或四类原则有一条未被落到提纲上。第 3 环必须通过一页纸摘要测试与 3 分钟读者测试（评审记录中有结论；未通过不得 accepted）；第 9 环必须通过成品一致性检查。两类回退分别对应两类问题，不要混用：材料不够（数字无出处、案例缺主体）用 reopen 退回第 2 环补采集；材料够但分析不到位、观点立不住、建议不可执行，用 reopen 退回第 3 环重写成文（两者都计入 attempts）。第 5、6 环的两轮闭环按此执行：第 5 环评审完成即 first review（reviewRounds=1）；若有 blocking，用 reopen 把第 6 环退回重做并写明改哪条（attempts+1），改完再评审（reviewRounds=2）；此时轮次已达上限，仍有 blocking 就必须 escalate，不许自行开第三轮。第 6 环本身也要按内容产物签收（异族评审），它记录的是「blocking 是否已闭环」，不是再评一次报告全文。带出处争议属于对账问题，不要用回退绕过，走第 7 环的 fail-closed。',
    },
  },
  {
    key: 'litreview',
    name: 'W10 自动文献综述',
    description: '从综述主题到一篇可投的文献综述：范围与检索式→多源检索去重→归纳脉络→成文→正文图表→引用双盲核对→批判评审→修订收敛→润色人格化→双版本成品导出→循环比对与权威综述对标→自动存储新模板→按新模板重跑，默认循环 2 轮。产出是文献综述，不是原创论文。',
    // 综述的成败在范围与归纳：先定可复现的检索式与可判定的纳排标准，再用去重后的
    // 证据表做归纳，最后成文——引言按五条规范写，引用必须全部可核实。
    // 评审之后必须有修订环节，否则 blocking 意见没人负责变成改稿。
    skillKeys: [
      'rh-review-scope',
      'rh-research-lit',
      'rh-review-synthesize',
      'rh-review-write',
      'rh-review-figures',
      'rh-citation-crosscheck',
      'rh-research-review',
      'rh-doc-revise',
      'rh-report-humanize',
      'rh-report-export',
      'rh-loop-compare',
      'rh-template-autostore',
    ],
    requires: ['llm', 'web', 'filesystem'],
    // 综述允许两条回退：归纳发现文献不够退回检索；成文发现缺证据退回归纳；
    // 修订判定需要重写正文时退回成文。
    stagePolicy: {
      maxRounds: 2,
      maxAttempts: 3,
      // Skipping is not a documented suggestion here: the plugin rejects the action, so no
      // stage of W10 can be skipped. That also makes the earlier "skipped counts as done"
      // rule inapplicable to this workflow by construction.
      skipPolicy: 'escalates',
      signers: ['audit', 'audit', 'review', 'review', 'audit', 'audit', 'review', 'review', 'review', 'audit', 'review', 'audit'],
      backEdges: [
        { from: 3, to: 2, when: '归纳时发现某维度文献不足，需要补检索' },
      // The exit rule makes the citation verdict cover the FINAL text, so revision must be
      // able to send the work back through the blind cross-check.
      { from: 8, to: 6, when: '第 8 环按 blocking 改动了正文引文或 references.bib，必须重跑双盲核对后再导出；这次回退只重算第 6 环，不计入第 7 环的 reviewRounds，第 8 环的 attempts 不因它增加（它由改稿触发，不由评审触发）' },
        { from: 4, to: 3, when: '成文时发现某判断缺归纳依据' },
        { from: 8, to: 4, when: 'blocking 涉及章节结构或论证顺序，无法靠定点修订解决' },
        { from: 9, to: 4, when: '润色时发现原稿本身论证残缺，需要重新成文（润色不许补内容）' },
        { from: 10, to: 9, when: '两版数字或引文对不上，需要回到润色环节重写该段' },
      ],
    },
    contracts: {
      review: '评审由异族模型执行，按综述标准判事：范围与检索式是否可复现、纳排标准是否可判定、归纳是否区分了共识与分歧、引言是否守规矩、引用是否可核实、成文是否遵循本任务的结构模板。意见分 blocking / important / minor，blocking 必须指明是哪一节、缺哪类证据。第 7 环「批判评审」只负责出意见与分档，改稿由第 8 环「修订与复评收敛」负责——第 7 环 accepted 的条件是评审已完成并落盘，不要求 blocking 闭环；blocking 闭环是第 8 环的判据。轮次按环节独立计数（第 7 环 reviewRounds、第 8 环 reviseRounds，各自上限 2），不存在两环共享同一计数器的规则。循环比对环节的原文真实性也要抽查：权威综述/报告的原文文件应来自可信来源且内容与该文献一致，逐字引文不得是编造或改写。',
      // 逐环节判据：每个环节都由自己的验收断言判 accepted。
      acceptance: [
        '第 1 环「综述范围与检索式」判据：检索式可在**本环写明的数据库**上原样复现且含时间窗与同义词——数据库取自入口 databases；入口未填时固定为 arXiv、OpenAlex、Semantic Scholar 三通道，并在 SEARCH_SCOPE.json 的 databases 字段逐条列出，未列出的数据库不得出现在检索式里；“指定数据库”因此不再悬空。纳排标准每条能对着题名摘要判真假；分类维度 3 到 4 个并给出名称；预期贡献写成一句，并写明它相对于哪一类既有工作（分类来自入口与常识判断，不引用检索结果——第 1 环在第 2 环之前，不能依赖后者的产物）；「尚无综述」这类断言本环不许写，等第 2 环检索后再由第 3 环回填证据。签收人：确定性审计（reviewer=audit，verdictId=audit-1），范围界定是机械产物不消耗评审轮次；记录落 verdicts/01-rh-review-scope.json。',
        '第 2 环「多源文献检索」判据：运行模式与用户在创建时选的一致且记了 userChoice:true（reuse 保留已有语料、记 reusedFrom 与 base 且去重后总量不小于 base.uniqueCount；fresh 时旧方案被 supersedes 记录并写明理由）；检索方案不少于 6 条检索式、不少于 4 类策略、不少于 2 个通道且带时间窗与 sha256；计划内每条查询都在日志里跑过，计划外临时检索标了 exploratory 且不超过 20%；每条日志都有 reviewed>0 与 offTopic，单条跑题率超过 50% 的检索式都改写了并用 revisedBy 指向新式且改写链收敛；已证明饱和且**四条判据同时成立**——尾部每条检索式的新增量低于 min(5%×最终去重总量, 5 条)，每一类用过的策略各自收敛（其最后一条也在阈值以下），经改写后留下的检索式合并跑题率不高于 15%，已知锚点召回不低于 90%（方案里必须有 5 条以上锚点，不可得的要标 available:false 并写理由）；未用到的策略在 skippedStrategies 里逐条写明理由；终局状态写明是 saturated / exhausted-with-drift / not-saturated，若是 exhausted-with-drift 必须有 driftAcknowledgment（谁确认、为什么接受）；去重后不少于 15 条、每条带 DOI 或 arXiv id 与检索时间，同一标识只出现一次；去重算式自洽（rawCount − uniqueCount = Σ(每组成员数−1)）且每组有规则与合并理由，预印本与正式版并成一条；冲突字段并列记录。全过才 accepted。签收人：确定性审计（reviewer=audit，verdictId=audit-2），证据表是机械产物不消耗评审轮次；记录落 verdicts/02-rh-research-lit.json。',
        '全部环节共同约束：证据缺口、未验证的判断、以及本次没做的事（含「未检索专利」）一律写进 GAPS.md，一条一段、带编号（G1、G2…）；正文只允许引用编号（如「见 G1」），不得出现「待验证问题」「不作结论」「本次未接入」「缺口补核」这类过程性自述——确定性审计会扫正文并判 fail。',
      '第 3 环「归纳与脉络」判据：产出 ARGUMENT_MAP.json（每条结论含 id、一句话结论、evidenceIds、dependsOn、independence、methods），它与 SYNTHESIS.md 一并落盘，是第 5 环唯一的比对来源；每条文献至少落在一个分类维度；共识条目至少挂三篇独立文献（不足者已降级表述）；每个分歧给出双方代表文献与可能来源差异；每个空白区分「没人做」与「没做成」；每个维度有一句可被反驳的判断句。签收人：异族评审（reviewer=异族评审:<模型名>，verdictId=review-<时间戳>），归纳结论是内容产物；记录落 verdicts/03-rh-review-synthesize.json。',
        '第 4 环「综述成文」判据：引言遵守五条规范（不得出现首创/首次/填补空白/领先水平等自我评语，不得出现才疏学浅/恳请指正等客套话，不与摘要雷同）；每个结论句都挂引文编号；小节标题沿用第 1 环的分类维度名。签收人：异族评审（reviewer=异族评审:<模型名>，verdictId=review-<时间戳>），综述正文是内容产物；记录落 verdicts/04-rh-review-write.json。',
        '第 5 环「正文图表」判据：图不少于 2 张、正文表不少于 2 张（附录的引文编号对照表不计入），Charts_N 等于图数与表数之和；Aquantity_N 恰好等于 Σ 独立性×方法数，且结论清单（含各自的 independence 与 dependsOn）与 ARGUMENT_MAP.json 完全一致（哈希比对），没有为了多配图而新增结论或调高独立性或论证方式；k 落在 0.3–1.0、tolerance 落在 0.05–0.2，未触发下限时 Charts_N 落在 k×Aquantity×(1±tolerance) 内，触发下限时等于 4 并标注 floorBound；每张图有编号、一句话结论、N、数据来源与检索时间，每张表有编号、一句话结论与文献数；每张图表在正文至少被引用一次且引用处给结论；每张图表的 evidenceIds 都来自证据表且非空，任一数值都能在证据表里数出来；结论清单与第 3 环产出的 ARGUMENT_MAP.json 哈希一致（本环只读，不重新生成，避免自指）。可渲染性用确定性检查代替目视：PDF 或 SVG 里内嵌的字体必须包含正文与轴标签用到的全部字符（脚本用 fontTools/字符覆盖检查，缺字形即 fail），最小字号不低于 7pt，轴标签字数不超过 40。全过才 accepted。签收人：确定性审计（reviewer=audit，verdictId=audit-5），图表是机械产物不消耗评审轮次；记录落 verdicts/05-rh-review-figures.json。',
        '第 6 环「引文双盲核对」判据：给出三值裁决且无未裁决 MISMATCH；每条引用信息完整或已标待补。**裁决必须覆盖引用集合的最终状态**：CITATION_AUDIT.json 记下被核对的 references.bib 的 sha256、以及正文里引文编号集合的哈希。第 8 环改稿只要改动引文或 bib，必须在第 8 环之后重跑本环（回退边 8→6）；第 9 环只改表达、不许增删引用或改动 bib（HUMANIZE_PARITY.json 必须证明两版引文编号集合与 bib 哈希一致），因此第 9 环不会让本裁决失效；若第 9 环违反这一条，第 10 环判 fail 并要求回退第 6 环。任一未裁决项即不得 accepted。签收人：确定性审计（reviewer=audit，verdictId=audit-6），三值裁决是机械产物不消耗评审轮次；记录落 verdicts/06-rh-citation-crosscheck.json。',
        '第 7 环「批判评审」判据：评审记录含 reviewer 与 verdict、意见分三档、每条 blocking 指明位置与缺失证据；本环节 accepted 的条件是「评审已完成并产出分档意见」，不要求 blocking 已闭环——闭环是第 8 环的判据。签收人：异族评审（reviewer=异族评审:<模型名>，verdictId=review-<时间戳>）；记录落 verdicts/07-rh-research-review.json。',
        '第 8 环「修订与复评收敛」判据：每条 blocking 都有对应修订位置或明确 escalate 理由，未处理数为零；修订只落在意见点名的位置（未被点名段落哈希不变）；复评含 reviewer 与逐条 closed / still-open 结论；REVISION_LOG.md 记录的轮次与插件计数一致；仍有 blocking 时不得标记完成。签收人：异族评审（reviewer=异族评审:<模型名>，verdictId=review-<时间戳>），修订稿是内容产物；记录落 verdicts/08-rh-doc-revise.json。',
        '第 9 环「润色与人格化」判据（输入是第 8 环通过后的定稿；W10 没有独立的数字对账环节，数字与引文的可核对性由第 2 环证据表、第 3 环 ARGUMENT_MAP.json 与第 6 环 CITATION_AUDIT 共同承担，本环只做前后一致性比对）：两份正文都落在项目根目录（路径不含 .research）；REPORT_STIFF.md 的 sha256 与动手前一致；两版 Markdown 的数字多重集合与引文编号集合完全相同；章节标题与顺序一致、表格与图注数量一致；HUMANIZE_PARITY.json 的 verdict 为 ok 并记录两版 sha256；每千字模板连接词不超过八处（词表固定为：首先/其次/再次/最后/综上所述/总而言之/值得注意的是/不难发现/众所周知/换言之/与此同时/此外/因此/从而/进而）、平均句长 18 到 36 字（按中文标点切句）、短句占比不低于一成五；评价词残留数为零（词表固定为：首创/首次/填补空白/国际领先/国内领先/重大突破/具有里程碑意义/毫无疑问/显著优于）。两张词表按工作流契约固定，不由本环节自定义，计数因此可复现；HUMANIZE_PARITY.json 需记下所用词表版本。全过才 accepted。签收人：异族评审（reviewer=异族评审:<模型名>，verdictId=review-<时间戳>），润色稿是内容产物；记录落 verdicts/09-rh-report-humanize.json。',
        '第 10 环「双版本成品导出」判据：两版各出 tex / pdf / docx 共六份都存在且字节数大于零、且都落在项目根目录（路径不含 .research，.research 只放工作记录），缺任一份即不通过；参考文献条目总数等于带链接数加显式标注无链接数，带链接比例不低于六成；LaTeX 的接班命令个数、docx 的外部超链接关系数、PDF 的 URI 动作数三者都等于带链接条目数；两版数字与引文集合一致；每版 docx 能被重新打开且标题数与表格数一致。全过才 accepted。签收人：确定性审计（reviewer=audit，verdictId=audit-10），导出是机械产物不消耗评审轮次；记录落 verdicts/10-rh-report-export.json。',
        '第 11 环「循环比对与权威综述对标」判据：本轮对标的权威综述或同方向权威调研报告不少于 3 篇，每篇有 id、题名、年份、可访问链接或 DOI，且与 .research/loop/LOOP_STATE.json 及任务已用清单无重复（DOI、URL、规范化题名任一相同即算重复）；每篇的原文必须已实际取得并落盘（可直接下载，也可用浏览器自动化按站点流程逐步取得，含等待一段时间才显示的下载地址与 .zip 等压缩包解压；只拿到跳转页或下载页 HTML、摘要页不算原文）：.research/loop/round-<轮次>/sources/ 下有原样下载的 original 文件与从原文抽取的可读全文文本，LOOP_COMPARE.json 的 fullText 记录 originalPath、textPath、retrievedAt、chars、textSha256、originalSha256，审计复算哈希一致且抽取文本非空白字符不少于 2500（只有题名、摘要、目录或付费墙首页不算原文）；fullTextAttempts 记录本轮每一次候选尝试（成功 outcome:obtained 且带 workId，失败 outcome:failed 且写 reason），条数不超过设置页的「全文获取尝试次数上限」，入选的每篇都有 obtained 记录且没有任何 failed 候选同时被列为权威文献，拿到 3 篇可读全文前应继续换候选、只有用尽上限仍不足 3 篇才允许升级；deficiencies 与 templateDifferences 每条都带 evidence{workId,locator,quote}，quote 不少于 12 个字符且逐字出现在对应 work 的抽取全文中，三篇权威文献每篇至少被一条 evidence 引用（这是用原文比对而不是只下载）；LOOP_COMPARE.json 的 round 等于当前循环轮次，deficiencies、templateDifferences、innovationAngles、higherLevelIntegration 四个数组均非空，且每条不足落到当前综述的章节或段落；proposedTemplate 至少 3 节、每节有 title、intent、非空 argumentPath、非空 dataSources 数组、非空 argumentResult 与 visualRatio（text/figures/tables 在 0–1 且和为 1，容差 0.05），metadata 的 topics、sourceReports、applicableProblems、keywords、tags 五个字段均非空，genres 非空，analysis 含非空 overallLogic、conclusionPath 与 visualRatio，expression 含非空 frontMatter、hasExecutiveSummary、hasChapterSummary、titleStyle、pagePattern、chartStyle、recommendationStyle、sourceStyle；COMPARISON.md 与 RE_RUN_DIRECTIVE.md 已落盘；比对里没有把权威综述的原文或数据复制进模板。全过才 accepted。签收人：异族评审（reviewer=异族评审:<模型名>，verdictId=review-<时间戳>），比对结论是内容产物；记录落 verdicts/11-rh-loop-compare.json。',
        '第 12 环「自动存储新模板」判据：研究工具返回 templateId 且模板库中该模板确实存在；sections 至少 3 节且每节带非空 argumentPath、非空 dataSources 数组、非空 argumentResult 与合法 visualRatio（深度解析齐全）；topics、sourceReports、applicableProblems、keywords、tags 五个数组均非空；genres 非空；analysis 含非空 overallLogic、conclusionPath 与 visualRatio，expression 含非空 frontMatter、hasExecutiveSummary、hasChapterSummary、titleStyle、pagePattern、chartStyle、recommendationStyle、sourceStyle；模板记录带 sourceTaskId、sourceWorkflowKey、sourceRound 三个来源标记；.research/loop/round-<轮次>/TEMPLATE_STORED.json 已落盘，且 templateId 与 round 和任务记录一致；没有通过直接写 db.json 绕过工具。全过才 accepted。签收人：确定性审计（reviewer=audit，verdictId=audit-12），模板入库是机械产物不消耗评审轮次；记录落 verdicts/12-rh-template-autostore.json。',
      ].join(''),
      exit: '十二个环节全部 accepted 才结束（完成态只有这一个定义）；循环重跑时，每一轮的原始十个环节与第 11、12 环都要重新 accepted。循环上限取设置页的「循环比对轮数上限」（默认 2，范围 1–10）：第 12 环 accepted 后若累计完成的循环轮数小于上限，插件自动把原始十个环节与（还有下一轮时）第 11、12 环重置为待执行，并把刚入库的新模板挂到任务上按原有顺序重跑；到达上限后只重跑原始十个环节一次（仍然使用最后一轮入库的新模板），不再开启新一轮比对。每一轮用来对标的权威综述/调研报告都不得与 .research/loop/LOOP_STATE.json 中已用过的重复；每轮选用的原文必须取得全文并落盘到 .research/loop/round-<轮次>/sources/，只用题名、摘要或链接比对不通过（审计复算原文与抽取文本的哈希并在抽取全文中核对逐字引文）；拿不到某篇原文时按设置页的「全文获取尝试次数上限」继续换候选并把每次尝试记入 fullTextAttempts（用尽上限仍不足 3 篇才升级人工）；未入库新模板或元数据不全时第 12 环不得 accepted。本工作流 stagePolicy.skipPolicy 为 escalates：**skip 动作会被插件直接拒绝**（硬约束，不依赖文档约定），所以不存在「授权后跳过」这条路径，第 6 环引文核对与第 10 环成品导出因此不可能被跳过；确实做不下去只能 escalate，由人 resolve。第 8 环改稿后必须重跑第 6 环，第 10 环以重跑后的 CITATION_AUDIT 为准；第 5 环按论证量配比出图与正文表（下限两图两表，不许造数据也不许加结论凑数）、第 9 环只改表达不改事实、第 10 环把润色稿与原稿各导出为 tex / pdf / docx 共六份，任一份缺失、两版对不上、或任一参考文献链接退化成纯文本，都算未完成。出现任一项即停止：检索未达到饱和、检索式未冻结或与上一版不一致而未说明理由、纳排标准不可判定、去重后文献少于下限、正文没有任何图或表、引言出现自我评价或客套话、存在未挂引文的结论句、引用核对有未裁决项、第 8 环仍有未闭环 blocking、或存在编造文献与数据的迹象。三类签收人里，确定性审计与异族评审用于常规签收；用户签收（类别③）只在 escalate 后人工解锁时使用，正常十二环不使用它——这样它既不形同虚设，也不会挡住自动运行。三类回退分别对应三类问题：文献不够用 reopen 退回第 2 环补检索；缺归纳依据退回第 3 环；blocking 涉及章节结构或论证顺序时退回第 4 环重写（都计入 attempts）。轮次记账只有一种口径：每个环节各自计数。第 7 环每被评审一次，本环 reviewRounds 加一（上限 2）；第 8 环每被退回重做一次，本环 attempts 加一（上限 3）。第 8 环改完后再进第 7 环复评，算第 7 环的第二轮，而不是第 8 环的轮次。任一处到上限仍有 blocking 必须 escalate，不许自行开第三轮。引用真实性不允许用回退或改写绕过——任何不确定的引用一律 fail-closed 并 escalate 交人工。',
    },
  },
  {
    key: 'wiki',
    name: 'Research Wiki 知识库维护',
    description: '不是独立流水线，而是横切服务：把论文、想法、实验、结论沉淀成可检索、可校验的结构化知识库，供其他工作流读写。',
    skillKeys: ['rh-research-wiki', 'rh-wiki-enrich'],
    requires: ['filesystem', 'web'],
    contracts: {
      review: '结构 lint 与覆盖率检查由确定性规则执行，不依赖模型：目录是否符合约定、条目是否有 frontmatter、是否存在孤立节点。',
      acceptance: '每个条目的 frontmatter 含 id、标题、来源、日期；每个 claim 至少连到一个 experiment；图中无孤立节点；补全的章节都带来源，且不删除已有内容。',
      exit: 'lint 与覆盖率检查通过即完成。出现无可追溯来源的条目时停止补全，先要求补来源。',
    },
  },
  {
    key: 'wm',
    name: 'W M Meta-Optimize 工具自改进',
    description: '读取使用遥测，产出对技能与默认参数的改进提案；经人工批准后由特权落地门写入，并在真实差异上重跑陪审。',
    skillKeys: ['rh-meta-optimize', 'rh-meta-apply'],
    requires: ['filesystem', 'llm'],
    contracts: {
      review: '优化者只读、只提案，没有任何写入权限；落地由 meta-apply 承担，且必须在真实 staged diff 上重跑跨模型陪审，不采信提案自带的 verdict。',
      acceptance: '提案必须引用具体遥测证据（哪个技能失败几次、哪些参数被反复覆盖）；diff 逐条可解释；落地前有人工批准记录；重跑陪审的结论落盘。',
      exit: '人工批准 + 陪审通过 → 落地并结束。任一步缺失即停在提案阶段，不允许自动落地。',
    },
  },
]

/**
 * 每个工作流的入口入参。
 *
 * 首环节的技能正文写的是「输入契约」，那条契约默认上游已经产出过东西；但用户从
 * 工作流这里起步时，上游并不存在。这里把首环节真正需要用户提供的东西显式声明出来，
 * 向导据此提问，服务端据此校验，并落成 <研究文件夹>/.research/BRIEF.md 供首环节读。
 *
 * 字段：key 存值用的名字；label 给用户看的字段名；hint 说明该填什么；
 * required 为 true 时未填不许创建任务；placeholder 是输入框提示。
 *
 * 两类东西不在这里声明，因为它们各有专门控件，写两份就会出现同一个问题问两遍：
 * 「结构模板」是向导里的下拉框（从模板库里选一套），「上传模板或范文」是向导里的
 * 文件选择窗口（选完立刻按同一套解析器取出章节骨架并选上）。二者最终都落到
 * task.templateId / task.template，与这里的入口项是平行的两条路。
 *
 * patentScan 在向导里渲染成开关，取值仍然是「需要」/「不需要」——技能正文按 BRIEF
 * 里的这个字符串判断，所以数据格式不随界面控件变化。
 */
export const ENTRY_INPUTS = {
  survey: [
    { key: 'topic', label: '调研问题或方向', hint: '这次要弄清什么。一句话即可，后面由调研方案环节展开成提纲。', required: true, placeholder: '例如：某市社区养老服务设施的使用率与堵点' },
    { key: 'goals', label: '调研目标', hint: '要回答的具体问题，用分号分隔。这些目标会被编号，最终报告的结论要一一对应。', required: true, placeholder: '例如：摸清闲置现状；找出主要堵点；提出三条可落地建议' },
    { key: 'vision', label: '调研设想', hint: '你对这次调研的大致设想，含初步判断与想走的路径。它会被当作待验证的假设，不会直接当结论。', required: true },
    { key: 'principles', label: '调研原则', hint: '四选一或多选，用分号分隔：领导关心原则（对准决策者当前要定的事）、中心工作原则（服务当前中心工作）、解决问题原则（落到能提建议的层面）、前瞻性原则（给趋势不只复述现状）。', required: true, placeholder: '例如：领导关心原则；解决问题原则' },
    { key: 'keywords', label: '关键词与同义词', hint: '选填。给出能提高检索命中率的词。', required: false },
    { key: 'window', label: '时间窗', hint: '选填。数据与材料的时间范围，默认近三年。', required: false },
    { key: 'reportType', label: '报告类型', hint: '选填。案头研究 / 实地调研 / 混合调研；不填按案头研究处理。案头研究只用公开材料且结论不外推；实地调研或混合调研至少要有一条一手数据通道（访谈、问卷、岗位或薪酬数据等）。决定结论口吻与是否必须有一手数据。', required: false, placeholder: '案头研究 / 实地调研 / 混合调研' },
    { key: 'audience', label: '读者对象', hint: '选填。这份报告给谁看：决策领导 / 业务部门 / 外部读者；决定摘要详略与行文口气。', required: false, placeholder: '例如：决策领导' },
    {
      key: 'patentScan',
      label: '是否检索专利',
      hint: '选填。打开后本轮的采集环节会额外查专利与标准并产出 PATENTS.md。题目涉及产业侧、技术路线、企业布局时应当打开；政策类纯民生调研保持关闭即可。关闭时按「不需要」处理，并在 GAPS.md 记明本次未查专利。',
      required: false,
    },
  ],
  litreview: [
    { key: 'topic', label: '综述主题/问题与研究领域', hint: '写清综述要回答什么问题、落在哪个研究领域。领域越明确，过滤越准。', required: true, placeholder: '例如：大语言模型在代码生成任务上的评估方法' },
    { key: 'purpose', label: '写作目的', hint: '用分号分隔，可写多个。它会影响取舍：给决策者看偏应用与效果，学术综述偏方法与证据强度。', required: true, placeholder: '例如：梳理方法脉络；指出尚未解决的空白' },
    { key: 'keywords', label: '关键词与同义词', hint: '选填。中英文与常用缩写都给上，会直接影响检索式质量。', required: false },
    { key: 'scope', label: '学科范围与时间范围', hint: '选填。例如「材料化学；2015-2026」。', required: false },
    {
      key: 'databases',
      label: '检索数据库',
      hint: '选填。列出要用的数据库或索引，分号分隔，例如「arXiv；OpenAlex；Semantic Scholar」。不填则固定为这三个内置通道——第 1 环的「检索式可在指定数据库原样复现」以这里（或默认三通道）为准，不再悬空。',
      required: false,
      placeholder: '例如：arXiv；OpenAlex；Semantic Scholar',
    },
    {
      key: 'patentScan',
      label: '是否检索专利',
      hint: '选填。打开后检索环节会额外查专利并产出 PATENTS.md。综述落到应用侧、或要判断技术是否已被工业界占位时应当打开；纯方法学研究保持关闭，并在 GAPS.md 记明。',
      required: false,
    },
  ],
  w1: [
    { key: 'topic', label: '研究问题或方向', hint: '一句话说明你想弄清什么。可以是模糊方向，本工作流负责把它收敛成选题。', required: true, placeholder: '例如：离散扩散语言模型的因子化缺口' },
    { key: 'keywords', label: '关键词与同义词', hint: '选填。给了能提高检索命中率。', required: false, placeholder: '例如：discrete diffusion, masked LM, factorization gap' },
    { key: 'venue', label: '目标会场', hint: '选填。影响证据数量下限与后续写作规范。', required: false, placeholder: '例如：NeurIPS 2026' },
    { key: 'window', label: '时间窗', hint: '选填。默认近三年。', required: false, placeholder: '例如：2023-2026' },
  ],
  'w1-5': [
    { key: 'method', label: '方法描述', hint: '要落地的方法。若已跑过 W1，直接指到那次的 EXPERIMENT_PLAN.md 也可以。', required: true },
    { key: 'repo', label: '代码仓路径', hint: '本机绝对路径。没有现成仓库时写明「新建」，并给出期望目录。', required: true, placeholder: '例如：F:\\work\\my-method' },
    { key: 'entryCommand', label: '目标入口命令', hint: '选填。例如 python train.py --config base.yaml。', required: false },
    { key: 'sample', label: '最小可跑输入样例', hint: '选填。sanity 阶段要用的小样本数据路径。', required: false },
  ],
  w2: [
    { key: 'target', label: '待评审产物路径', hint: '要打磨的那份东西：论文初稿、章节草稿、结果报告，给文件或目录的绝对路径。本工作流只负责评审与修改，不替你写初稿。', required: true, placeholder: '例如：F:\\work\\paper\\main.tex' },
    { key: 'reviewBackend', label: '评审后端', hint: '选填。默认用当前可用的异族模型；要指定就写模型名。', required: false },
    { key: 'phase', label: '当前阶段', hint: '选填。draft 或 submission，影响判据严格度。', required: false, placeholder: 'draft' },
    { key: 'maxRounds', label: '轮次上限', hint: '选填。默认 4，到上限只升级不写成通过。', required: false },
  ],
  w3: [
    { key: 'results', label: '结果目录', hint: '正文每个数字都要能从这里的文件找到出处，所以必须给。', required: true, placeholder: '例如：F:\\work\\results' },
    { key: 'venue', label: '目标会场', hint: '决定模板、篇幅上限与格式规范。', required: true, placeholder: '例如：ICLR 2027' },
    { key: 'claims', label: '结论清单', hint: '选填。不给就先由数字与图表反推，但会多一轮确认。', required: false },
    { key: 'pageLimit', label: '篇幅上限', hint: '选填。按会场规定填，例如 9 页正文。', required: false },
  ],
  w4: [
    { key: 'reviews', label: '审稿意见原文', hint: '把审稿意见粘进来，或给出文件路径。缺这段文本本工作流不会开始。', required: true },
    { key: 'paper', label: '论文终稿', hint: '回复里每个论断都要能指回它，所以必须给。', required: true, placeholder: '例如：F:\\work\\paper\\main.pdf' },
    { key: 'pageLimit', label: '回复篇幅上限', hint: '选填。按会场规定填。', required: false },
  ],
  w5: [
    { key: 'source', label: '原稿目录', hint: '原会场那份成稿的目录，必须含 main.tex 与 references.bib。原稿不会被改动，会复制到新目录再改。', required: true, placeholder: '例如：F:\\work\\paper-neurips' },
    { key: 'targetVenue', label: '目标会场', hint: '要投到哪个会场，决定模板与匿名要求。', required: true, placeholder: '例如：ICML 2027' },
    { key: 'whitelist', label: '改动白名单', hint: '选填。默认只允许 .tex、.bib、.sty 的文本改动；给出路径则按你的清单。', required: false },
  ],
  w6: [
    { key: 'paper', label: '成稿论文', hint: '要从哪篇论文做报告，给 PDF 或 LaTeX 源。', required: true },
    { key: 'minutes', label: '报告时长（分钟）', hint: '决定页数与每页时长分配。', required: true, placeholder: '例如：15' },
    { key: 'audience', label: '听众背景', hint: '选填。同领域还是跨领域，影响铺垫多少。', required: false, placeholder: '同领域' },
    { key: 'anonymous', label: '是否匿名评审场景', hint: '选填。是则检查作者与单位泄漏。', required: false },
  ],
  w7: [
    { key: 'statement', label: '证明目标陈述', hint: '要证的命题，写清假设与结论。这条会被冻结，中途改命题等于重开。', required: true, placeholder: '例如：设 A 为对称正定矩阵，则 …' },
    { key: 'runDir', label: '续跑用的 run 目录', hint: '选填。接着上次跑就填那个 run 目录；全新开始留空。', required: false },
  ],
  w8: [
    { key: 'invention', label: '技术方案要点', hint: '发明点、要解决的技术问题、关键特征。零散材料也可以，后续环节会整理。', required: true },
    { key: 'jurisdiction', label: '目标属地', hint: 'CN、US、EP 之一。决定格式与递交件包。', required: true, placeholder: 'CN' },
    { key: 'window', label: '检索时间窗', hint: '选填。现有技术检索的时间范围。', required: false },
    { key: 'minPriors', label: '现有技术数量下限', hint: '选填。默认 10 件。', required: false },
  ],
  wiki: [
    { key: 'material', label: '待入库材料', hint: '选填。论文、想法、实验记录、结论的来源路径；留空则只做建库与结构初始化。', required: false },
    { key: 'root', label: '知识库根目录', hint: '选填。默认研究文件夹下的 research-wiki/。', required: false },
  ],
  wm: [
    { key: 'logs', label: '事件日志路径', hint: '选填。默认 .research/meta/events.jsonl。日志不存在时本工作流会先教你如何开启采集，不会假装没有改进空间。', required: false },
    { key: 'window', label: '统计时间窗', hint: '选填。默认近 30 天。', required: false },
    { key: 'lessons', label: '用户的经验、总结与教训', hint: '从调试任务的批改栏整理而来：待改进的工作流、涉及技能、每条教训及其来源批注。由插件自动填写。', required: false },
    { key: 'targets', label: '待改进对象', hint: '选填。要改的工作流与技能 key，逗号分隔。留空时由本工作流从教训里自行判断。', required: false },
  ],
}

/**
 * 首环节的输入要么由用户给（entryInputs），要么来自上一次运行（续跑）。
 * `continuesFrom` 写明这个工作流经常接着谁跑，供 UI 提示，不参与校验。
 */
const CONTINUATION = {
  'w1-5': '常接着 W1 跑：可直接指到 W1 产出的 EXPERIMENT_PLAN.md',
  w2: '常接着 W1.5 或 W3 的初稿跑：target 指向那份初稿即可',
  w3: '常接着 W1.5 的结果目录跑：results 指向那份结果',
  w4: '常接着 W3 的投稿跑：paper 指向投出去的那份',
  w5: '常接着 W3 或 W4 的成稿跑：source 指向已成稿目录',
  w6: '常接着 W3 的终稿跑：paper 指向 main.pdf',
  survey: '常单独使用；若已有前期材料，可先跑一次 rh-research-lit 把文献底子铺好',
  litreview: '常接着 W1 或 W9 跑：把已有检索结果指过来可省一次检索',
}

/**
 * 每个工作流共用的「判定与计数协议」。
 *
 * 契约里会写「每环节最多 2 轮」「全部 accepted 才结束」这类话；如果不同时说明
 * 谁来判、判据是什么、计数记在哪、回退与升级怎么触发，这些句子在实现上无法裁定，
 * 执行时只能靠口头声称。这一段把协议固定下来，并追加到每个工作流的 review /
 * acceptance / exit 三段契约后面，保证 13 条工作流口径一致。
 */
const STAGE_PROTOCOL = {
  review: [
    '判定主体与记录位置（由插件执行，不采信口头声称）：每个环节的 accepted 必须同时满足两件事——确定性审计通过（artifact-exists、artifact-fresh、summary-present、numbers-traceable、skill-assertions 五项检查，逐项绑定该环节自己声明的验收断言），以及一次携带 reviewer 与 verdict 的签收记录；只有审计没有签收、或只有签收没有审计，都不能 accepted。',
    // 这一条是「谁签收」的答案：accept 接口强制要求 reviewer 与 verdictId，
    // 所以必须按产物类型明确该填什么，否则前几个环节的 accepted 无法执行。
    '签收人按产物类型分三类，被签收的环节必须能对应到其中一类：① 机械可判产物（提纲、台账、清单、对账表、裁决 JSON）由确定性审计签收，reviewer 填 audit，verdictId 填该环节的审计标识（形如 audit-<环节序号>），这类环节不消耗评审轮次；② 内容产物（报告正文、综述正文、修订稿）由异族评审签收，reviewer 填「异族评审:<模型名>」，verdictId 填评审 trace 标识（形如 review-<时间戳>），这类环节消耗评审轮次；③ 需要人定的产物（调研口径、综述范围、是否接受已知风险）由用户签收，reviewer 填 user:<确认记录编号>，verdictId 填同一条确认记录。一个环节属于哪一类，以它自己的判据在「逐环节判据」里的标注为准，未标注即视为契约不完整。',
    '每环节的判据就是该环节的验收断言，不是工作流级的一句话概括；工作流级 acceptance 只在多条断言互相冲突时作为兜底。工作流级的验收标准只适用于内容产物环节，不得套用到提纲、台账这类机械产物上。',
    '判定记录固定落在 <研究文件夹>/.research/verdicts/<环节序号>-<技能key>.json，评审原始回答落在 .research/traces/review-*.json，每次门禁判定追加到 .research/gate.log.jsonl。',
    '评审轮次由插件记在任务的环节计数器 reviewRounds，上限 maxRounds（默认 2，W2 为 4）；超过上限再调用评审会被直接拒绝并提示升级，不由执行者自行计数。轮次只记在「内容产物」环节上；机械产物环节用审计签收，不占用轮次预算。',
  ].join(''),
  acceptance: [
    '每个环节被 accepted 时，verdicts 目录下必须有对应文件，且其中的 verdict 与 gate.log.jsonl 的 accept 记录一致；缺任一即视为该环节未验收。',
    '环节若因评审不过被重做，重做次数记在 attempts（上限 maxAttempts，默认 3），并写入 gate.log.jsonl 的 reopen 记录。',
  ].join(''),
  exit: [
    // One definition of done, with skipping decided by a machine-readable policy rather than
    // by prose that can contradict itself: 'counts' (default) lets a skipped stage count as
    // done; 'escalates' makes the skip action itself fail, so a skipped stage cannot exist.
    '结束条件按环节状态机械判定：完成态只有一种——全部环节 status 均为 accepted。skipped 是否计入完成由 stagePolicy.skipPolicy 决定：取 counts（默认）时 skipped 视同通过；取 escalates 时插件会直接拒绝 skip 动作（见 accept_stage 的 skip 分支），因此该工作流不可能出现 skipped 环节。除此之外，存在 done 未 accepted、escalated、failed、pending，或在 counts 策略之外的任何 skipped，都不得声明完成。',
    // 「最多 N 轮」要落地成可执行序列，否则只是句子。
    '评审→修订→复评这两轮怎么跑：内容产物环节完成后调用 review 得到第一轮意见（reviewRounds=1）；若存在 blocking，用 reopen 把该环节退回重做并写明要改什么（attempts+1），改完再次 review（reviewRounds=2）；若仍有 blocking，此时 reviewRounds 已达上限，继续调用 review 会被插件拒绝，必须 escalate。每一次 reopen 与 review 都写进 gate.log.jsonl，轮次与重做次数以插件记录为准，不采信执行者自述。',
    '回退是显式动作：要退回上一环节重做，调用 reopen 并写明理由（计入 attempts）；口头「退回」不算，超过 maxAttempts 必须升级人工。',
    '升级是显式动作：连续 maxRounds 轮评审仍不过、或 attempts 超限、或缺关键输入无法继续时，调用 escalate 把该环节置为 escalated 并写理由；此时流程在该环节暂停，必须由人调用 resolve 处理（解决后回到 running 或直接 done）才能推进，插件会拒绝在被升级的环节上继续开工或验收。',
  ].join(''),
}

/** 把协议追加进三段契约，保留各工作流自己的具体条款。 */
function withProtocol(workflow) {
  const contracts = workflow.contracts ?? {}
  return {
    ...workflow,
    // 默认策略对所有工作流生效；个别工作流（如 W2）可覆盖。
    stagePolicy: (() => {
      const declared = workflow.stagePolicy ?? {}
      const keys = Array.isArray(workflow.skillKeys) ? workflow.skillKeys : []
      // Compute the default first: spreading `declared` afterwards would otherwise
      // let an explicit list win, and spreading it before would let the default win.
      // Only an explicit 'review' entry asks for a paid review; everything else is
      // signed by the deterministic audit.
      const signers = Array.isArray(declared.signers) && declared.signers.length === keys.length
        ? declared.signers.map(signer => (signer === 'review' ? 'review' : 'audit'))
        : keys.map(() => 'audit')
      return {
        maxRounds: Number(declared.maxRounds) > 0 ? Number(declared.maxRounds) : 2,
        maxAttempts: Number(declared.maxAttempts) > 0 ? Number(declared.maxAttempts) : 3,
        ...declared,
        signers,
      }
    })(),
    contracts: {
      review: [String(contracts.review ?? ''), STAGE_PROTOCOL.review].filter(Boolean).join('\n\n'),
      acceptance: [String(contracts.acceptance ?? ''), STAGE_PROTOCOL.acceptance].filter(Boolean).join('\n\n'),
      exit: [String(contracts.exit ?? ''), STAGE_PROTOCOL.exit].filter(Boolean).join('\n\n'),
    },
  }
}

export const WORKFLOWS = BASE_WORKFLOWS.map(workflow => withProtocol({
  ...workflow,
  entryInputs: ENTRY_INPUTS[workflow.key] ?? [],
  continuesFrom: CONTINUATION[workflow.key] ?? '',
}))
