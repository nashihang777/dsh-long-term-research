# ARIS 项目解析文档

> 解析对象：`其他项目/Auto-claude-code-research-in-sleep-main/Auto-claude-code-research-in-sleep-main`（Auto-claude-code-research-in-sleep，简称 **ARIS**）
> 解析目标：它和智能体框架如何协作、各自负责什么、控制流与信息流如何组织、参考它时要注意什么
> 代码快照：目录直读（无 `.git`），`README.md` 记录的版本线已推进到 v0.4.28 / 87 skills

## 目录

| 章 | 内容 | 回答什么问题 |
|---|---|---|
| 0 | 规模与结论先行 | 它是什么？三条分工判断是什么？ |
| 1 | 仓库地图（六层结构） | 哪些目录是文档、哪些是脚本、哪些是桥、哪些是产物？ |
| 2 | 与智能体框架的分工 | 框架负责什么、ARIS 负责什么、边界在哪 |
| 3 | 控制流 | 一次运行怎么走、在哪停、谁来判、断了怎么续 |
| 4 | 信息流 | 技能之间怎么传数据、状态放哪、上下文怎么活下来 |
| 5 | 六个值得抄的设计 | 如果要借鉴，抄哪六条原则 |
| 6 | 参考它时的注意事项 | 移植清单、工程坑、成本与安全风险、最小可行集 |
| 附录 A–G | 安装契约 / hooks / CI / 文件索引 / 术语 / 命令序列 / 解析范围 | 落到操作 |

## 0. 规模与结论先行

### 0.1 仓库规模（实测）

| 指标 | 数值 | 说明 |
|---|---|---|
| 主技能（含 `SKILL.md`） | **87** | `skills/` 下一级目录，另有 `shared-references/` 等非技能目录 |
| Codex 镜像技能 | **87** | `skills/skills-codex/`，与主树一一对应 |
| 桥接服务 | **12** | `mcp-servers/`，11 个 MCP server + 1 个 HTTP 服务（feishu-bridge） |
| 确定性工具脚本 | **46** | `tools/` 一级 `.py`/`.sh` |
| 测试文件 | **89** | `tests/`，覆盖工具、门禁、MCP 桥、安装器 |
| 共享契约文档 | **32** | `skills/shared-references/` |
| 仓库体积 | ≈37 MB | 含 `community_papers/`、`assets/`、文档配图 |

### 0.2 一句话结论

**ARIS 不是智能体框架，而是挂在智能体框架上的一层“研究方法论 + 硬约束”**：它把“怎么做研究”写成 Markdown 流程（判断权交给宿主 LLM），把“不能含糊的迁移/门禁”写成脚本（判断权交给退出码），把“另一个模型的独立意见”写成 MCP 桥（判断权交给跨家族模型），把“状态”写成磁盘文件（判断权交给文件内容而非模型记忆）。

作者自己的定位句可以直接引用：

- `README.md:11` — “ARIS is a methodology, not a platform. What matters is the research workflow — take it wherever you go.”
- `docs/ARIS_INTRO.md:7` — “a collection of 87 composable Claude Code skills that orchestrate cross-model collaboration: Claude Code drives ... while an external LLM ... acts as a critical reviewer.”
- `AGENT_GUIDE.md:5` — “ARIS is a research harness: composable Markdown skills ... Executor writes code & papers; reviewer critiques independently.”

### 0.3 三条分工判断（先记住这三句，后面都是展开）

1. **宿主框架负责“能跑起来”**：会话、工具调用、权限沙箱、子代理、上下文压缩、斜杠命令/技能发现、MCP 客户端协议、定时器与 hooks。ARIS 一样都不实现。
2. **ARIS 负责“跑得对、跑得住、跑得可审计”**：流程顺序、产物契约、跨模型评审协议、门禁与裁决状态机、断点续跑、跨宿主的桥接实现。
3. **两者唯一的强耦合点是四个接口**：`SKILL.md` frontmatter（发现与权限）、MCP 工具名（`mcp__codex__codex` 等）、Bash 调用（`tools/*.py|sh`）、磁盘产物（`.md`/`.json`/`.aris/`）。任何移植工作，本质都是重写这四个接口在目标框架里的对应物。

---

## 1. 仓库地图：六层结构

ARIS 的目录不是按“功能模块”分的，而是按**执行主体**分的。这一层认知是理解它的关键。

| 层 | 目录 | 形态 | 谁执行 | 失败表现 |
|---|---|---|---|---|
| ① 声明层 | `skills/<name>/SKILL.md` | Markdown + YAML frontmatter | **宿主 LLM** 读入上下文后按文执行 | 模型漏读/跳步，无报错 |
| ② 契约层 | `skills/shared-references/*.md` | 纯约定文档 | **宿主 LLM** 读入后自检 | 约定漂移、内部矛盾 |
| ③ 确定性层 | `tools/*.py`、`tools/*.sh` | CLI 脚本 | LLM 通过 Bash 调；或 hooks 调 | 退出码非 0、路径解析失败 |
| ④ 桥接层 | `mcp-servers/*/server.py` | JSON-RPC over stdio | **宿主 MCP 客户端**托管为子进程 | 工具不可见、调用超时 |
| ⑤ 适配层 | `.claude-plugin/`、`.codex-plugin/`、`tools/install_aris*`、`commands/`、`agents/` | 清单与安装器 | 用户在终端执行一次 | 技能不出现、MCP 未注册 |
| ⑥ 产物层 | 项目侧 `idea-stage/`、`refine-logs/`、`review-stage/`、`paper/`、`.aris/` | Markdown / JSON / JSONL | 技能写入，技能与人类读取 | 流程“断片”，无法续跑 |

一个具体例子说明这套分层：`/auto-review-loop` 的“循环”写在 `skills/auto-review-loop/SKILL.md`（1008 行，① 层），但“这一轮该 stop 还是 escalate”被抽成 `tools/review_gate.py`（③ 层），该脚本的 docstring 直接写明动机：

> “The skill remains the orchestrator. This helper owns only the stop/continue/escalate decision so that the safety-critical transition table is executable and testable instead of existing solely as prose in SKILL.md.” — `tools/review_gate.py:1-7`

这就是 ARIS 的通用套路：**判断用散文，迁移用代码**。

---

## 2. 与智能体框架的分工（核心问题）

### 2.1 宿主框架提供什么，ARIS 在哪里依赖它

| 宿主能力 | 具体形态 | ARIS 的依赖点 | 依赖强度 |
|---|---|---|---|
| 会话与 LLM | 单会话上下文、多轮工具调用 | 所有 `SKILL.md` 都是给“当前会话里的模型”的指令 | 必需 |
| 技能发现与调用 | Claude Code 扫描 `~/.claude/skills`、`<proj>/.claude/skills`；插件命名空间 `/aris:xxx` | `tools/install_aris.sh:2-10`（扁平符号链接 + manifest）；`commands/setup.md:70-73`（`/aris:` 前缀规则） | 必需 |
| 权限声明 | frontmatter `allowed-tools` | 每个 SKILL 头部的 `allowed-tools:` 行（如 `skills/research-pipeline/SKILL.md:5`） | 强（决定技能能不能调 MCP/写文件） |
| 工具集 | Bash/Read/Write/Edit/Grep/Glob/WebSearch/WebFetch/Task/Skill | 全流程 | 必需 |
| 子代理 | `Task` / custom agent + `maxTurns` + 工具白名单 | `agents/aris-fanout-leaf.md:1-7`（只读叶子，`tools: Read, Grep, Glob`，`maxTurns: 8`） | 强（扇出质量取决于此） |
| MCP 客户端 | 启动 stdio 子进程、`tools/list`、`tools/call`、progress 通知 | `mcp-servers/*/server.py` 全部；`commands/setup.md:31-64` | 必需（没有 MCP 就没有跨模型评审） |
| 上下文压缩 | 自动 compact | `REVIEW_STATE.json` 恢复协议（`skills/auto-review-loop/SKILL.md:165-212`） | 中（压缩会打断循环） |
| 定时/循环 | `/loop`、`CronCreate`、外部 cron | `skills/shared-references/external-cadence.md`；心跳规则在 `skills/research-pipeline/SKILL.md:21-39` | 可选（过夜无人值守时才需要） |
| Hooks | `PostToolUse`/`SessionStart` 等事件 → 执行命令 | `templates/claude-hooks/meta_logging.json:1-72`（写 `.aris/meta/events.jsonl`）、`corpus_write_guard.json` | 可选 |
| 文件系统写权限 | 沙箱/审批模式 | 全部产物写入；`--dangerously-skip-permissions` 类模式是过夜运行的前提 | 必需 |

