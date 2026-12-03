# ARIS 的主要工作流程

> **范围说明（重要）**：本文写的是**这个项目自己怎么运转**——一次研究从启动到交付的运行过程：谁在什么时候做什么、依据什么判断、失败后走哪条路。
> 它**不是**“本项目包含哪些工作流”的清单（W1 想法发现、W2 自动评审、W3 论文写作…… 那是**入口**，属于“有哪些工作流”的问题）。
> 二者关系可以一句话概括：**W1/W2/W3 是不同起点，但底下跑的是同一台机器**；本文拆的就是这台机器。
>
> 代码依据：`skills/research-pipeline/SKILL.md`、`skills/auto-review-loop/SKILL.md`、`skills/paper-writing/SKILL.md`、`skills/shared-references/{acceptance-gate,assurance-contract,resumable-runs,integration-contract,review-tracing}.md`、`tools/{run_state.py,review_gate.py,verify_paper_audits.sh}`。

---

## 0. 一句话概括

> ARIS 的一次运行 = **宿主 LLM 按 Markdown 逐步执行** + **脚本负责状态迁移与判定** + **异族模型负责裁决** + **磁盘文件负责记忆**。

四件事缺一不可，而且顺序固定：**先定义“完成”长什么样 → 再执行 → 再由别人评 → 再由门禁判 → 每一步都落盘**。

---

## 1. 流程中的四个角色

理解流程先理解“谁在干活”。ARIS 的流程里只有四种角色，且**判决权与执行权是分离的**：

| 角色 | 是谁 | 在流程里干什么 | 绝对不能干什么 |
|---|---|---|---|
| **用户** | 人 | 给方向、绑 venue、设预算、在检查点拍板 | —— |
| **执行者（executor）** | 宿主会话里的主模型 | 读 SKILL.md、调工具、写代码/实验/论文、组织评审、写状态 | **不能宣布自己“合格”**（Type-B 门必须异族判） |
| **确定性脚本（helper）** | `tools/` 下的 `.py` / `.sh` | 状态迁移、哈希校验、schema 校验、计数、监控 | 不做“好不好”的判断 |
| **评审者（reviewer）** | 另一个家族的模型（codex / gemini / claude / grok / 人工） | 读产物、给分、给裁决、给最小修复清单 | 不执行、不改文件（nightmare 除外也只读） |

流程中所有“卡住”的争议，最终都回到一张表上：**这是 Type-A（脚本能答）还是 Type-B（要品味）**（`skills/shared-references/acceptance-gate.md:39-96`）。

但必须补两条**例外**，否则会高估这套分权的保证强度：

1. **同族评审可以“驱动”，但不能“认证”**——同族对抗评审能把循环推进下去、也能让它临时停下，但结论只能是 `provisional`，不能算验收（`AGENT_GUIDE.md:232`）。
2. **`manual` 后端的“异族”靠人自觉**——系统只能校验“响应首行有没有写模型名”和格式，无法证明你真把 prompt 粘贴给了另一个家族的模型（`mcp-servers/manual-review/README.md:11-13`）。

---

## 2. 端到端总览

```mermaid
flowchart TD
    S[起点：方向 / 计划 / 结果 / 论文] --> A[① 启动与参数解析]
    A --> B[② 装载上下文]
    B --> C[③ 定义“完成”<br/>计划 + 验收契约]
    C --> D[④ 执行<br/>写代码 / 跑实验 / 写章节]
    D --> E[⑤ 评审<br/>组 prompt → MCP → 异族模型]
    E --> F[⑥ 门禁与状态迁移<br/>review_gate / 验证器 / accept]
    F --> G[⑦ 记录与持久化]
    G -->|未达标且未超限| D
    G -->|达标| H[下一阶段？]
    H -->|还有阶段| C
    H -->|完成| I[⑧ 收尾与交付]
    E -.评审不可用.-> X[REVIEW_UNAVAILABLE<br/>停在原地，不猜]
    F -.BLOCKED / STALE.-> X2[阻断出稿<br/>补证据或重跑审计]
    G -.崩溃/压缩.-> R[run_state 续跑<br/>重跑未完成，重审未验收]
```

这张图有三个要点：

1. **③ 在 ④ 之前**——先写“验收契约”，再开始写正文。这是 ARIS 与多数 agent 工作流最大的差别之一。
2. **⑤⑥ 是两件事**——评审给“意见与分数”，门禁给“状态迁移”。模型说的分数不会自动变成 `accepted`。
3. **⑦ 贯穿始终**——不是收尾才记录，而是每轮、每阶段都落盘，否则崩溃后无法续跑。

