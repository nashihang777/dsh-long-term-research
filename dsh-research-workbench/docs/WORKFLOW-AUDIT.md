# 十个默认工作流的完整度与技能衔接审计

对照基准：`ARIS原项目/skills/*/SKILL.md`（100+ 技能，含 `paper-writing`、`idea-discovery`、`resubmit-pipeline` 三个编排者的完整 Phase 结构）。

审计对象：`lib/seed/workflows.js` 的十个工作流 + 81 条种子技能的「输入契约 / 产物 / 验收断言」。

判定标准只有一条：**文件级证据**。凡是「上游产出什么文件、下游声明消费什么文件」对不上的，记为衔接缺口。

---

## 一、结论摘要

| 指标 | 数值 |
|---|---|
| 工作流引用的技能 | **41 / 81**（51%，审计当时 34） |
| 被环节或其他技能点名的技能 | **75 / 81**（93%） |
| 未被任何地方引用的技能 | **6 条**（全是编排者，有意保留；审计当时 47 条孤儿） |
| 被 2 个以上工作流复用的技能 | 4 条（paper-compile、citation-audit、citation-crosscheck、kill-argument） |
| 平均完整度 | **5.5 / 10** |

原项目的四个编排者技能（`research-pipeline`、`idea-discovery`、`research-refine-pipeline`、`paper-writing`）全部成为孤儿：它们注册进了技能目录，但没有任何工作流使用。整组专利技能（10 条）也没有对应工作流。

### 逐工作流评分（审计当时）

| 工作流 | 分 | 主要问题 |
|---|:--:|---|
| W1 想法发现 | 6/10 | 缺试跑（pilot）与排序（rank）；预算常量丢失；六环节零文件名耦合 |
| W1.5 实验桥接 | 5/10 | 全库无排队技能；消融位置错；RESULTS.md 归属冲突 |
| W2 自动循环 | 5/10 | 第二步与第一步无数据依赖（假串联） |
| W3 论文写作 | 6/10 | 数字对账少一轮；kill-argument 顺序错；exit 契约空泛 |
| W4 Rebuttal | 6/10 | 第二步检查的是论文 bib，不是回复草稿 |
| W5 换场重投 | 4/10 | 三个环节重复技能内部已有步骤；缺两个内部审计 |
| W6 会议报告 | 6/10 | 讲稿前移导致首环节断言时序倒挂；slides-polish 硬约束丢失 |
| W7 证明攻坚 | 6/10 | 缺机器可读裁决，链条出口与写作链入口断开 |
| Wiki | 4/10 | 确定性命令面退化；四钩子全失，claim 节点无法出生 |
| WM 自改进 | 7/10 | 遥测无生产者，链条无法自举 |

---

## 二、四类系统性问题

### A. 文件级交接靠名词巧合，不点名

原项目每个环节都用 artifact locator 显式锚定，例如 `idea-discovery` 的原文表格：

| Phase | Artifact locator |
|---|---|
| research-lit | `idea-stage/IDEA_REPORT.md#literature-landscape` |
| idea-creator | `idea-stage/IDEA_REPORT.md#ranked-ideas` |
| novelty-check | `idea-stage/IDEA_REPORT.md#novelty-verification` |
| research-review | `idea-stage/IDEA_REPORT.md#external-critical-review` |

插件里只有 2 对环节点名了上游文件（`rh-paper-write` 收 `outline.md`、`rh-paper-compile` 收 `main.tex`），其余是散文式描述：`rh-paper-figure` 说「图与表清单」而不引 `outline.md`；`rh-novelty-check` 说「想法描述」而不引候选清单；`rh-proof-writer` 说「定理陈述」而不引 `PROOF_LEDGER`。

后果：环节可以「看起来完成」却把交接物写到别处，而审计只查产物存在性，查不出「B 没读到 A 的产物」。

### B. 重复执行与假串联（P0 已修）

**W5 最严重。** 原项目 `resubmit-pipeline` 的真实结构是：

```
Phase 1  三个内部审计并行（proof-checker --restatement-check / paper-claim-audit / citation-audit --soft-only）
Phase 2  定向微改（内部调 auto-improvement-loop）
Phase 3  Adversarial Gate —— 原文就是 /kill-argument $NEW_VENUE_DIR/
Phase 4  Final Compile + Diff Report + Overleaf Push
```