### 2.2 ARIS 负责什么

| ARIS 职责 | 载体 | 典型证据 |
|---|---|---|
| 研究流程的定义与顺序 | 87 个 `SKILL.md`，按 W1/W1.5/W2/W3/W4/W5/W6 + M 组织 | `docs/SKILLS_CATALOG.md:21-186` 的分组表 |
| 阶段间产物契约（谁写、谁读） | 表格化的 artifact contract | `AGENT_GUIDE.md:189-211`；`docs/PROJECT_FILES_GUIDE.md:15-49` |
| 跨模型评审协议 | 评审路由 + “只给路径” + trace | `skills/shared-references/reviewer-backends.md`、`reviewer-routing.md`、`review-tracing.md:23-37` |
| 裁决与门禁状态机 | 6 态裁决、`done/accepted` 拆分、5 层审计链 | `assurance-contract.md:63-92`、`resumable-runs.md:14-39`、`AGENT_GUIDE.md:154-170` |
| 确定性校验器 | 哈希重算、schema 校验、覆盖率统计 | `tools/verify_paper_audits.sh:1-20`、`tools/evidence_check.py:1-16`、`tools/forensics_gate.py:1-14` |
| 状态持久化与续跑 | `.aris/runs/*.json`、`REVIEW_STATE.json`、`ACQUITTAL_LOG.jsonl` | `tools/run_state.py:9-36` |
| 跨宿主的“缺口填补”实现 | 12 个 MCP server（把别的模型/CLI 接进来） | `mcp-servers/codex-exec/server.py:2-23` |
| 安装/升级/自检 | 安装器 + 89 个测试 + CI | `tools/install_aris.sh:1-70`、`.github/workflows/*.yml` |

### 2.3 一句话划界

> **宿主负责“执行能力”，ARIS 负责“执行纪律”。**

宿主给你一个会写代码、会跑命令、会读文件的模型；ARIS 规定它**按什么顺序**做、**做到什么程度算完**、**谁有权说“可以了”**、**中断后从哪继续**。所以把 ARIS 换到另一个框架上，代码几乎不用改（都是 Markdown），但**纪律的强制性会掉一大截**——因为强制力来自宿主提供的 hooks、Task、MCP、定时器与权限系统。

### 2.4 三处“框架缺口”，ARIS 用什么补

| 缺口 | 框架原生的做法 | 问题 | ARIS 的补法 |
|---|---|---|---|
| ① 模型无法独立评价自己 | 同族子代理自评 | 同一家族共享盲区，分数膨胀（`docs/ARIS_INTRO.md:27`） | 跨家族评审：MCP 桥接 codex/gemini/claude/grok；家族判定与拒绝同族（`tools/review_gate.py:24-31`，`assurance-contract.md:149-163`） |
| ② 会话一压缩就“失忆” | 靠上下文 | 4 轮循环被打断即从零开始 | 三件套：`REVIEW_STATE.json`（轮次/线程/分数）、`.aris/runs/<run_id>.json`（阶段状态）、`AUTO_REVIEW.md`（累计日志） |
| ③ “做完了”与“做对了”混淆 | 模型自称完成 | 无外部可验证证据 | `done`/`accepted` 状态拆分 + 裁决需 `verdict_id + reviewer`（`tools/run_state.py:229-282`），executor 不能自己 `accept` |

### 2.5 为什么“扇出”不等于“评审”

ARIS 把并行子代理严格限制在**生成侧**：

> “Fan-out is 火力 (firepower); the jury is 裁判席 (the bench). Subagents GENERATE candidates; they NEVER score them.” — `skills/shared-references/fan-out-pattern.md:9-14`

对应实现：`agents/aris-fanout-leaf.md` 的叶子 worker 明确禁止“rank / accept / reject / judge”，只返回 `shard_id / covered_unit_ids / status`；合并、去重、覆盖率回执、裁决全部由父代理与跨模型陪审团完成（`agents/aris-fanout-leaf.md:14-38`，`fan-out-pattern.md:16-51`）。

### 2.6 桥接层：12 个桥接服务各自补什么（11 个 MCP + 1 个 HTTP）

这是“ARIS 如何把框架外的东西接进来”的具体清单。命名规则统一为 `mcp__<server 名>__<tool 名>`：

| 目录 | 暴露的工具 | 底层调什么 | 用途 |
|---|---|---|---|
| `codex-exec` | `codex`、`codex-reply` | `codex exec` / `codex exec resume` | **默认评审通道**，零依赖 stdio 桥 |
| `claude-review` | `review`、`review_reply`、`review_start`、`review_reply_start`、`review_status` | Claude Code CLI | 用 Claude 当评审者（当执行者是 GPT 时） |
| `gemini-review` | 同上 5 个 | Gemini / Antigravity CLI | 用 Gemini 当评审者 |
| `antigravity-exec` | `antigravity`、`antigravity-reply` | Antigravity CLI | 第三条独立评审/执行通道 |
| `grok-exec` | `grok`、`grok-reply` | Grok CLI | 第四条通道（含只读工具集 `read_file,grep,list_dir`） |
| `cursor-exec` | `cursor`、`cursor-reply` | Cursor CLI | 在 Cursor 生态里当评审/执行者 |
| `llm-chat` | `review`、`review_reply`、`chat` | 任意 OpenAI 兼容 HTTP 接口 | **无 OpenAI/Anthropic 订阅时的通用兜底**（DeepSeek/GLM/Kimi/Qwen…） |
| `minimax-chat` | `minimax-chat` | MiniMax API | 变体专用通道 |
| `manual-review` | `review`、`review_reply` | 人工：本地网页 / 文件交换 | **零 API 成本**的跨模型评审：你复制 prompt 给另一个模型，粘贴回响应 |
| `model-worker` | `worker`、`worker_reply` | Antigravity / Grok / Claude Code 的**文件读写会话** | “写作工人”：让另一个模型直接读写草稿文件并多轮修订 |
| `codex-image2` | `generate_start`、`generate_status` | 图像生成后端 | 论文插图（异步任务式，start + status 轮询） |
| `feishu-bridge` | （HTTP 服务，非 MCP） | 飞书开放接口 | 把“等你审批/回执”这件事推到手机，过夜运行时用 |

读这张表就能看出 ARIS 的“外部世界接口”全在这 12 个目录里：**它们不实现任何研究逻辑，只负责把某条 CLI/API 包装成宿主可调用的工具，并统一返回 `{threadId, content}` 这种可续接的形状**（`mcp-servers/codex-exec/server.py:2-23, 339-372`）。

---

## 3. 控制流

### 3.1 控制流分五层（谁在真正驱动）

```mermaid
flowchart TD
    U[用户 / 外部 cron / /loop 心跳] -->|一条斜杠命令或自然语言| H[宿主智能体会话]
    H -->|读取并执行| S1[编排技能 SKILL.md<br/>research-pipeline / idea-discovery / paper-writing]
    S1 -->|内部再调用 Skill| S2[子技能 SKILL.md<br/>research-lit / idea-creator / paper-plan ...]
    S2 -->|Bash 调用| T[确定性工具 tools 下的 py 与 sh<br/>run_state / review_gate / verify_paper_audits]
    S2 -->|MCP 工具调用| M[桥接层 mcp-servers/*<br/>codex-exec / claude-review / model-worker]
    M -->|子进程| X[外部 CLI/API<br/>codex exec / gemini / claude / 兼容 OpenAI 接口]
    S1 -->|写| A[(项目产物<br/>IDEA_REPORT.md / REVIEW_STATE.json ...)]
    T -->|读写| B[(运行时状态 .aris/<br/>runs / traces / meta / queue)]
    A -->|下一阶段读取| S2
    H -->|hooks| B
```

要点：**图里没有“ARIS 进程”**。ARIS 没有常驻调度器（`aris-monitor` 只是 macOS 通知小挂件，`watchdog.py` 是可选的服务器端守护）。真正驱动控制流的是宿主会话里那个 LLM，它每一步都在读 Markdown 并决定下一步。

### 3.2 主链路 W1 → W1.5 → W2 → W3

入口：`/research-pipeline "方向"`（`skills/research-pipeline/SKILL.md:1-70`）。它把四个工作流串起来，并且**只在必要时才停**：