---

## 3. 逐步拆解

### 步骤 ①：启动与参数解析（一次性）

**触发**：用户输入一条命令（如 `/research-pipeline "方向"`），或定时器唤醒。

**做什么**：

1. 解析参数，并把它们固化成**本次运行的常量**：

   | 参数 | 取值 | 影响流程的哪一段 |
   |---|---|---|
   | `effort` | lite / balanced / max / beast | 做多少轮、几个想法、几个 pilot |
   | `assurance` | draft / polished / conference-ready / submission | 审计是否成为硬门禁 |
   | `AUTO_PROCEED` | true / false | 检查点是“通知”还是“阻塞提问” |
   | `human checkpoint` | true / false | 每轮评审后是否停 |
   | `difficulty` | medium / hard / nightmare | 评审者对抗强度、能否直接读仓库 |
   | `venue` | ICLR / NeurIPS / … | 只在写论文阶段生效，**没有默认值** |

2. 生成本次运行的 `run_id`（`run_<日期>_<8位hex>`），建立阶段表：

   ```bash
   python3 tools/run_state.py start <root> <run_id> \
     --phases "idea-discovery,experiment-bridge,auto-review-loop,summary,paper-writing"
   ```

3. 读取 `allowed-tools`，宿主据此裁剪本技能可用的工具面（决定后面能不能调 MCP、能不能写文件）。

**产物**：`.aris/runs/<run_id>.json`（所有阶段初始为 `pending`）。

**这一步的隐含约定**：`AUTO_PROCEED=true` 时检查点是**非阻塞**的——报一句“已自动选择 A，继续”，然后**在同一个回合内继续执行**；绝不允许“问一句然后等沉默”（`skills/research-pipeline/SKILL.md:72-92`）。

### 步骤 ②：装载上下文（只装当下要用的）

**做什么**：按固定优先级读少量文件，而不是把历史全塞进上下文：

```
1. CLAUDE.md 的 Pipeline Status   → 我在哪个阶段（30 秒）
2. idea-stage/docs/research_contract.md → 当前想法是什么
3. findings.md 最近条目          → 最近发现了什么
4. refine-logs/EXPERIMENT_LOG.md  → 需要时：跑过哪些实验
5. .aris/runs/<run_id>.json      → 哪些阶段已验收
```

**原则**：非当前阶段的大文件（如 12 条想法的 `IDEA_REPORT.md`）**不读**；需要跨会话交代时，靠“契约 + 状态文件”而不是聊天记录。

**产物**：无（纯读取）。**失败模式**：文件缺失 → 从模板补建（如 `research_contract.md`），而不是中断流程。

### 步骤 ③：先定义“完成”，再动手

这是整个流程的**分水岭**。ARIS 在真正执行前，要求先把“什么算做完”写死：

| 层次 | 产物 | 内容 |
|---|---|---|
| 想法层 | `IDEA_REPORT.md` | 8–12 个想法 + pilot 结果 + 淘汰理由 |
| 实验层 | `EXPERIMENT_PLAN.md` | 以 claim 驱动的实验块、运行顺序、算力预算 |
| 写作层 | `PAPER_PLAN.md` | 章节结构 + claims–evidence 矩阵（每条主张对应哪个证据） |
| **验收层** | `PAPER_ACCEPTANCE_CONTRACT.md` | **10–20 条可检验断言**：每个 headline claim 有具名证据来源、摘要里每个数字能回溯到结果文件、图表必须存在且展示什么、场地限制（页数/匿名） |

验收契约的关键要求是“**可检查**”：

- ✅ “摘要中每个数字都能在 `results/` 的某个文件里找到”
- ❌ “写作清晰”（无法检验，不算断言）

这条契约由**评审者对抗性谈判后冻结**，最后用来给成品打分——它同时充当“写作时的清单”和“评分时的 rubric”（`skills/paper-writing/SKILL.md:192-290`）。

**产物**：上述四份 Markdown。**这一步不做评审就不进入下一步**（计划本身要过一轮跨模型评审）。

### 步骤 ④：执行（宿主工具的舞台）

**做什么**：这是唯一一个“模型直接干活”的阶段，具体动作取决于任务类型：

