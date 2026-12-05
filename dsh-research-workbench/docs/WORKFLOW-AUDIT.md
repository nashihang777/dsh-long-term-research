# 十个默认工作流的完整度与技能衔接审计

对照基准：`ARIS原项目/skills/*/SKILL.md`（100+ 技能，含 `paper-writing`、`idea-discovery`、`resubmit-pipeline` 三个编排者的完整 Phase 结构）。

审计对象：`lib/seed/workflows.js` 的十个工作流 + 81 条种子技能的「输入契约 / 产物 / 验收断言」。

判定标准只有一条：**文件级证据**。凡是「上游产出什么文件、下游声明消费什么文件」对不上的，记为衔接缺口。

---

## 一、结论摘要

| 指标 | 数值 |
|---|---|
| 工作流引用的技能 | **34 / 81**（42%） |
| 孤儿技能（未被任何工作流引用） | **47 条（58%）** |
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

## 六、待做清单（P2，未实施）

5. 47 条孤儿技能：至少把两个编排者（`rh-research-pipeline`、`rh-paper-writing`）作为「全管线」工作流接入；专利组（10 条）补一条工作流
6. Wiki 改回横切服务（补四钩子调用契约），或明确它是「建库启动流」并修正描述；把 claim 的 PROOF 轴六值状态与「只由 proof-checker 创建 claim」写进契约
7. WM 补遥测生产者说明（`.research/meta/events.jsonl` 的事件模式与写入时机）+ provenance 盖章与 `optimizations.jsonl` 落地台账
8. 所有环节输入契约改成点名上游文件（`#锚点` 形式）；W3 补 Phase 0 assurance 档位与 Phase 1.5 断言契约两个环节
9. W6：`rh-paper-talk` 的「讲稿页数=幻灯片页数」断言时序倒挂，应下移到 `rh-paper-slides`；`rh-slides-polish` 补回参考件必填、备注字节稳定、`_polished`/`_pre_polish` 版本化三条硬约束
10. W7：`rh-proof-writer` 输入应点名 `PROOF_LEDGER` 与 run 目录；补 13 态标签与不可信内容规则

---

## 七、复验方式

```bash
node test/seed-audit.mjs        # 81 条技能与 SPEC 逐条对齐、工作流引用可解析
node test/registration.mjs      # 入口技能发布规则（含分组与开关）
node test/library-filter.mjs    # 技能库/工作流库筛选
node test/e2e.mjs               # 真实 API 端到端
```

审计结论本身不随代码自动复验：修复某项后，请把对应条目从「待做清单」移到修复记录，并说明依据。