| 阶段 | 技能 | 内部子技能 | 产物 | 门禁 | 谁裁决 |
|---|---|---|---|---|---|
| W1 想法发现 | `/idea-discovery` | `research-lit → idea-creator → novelty-check → research-review → research-refine-pipeline` | `idea-stage/IDEA_REPORT.md`、`refine-logs/FINAL_PROPOSAL.md`、`refine-logs/EXPERIMENT_PLAN.md` | **Gate 1 选题门** | 跨模型陪审团（novelty-check）；`accepted` 记录 reviewer 与 thread id |
| W1.5 实验桥 | `/experiment-bridge` | `run-experiment` / `experiment-queue` / `training-check` / `ablation-planner` | `refine-logs/EXPERIMENT_RESULTS.md`、`EXPERIMENT_TRACKER.md` | 代码评审 + sanity 先跑 | 跨模型代码评审；`accepted` 由**确定性**条件（作业真的跑完）触发 |
| W2 自动评审 | `/auto-review-loop` | 直接调 MCP reviewer | `review-stage/AUTO_REVIEW.md`、`REVIEW_STATE.json` | 分数 + 裁决双条件 | 跨模型评审（`score>=6 AND verdict∈{ready,almost}`） |
| W3 论文写作 | `/paper-writing` | `paper-plan → 1.5 验收契约 → paper-figure → paper-write → paper-compile → 4.5/4.7/5/5.5/5.6/5.8/5.9 审计 → 6 Final Report` | `paper/`、`PAPER_PLAN.md`、各类审计 `*.{md,json}` | 5 层审计 + 外部验证器 | `verify_paper_audits.sh` 退出码（确定性）+ 各审计的跨模型裁决 |

关键细节：

- **Stage 4 是“交接”而不是“写作”**：只产出 `NARRATIVE_REPORT.md` 与流水线报告（`skills/research-pipeline/SKILL.md:275-317`）。论文写作要显式 `AUTO_WRITE=true` 才进入。
- **Venue 没有默认值**：缺 venue 时“延后写作”，绝不猜（`skills/research-pipeline/SKILL.md:64-65, 343-351`）。
- **HTML 只是视图**：`NARRATIVE_REPORT.md` 用 `--no-review` 渲染成 HTML，失败不阻塞（`skills/research-pipeline/SKILL.md:66, 373-385`）。

### 3.3 单轮评审的时序（W2 的内循环）

`/auto-review-loop` 一轮的完整控制流（`skills/auto-review-loop/SKILL.md:282-522`）：

```mermaid
sequenceDiagram
    participant E as 执行者(宿主LLM)
    participant G as review_gate.py
    participant B as MCP 桥
    participant R as 评审模型
    participant D as 磁盘
    E->>D: Step -1/0 读 REVIEW_STATE.json，定 backend 与轮次快照
    E->>E: Phase A 组装评审 prompt（只给路径 + 范围限制块）
    E->>B: mcp__codex__codex / codex-reply
    B->>R: codex exec (model, effort, sandbox, cwd)
    R-->>B: 分数 + 裁决 + 弱点清单 + 记忆更新
    B-->>E: {threadId, content}
    E->>D: save_trace.sh 落 trace（prompt+response 全文）
    E->>G: review_gate.py 判定 stop / continue / escalate
    G-->>E: Transition(decision, next_backend, requires_external_acquittal, ...)
    alt 继续
        E->>E: Phase C/D 实施最小修复、重跑实验、收集新结果
        E->>D: Phase E 更新 AUTO_REVIEW.md + REVIEW_STATE.json
    else 停止
        E->>D: status=completed / ACQUITTAL_LOG.jsonl(如需)
    end
```

**停止条件是“与”不是“或”**，且 SKILL.md 自己承认历史上写错过：

> “POSITIVE_THRESHOLD: score >= 6/10 **AND** verdict ∈ {ready, almost} — both must hold. ... Earlier wording here used `or` and a stale verdict set ... the `AND` form is authoritative.” — `skills/auto-review-loop/SKILL.md:26`

注意“线程记忆”的两种相反策略并存：普通轮次用 `codex-reply` 复用 `threadId`（评审者记得自己上轮的怀疑），但**审计类技能在其评审边界上必须开新会话**（`AGENT_GUIDE.md:234`）。更严格的“每轮都新开”是早期硬规则——`docs/ARIS_INTRO.md:43` 记录过事故成因：`codex-reply` 链把分数从 3/10 抬到 8/10。因为“循环内的连续性”和“裁决的冷启动”是两个不同目标。

### 3.4 评审后端路由（控制流的分叉表）

同一个技能在不同宿主上要落到不同后端，ARIS 用“内联参数 → 项目配置 → 宿主默认”的三级优先级 + 一个探测协议解决：

| 后端 | 触发条件 | 调用形态 | 独立性证据 |
|---|---|---|---|
| `codex` | 默认（Claude Code / Codex / 多数宿主） | `mcp__codex__codex` + `codex-reply`（复线程） | 返回的 model id + trace |
| `copilot-native` | 绑定中的 Copilot 根会话且探测成功 | 宿主原生 `task(agent_type=rubber-duck)` | 宿主事件证据（`copilot_native_evidence.py verify`） |
| `copilot`（兼容） | 显式 `--reviewer: copilot` | `copilot --agent <profile> --model ...` 子进程 | 调用方声明，标 `unverified` |
| `claude-code` / `antigravity` / `grok` | 显式或项目配置 | 各自 MCP server 的 first/reply 协议 | 返回的 model id |
| `manual` | 无 API key 时 | `mcp__manual_review__review`，浏览器/文件收人工粘贴 | 响应首行 `Reviewer-Model:` |

路由实现：`tools/reviewer_route.py:57-79`（内联 > 项目 `.aris/reviewer.json` > 宿主默认，并做 provider-local 选项校验）；不可用一律 `REVIEW_UNAVAILABLE`，**不猜、不静默降级**（`skills/auto-review-loop/SKILL.md:44-59`）。

### 3.5 审计链与 assurance 状态机

W3 的提交门槛由 5 层跨模型审计 + 1 个确定性验证器把守（`AGENT_GUIDE.md:154-170`）：

| 层 | 技能 | 问的问题 | 产物 |
|:--:|---|---|---|
| 1 | `/experiment-audit` | 评测代码诚实吗（无假 GT、无自归一化、无幽灵结果） | `EXPERIMENT_AUDIT.{md,json}` |
| 2 | `/result-to-claim` | 结论真能从结果推出来吗 | 写入 research-wiki 的 claim 状态 |
| 3 | `/paper-claim-audit` | 论文里的数字如实吗（零上下文评审） | `PAPER_CLAIM_AUDIT.{md,json}` |
| 4 | `/citation-audit` | 每条 `\cite{}` 存在性/元数据/语境合适吗 | `CITATION_AUDIT.{md,json}` |
| 5 | `/kill-argument` | 最强的 200 词拒稿意见 + 独立裁判逐点打分 | `KILL_ARGUMENT.{md,json}` |

裁决词表是 **6 态**，且区分“没查”和“查了但没有”（`assurance-contract.md:63-92`）：

| 裁决 | 含义 | 是否阻断提交 |
|---|---|---|
| `PASS` | 全部通过 | 否 |
| `WARN` | 有问题但不致命 | 否 |
| `FAIL` | 有致命问题 | **是** |
| `NOT_APPLICABLE` | 探测器阴性，但仍写了裁决文件 | 否 |
| `BLOCKED` | 本应审计但缺少前置证据（如声称 89.2% 却没有 `results/`） | **是** |
| `ERROR` | 调用失败/超时/格式错 | **是**（submission 级） |

`assurance` 与 `effort` 是两个**独立轴**，这是 ARIS 一次真实事故后的设计（`assurance-contract.md:15-32`）：历史上 `effort: beast` 因为“探测器阴性就跳过”而静默漏掉三个提交级审计，用户拿到“draft 质量”的论文。修复方式：

```
effort   : lite | balanced | max | beast          （深度/成本）
assurance: draft | polished | conference-ready | submission （审计严格度）
默认映射 : lite/balanced → draft ; max/beast → submission
```

在 `submission` 档，`paper-writing` Phase 6 调 `verify_paper_audits.sh`，**非 0 退出即拒绝出 Final Report**（`skills/paper-writing/SKILL.md:112-148`）。验证器做的是确定性工作：找清单、验 schema、重算 `audited_input_hashes` 的 SHA256（改了论文就 `STALE`）、验 `trace_path` 非空（`assurance-contract.md:173-196`）。

### 3.6 无人值守：心跳只能“驱动”，不能“裁决”

过夜运行需要外部定时器，但 ARIS 给心跳划了死线：

> “An overnight `/loop` / `CronCreate` heartbeat may wake, detect a **stalled** phase ... and **nudge** it forward — it may NEVER decide the work is good ... A heartbeat may say 'keep going,' never 'good enough.'” — `skills/research-pipeline/SKILL.md:21-29`