| 任务 | 典型动作 | 产物 |
|---|---|---|
| 实验 | 写训练/评测脚本 → 交叉评审 → 先跑最小 sanity → 部署全量 → 收集指标 | `EXPERIMENT_RESULTS.md`、结果 JSON/CSV |
| 论文 | 生成图 → 写 LaTeX 章节 → 编译 → 修 overfull hbox → 检查页数 | `paper/main.tex`、`main.pdf` |
| 分析 | 读结果、算统计、出对比表 | 表格/图表 + 结论 |

**流程约束**：

- **先小后大**：`SANITY_FIRST` 先跑最小实验验证环境，避免浪费 GPU（`skills/experiment-bridge/SKILL.md:34-43`）。
- **并行只用于生成**：需要“广度”时可扇出子代理，但子代理**只产出候选，不打分**（`skills/shared-references/fan-out-pattern.md:9-14`）。
- **完成以产物为准**：作业队列判定“完成”看 `expected_output` 是否存在，而不是进程退出码（`tools/experiment_queue/README.md:106-111`）。

**失败处理**：自动 debug 受次数限制（如 3 次），到上限就**停下来报告**，不无限重试。

### 步骤 ⑤：评审（一次完整的信息搬运）

**做什么**：把“产物路径”而不是“产物的摘要”交给异族模型，让它自己读。

流程是固定的五拍：

```mermaid
sequenceDiagram
    participant E as 执行者
    participant M as MCP 桥
    participant R as 评审者(异族)
    participant T as 磁盘
    E->>E: 1 选后端（内联 → 项目配置 → 宿主默认）
    E->>M: 2 发请求（路径清单 + 范围限制 + 记忆）
    M->>R: 3 拉起子进程或调 API
    R-->>M: 4 分数 + 裁决 + 弱点 + 最小修复
    M-->>E: 5 返回 threadId 与文本
    E->>T: 落 trace（prompt 与 response 全文）
    T->>T: 供后续审计与复现
```

**三个必须遵守的细节**：

1. **只给路径**：prompt 里放文件路径与“变更文件清单”，不放执行者的自我总结——否则评审会被叙事带偏（`AGENT_GUIDE.md:233`）。
2. **记忆按模式开关**：`hard`/`nightmare` 会把 `REVIEWER_MEMORY.md` 粘进 prompt，让评审者追踪“上轮的怀疑有没有被真正解决”。
3. **线程新鲜度分两类**：普通评审（如 `/auto-review-loop` 的常规轮次）**保留**同一评审会话，让评审者记得自己上轮的怀疑；**审计类技能在其评审边界上必须开新会话**（`AGENT_GUIDE.md:234`）。更严格的“每轮都新开线程”是早期硬规则——`docs/ARIS_INTRO.md:43` 记录过一次真实事故：`codex-reply` 链把分数从 3/10 抬到 8/10，因此当时改成每轮新开；现行通用约定仍是上面那条。

**产物**：`.aris/traces/<skill>/<date>_run<NN>/` 下的 `request.json` / `response.md` / `meta.json`。

### 步骤 ⑥：门禁与状态迁移（唯一有权说“通过”的环节）

评审给出的是**意见**；这一步才把它变成**状态**。分两条路：

**路径甲：循环类（要不要再来一轮）**

```bash
python3 tools/review_gate.py ...
# → decision: stop | continue | escalate
#   是否需要外部终审、身份可信度、独立性如何
```

停止条件是**与**关系：`score ≥ 6 AND verdict ∈ {ready, almost}`；到 `MAX_ROUNDS=4` 是**强制停轮**，不是强制通过——此时若仍无正面裁决，按“带着未解决问题收尾并报告”处理（`skills/auto-review-loop/SKILL.md:23-37`，`skills/research-pipeline/SKILL.md:400-403`）。

**路径乙：审计类（能不能交付）**

| 裁决 | 含义 | 流程往哪走 |
|---|---|---|
| `PASS` / `WARN` | 通过 / 有瑕疵 | 继续 |
| `NOT_APPLICABLE` | 检查了，但没有可审对象 | 继续（必须有裁决文件为证） |
| `FAIL` / `BLOCKED` / `ERROR` | 致命 / 缺证据 / 出错 | **阻断**，回到步骤 ④ 补证据或重做 |

最终由**确定性验证器**统一裁决：

```bash
bash tools/verify_paper_audits.sh <paper-dir>
# 退出 0：全部齐备、schema 合法、哈希未变、trace 存在
# 退出非 0：缺件 / 非法 / STALE（论文改过但审计没重跑）
```

