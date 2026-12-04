# ARIS 里真正提供“机制”的 10 条技能

> 本文回答一个问题：87 条技能里，哪些是**机制**，哪些只是**某类任务的写作/格式规范**。
> 结论：**10 条**。它们回答四个通用问题——**什么时候停、谁说了算、证据在哪、断了怎么办**。
> 依据：`skills/*/SKILL.md`、`skills/shared-references/*.md`、`tools/*.py|sh`。文末附证据索引。

---

## 0. 判定标准（四条全中才算“机制”）

| # | 判据 | 反例（不算机制） |
|---|------|----------------|
| 1 | 定义**可复用的控制结构**（循环 / 门禁 / 状态迁移 / 协议），换研究领域仍成立 | “写系统论文的段落模板”——换任务就失效 |
| 2 | 有**可被外部验证**的通过/终止条件，而不是“我觉得行” | “把相关工作总结得全面些” |
| 3 | **被别的技能依赖**，是底座而不是叶子 | “给海报调字号” |
| 4 | 有**实现载体**：脚本、状态文件或可检验契约 | 只有一段劝告性文字 |

按这四条筛完，87 条剩下 10 条。

---

## 1. 总表

| # | 技能 | 提供的机制 | 实现载体 | DSH 插件里的归属 |
|---|---|---|---|---|
| 1 | `auto-review-loop` | 评审循环 + 停止门（分数与裁决取“与”） | `review_gate.py`、`REVIEW_STATE.json` | `research_gate`（核心） |
| 2 | `research-pipeline` | 多阶段状态机 + 向前续跑 | `run_state.py`、`.aris/runs/*.json` | `research_run`（核心） |
| 3 | `paper-writing` | 先定“完成”（验收契约）+ 外部验证器闸门 | `.aris/assurance.txt`、`verify_paper_audits.sh` | `research_audit`（核心） |
| 4 | `meta-apply` | 自修改的**特权落地门** | 人工触发 + 落地时重跑陪审 | 协议文本（合并） |
| 5 | `meta-optimize` | 外循环自我改进（遥测→提案→批准） | `events.jsonl` + 只读工具面 | 协议文本（合并） |
| 6 | `citation-crosscheck` | 双盲核对 + 确定性裁决 | `cx_verify.py` + 逐条 xlsx | `research_audit` |
| 7 | `integrity-forensics` | 取证台账：报警≠赦免、义务只增不减 | `forensics_gate.py` | `research_audit` |
| 8 | `proof-orchestrator` | 有状态长任务 + 升级交接 | run 目录约定 | 协议文本（合并） |
| 9 | `experiment-bridge` | sanity 优先 + 有界重试 | `SANITY_FIRST` + 次数上限 | 技能（薄化） |
| 10 | `rebuttal` | 文本三重安全门（provenance/commitment/coverage） | 承诺台账 | 协议文本（合并） |

---

## 2. 逐条详解

### 2.1 `auto-review-loop` —— 循环与停止门

**机制**：把“改到好为止”变成有硬规则的循环：

```
Phase A 评审 → B 解析 → B.5 更新评审者记忆 → B.5.1 停止评估
        → C 实施修复 → D 等待结果 → E 记录 → 回到 A
```

停止条件 `score ≥ 6 AND verdict ∈ {ready, almost}`，两个值都来自**异族评审**；执行者只掌握“轮次是否到达上限”（`MAX_ROUNDS=4`）。

**为什么是机制**：它同时回答“什么时候停”和“谁有权说停”。这两个问题与具体研究内容无关。

**关键细节**：停止迁移被抽到 `tools/review_gate.py`，其 docstring 明说——迁移表必须是**可执行、可测试**的，不能只活在散文里。这就是“机制”与“建议”的分界。

**载体**：`skills/auto-review-loop/SKILL.md:25-37`（常量）、`:306`（Phase A）、`:630`（B.5.1 停止评估）、`:905/927`（C/E）；`tools/review_gate.py`。

### 2.2 `research-pipeline` —— 阶段状态机与向前续跑

**机制**：阶段状态 `pending → running → done → accepted`，且 `resume` **只跳过 `{accepted, skipped}`**。

推论：一个“自称 done 但没通过审计”的阶段会被**重新审计**。进度不再由模型自述定义。

