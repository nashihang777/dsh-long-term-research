// 10 个默认工作流（设计文档 §5.11）。纯数据模块，无 import、无副作用。
// 每个工作流的三份契约（review / acceptance / exit）会被启动校验逐条检查，
// 所以写得越具体越好：谁裁决、几轮、产物是什么、什么时候必须停。

export const WORKFLOWS = [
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
