# 技能清单规范（90 条，权威）

本文件是 `lib/seed/skills-*.js` 的唯一事实来源。字段与取值必须与本表一致；
分组条数固定为 **core 13 / search 15 / audit 10 / experiment 9 / writing 14 / patents 10 / talks 3 / meta 6 / optional 1 = 81**。

字段：
- `key`：`rh-` 前缀 + 小写连字符（表格给出的是去掉 `rh-` 的部分）
- `category`：九组之一
- `requires`：`web` / `llm` / `filesystem` / `tex` / `python` / `lean` / `git`（可多值；无额外依赖写 `['none']`）
- `recommended`：★ 机制技能为 true（共 10 条：auto-review-loop、research-pipeline、paper-writing、meta-apply、meta-optimize、citation-crosscheck、integrity-forensics、proof-orchestrator、experiment-bridge、rebuttal）
- `rLevel`：设计文档 §5.8 的 R 分级（R1 27 / R2 36 / R3 9 / R4 9），仅作文档字段

## core（13）

| key | ★ | requires | rLevel | 一句话职责 |
|---|---|:--:|:--:|---|
| research-pipeline | ★ | llm filesystem | R2 | 多阶段状态机：pending→running→done→accepted，只跳过 accepted |
| idea-discovery | | llm web | R2 | 选题漏斗：调研→生成→查新→试跑→排序 |
| idea-discovery-robot | | llm web | R2 | 具身/机器人方向选题适配（基准锚定） |
| research-refine-pipeline | | llm | R2 | 方法精化 + 实验规划子流水线 |
| paper-writing | ★ | llm filesystem tex | R2 | 验收契约 + 提交闸门，全流程论文写作 |
| resubmit-pipeline | | llm filesystem tex | R2 | 只改文本换场重投，白名单 + 7 态台账 |
| auto-review-loop | ★ | llm | R2 | 评审→修复→复评循环，含停止门 |
| meta-optimize | ★ | filesystem | R2 | 遥测→提案，只读不落地 |
| meta-apply | ★ | filesystem llm | R2 | 特权落地门：人工批准 + 落地时重跑陪审 |
| proof-orchestrator | ★ | llm filesystem | R2 | 有状态证明攻坚 + 跨 run 续跑 + 交接包 |
| citation-crosscheck | ★ | python web | R2 | 双盲核对 bib 与网络来源，fail-closed |
| integrity-forensics | ★ | git filesystem | R2 | 取证台账：报警≠赦免，义务只增不减 |
| experiment-bridge | ★ | llm filesystem | R2 | sanity 优先 + 有界重试（上限 3 次） |

## search（17）

| key | requires | rLevel | 一句话职责 |
|---|---|:--:|---|
| research-lit | web llm | R2 | 多源文献检索并跨源去重 |
| arxiv | web | R3 | arXiv 检索、下载、摘要表 |
| semantic-scholar | web | R3 | 已发表论文检索（引用数/TLDR） |
| deepxiv | web | R3 | 递进式读论文：速览→摘要→分节→趋势 |
| exa-search | web | R1 | 语义网页检索（默认降级 web_search） |
| keenable-search | web | R1 | 免密钥网页检索 + URL 转 Markdown |
| firecrawl-search | web | R1 | 抓整页 Markdown（默认降级 web_fetch） |
| web-debug-search | web | R1 | 跨 GitHub/StackExchange/中文社区排障检索 |
| openalex | web | R3 | OpenAlex 引文图谱：机构/资助/开放获取 |
| gemini-search | web llm | R1 | 子问题 + 别名 + 变体的文献发现 |
| alphaxiv | web | R1 | 单篇论文速查，三级回退 |
| comm-lit-review | web filesystem | R1 | 通信领域文献综述 |
| novelty-check | llm web | R2 | 查新：最近先行工作表 + 结论 |
| idea-creator | llm | R2 | 头脑风暴 8–12 个想法并按可行性排序 |
| research-refine | llm | R2 | 围绕问题锚点迭代精化，最多 5 轮 |
| survey-collect | web filesystem | R2 | 调研情况与材料采集：台账带来源与取回时间，数据带口径 |
| review-scope | llm | R2 | 综述范围界定：检索式、可判定的纳排标准、分类维度 |