而插件 W5 曾把 `kill-argument`、`paper-compile` 又抽到外层跑一遍（重复红队 + 重复编译），并把内部的 `citation-audit --soft-only` 换成 `citation-crosscheck`——后者会要求改 bib，与原「白名单仅文本改动」冲突。

**W2 是假串联**：`rh-auto-review-loop` 的输入是「待评审产物路径、REVIEW_STATE.json、评审后端」，`rh-result-to-claim` 的输入是「结果表或结果目录、候选结论清单」——零重叠。原项目 README 里 W2 只有 `auto-review-loop`；`result-to-claim` 属于另一条栈：`experiment-audit → result-to-claim → paper-claim-audit → citation-audit`。

**W4 同理**：`rebuttal` 内部已有反伪造引文三级核验（`DBLP → CrossRef → [VERIFY]`），且不调用 citation-audit。而 `rh-citation-audit` 检查的是论文 `.bib` 与正文语境，与回复草稿无关。

### C. 裁决与凭据类产物丢失（P1 待做）

| 应存在 | 原项目证据 | 插件现状 |
|---|---|---|
| `PROOF_AUDIT.json`（六态） | proof-checker「Always emitted」，paper-writing Phase 6 与 verify 脚本都依赖 | 只有 `PROOF_CHECK.md`；而 `rh-paper-writing` 又在消费六态口径 → 出口与入口断开 |
| `KILL_ARGUMENT.json` | resubmit Phase 3 直接读它 | 只有 `KILL_ARGUMENT.md` |
| `PAPER_CLAIM_AUDIT.json` / `CITATION_AUDIT.json` | `verify_paper_audits.sh` 强制要求四份 JSON | 均为 `.md` |
| provenance 盖章 + `optimizations.jsonl` | meta-apply「Stamp provenance … `--verdict-id`」 | 丢失（防「approved-but-wrong 洗白」的机制没了） |
| 7 态台账 | — | 保留 ✓ |

### D. 横切机制被顺序链吞掉（P2 待做）

- **Wiki**：原项目是四钩子横切服务（文献技能尾步 `ingest_paper`、选题技能 `upsert_idea`、结论技能 `add_experiment`、proof-checker Phase 5.5 `add_claim`），原文强调「Wiki claim nodes are born here. **No other skill creates a claim node**」。插件做成 `research-wiki → wiki-enrich` 封闭两链且无任何技能调用它 → claim 节点永远无法出生。插件自己在 workflows.js 里也写着「不是独立流水线，而是横切服务」，与 skillKeys 矛盾。
- **遥测**：`rh-meta-optimize` 输入写 `.research/meta/events.jsonl`，但全库无生产者（原项目靠 `templates/claude-hooks/meta_logging.json`）→ WM 入口悬空。
- **assurance 阶梯**：原项目 Phase 0 固高档位、Phase 1.5 先谈 10–20 条断言才动笔；插件 W3 缺这两个环节。

---

## 三、顺序错位清单（与原始不一致）

| 位置 | 原项目 | 插件（修复前） | 影响 |
|---|---|---|---|
| W3 数字对账 | Phase 4.7 一次 + Phase 5.5 强制再查 | 只在改进循环之后一次 | 循环前不对账，等于让评审去纠数字 |
| W3 kill-argument | Phase 5.6，在 citation-audit(5.8) 之前 | 在 citation 两环节之后 | 与原始顺序相反 |
| W3 citation-crosscheck | 全文 0 次出现，只属 resubmit 系 | 硬插进提交门 | 与 citation-audit 语境层重复 |
| W1.5 消融 | bridge 内部（Phase 5.6），输入 EXPERIMENT_LOG，回写 EXPERIMENT_PLAN | 放在 analyze-results 之后，产孤儿 `ABLATION_PLAN.md` | 顺序与输入依赖都偏离 |
| W6 讲稿 | 由 paper-slides Phase 8 在页数确定后产出 | 前移到 paper-talk | 首环节断言「讲稿页数=幻灯片页数」在第 1 步无法成立 |