**状态迁移**：只有 `accept()` 能写 `accepted`，且必须提供 `verdict_id` + `reviewer`——没有“我说完成了”。

### 步骤 ⑦：记录与持久化（每轮必做）

| 记什么 | 写哪里 | 覆盖策略 |
|---|---|---|
| 本轮评审全文 | `.aris/traces/...` | 新增，不改 |
| 轮次/线程/分数 | `review-stage/REVIEW_STATE.json` | **每轮覆盖**（只要最新） |
| 累计评审日志 | `review-stage/AUTO_REVIEW.md` | 追加 |
| 外部终审收据 | `review-stage/ACQUITTAL_LOG.jsonl` | **只追加，永不覆盖** |
| 阶段状态 | `.aris/runs/<run_id>.json` | 原子替换 |
| 产物清单 | `MANIFEST.md` | 追加 |

同一份信息的两种节奏（覆盖 vs 追加）是刻意设计：**恢复只需最新状态，审计需要完整历史**。

### 步骤 ⑧：收尾与交付

**做什么**：

1. 生成 Final Report：做了什么、分数轨迹、产物路径、**遗留问题清单**；
2. 标注 `submission-ready: yes/no`——这个标记**不是模型写的形容词，而是验证器退出码的转写**；
3. 需要人读时渲染 HTML（`/render-html`），但 Markdown/JSON 始终是正本；
4. 把 `run` 标为完成（`status=completed`），避免下次误续跑。

**失败收尾也是收尾**：任何阶段走不下去时，ARIS 要求“明确报告 + 给出替代方案”，而不是硬推或静默（`skills/research-pipeline/SKILL.md:400-403`）。

---

## 4. 流程的三种节奏（同一个流程的三个嵌套尺度）

```mermaid
flowchart LR
    X[外循环<br/>心跳/定时器<br/>只驱动] --> Y[阶段循环<br/>阶段推进 + accept]
    Y --> Z[内循环<br/>一轮评审 A 到 E]
    Z --> Y
    Y --> X
```

| 尺度 | 周期 | 何时结束 | 谁裁决 |
|---|---|---|---|
| **内循环**（一轮评审） | 分钟级 | 本轮修复实施完、结果收到 | 异族评审给分，`review_gate.py` 决定 stop |
| **阶段循环**（阶段推进） | 十分钟到小时级 | 阶段产物写出且门禁通过 | 验证器/评审 + `accept()` |
| **外循环**（无人值守心跳） | 分钟到小时 | 运行完成或人工介入 | **不裁决**，只发现“停滞”并推动 |

一条硬规则贯穿三个尺度：

> **心跳可以说“继续/换个方向”，绝不能说“够好了”。** —— `skills/research-pipeline/SKILL.md:21-29`

停滞判定本身也是计数型的（连续 N 轮没有新发现 → 换结构性约束 → 再不行就升级给人），不是“我觉得没进展”。

---

## 5. 异常路径（流程真正的分岔都在这里）

| 情形 | 谁发现 | 流程怎么走 | 是否可自动恢复 |
|---|---|---|---|
| 评审后端不可用 | 执行者按路由规则判定 | 直接 `REVIEW_UNAVAILABLE`，**不换一个同族模型凑数** | 换后端后可重试 |
| 审计 `BLOCKED`（缺证据） | 审计技能 + 验证器 | 阻断出稿；要么补 `results/`，要么降 `assurance` 到 draft | 半自动 |
| 审计 `STALE`（论文改过） | 验证器重算哈希 | 阻断；重跑受影响的审计 | 可 |
| 实验失败 | 部署技能 | 自动 debug（限次）→ 仍失败则报告并建议替代 | 限次 |
| 上下文被压缩 | 下一轮读取时 | 读 `REVIEW_STATE.json` 恢复轮次，从下一轮继续 | 可 |
| 进程崩溃/中断 | 下次启动 | `run_state` 续跑：重跑 `running/failed`，**重审** `done` 但未 `accepted` 的阶段 | 可 |
| 无限打转 | `iteration_log.py` 计数 | `pivot=structural`（换结构）→ `pivot=human`（找人） | 需人 |
| 需要人拍板 | `AUTO_PROCEED=false` | 停在检查点，等人回 | —— |

**共同设计原则**：所有异常都往“**停下并留下证据**”走，而不是“兜底猜一个”。

---

## 6. 时间尺度与产物落点