**为什么是机制**：它定义了“进度”的可信度模型——`done`（我写完了，可自判）与 `accepted`（有人验收了，需 `verdict_id + reviewer`）分离。任何多阶段流程都能用。

**载体**：`skills/research-pipeline/SKILL.md:105-146`（可续跑与验收表）、`:72-92`（检查点语义）；`tools/run_state.py:9-36`。

### 2.3 `paper-writing` —— 先定义“完成”，再用外部验证器把关

**机制**：三段落：

1. **Phase 0**：把 `assurance` 档位固化到磁盘（`paper/.aris/assurance.txt`），让“审多严”成为可读取的事实；
2. **Phase 1.5**：动笔前与评审者协商 **10–20 条可检验断言**（“摘要里每个数字都能回溯到结果文件”可以，“写作清晰”不行）；
3. **Phase 6**：`verify_paper_audits.sh` 的退出码决定能否出终稿，非 0 即拒绝。

**为什么是机制**：这是“把主观质量转成可判定契约”的完整实现——先谈标准、再干活、最后按标准打分。换成专利、报告、slides 同样成立。

**载体**：`skills/paper-writing/SKILL.md:112`（Phase 0）、`:192`（Phase 1.5）、`:662`（Phase 6）；`skills/shared-references/assurance-contract.md:63-92`。

### 2.4 `meta-apply` —— 自修改的特权落地门

**机制**：技能库是只读生产者（`meta-optimize` 的 `allowed-tools` 里没有 `Write`/`Edit`），唯一能改的是 `meta-apply`，且要求：

- **人工触发**（用户显式输入命令才跑）；
- 落地时**在真实 staged diff 上重新跑跨模型陪审**，不信任生产者自己写的 `jury_verdict: pass`。

**为什么是机制**：它定义了一条通用权限边界——**能提议的人不能落地，能落地的人不能自证**。任何“让 AI 改自己规则”的系统都需要这一层。

**载体**：`skills/meta-apply/SKILL.md:29-40`（human-invoked、落地时重审）。

### 2.5 `meta-optimize` —— 外循环自我改进

**机制**：hooks 被动记录技能调用、失败、参数覆盖（`.aris/meta/events.jsonl`）→ 攒够样本后分析“哪个技能老失败、哪些参数被反复覆盖”→ 产出对 SKILL.md 的修改**提案**，但只提案不落地。

**为什么是机制**：它把“改进自己”拆成**采集 → 分析 → 提案 → 批准**四段，每段权限不同。缺了这条分权，自我优化会变成自我膨胀。

**载体**：`skills/meta-optimize/SKILL.md`（只读工具面）、`templates/claude-hooks/meta_logging.json`、`tools/meta_opt/log_event.sh`。

### 2.6 `citation-crosscheck` —— 双盲核对 + 确定性裁决

**机制**：三个独立的读取与判定角色：

1. 代理甲：逐条抄本地 `.bib` 原文；
2. 代理乙：**盲着**去网上重取同一篇；
3. 机械比对：只比字段，输出 `MATCH / MINOR / MISMATCH`，由确定性脚本裁决，不确定就 fail-closed 回主代理。

**为什么是机制**：它示范了“**不信任单一来源**”的验证结构——两个独立读取者 + 一个机械裁判。换成“代码与文档一致性”“数据与结论一致性”，结构完全可复用。

**载体**：`skills/citation-crosscheck/SKILL.md:45,58-64`；`cx_verify.py` 门。

### 2.7 `integrity-forensics` —— 取证台账与不赦免

**机制**：

- `CLEAN_GIVEN_EVIDENCE` 映射成 `NO_NEW_BLOCKER`，**绝不映射成 PASS**；
- 发现变成**只追加义务**：后续报告里消失的发现**不会自动关闭义务**，而是标 `UNRESOLVED_DISAPPEARANCE`。

**为什么是机制**：它划清了审计工具的边界——**能报警，不能认证**。这是审计类工具最容易越界的地方（“没查出问题”≠“没问题”）。

**载体**：`tools/forensics_gate.py:1-14`。

### 2.8 `proof-orchestrator` —— 有状态长任务与升级交接

**机制**：证明工作按 **run 目录**组织，跨 run 可续跑；本地坚持不下去时，生成“可直接粘进浏览器”的**交接包**升级给人或外部模型。

**为什么是机制**：它回答“一个任务跨越多个会话、多个执行者时，状态放哪、怎么交接”。任何长周期任务都成立。