## audit（10）

| key | requires | rLevel | 一句话职责 |
|---|---|:--:|---|
| research-review | llm | R2 | 单轮深度批判性评审 |
| experiment-audit | llm filesystem | R2 | 查假 GT、自归一化、幽灵结果 |
| result-to-claim | llm filesystem | R2 | 判断哪些结论被结果支持、缺什么证据 |
| paper-claim-audit | llm filesystem | R2 | 零上下文核对论文每个数字能否回溯 |
| citation-audit | llm web | R2 | 逐条核查引用存在性/元数据/语境 |
| proof-checker | llm filesystem | R2 | 证明分类问题 + 反例红队 + 义务台账 |
| kill-argument | llm | R2 | 写最强 200 词拒稿信，再由独立裁判裁定 |
| auto-review-loop-llm | llm | R2 | 同上循环，评审者换成任意 OpenAI 兼容模型 |
| auto-review-loop-minimax | llm | R2 | 同上循环，评审者固定 MiniMax（可选后端） |
| auto-paper-improvement-loop | llm filesystem | R2 | 两轮内容评审 + 格式检查，4 分推到 8.5 分 |

## experiment（9）

| key | requires | rLevel | 一句话职责 |
|---|---|:--:|---|
| experiment-plan | filesystem | R1 | 提案→以 claim 驱动的实验路线图 |
| monitor-experiment | filesystem | R1 | 观察在跑实验进度与日志 |
| research-implement-feature | llm filesystem | R2 | 先立可跑骨架，再逐层加功能 + 假设台账 |
| run-experiment | filesystem | R2 | 本地执行器：跑实验拿结果 |
| analyze-results | python filesystem | R3 | 统计、对比表与要点提炼 |
| system-profile | python filesystem | R3 | 脚本/进程/内存剖析（本地版） |
| dse-loop | filesystem | R3 | 设计空间探索：跑→分析→调参→再跑 |
| training-check | filesystem python | R4 | 训练期读本地日志判 NaN/发散（W&B 为可选增强） |
| ablation-planner | llm | R2 | 以审稿人视角设计消融实验 |

## writing（25）

| key | ★ | requires | rLevel | 一句话职责 |
|---|---|:--:|:--:|---|
| paper-plan | | filesystem | R1 | 结论→论文结构 + claims-evidence 矩阵 |
| paper-write | | filesystem | R1 | 按会场模板逐节生成 LaTeX |
| proof-writer | | filesystem | R1 | 起草严谨数学证明并补全缺步 |
| writing-systems-papers | | filesystem | R1 | 系统类论文段级写作骨架 |
| grant-proposal | | filesystem | R1 | 结构化基金申请书 |
| figure-spec | | filesystem | R1 | 确定性 JSON→SVG 画架构/流程图 |
| mermaid-diagram | | filesystem | R1 | 生成并校验 Mermaid 图 |
| pixel-art | | filesystem | R1 | 像素风 SVG 插图 |
| formula-derivation | | filesystem | R1 | 把零散公式整理成有假设链条的推导 |
| paper-compile | | tex filesystem | R4 | 编译 LaTeX 到 PDF 并修错 |
| paper-figure | | python filesystem | R4 | 结果数据→出版级图表 + LaTeX 对比表 |
| paper-illustration | | web filesystem | R4 | 图像模型生成方法示意图（默认关） |
| paper-illustration-image2 | | web filesystem | R4 | 同上（并入统一图像通道，默认关） |
| rebuttal | ★ | llm filesystem | R2 | 解析审稿意见 → 三重安全门 → 双版本输出 |
| survey-design | | llm | R1 | 调研方案与提纲：目标编号、四条原则落地、证据清单 |
| survey-write | | filesystem | R1 | 调研报告成文：十个有、四条写作要求、建议—目标对应 |
| review-synthesize | | filesystem | R2 | 综述归纳：共识需三篇独立文献、分歧对照、空白归类 |
| review-write | | filesystem | R2 | 综述成文：引言五条规范、引用全部可核实、不自我评价 |
| survey-cite | | filesystem | R2 | 调研数字对账：从台账生成数据源清单，逐数字判定 ok/不符/无出处 |
| doc-revise | | filesystem | R2 | 修订与复评收敛：blocking 逐条闭环、轮次由插件计数（调研与综述共用） |
| report-export | | tex docx filesystem | R2 | 报告成品导出：润色稿与僵硬稿各出 tex / pdf / docx，参考文献带可点击链接 |
| report-humanize | | filesystem | R2 | 润色与人格化：去 AI 腔，数字与引文一字不动，原稿留作备份 |
| review-figures | | matplotlib filesystem | R2 | 综述正文图表：证据表出统计图，方法对比表与维度覆盖矩阵 |
| loop-compare | | web filesystem | R2 | 循环比对：权威综述/调研报告对标，产出不足、结构差异、创新整合意见与新模板草案 |
| template-autostore | | filesystem | R2 | 自动存储模板：校验五类元数据并通过工具写入模板库，记录来源与轮次 |