配套的停滞检测是**计数型**而非评价型（`tools/iteration_log.py:1-16`）：每 tick 记录“本轮新增了几个具体发现”，连续 0 次计数累积成 `stale_count`：

| stale_count | 返回 `pivot` | 要求的动作 |
|---|---|---|
| 0–1 | `none` | 继续 |
| ≥2 | `structural` | 必须换**结构性约束**（重新定目标/数据/表示），并记录已试方向 |
| ≥4 | `human` | 停止盲目推进，升级给人 |

另一个组件 `tools/watchdog.py` 是服务器端守护进程：监视训练/下载/循环任务，输出 `status/<task>.json` 与 `summary.txt`，把 DEAD/STALLED/IDLE 写进 `alerts.log`（`tools/watchdog.py:1-32`）。它的自我定位与心跳一致：**只检测，不赦免**。

### 3.7 断点续跑：状态机 `pending → running → done → accepted`

这是 ARIS 最有移植价值的一段控制流（`tools/run_state.py`，`skills/shared-references/resumable-runs.md`）：

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> running: set running
    running --> done: set done --artifact [path]
    running --> failed: set failed
    failed --> running: 重试
    done --> accepted: accept --verdict-id --reviewer
    done --> provisional: mark-provisional（同族评审）
    pending --> skipped: 配置决定（如 AUTO_WRITE=false）
    accepted --> [*]
    skipped --> [*]
```

三条硬规则（写在代码里，不只是文档）：

1. **`set` 只能写** `pending/running/done/failed/skipped`；`accepted` 只能由 `accept()` 写，且**必须**带 `verdict_id` + `reviewer`（`tools/run_state.py:61-69, 229-282`）。
2. **续跑是“向前找到第一个非终态阶段”**，只跳过 `{accepted, skipped}`。所以“自称 done 但没通过审计”的阶段会被**重新审计**，永不静默放过（`resumable-runs.md:29-33`）。
3. **单写者 + 原子落盘**：`flock` 行级锁（POSIX）+ 同目录临时文件 `os.replace`（`tools/run_state.py:90-135`）。

`accepted` 记录的是“可审计的把手”而不是标签：codex 线程 id、trace 目录，或验证器报告的路径/sha（`resumable-runs.md:52-58`）。

### 3.8 并行：扇出与实验队列

**扇出（生成侧并行）** 有明文上限与降级阶梯（`fan-out-pattern.md:16-51`）：

```yaml
ARIS_FANOUT_AGENT_TYPE: aris-fanout-leaf   # 只读、无委派、无 shell
ARIS_FANOUT_MAX_SHARDS: 8
ARIS_FANOUT_MAX_CONCURRENCY: 4
ARIS_FANOUT_SHARD_MAX_TURNS: 8
ARIS_FANOUT_ALLOW_RECURSION: false
ARIS_FANOUT_REQUIRE_COVERAGE_RECEIPT: true  # 覆盖率回执：只证明覆盖，不证明质量
```

**实验队列（计算侧并行）** 是另一条独立控制流：把 grid spec 展开成 manifest，在远端主机以 `nohup` 跑调度器（`tools/experiment_queue/README.md:90-111`）：

```
pending → running → completed
                 ↘ failed_oom → pending (延迟重试，最多 max_attempts)
                              ↘ stuck (重试用尽)
                 ↘ failed_other → stuck
```

队列的三个不变量值得单独记住：**不重叠占卡**（只分配 `memory.used < 500MiB` 的卡）、**状态即真相**（`queue_state.json` 每步原子落盘、可 kill 后重启）、**完成以产物为准**（`expected_output` 存在才算完成，不看进程退出）。

### 3.9 控制流的权威顺序

当文档之间冲突时，ARIS 规定了优先级（接手它时最该先看的一段）：

| 冲突 | 谁赢 | 出处 |
|---|---|---|
| `AGENT_GUIDE.md` vs 某个 `SKILL.md` | **SKILL.md** | `AGENT_GUIDE.md:7-10` |
| SKILL.md 散文 vs 脚本行为 | **脚本**（门禁看退出码） | `tools/review_gate.py:1-7`；`assurance-contract.md:173-196` |
| 子技能 vs 父技能对“是否阻断”的判断 | **父技能**（子技能只发裁决，不阻断） | `assurance-contract.md:198-213` |

---

## 4. 信息流

### 4.1 第一原则：技能之间不共享上下文，只共享文件

ARIS 的跨技能接口**全部是磁盘产物**，不是消息、不是内存对象。`AGENT_GUIDE.md:189-211` 给了一张 artifact contract 表，可以直接当“数据字典”用：

| 产物 | 生产者 | 消费者 | 本质 |
|---|---|---|---|
| `IDEA_REPORT.md` | `/idea-discovery` | `/experiment-bridge` | 排行后的想法 + pilot 结果 |
| `refine-logs/FINAL_PROPOSAL.md` | `/research-refine` | `/experiment-plan` | 冻结的问题与方法定义 |
| `refine-logs/EXPERIMENT_PLAN.md` | `/experiment-plan` | `/experiment-bridge` | 以 claim 驱动的实验路线图 |
| `EXPERIMENT_LOG.md` / `EXPERIMENT_TRACKER.md` | `/experiment-bridge` | `/auto-review-loop`、`/result-to-claim` | “跑了什么”与“还剩什么” |
| `NARRATIVE_REPORT.md` | `/auto-review-loop` 或人 | `/paper-writing` | 叙事交接（唯一被信任的摘要） |
| `paper/main.tex` / `main.pdf` | `/paper-write` / `/paper-compile` | 后续审计与改进循环 | 可编译产物 |
| `REVIEW_STATE.json` | `/auto-review-loop` | 自己（压缩恢复） | 轮次/线程/分数的**唯一可靠记忆** |
| `EXPERIMENT_AUDIT/PAPER_CLAIM_AUDIT/CITATION_AUDIT/KILL_ARGUMENT.{md,json}` | 对应审计技能 | 父技能 + 验证器 | 6 态裁决 + 哈希 + trace |
| `RESUBMIT_REPORT.json` | `/resubmit-pipeline` | 提交门验证器 | 7 态失败模式台账 |
| `<artifact>.review.json` | `/render-html` 评审门 | 人工分诊 | 渲染保真度审计 |
| `.aris/edit_whitelist.yaml` | 人或 `/resubmit-pipeline` | `/auto-paper-improvement-loop` | 允许改动的路径与操作 |
| `research-wiki/` | `/research-wiki` | `/idea-creator`、`/research-lit`、`/result-to-claim` | 长期记忆（含失败想法） |
| `.aris/meta/events.jsonl` | hooks（被动日志） | `/meta-optimize` | 使用行为样本 |
| `.aris/traces/<skill>/<date>_run<NN>/` | 所有评审类技能 | 审计/取证 | prompt+response 全文 |

这套约定的好处很直接：**任何阶段可以单独重跑，任何阶段可以换会话执行**，因为“接口”是文件而不是对话历史。

### 4.2 项目侧目录（一次完整研究长什么样）

```
project/
├── CLAUDE.md                      # 仪表盘：Pipeline Status + 约束 + 预算（模板见 templates/CLAUDE_MD_TEMPLATE.md）
├── findings.md                    # 轻量发现日志（异常/根因/决策），追加写
├── MANIFEST.md                    # 产物清单（自动维护）
├── idea-stage/                    # W1
│   ├── IDEA_REPORT.md / IDEA_CANDIDATES.md / REF_PAPER_SUMMARY.md
│   └── docs/research_contract.md  # 当前想法的聚焦上下文
├── refine-logs/                   # W1.5
│   ├── EXPERIMENT_PLAN.md / EXPERIMENT_TRACKER.md / EXPERIMENT_RESULTS.md
│   ├── EXPERIMENT_LOG.md / FINAL_PROPOSAL.md / REFINE_STATE.json
├── review-stage/                  # W2
│   ├── AUTO_REVIEW.md             # 累计评审日志
│   ├── REVIEW_STATE.json          # 恢复状态
│   ├── REVIEWER_MEMORY.md         # hard/nightmare 模式的评审者记忆
│   └── ACQUITTAL_LOG.jsonl        # 仅追加的外部终审收据
├── paper/                         # W3
│   ├── main.tex / main.pdf / roundN/
│   └── .aris/assurance.txt        # 本论文的 assurance 档位（验证器读它）
└── research-wiki/                 # 长期知识库（papers/ideas/experiments/claims/graph）
```

写入纪律：**双写**（`X_20250615_143022.md` 永久快照 + `X.md` 最新副本），下游只读固定名（`docs/PROJECT_FILES_GUIDE.md:133-149`）。

### 4.3 `.aris/` 运行时目录（状态与证据）

| 路径 | 内容 | 谁写 | 谁读 |
|---|---|---|---|
| `.aris/runs/<run_id>.json` | 阶段状态机 + gate 结果 + policy | `run_state.py` | 续跑、审计 |
| `.aris/runs/<run_id>.lock` | flock 文件 | `run_state.py` | 并发防护 |
| `.aris/traces/<skill>/<date>_run<NN>/` | `run.meta.json`、`NNN-<purpose>.{request.json,response.md,meta.json}` | `save_trace.sh` | 独立性审计、复现 |
| `.aris/meta/events.jsonl` | 技能调用/工具失败/参数覆盖事件 | hooks + `meta_opt/log_event.sh` | `/meta-optimize` |
| `.aris/tools/` | 指向仓库 `tools/` 的符号链接（安装器建） | `install_aris.sh` | 全部技能解析 helper |
| `.aris/installed-skills.txt` | 已安装技能清单 + `repo_root` | 安装器 | 解析链、升级 |
| `.aris/reviewer.json` | 项目级评审后端选择（`backend`/`model`/`effort`） | 人 | `reviewer_route.py` |
| `.aris/pending_review/` | manual-review 的 prompt/response 交换区 | manual-review server | 人工 |
| 远端 `~/.aris_queue/runs/<ts>/` | `manifest.json`、`queue_state.json`、`logs/` | `queue_manager.py` | 监控（`ssh + jq`） |
| `.aris/audit-verifier-report.json` | 审计验证器结构化报告 | `verify_paper_audits.sh` | 父技能/人 |

### 4.4 一次评审调用的信息流（含裁剪点）

```mermaid
flowchart LR
    A[执行者组 prompt<br/>只给文件路径] --> B[MCP JSON-RPC over stdio]
    B --> C[codex-exec server.py<br/>build_argv]
    C --> D[codex exec --json<br/>prompt 走 stdin]
    D --> E[评审模型读仓库/读文件]
    E --> F[turn.completed 事件流]
    F --> G[server 抽最后一条 assistant 消息]
    G --> H[返回 threadId 与 content]
    H --> I[save_trace.sh 落盘 prompt+response]
    I --> J[review_gate.py 判定]
    J --> K[REVIEW_STATE.json 更新]