| 阶段 | 典型耗时 | 能否无人值守 | 关键产物 |
|---|---|---|---|
| ① 启动 | 秒级 | 是 | `.aris/runs/<run_id>.json` |
| ② 装载 | 秒级 | 是 | —— |
| ③ 定义完成 | 30–60 分钟 | 是（`AUTO_PROCEED=true`） | `IDEA_REPORT.md`、`EXPERIMENT_PLAN.md`、`PAPER_ACCEPTANCE_CONTRACT.md` |
| ④ 执行 | 30 分钟–数小时 | 是 | 代码、结果、`EXPERIMENT_RESULTS.md`、`main.tex` |
| ⑤ 评审 | 每轮数分钟 | 是 | `.aris/traces/...`、`AUTO_REVIEW.md` |
| ⑥ 门禁 | 秒级–分钟级 | 是（但结果可能是“停”） | `REVIEW_STATE.json`、审计 `*.json`、验证器报告 |
| ⑦ 记录 | 秒级 | 是 | 状态与日志 |
| ⑧ 收尾 | 分钟级 | 是 | Final Report、`paper/main.pdf` |

> 表中时长是**经验估计**（来自 `skills/research-pipeline/SKILL.md:405-413` 的作者口径与本机粗观），不是基准测量；真实耗时可差一个数量级，取决于模型延迟、GPU 排队与修复轮数。

作者给出的“过夜”节奏可以照抄：**傍晚启动想法与实验，睡前让它自己进入评审循环，早上直接看收尾报告**——“Run Stage 1 in the evening, launch Stage 2-3 before bed, wake up to a reviewed paper.”（`skills/research-pipeline/SKILL.md:405-413`）。

---

## 7. 把流程写成可执行语义（一页伪代码）

```text
run = start_run(root, run_id, phases)          # 所有阶段 pending

for phase in phases_not_terminal(run):        # 只跳过 accepted / skipped
    load_context(CLAUDE.md, contract, findings, run_state)
    set(phase, 'running')

    define_done(phase)                        # 计划 + 可检验验收契约
    contract_review(phase)                    # 契约本身先过一次异族评审；不过则不进入执行
    loop:                                     # 内循环（review → fix）
        artifact = execute(phase)             # 写代码 / 跑实验 / 写章节
        review   = call_reviewer(paths_only, memory)
        if review == UNAVAILABLE:             # 后端不可用：fail-closed，不猜不降级
            stop_and_report('REVIEW_UNAVAILABLE')
        trace(review)                         # prompt + response 全文落盘
        next     = review_gate(review)        # stop / continue / escalate
        document_round(review, actions)       # AUTO_REVIEW.md + REVIEW_STATE.json
        if next == 'stop':     break
        if next == 'escalate': escalate_to_human(); break
        if rounds >= 4:        break          # 强制停轮，不等于通过

    if phase_has_gate(phase):
        verdict = audit(phase)                # 6 态之一
        if verdict in {FAIL, BLOCKED, ERROR}:
            set(phase, 'done')                # 保持未验收 → 下次续跑会重审
            stop_and_report(verdict)

    if gate_passed(phase):
        set(phase, 'done', artifact)
        accept(phase, verdict_id, reviewer)   # 唯一能写 accepted 的入口

finalize(run)                                 # Final Report + submission-ready
```

这就是“主要工作流程”的全部骨架：**上下文 → 定义完成 → 执行 → 评审 → 门禁 → 记录 → 推进**，循环到没有阶段可推进为止。

---

## 8. 与“这个项目包含哪些工作流”的区别

| 问题 | 回答的东西 | 在哪看 |
|---|---|---|
| **包含哪些工作流？** | W1 想法发现、W1.5 实验桥、W2 自动评审、W3 论文写作、W4 回复审稿、W5 换场重投、W6 会议报告、M 自优化 | 入口清单（如 `docs/SKILLS_CATALOG.md`） |
| **主要工作流程是什么？** | 上述每个入口**背后共用**的那台机器：启动 → 定义完成 → 执行 → 评审 → 门禁 → 记录 → 收尾 | **本文** |

一个直观的验证：无论你从 `/idea-discovery`、`/auto-review-loop` 还是 `/paper-writing` 进入，**流程骨架完全一样**——都要先定“完成”的标准、都要过一次异族评审、都要过门禁、都要落盘；差别只在“产物类型”和“审计项目”。

---

## 9. 一句话记住

> **先定标准，再干活；干完让别人判；判完写进文件；断了从文件里接着走。**

这四句就是 ARIS 的主要工作流程——也是它能“让人去睡觉”的全部原因。