## patents（10）

| key | requires | rLevel | 一句话职责 |
|---|---|:--:|---|
| patent-pipeline | llm filesystem | R2 | 专利全流程：发明→权利要求→说明书→属地格式 |
| prior-art-search | web | R1 | 在专利库与学术文献中检索现有技术 |
| invention-structuring | filesystem | R1 | 原始发明点→正式发明披露书 |
| claims-drafting | filesystem | R1 | 独立/从属权利要求 + 反模式检查 |
| embodiment-description | filesystem | R1 | 说明书具体实施方式 |
| specification-writing | filesystem | R1 | 权利要求 + 披露书 → 完整说明书 |
| figure-description | filesystem | R1 | 规范附图说明 |
| jurisdiction-format | filesystem | R1 | CN/US/EP 属地格式整理 |
| patent-novelty-check | llm web | R2 | 新颖性与非显而易见性评估 |
| patent-review | llm | R2 | 审查员视角批判性评审 |

## talks（3）

| key | requires | rLevel | 一句话职责 |
|---|---|:--:|---|
| paper-talk | tex filesystem | R4 | 论文→报告：幻灯片大纲、Beamer+PPTX、讲稿 |
| paper-slides | tex filesystem | R4 | Beamer→PDF + 可编辑 PPTX + 备注 |
| slides-polish | llm filesystem | R2 | 逐页评审并修版式 |

## meta（7）

| key | requires | rLevel | 一句话职责 |
|---|---|:--:|---|
| research-wiki | filesystem | R2 | 长期知识库：论文/想法/实验/结论及关系 |
| wiki-enrich | web filesystem | R3 | 补全知识库条目 TODO 章节 |
| render-html | filesystem | R1 | Markdown/JSON → 单文件 HTML |
| interview-cheatsheet | filesystem | R1 | 中文 ML/LLM 面试速查长文 |
| feishu-notify | web | R3 | 向飞书/Lark 推送通知（webhook） |
| overleaf-sync | git web | R4 | Overleaf Git 桥双向同步（默认关） |
| debug-review | filesystem | R2 | 调试与批改：成品批注 → 经验教训 → 自改进新版本 |

## optional（1）

| key | requires | rLevel | 一句话职责 |
|---|---|:--:|---|
| lean-formalize | lean filesystem | R4 | 数学命题形式化为 Lean 并核验（默认关） |

## 辅助技能（不计入 81）

| key | requires | rLevel | 一句话职责 |
|---|---|:--:|---|
| contracts | none | R2 | 三条通用规则：验收断言怎么写、双轴参数怎么定、交付语言怎么取 |

`rh-contracts` 会被发布给模型，但不进入 81 行对账，也不算任何分组：它不承担一次完整任务，只是被其他技能引用的规则集。seed-audit 只审计上面 81 条，辅助技能由 `test/status-panel.mjs` 单独核对。