```

这条链上有几个**故意的裁剪点**，理解它们才知道成本和质量在哪：

1. **prompt 只放路径，不放摘要**：`Give file paths, not summaries`（`AGENT_GUIDE.md:233`）；评审者必须自己读文件，避免执行者的叙事污染。
2. **prompt 走 stdin 而不是 argv**：`build_argv` 以 `-` 结尾，prompt 从 stdin 灌入，避免 argv 长度限制与 shell 引号问题（`mcp-servers/codex-exec/server.py:146-165`）。
3. **返回只取最后一条消息**：`codex exec --json` 的事件流里，server 只把最终 assistant 文本 + `threadId` 回给宿主（`server.py:170-180, 320-336`），中间的思考/工具调用不进宿主上下文。
4. **线程记忆落在 server 侧**：新线程创建时把 `model/config/sandbox/cwd` 记到 `~/.codex/state/codex-exec/threads/<id>.json`，`codex-reply` 时重新套用，因为 `codex exec resume` 会退回 `config.toml` 默认值（`server.py:2-23, 96-116`）。
5. **投影到证据**：trace 写全量 prompt+response，但进入 LLM 上下文的只有结论与路径。

### 4.5 上下文治理：把“记忆”外置

ARIS 面对的是一个硬约束：宿主上下文会满、会压缩、会丢。它的对策是**把记忆分层外置**：

| 记忆类型 | 载体 | 何时读 | 何时写 |
|---|---|---|---|
| 我在哪个阶段 | `CLAUDE.md` 的 Pipeline Status（YAML 块） | 新会话/压缩后第一件事 | 每次产出后更新 `last_updated` |
| 当前想法是什么 | `idea-stage/docs/research_contract.md` | 续跑、切换任务 | 选中想法/基线复现/拿到主结果 |
| 最近发现了什么 | `findings.md`（追加） | 调试、复盘 | 发现非显然事实时 |
| 跑了哪些实验 | `EXPERIMENT_LOG.md`（永久）vs `EXPERIMENT_TRACKER.md`（可重置） | 需要复现/写论文 | 每个实验结束 |
| 评审到第几轮 | `REVIEW_STATE.json` | 每次进入技能 | 每轮 Phase E |
| 阶段是否被承认 | `.aris/runs/<run_id>.json` | 续跑 | 阶段进入/完成/`accept` |
| 长期知识 | `research-wiki/`（含失败想法） | 想新想法前 | 每个阶段后 |

防作弊的两个小设计：

- **防自我投毒**：`tools/capture_filter.py` 用确定性正则先过滤“错误输出/工具坏了”这类会硬化成自我引用谎言的记录（`capture_filter.py:1-14`）。
- **防注入**：`tools/threat_scan.py` 是两层防线的第一层（正则、fail-closed，不放模型），第二层才是跨模型陪审团；并且明确“扫描干净不等于安全认证”（`threat_scan.py:1-16`）。

### 4.6 信息不回流的保证

ARIS 反复强调一件事：**执行者的自述不能成为证据**。具体做法：

- 审计输入要哈希：`audited_input_hashes` 记录每个被审文件的 SHA256，验证器重算，改过就 `STALE`（`assurance-contract.md:125-136`）。
- 外部终审要收据：`ACQUITTAL_LOG.jsonl` 只追加、不改写，每行绑定 `run_id` + round（`skills/auto-review-loop/SKILL.md:214-243`）。
- 同一份状态两种粒度：`REVIEW_STATE.json` 每轮覆盖（只要最新），`ACQUITTAL_LOG.jsonl` 永不覆盖（要全历史）。
- 溯源即授权：`tools/provenance.py` 记录 `{author_model, reviewer_model, verdict_id, content_hash}`，规定自优化只能碰机器写的产物，不能碰人手写的规范（`provenance.py:1-16`）。

---

## 5. 六个真正值得抄的设计

### 5.1 循环可以 DRIVE，不能 ACQUIT（最重要）

> “A goal/loop can DRIVE; it cannot ACQUIT.” — `skills/shared-references/acceptance-gate.md:25`

ARIS 把所有“停下来”的判据分成两类，要求每个循环逐条分类（`acceptance-gate.md:39-96`）：

| 类型 | 判据 | 谁能判 | 例子 |
|---|---|---|---|
| Type-A 执行/目标 | 非 LLM 进程也能给出同样答案 | 执行者自己可以 | 退出码 0、`paper/main.pdf` 存在、N/N 作业完成、`MAX_ROUNDS` 用尽 |
| Type-B 质量/正确/验收 | 需要品味、正确性、领域判断 | **必须异族模型** | “论文够好”“证明成立”“结论被数据支持”“想法新颖” |

判别只有一句：**“一个没有品味的蠢脚本能回答这个门吗？”** 能→Type-A，不能→Type-B。复合门要**拆开**而不是取平均（`acceptance-gate.md:98-116`）。这条规则是 ARIS 全部审计设计的地基，也是最容易在移植时被丢掉的一条。

### 5.2 `done` 与 `accepted` 分离

大部分 agent 框架只有一个“完成”概念，于是“模型说完成了”就等于完成。ARIS 用状态机把它拆开：`done` = 执行者写完产物（可自判）；`accepted` = 质量通过（必须 `verdict_id` + `reviewer`，且只有 `accept()` 能写）。衍生效果：断点续跑会**重新审计**未验收阶段，验收义务无法被绕过（`resumable-runs.md:29-33`）。

### 5.3 确定性优先：能交给脚本的绝不交给模型

同一件事的两种实现，ARIS 一律选脚本：

| 判断 | 模型版（不采用） | 脚本版（采用） |
|---|---|---|
| 审计是否齐备且新鲜 | “我认为三个审计都跑了” | `verify_paper_audits.sh` 重算 SHA256 + 验 schema |
| 引用里的数字是否存在 | “评审者说对得上” | `evidence_check.py` 查文件里是否真有这个值 |
| 本轮该 stop 吗 | “分数够了” | `review_gate.py` 迁移表 |
| 停滞了吗 | “感觉没进展” | `iteration_log.py` 计数 |
| 循环任务死了吗 | “好像卡住了” | `watchdog.py` 状态 JSON |

理由在 `integration-contract.md:7-11` 写得很直白：**散文能描述一个集成，但不能保证它**——“the executor skips under context pressure and the caller has no way to detect it.”

### 5.4 只给路径，不给摘要

评审者的输入被严格限制为目标文件路径（`AGENT_GUIDE.md:233`）。这条看起来只是“提示词技巧”，实际是**独立性机制**：一旦执行者可以给摘要，它就能通过选择性地概括来引导评审结论。对应地，nightmare 模式干脆让评审者直接读仓库（`skills/auto-review-loop/SKILL.md:36, 515-539`）。

### 5.5 契约化集成：6 个必备组件 + 5 类失败策略

每条跨技能集成必须提供：激活判据（可从外部观测）、唯一实现（canonical helper）、解析链（4 层）、失败策略、产物证据、验证器（`integration-contract.md:32-47, 322-344`）。失败策略分 A/B/C/D1/D2/E，要求调用方**明确选一个**：

| 策略 | 语义 | 例子 |
|---|---|---|
| A 门禁 | helper 缺失即中止 | `verify_paper_audits.sh` 在 submission 档 |
| B 副作用 | 缺失则跳过并记录 | wiki ingest |
| C 取证 | 缺失则警告但继续 | `save_trace.sh` |
| D1 级联 | 缺失则逐级降级 | 多源检索 |
| D2 多源聚合 | 缺一源不影响其余 | `research-lit` |
| E 诊断 | 仅打印信息 | 自检脚本 |

这套东西的价值在于：**它把“软约定”变成了“可被 lint 的规则”**——CI 里有专门的脚本检查 helper 是否被硬编码（`.github/workflows/lint-skills-helpers.yml`，仅告警不失败）。

### 5.6 双轴参数：深度与严格度正交

`effort`（lite/balanced/max/beast）管“做多少”，`assurance`（draft/polished/conference-ready/submission）管“审多严”。两者独立可覆盖，默认由 effort 派生。这个设计的动机来自事故：`beast` 深度很高却因为“探测器阴性即跳过”而漏审（`assurance-contract.md:15-32`）。**深度不等于严谨**，是这套体系里被反复验证的一条经验。

---

## 6. 参考它时的注意事项

下面按“会真的踩到”的顺序排，每条都给出处或实测结论。

### 6.1 认知前提：它不是框架，别按框架去接

如果你打算“把 ARIS 集成进我的 agent 框架”，先接受三个事实：

1. **没有可调用的 API/库**。ARIS 的“接口”是 Markdown 文件、CLI 脚本、MCP server；没有 SDK、没有 Python 包、没有 `main()`。
2. **控制流由你的 LLM 读文档执行**，因此“流程正确性”取决于模型的服从度，而不是代码。ARIS 自己承认这一点并因此才把关键迁移抽成脚本（`tools/review_gate.py:1-7`）。
3. **强依赖宿主的 4 类原语**：目录式技能发现 + `allowed-tools` 闸门 + MCP stdio 客户端 + 会话/hooks 事件。缺任何一类，ARIS 都会“看起来能用、实际掉链子”。

### 6.2 移植清单：先做这张对照表

| ARIS 依赖的宿主原语 | Claude Code | Codex CLI | Trae | DSH | 你自研框架要提供什么 |
|---|---|---|---|---|---|
| 技能发现 | `.claude/skills` 或插件 `skills/` | `.agents/skills` | `~/.trae/skills` 或项目 `.trae/skills` | 插件机制 | 一层目录扫描 + frontmatter 解析 |
| 命令入口 | `/skill-name` 或 `/aris:name` | `$skill` | 自然语言/`#`/`@` 引用 | 插件命令 | 参数原样透传（`— key: value` 不能丢） |
| 工具闸门 | `allowed-tools` 生效 | 同 | 部分生效 | 需确认 | 按技能裁剪工具 |
| MCP 客户端 | 内置 | 内置 | Settings→MCP | 内置 | stdio JSON-RPC + `mcp__srv__tool` 命名 |
| 子代理 | `Task` + custom agent | `spawn_agent` | 有子代理 | 有 | 只读叶子 + `maxTurns` + 工具白名单 |
| 定时 | `/loop`、CronCreate | 外部 cron | 无 | 有 schedule | 心跳只驱动不裁决 |
| hooks | 5 类事件 | 有限 | 无 | 有 | 至少要有工具后置事件 |
| 上下文压缩 | 自动 + 可恢复 | 自动 | **无自动恢复** | 有 | 压缩后能读盘重建 |