**载体**：`skills/proof-orchestrator/SKILL.md:3`。

### 2.9 `experiment-bridge` —— sanity 优先 + 有界重试

**机制**：`SANITY_FIRST` 先跑最小实验验证环境，再全量；失败自动 debug 有次数上限（3 次），到上限**停下报告**而不是无限重试。

**为什么是机制**：它是“**先用最小代价验证假设，再花大成本**”的可执行版本。GPU 场景代价最高，但这条纪律适用于任何昂贵操作。

**载体**：`skills/experiment-bridge/SKILL.md:38`。

### 2.10 `rebuttal` —— 文本的三重安全门

**机制**：三条可检查的规则 + 一张台账：

| 门 | 判定 | 不过的后果 |
|---|---|---|
| provenance | 每个论断能指回论文/审稿意见/用户确认的结果 | 不许定稿 |
| commitment | 每个承诺都经用户批准并进台账 | 不许定稿 |
| coverage | 每条审稿意见都有对应回应 | 不许定稿 |

**为什么是机制**：它把“不许编造、不许过度承诺”从道德要求变成**可检查的断言 + 可审计的台账**。任何对外交付的文本都能套用。

**载体**：`skills/rebuttal/SKILL.md:30,236,249`。

---

## 3. 边界案例：为什么这 5 条没进

| 技能 | 差在哪 |
|---|---|
| `idea-discovery` | 是漏斗编排（调研→生成→查新→试跑→排序），机制本身很基础（预算、超时、试点上限）；价值在组合，不在机制 |
| `dse-loop` | 是目标循环，但停止门是 Type-A（指标达标），执行者可自判，机制强度低 |
| `research-wiki` | 持久记忆是机制，但“约定目录 + Grep”就能近似替代，不需要独立机制层 |
| `render-html` | 只有一个“渲染保真度评审门”，不是可复用的控制结构 |
| `resubmit-pipeline` | “白名单 + 7 态台账”成立，但只服务一个场景；且 DSH 的 `enter_worktree` 已解决隔离的一半 |

另有 9 条专利技能、6 条写作模板、4 条报告/海报技能：**全部是内容规范**，不是机制。

---

## 4. 对 DSH 插件的直接结论

10 条机制里，**只有 4 条需要写代码**：

| 代码件 | 覆盖哪些机制 | 覆盖哪些技能 |
|---|---|---|
| `research_run`（状态机） | 2 | `research-pipeline`、以及所有多阶段编排 |
| `research_gate`（停止门） | 1 | `auto-review-loop`、`auto-paper-improvement-loop`、调研/精化循环 |
| `research_audit`（确定性验证） | 3、6、7 | `paper-writing` 闸门、`citation-crosscheck`、`integrity-forensics` |
| `research_review`（评审通道） | 1、3 的输入 | 全部 24 条评审技能 |

其余 6 条（`meta-apply`、`meta-optimize`、`proof-orchestrator`、`experiment-bridge`、`rebuttal`，以及 4/5 的协议部分）**是协议文本**，合并进一个 `rh-contracts` 技能即可。

所以：“机制 10 条，代码 4 件，其余 83 条是内容”。

---

## 5. 证据索引

| 结论 | 证据 |
|---|---|
| 循环阶段与停止门 | `skills/auto-review-loop/SKILL.md:25-37, 306, 630, 905, 927` |
| 迁移表被抽成脚本 | `tools/review_gate.py:1-7` |
| 状态机与验收拆分 | `tools/run_state.py:9-36`；`skills/shared-references/resumable-runs.md:14-39` |
| 验收契约与外部验证器 | `skills/paper-writing/SKILL.md:112, 192, 662`；`assurance-contract.md:173-196` |
| 特权落地门 | `skills/meta-apply/SKILL.md:29-40` |
| 只读生产者 | `skills/meta-optimize/SKILL.md` 的 `allowed-tools`（无 Write/Edit） |
| 双盲裁决 | `skills/citation-crosscheck/SKILL.md:45, 58-64` |
| 取证不赦免 | `tools/forensics_gate.py:1-14` |
| 有状态长任务 | `skills/proof-orchestrator/SKILL.md:3` |
| sanity 优先 | `skills/experiment-bridge/SKILL.md:38` |
| 三重安全门 | `skills/rebuttal/SKILL.md:30, 236, 249` |