**一处需要更正**：W6 的 `paper-talk → paper-slides → slides-polish` 顺序是**对的**——原项目 paper-talk 内部就是调 paper-slides，属上下游组合，不是并列模式。

---

## 四、P0 修复记录（已完成）

| # | 修复 | 文件 |
|---|---|---|
| 1 | W5 去掉外层的 `kill-argument`、`paper-compile`（内部已有），`citation-crosscheck` 改由技能内部软改口径承担；三个内部审计与拒稿裁定写入技能正文 | `workflows.js` w5、`skills-core.js` rh-resubmit-pipeline |
| 2 | W2 去掉 `result-to-claim`（归位为独立可调用技能），契约里写明它与循环无数据依赖 | `workflows.js` w2 |
| 3 | W4 去掉 `citation-audit`（对象错位），改为在验收断言里要求回复中新增文献走三级核验 | `workflows.js` w4 |
| 4 | W3 恢复「改进循环前一次 + 提交门一次」两次数字对账，`kill-argument` 提到 citation 之前，移除 `citation-crosscheck` | `workflows.js` w3 |

修复后的连带效果：W2 与 W5 的每一步都落在 core 组，因此在默认分组下就会发布入口技能（此前因跨组被挡）。`test/registration.mjs` 的期望值已从硬编码改为按分组计算。

---

## 五、P1 修复记录（已完成）

| # | 修复 | 文件 |
|---|---|---|
| 5 | 四个审计技能补出机器可读裁决：`PROOF_AUDIT.json`、`PAPER_CLAIM_AUDIT.json`、`CITATION_AUDIT.json`、`KILL_ARGUMENT.json`，verdict 统一六值（PASS/WARN/FAIL/NOT_APPLICABLE/BLOCKED/ERROR）；`rh-integrity-forensics` 补 `forensics/gate.json` 与输入哈希过期判定 | `skills-audit.js`、`skills-core.js` |
| 6 | W3 的 exit 契约改为「验证器认账」：退出码 0 + `overall_assurance=accepted` + 四份 JSON 齐备无 FAIL/BLOCKED/ERROR + 哈希重算一致（不符即 STALE）+ gate 未过期；非理论稿须写 NOT_APPLICABLE 与 reason_code | `workflows.js` w3 |
| 7 | W1 补试跑与预算：`rh-idea-creator` 新增 `PILOT_LOG.md` 产物与 2h/3h/3 个/8 GPU-h 四条预算断言，排序须按试跑信号；W1 契约同步写入预算并明确「预算耗尽不等于失败，但不得在无试跑证据时声称已验证」 | `skills-search.js`、`workflows.js` w1 |
| 8 | W1.5 补排队：`rh-experiment-bridge` 新增强制队列清单 `QUEUE_MANIFEST.json`（max_parallel、oom_retry、depends_on、gpu_hours_estimate）与波次推进、OOM 重试上限、预算触顶停止 | `skills-core.js` |
| 9 | W1.5 修消融：`rh-ablation-planner` 产物从孤儿 `ABLATION_PLAN.md` 改为回写 `EXPERIMENT_PLAN.md` / `EXPERIMENT_TRACKER.md`，输入点名 `EXPERIMENT_RESULTS.md` 与 `SUMMARY.md`，无 `CLAIM_MAP.md` 时降级并标注「依据为推断」 | `skills-experiment.js`、`workflows.js` w1-5 |
| 10 | 修 RESULTS 归属冲突：明确 `EXPERIMENT_RESULTS.md` 由 bridge 产出并负全责、`analyze-results` 只读不写 | `skills-experiment.js`、`workflows.js` w1-5 |
| 11 | `rh-auto-paper-improvement-loop` 补回编译：每轮改动后 `latexmk` 重编，产物加 `main_round1.pdf` / `main_round2.pdf`，断言要求「编译产物生成时间晚于该轮改动时间」，避免 PDF 与 tex 脱节 | `skills-audit.js` |

审计当时的三条 P1 待做因此全部落地。剩余为 P2（见下）。

---

## 六、P3 修复记录：工作流入口入参（用户提出的核心缺口）