Trae 的移植经验最值得参考，因为它缺的能力最多，作者专门写了一节“常见限制与处理”（`docs/TRAE_ARIS_RUNBOOK_CN.md:290-298`）：

| Trae 的限制 | 应对 |
|---|---|
| 自然语言调用依赖 `description` 质量 | 把 frontmatter 的 description 写成明确触发条件 |
| 长流程上下文压力大 | **按阶段拆会话**，靠产物文件衔接 |
| 无自动压缩恢复 | 用状态文件恢复（`REVIEW_STATE.json` 等） |
| `$ARGUMENTS` 不自动替换 | 提示词里写清实际参数 |
| 子技能写的是斜杠语法 | 在提示词里显式列出 `@skills/...` 子技能 |

另外 `AGENT_GUIDE.md:20` 提到 DeepSeek Harness 的接法是 `dsh plugin --profile web add dsh-aris`（插件在本仓库之外的分支），这意味着 ARIS 的“可移植性”是靠**为每个宿主写一份适配文档 + 必要时重写镜像技能**实现的，不是靠抽象层。

### 6.3 工程坑（按踩坑概率排序）

**① helper 路径解析失败——最高频。** 这就是 `integration-contract.md:13-30` 记录的两个真实事故（审计被静默跳过、`/research-wiki` 一周没写入）。如果你只复制了 `SKILL.md` 而没装 `.aris/tools` 符号链接、没设 `$ARIS_REPO`、没写 `~/.aris/repo`，脚本会“找不到”然后按失败策略静默降级。**移植时必须自己决定：是复制脚本、设环境变量，还是改写解析链。**

**② 安装器不做的事，比做的事更多。** 实测核对：`install_aris*.{sh,ps1}` 只写“技能符号链接 + 归属清单 + `.aris/tools` 链接 + `CLAUDE.md` 托管块 + `~/.aris/repo`”；**不注册 MCP、不写 `.claude/settings.json`、不装 hooks、不改 reviewer 模型**。这些是文档里的手工步骤，装完必须自查三件事：

1. `claude mcp list` 里 `codex` 是否 `✔ Connected`（否则所有评审都不工作，`commands/setup.md:66-75`）；
2. `~/.aris/repo` 是否指向真实存在的仓库目录；
3. 项目 `.aris/tools` 是否存在（否则 helper 靠 `$ARIS_REPO` 兜底）。

**③ hooks 只有模板，没有已注册配置。** 仓库里没有 `settings.json`；`templates/claude-hooks/meta_logging.json` 需要你手工合并进项目 `.claude/settings.json`。三个已知陷阱：

- 文档给的 `cp ... .claude/settings.json` 会**整体覆盖**已有配置（应合并而非覆盖）；
- hook 命令写的是 `$CLAUDE_PROJECT_DIR/tools/meta_opt/log_event.sh`，要求脚本在**项目内** `tools/`，而安装器只建了 `.aris/tools` 链接——路径不一致；
- 依赖宿主注入 `CLAUDE_PROJECT_DIR`，换宿主即失效。

**④ POSIX 假设。** `run_state.py` 用 `fcntl.flock`，Windows 上降级为无锁（`tools/run_state.py:56-60`）；`watchdog.py` 同样（`tools/watchdog.py:36-39`）。Windows 安装器改用 Junction/SymbolicLink（`tools/install_aris.ps1`），但大量技能内部仍是 bash 语法与 `python3` 命令。**在 Windows 上跑全流程，等于在未测试路径上跑。**

**⑤ `python3` 而非 `python`。** 所有 SKILL 与安装器都用 `python3`；Windows 上通常只有 `python`/`py`，需要自行建 shim。

**⑥ 远程/队列的 scp 语义。** `scp` 在现代 OpenSSH 走 SFTP，不展开远端 `$HOME`；文档明确要求 scp 用相对路径、ssh 字符串里才用 `$HOME`（`tools/experiment_queue/README.md:60-75`）。这类细节在移植时极易翻车。

### 6.4 质量与成本风险