**问题**：每个工作流的第一环节，其技能正文写的「输入契约」都假设上游已经产出过东西（W2 首环节要「待评审产物路径、REVIEW_STATE.json」，W4 首环节要「审稿意见原文、论文终稿」）。但用户从工作流起步时上游不存在，插件也没有任何地方让他说清自己要研究什么、要评审哪份文件——第一环节只能猜。

**修复**：

| # | 修复 | 文件 |
|---|---|---|
| 19 | 每个工作流声明 `entryInputs`（key / label / hint / required / placeholder）与 `continuesFrom` 说明。W2 现在会问「待评审产物路径（必填）、评审后端、当前阶段、轮次上限」，并提示「常接着 W1.5 或 W3 的初稿跑」 | `workflows.js` |
| 20 | 服务端校验：缺必填项直接拒绝创建并点名缺哪个字段；`startTask` 也做同样校验，防止导入的或早于本功能创建的任务绕过 | `service.js` |
| 21 | 入口答案落成 `<研究文件夹>/.research/BRIEF.md`：含用户填写的值、未提供的可选项、以及给第一环节的四条要求（先读简报、缺必填要问用户不要假设、产物写到哪里、不因缺可选信息降低验收标准） | `project-state.js` |
| 22 | 11 个工作流的首环节技能正文补一句：作为第一个环节时输入来自 `.research/BRIEF.md`，缺必填项先问用户 | 5 个种子文件 |
| 23 | 向导在第 2 步（选工作流）下方收集入口入参，必填未填不能下一步；任务详情显示「启动时提供的入口信息」与简报路径 | `client.js` |

**验证**：新增 `test/entry-inputs.mjs`（46 项）。缺必填时真实被拒：

```
缺必填 → 启动前还需要你填写：待评审产物路径。这些信息是第一个环节的输入，缺了它只能靠猜。
带入口 → created=True，BRIEF.md 里含用户填的值、未提供的可选项与给首环节的四条要求
```

**修复后追加的一处回归（第 24 条）**：入口表单最初渲染在**第 3 步（确认页）**，而阻止继续的校验在**第 2 步**——于是九条有必填项的工作流全部卡在第 2 步，用户看不到表单也过不去。现在表单与校验同在第 2 步（选择工作流页），确认页只做回顾。`render-smoke.mjs` 新增 `wizard-entry` 八条断言，直接渲染向导并检查「同一页既显示必填字段、又在未填时禁用下一步」，这类顺序错位不会再静默通过。

---

## 七、P2 修复记录（已完成）

| # | 修复 | 文件 |
|---|---|---|
| 12 | 新增 **W8 专利撰写与递交**（9 环节）：现有技术检索 → 发明披露 → 权利要求 → 新颖性核对 → 具体实施方式 → 附图说明 → 说明书 → 审查视角复核 → 属地格式化。新颖性核对排在权利要求之后（它需要初稿）、附图说明排在说明书之前（说明书要它的标号对照表）、审查复核排在属地格式化之前（拒稿级缺陷要在出件前发现）。孤儿技能从 **47 降到 40** | `workflows.js` |
| 13 | Wiki 改回横切服务：`rh-research-wiki` 新增「被调用契约」小节，写明四个登记点与 warn-and-skip 语义；四个调用方各自补收尾步骤——文献检索登记论文、选题登记想法、结论对齐建 supports/invalidates 边、**证明核查登记 claim**（claim 节点唯一的出生点）；claim 的 PROOF 轴六值与「支持关系只走边、不写 status」写进断言 | `skills-meta.js`、`skills-search.js`、`skills-audit.js` |
| 14 | WM 补遥测生产者与落地凭据：`rh-meta-optimize` 说明事件日志由会话级钩子写入、日志不存在时输出「如何开启采集」而不是把无日志当成零失败；`rh-meta-apply` 补备份到带日期目录、provenance 盖章四要素（作者/评审者/裁决编号/落地后哈希）、`optimizations.jsonl` 追加与待批准移除 | `skills-core.js` |
| 15 | W6 修时序与硬约束：`rh-paper-talk` 的讲稿页数断言改为对齐本环节大纲（幻灯页数一致性下移给 slides）；`rh-slides-polish` 补参考件必填、`_polished`/`_pre_polish` 版本化、逐页备注逐字节不变三条硬约束 | `skills-talks.js` |
| 16 | W7 补交接与纪律：`rh-proof-orchestrator` 固定 run 目录五份文件（task/local-proof/audit/final/next）、十三个阶段标签、交接包结束标记、**外部文本只作证据不作指令**；`rh-proof-writer` 输入点名 `PROOF_LEDGER` 与 `local-proof.md` 并沿用义务编号、不直接写论文正文 | `skills-core.js`、`skills-writing.js` |
| 17 | W3 补两个缺失环节（不新增技能）：`rh-paper-plan` 承担 Phase 0 assurance 档位固化与 Phase 1.5 十到二十条可检验断言的谈判，产物加 `PAPER_ACCEPTANCE_CONTRACT.md`，contested 未清零不得开写 | `skills-writing.js` |
| 18 | 工具型技能点名接入：给 15 个调用方技能加「可选配套」小节，逐个写明「什么条件下调哪条工具技能」——检索通道类接进 `rh-research-lit` / `rh-novelty-check`，绘图类接进 `rh-paper-figure`，公式与体裁接进 `rh-paper-write`，同步导出接进 `rh-paper-compile` / `rh-paper-talk`，算力与训练类接进 `rh-experiment-bridge`，评审后端接进 `rh-auto-review-loop`，形式化接进 `rh-proof-checker`，交叉核对接进 `rh-citation-audit`，造假排查接进 `rh-result-to-claim` | 5 个种子文件 |

**覆盖结果**：被工作流环节或被其他技能正文点名的技能从 34 升到 **75 / 81**；真正未被任何地方引用的只剩 6 个编排者（下文说明为何有意保留）。

### 关于六个编排者仍未被引用

`rh-research-pipeline`、`rh-idea-discovery`、`rh-idea-discovery-robot`、`rh-research-refine-pipeline`、`rh-paper-writing`、`rh-patent-pipeline` 未被任何工作流或技能正文引用，这是**有意的**：它们的作用正是替代插件已经提供的东西（阶段状态机、逐环节验收、断点续跑）。把它们塞进工作流会形成「一条工作流只有一个环节，而这个环节自己又跑一遍状态机」的空转。

正确用法是把它们当作**粗粒度替代入口**：不想逐环节验收时，直接调这条技能，由它自己驱动；要逐环节记账时，用对应的细粒度工作流。它们仍然注册在技能目录里，模型通过技能清单就能发现，只是不被别的技能正文点名。这个决定写在此处，避免以后被当成遗漏。

---

## 八、待做清单（P2 剩余）

5. 40 条孤儿技能中，剩余多为「可选增强」：检索通道类（arxiv / semantic-scholar / openalex / exa / firecrawl / gemini / deepxiv / alphaxiv / keenable / web-debug-search / comm-lit-review）、实验辅助类（monitor-experiment / run-experiment / system-profile / dse-loop / training-check / experiment-audit）、写作增强类（figure-spec / mermaid / pixel-art / formula-derivation / paper-illustration / writing-systems-papers / grant-proposal）、产出类（render-html / interview-cheatsheet / feishu-notify / overleaf-sync / lean-formalize / citation-crosscheck / result-to-claim / auto-review-loop-llm / auto-review-loop-minimax）。这些多数是被其他环节按需调用的工具型技能，不必强行编进主链；若要减少孤儿数，正确做法是**在调用方技能的步骤里点名它们**（例如 W1 的检索环节注明可换用 arxiv / openalex 通道），而不是新建只含一个环节的工作流。
6. 其余环节的输入契约仍可继续点名上游文件（W3 的 figure / claim-audit / citation-audit 已点，W6 与专利链部分已点）。

---

## 九、复验方式

```bash
node test/seed-audit.mjs        # 81 条技能与 SPEC 逐条对齐、工作流引用可解析
node test/registration.mjs      # 入口技能发布规则（含分组与开关）
node test/library-filter.mjs    # 技能库/工作流库筛选
node test/e2e.mjs               # 真实 API 端到端
```

审计结论本身不随代码自动复验：修复某项后，请把对应条目从「待做清单」移到修复记录，并说明依据。