| 风险 | 具体表现 | 应对 |
|---|---|---|
| **评分通胀** | 你迭代的对象就是那个分数，分数高是循环的预期结果，不是质量证明 | 作者自己在 `docs/ARIS_INTRO.md:262` 写了“score 是信号不是 ground truth”；保留人类终审 |
| **成本不可控** | 每轮评审 = 一次完整模型调用 + 让评审者读全部文件；nightmare 更贵；4 轮上限就是成本闸 | 用 `effort` 控深度、`assurance` 控审计，别默认开 `beast` |
| **评审者不可用即全线停摆** | 没有 codex/gemini/claude 任一后端时，所有评审类技能直接 `REVIEW_UNAVAILABLE`（**故意 fail-closed**） | 预先准备 `manual`（人工粘贴）或 `llm-chat`（兼容 OpenAI 接口）兜底 |
| **模型别名/家族漂移** | 家族判定靠模型名子串（`gpt*/o1/o3/claude/gemini`…），新命名会落到 `unknown` → fail-closed | 升级模型后跑一次 `tools/review_gate.py` 的单测/试跑，确认家族判定正确 |
| **审计产物过期** | 改完论文不改审计 → `STALE` → 拒绝出报告 | 这是**特性不是 bug**；改论文后重跑 `paper-claim-audit` 与 `citation-audit` |
| **同族自评伪装成跨族** | 用同一家不同模型（如两个 OpenAI 模型）冒充“跨模型” | 契约要求“已知的不同家族 + 完整范围 + 通过门禁”，且 `independence_verified` 有 `unverified` 档（`assurance-contract.md:149-171`） |

### 6.5 安全与合规

1. **数据外发**：评审会把论文/代码**路径**（nightmare 模式是整仓只读访问）交给外部模型/CLI。涉密或未公开数据要么用 `manual` 后端，要么只在本机模型上跑。
2. **注入面**：ARIS 会把 web/论文/社区 PR 的内容回灌进上下文（`research-wiki`、`query_pack`、抓取的摘要）。`tools/threat_scan.py` 只是正则第一层，明确“扫描干净 ≠ 安全认证”（`threat_scan.py:1-16`）。
3. **技能库自改**：`/meta-optimize` 被刻意设计成**只读生产者**（frontmatter 不给 `Write`/`Edit`），真正落地必须走 `/meta-apply` + 人工批准 + 跨模型审核（`AGENT_GUIDE.md:260`）。`corpus_write_guard` 是黑名单式 hook，不是沙箱——作者自己写明“故意混淆的写入拦不住”。
4. **学术诚信**：`/integrity-forensics` 的裁决词是 `NO_NEW_BLOCKER`，**绝不映射成 PASS**（`tools/forensics_gate.py:1-14`）——“取证能报警，不能赦免”。这条设计值得直接照抄。

### 6.6 如果你只想拿一部分：建议的最小可行集

不要整套搬。按“投入产出/依赖”排序，我建议分三阶段：

| 阶段 | 拿什么 | 依赖 | 产出 |
|---|---|---|---|
| 第一阶段（纯文档，零依赖） | `acceptance-gate.md`（Type-A/B 分类）、`assurance-contract.md`（6 态 + 哈希 + trace schema）、`resumable-runs.md`（done/accepted 拆分） | 无 | 一套你自己的“门禁与验收”规范 |
| 第二阶段（加两个脚本） | `tools/run_state.py`（阶段状态机）、`tools/verify_paper_audits.sh`（外部验证器思路）；若做评审则加 `tools/review_gate.py` | Python 3.8+；评审需要一个异族模型通道 | 可续跑、可验证的流水线 |
| 第三阶段（接模型） | `mcp-servers/codex-exec`（或更简单的 `llm-chat`）+ `save_trace.sh` 的 trace schema | 一个 MCP 客户端 | 可审计的跨模型评审 |

反过来，**87 个技能不要一次全装**：安装器支持按组选装（`tools/skill-groups.tsv` + `install_aris.sh:19-33`），全装会让技能描述塞满上下文、触发误匹配。

### 6.7 什么情况下不该用它

- 你的任务**不需要第二个模型的独立判断**（纯工程改造、纯写作润色）——跨模型评审是它一半的重量。
- 你**没有 GPU / 没有长时任务**——W1.5/W2 的价值主要来自“跑实验 → 评审 → 再跑”。
- 你需要**确定性可复现**的流水线——ARIS 的控制流最终由 LLM 执行，同一输入不保证同一路径。
- 你在**受限沙箱**里（无网络、无外部 CLI、无 MCP）——评审与检索类技能几乎全部不可用。

---

## 附录 A：安装 / 注册契约（实证）

ARIS 有三条互不重叠的安装通道，理解它们的差别能省掉大量排查：

| 通道 | 载体 | 由谁执行 | 写入位置 |
|---|---|---|---|
| 项目级符号链接（主路径） | `tools/install_aris.sh`（Windows：`install_aris.ps1`） | 用户手工 | `<proj>/.claude/skills/<skill>` → 仓库 `skills/<skill>` |
| Claude Code 插件 | `.claude-plugin/{plugin,marketplace}.json` + `/aris:setup` | 宿主插件系统 | 插件目录 + `codex` MCP 注册 + `~/.aris/repo` |
| Codex / Copilot 镜像 | `install_aris_codex.sh` / `install_aris_copilot.sh` | 用户手工 | `.agents/skills/` 或 `.github/skills/` |

`install_aris.sh` 的写入清单（实测核对）：

1. 每个技能一个扁平符号链接（因为宿主的 slash-command 发现**只向下扫一层**，`tools/install_aris.sh:2-9`）；
2. `shared-references/` 作为 support 条目一并链接，保证 `../shared-references/*.md` 相对链接在安装后仍可解析；
3. 归属清单 `.aris/installed-skills.txt`（含 `repo_root`，同时充当 helper 解析链的 Layer 3 来源，`tools/install_aris.sh:6, 83-97`）；
4. `.aris/tools` → 仓库 `tools/`（Phase 0，纯增量，`tools/install_aris.sh:1057-1089`）；
5. `agents/aris-fanout-leaf.md` → `.claude/agents/`（**仅在装了 fan-out 类技能时**）；
6. Copilot 评审 profile → `.github/agents/`（仅在装了 `auto-review-loop` 且未 `--no-agent-profiles` 时）；
7. `CLAUDE.md` 里的 `<!-- ARIS:BEGIN --> … <!-- ARIS:END -->` 托管块（`tools/install_aris.sh:97`）；
8. 全局指针 `~/.aris/repo`（一行绝对路径，供全局副本安装时解析 helper）。

**安装器明确不做的事**（这决定了“装完还要手工做什么”）：

| 不做 | 后果 | 解决 |
|---|---|---|
| 不注册 MCP | 所有评审类技能不可用 | `claude mcp add codex -s user -- python3 <repo>/mcp-servers/codex-exec/server.py`，**重启宿主** |
| 不写 `.claude/settings.json` | 无被动日志、无写入守卫 | 手工合并 `templates/claude-hooks/*.json` |
| 不安装 hooks | 同上 | 同上，并自行拷贝 `tools/meta_opt/*.sh` 到项目内 |
| 不改 reviewer 模型 | 用的是 `~/.codex/config.toml` 的默认 | 需要就在那里改 |
| 不复制技能正文 | 全符号链接，`git pull` 即生效 | 这是**优点**：升级只需 pull + 重跑安装器 |

卸载只按 manifest 删，且每条删除前做 `lstat`+`readlink` 目标复核（S8 规则），manifest 改名为 `.prev` 而非删除；`.aris/tools` 只在目标精确等于仓库 `tools/` 时删除。安装器的 S1–S14 安全规则本质上是“宿主符号链接语义”的映射，值得在自己的安装器里照抄。

## 附录 B：hooks 契约

仓库里**没有**已注册的 hook 配置，只有模板与脚本；需要用户手工合并进项目 `.claude/settings.json`。

`templates/claude-hooks/meta_logging.json` 注册 5 类事件，全部指向同一脚本，`timeout: 5`、`async: true`：

| 事件 | 用途 |
|---|---|
| `PostToolUse` | 记录工具/技能/codex 调用 |
| `PostToolUseFailure` | 记录失败的工具调用 |
| `UserPromptSubmit` | 区分斜杠命令与自然语言 |
| `SessionStart` | 记录模型与会话边界 |
| `SessionEnd` | 同上，并跑 `check_ready.sh` 提示“该跑 /meta-optimize 了” |

事件被归类后**双写**项目 `.aris/meta/events.jsonl` 与全局 `~/.aris/meta/events.jsonl`（全局行附 `project` 标签）。它是 `/meta-optimize` 的唯一数据源，也是“评审 trace 的摘要索引”。

第二个模板 `corpus_write_guard.json` 是 `PreToolUse` 的阻断型 hook（matcher `Bash`）：用正则拦 `> skills/...`、`tee`、`sed -i`、`cp/mv/rsync/ln` 等对技能库的 shell 写入，命中 `exit 2`。**作者自己注明这是黑名单不是沙箱**，故意混淆的写入拦不住，兜底应是溯源完整性检测。

三个移植时必踩的坑（见 6.3 ③）：覆盖式 `cp`、路径不一致（hook 期待项目内 `tools/meta_opt/`，安装器只建 `.aris/tools`）、依赖宿主注入 `CLAUDE_PROJECT_DIR`。

## 附录 C：CI 守着哪些不变量

`.github/workflows/` 里的检查很能说明“这个仓库最怕什么坏掉”：

| Workflow | 守什么 |
|---|---|
| `check-skills-inventory.yml` | 主线 87 个技能与 Codex 镜像**一一对应**、`shared-references` 同步、技能数在 catalog/README/AGENT_GUIDE/INTRO 里一致、`Agent` 工具的授予必须引用 fan-out 文档 |
| `lint-skills-helpers.yml` | 技能里是否硬编码 `python3 tools/foo.py`（**仅告警，永不失败**） |
| `test-suite.yml` | 89 个测试文件，Ubuntu + macOS 双跑（macOS 的 bash 3.2 专治 `set -u` 与空数组） |
| `test-install-aris-ps1.yml` | Windows 安装器（`powershell.exe` 与 `pwsh` 双跑） |
| `verify-codex-policy-audit.yml` | Codex 调用策略静态审计 + 真 CLI 探测（不调模型） |

这组 CI 说明：**纯 Markdown 编排的最大敌人是一致性漂移**（87 个技能 × 两份镜像、多份文档里的计数），所以要用脚本守住；运行时正确性则靠 pytest。

## 附录 D：关键文件索引（按“读它解决什么问题”排）

| 我想搞清楚… | 读这个 |
|---|---|
| 整体定位与分工 | `AGENT_GUIDE.md`（275 行，路由索引）、`docs/ARIS_INTRO.md` |
| 主链路怎么走 | `skills/research-pipeline/SKILL.md` |
| 评审循环怎么转、怎么停 | `skills/auto-review-loop/SKILL.md`（1008 行，重点 25-37、44-163、165-212、282-522） |
| 谁能宣布“通过” | `skills/shared-references/acceptance-gate.md` |
| 提交门禁的确切契约 | `skills/shared-references/assurance-contract.md` |
| 断点续跑 | `skills/shared-references/resumable-runs.md` + `tools/run_state.py` |
| 跨技能集成为何总失效 | `skills/shared-references/integration-contract.md`（前 30 行是两个真实事故） |
| 文件放哪、谁写谁读 | `docs/PROJECT_FILES_GUIDE.md`、`AGENT_GUIDE.md:189-211` |
| 过夜/定时/心跳的边界 | `skills/shared-references/external-cadence.md` |
| 扇出怎么不污染评审 | `skills/shared-references/fan-out-pattern.md` + `agents/aris-fanout-leaf.md` |
| MCP 桥怎么实现 | `mcp-servers/codex-exec/server.py`（读前 170 行即可懂全部套路） |
| 换宿主怎么改 | `docs/TRAE_ARIS_RUNBOOK_CN.md`（限制最全）、`docs/CURSOR_ADAPTATION.md`、`docs/COPILOT_CLI_ADAPTATION.md` |
| 全部技能清单 | `docs/SKILLS_CATALOG.md`（按角色分组 87 条） |

## 附录 E：术语表

| 术语 | 含义 |
|---|---|
| executor（执行者） | 宿主会话里的主模型，负责写代码/跑实验/写论文 |
| reviewer（评审者） | **异族**模型，只读产物并给分与裁决 |
| drive / acquit | 驱动（推进进度，允许自判）/ 赦免（宣布合格，必须异族） |
| Type-A / Type-B gate | 可被脚本回答的门 / 需要品味判断的门 |
| `done` / `accepted` | 执行完成 / 质量通过（后者需 `verdict_id`+`reviewer`） |
| assurance | 审计严格度轴（draft→submission） |
| effort | 深度/成本轴（lite→beast） |
| trace | `.aris/traces/` 下的评审 prompt+response 全量快照 |
| helper | `tools/` 下的确定性脚本，技能通过解析链找到它 |
| fan-out leaf | 只读、无委派、有 `maxTurns` 上限的叶子子代理 |
| backend | 评审承载通道（codex / copilot-native / claude-code / manual …） |

## 附录 F：一次最短的可用运行序列

```bash
# 0) 安装（项目级符号链接）
bash tools/install_aris.sh /path/to/my-research-project
# 1) 注册评审 MCP（安装器不做这一步）
claude mcp add codex -s user -- python3 /path/to/repo/mcp-servers/codex-exec/server.py
# 2) 重启宿主，确认连接
claude mcp list        # 应显示 codex ... ✔ Connected
# 3) 跑主链路（AUTO_PROCEED=true 表示检查点不停）
/research-pipeline "my research direction" — AUTO_PROCEED: true, difficulty: hard
# 4) 若中途断了，续跑
/research-pipeline "my research direction" — resume <run_id>
# 5) 只想单独跑评审循环
/auto-review-loop "paper/" — reviewer: codex, difficulty: nightmare
# 6) 写论文（submission 档会强制五层审计）
/paper-writing "NARRATIVE_REPORT.md" — venue: ICLR, effort: max
```

## 附录 G：本次解析的范围与未覆盖部分

**已逐行读过**：`AGENT_GUIDE.md`、`skills/research-pipeline/SKILL.md`、`skills/auto-review-loop/SKILL.md`（核心 540 行）、`skills/paper-writing/SKILL.md`（Phase 0/1/1.5）、`skills/experiment-bridge/SKILL.md`（前 160 行）、`skills/dse-loop/SKILL.md`（前 70 行）、`shared-references/{assurance-contract,acceptance-gate,resumable-runs,integration-contract,review-tracing,fan-out-pattern}.md`、`tools/{run_state.py,review_gate.py,watchdog.py,iteration_log.py,provenance.py,evidence_check.py,forensics_gate.py,threat_scan.py,capture_filter.py,skill_picker.py,reviewer_route.py,verify_paper_audits.sh,save_trace.sh,research_wiki.py}` 的头部与关键段、`mcp-servers/{codex-exec,model-worker,manual-review}`、`templates/{claude-hooks/meta_logging.json,CLAUDE_MD_TEMPLATE.md}`、`docs/{ARIS_INTRO,SKILLS_CATALOG,PROJECT_FILES_GUIDE,TRAE_ARIS_RUNBOOK_CN}`。

**抽样读过**：README 的定位段与架构段、`commands/setup.md`、`agents/aris-fanout-leaf.md`、`tools/experiment_queue/README.md`、`tools/install_aris.sh`。

**未覆盖**：`community_papers/`（社区论文样例）、`aris-monitor/`（macOS 通知小挂件）、`docs/blogs|tutorials|integrations/` 下的长尾文档、87 个技能中其余约 70 个的正文、`tests/` 的逐条断言、`.github/agents/*.agent.md` 的 profile 细节。这些都不影响本文对“分工 / 控制流 / 信息流”的结论。

**一处需要说明的口径差异**：`AGENT_GUIDE.md:30` 与 `docs/SKILLS_CATALOG.md:3` 都写“87 skills”，实测 `skills/` 下含 `SKILL.md` 的一级目录正好 87 个，`skills/skills-codex/` 镜像同样 87 个——两者一致。README 里出现的 82/83 等数字是 ARIS-Code CLI 的内置 bundle 计数，与仓库技能数不是同一口径。

---

## 结语：一句话带走

ARIS 的真正贡献不是 87 个技能，而是**三条可迁移的纪律**：

1. **把判断分级**——能由脚本回答的门（Type-A）就别问模型，需要品味的门（Type-B）必须问异族模型；
2. **把完成拆开**——`done`（我写完了）与 `accepted`（有人验收了）是两个状态，且验收者不能是写的人；
3. **把记忆放盘上**——轮次、阶段、证据、哈希、收据都落成文件，模型可以失忆，工程不能。

它和智能体框架的关系，最终可以压成一句：**框架提供手脚，ARIS 提供裁判与记分牌。** 想参考它，先想清楚你要的是手脚还是裁判——绝大多数移植失败，都是把裁判的规则抄成了建议。

