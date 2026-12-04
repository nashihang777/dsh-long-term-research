# 借鉴 ARIS 流程机制的 DeepSeek Harness 插件：设计方案（v3）

> 约束（来自需求）：**不调用外部框架**、**不接 codex/gemini/claude 等 CLI 或 MCP 桥**、**不做 `install_aris.sh` 那类安装脚手架**、**不绑死 Linux 服务器**。只借鉴 ARIS 的**流程机制与工作流**，落成一个 DSH 插件。
>
> **v2 变更**：应《四类改造方案评估与全量技能清单》的结论，把 v1 的“只留 6 个技能”改为**“保留约 78 条，按四档改造”**，并补上由此带来的双通道评审、凭据设置页、能力探测、分组注册与触发冲突治理。
>
> **v3 变更**：新增 §5.8「DSH 原生能力替代矩阵」——把 87 条按 R1/R2/R3/R4 重新分级，明确哪些技能其实不用插件实现；新增 §11「不可替代项与决策记录」——7 类 DSH 无法提供的能力已逐项拍板（TeX 为可选开关、matplotlib 支持、云 GPU/Chromium/Lean 不提供、账号类走“免密默认 + 可选增强开关”）。
>
> **v4 变更**：确立**技能自由混搭 + 工作流只是默认组合**的模型；把 10 条机制技能标注为**推荐技能（★）**；新增 §5.9–§5.11，给出 10 个可选默认工作流（W1/W1.5/W2/W3/W4/W5/W6/W7 + Research Wiki + W M）的步骤链、产物、门禁与依赖开关；新增第 6 个工具 `research_workflow`。
>
> 本文是**设计文档**，不含任何代码改动；所有 DSH API 结论都标注了来源与置信度。

## 0. 一句话结论

**可行，且规模从“验证内核”升级为“完整产品”。** ARIS 的流程机制本质上只有三样东西——**分阶段状态机、跨模型裁决、文件即契约**；在 DSH 里分别对应 `tools.register` + `skills.register` + `llm.stream`。

按《四类改造方案评估》的统计，87 条技能中 **72 条**可被四条规则覆盖（A 档 36 / B 档 9 / C 档 3 / D 档 24），另有 **15 条**待裁决（E 档 4 + F 档 11）；最终保留约 **77–80 条**。

**代价**：从 1 周变成 **4–6 周**，并且要正面处理两个新问题——**评审成本**（子代理模式下单轮贵 5–20 倍）与**触发冲突**（78 条描述互相抢）。这两件事才是决定成品可用性的关键，见 §8。

**进一步收窄（v3 补充）**：按 §5.8 的替代矩阵，78 条里约 **22 条已被 DSH 原生工具直接替代**（退化为薄指南或删除）、约 **12 条可用 Bash + 网络绕道**、约 **26 条只需插件补判定**；真正“必须写代码”的只有状态机/门禁/审计/评审通道四件。另有 **7 类能力 DSH 无法提供**，需要你拍板（§11）。

**v4 补充（组合模型）**：插件不强制“一条命令跑完全程”。技能之间**自由混搭**，工作流只是**可选默认组合**（§5.9）；其中 10 条提供“机制”的技能标为**推荐技能 ★**（§5.10），并预置 **10 个默认工作流**（§5.11）：W1 想法发现、W1.5 实验桥、W2 自动科研循环、W3 论文写作、W4 Rebuttal、W5 Resubmit、W6 Conference Talk、W7 Proof Orchestrator、Research Wiki、M Meta-Optimize。

---

## 1. 边界：DSH 给什么，插件自己做什么

### 1.1 DSH 已提供（直接用）

| 能力 | DSH 形态 | 置信度 / 来源 |
|---|---|---|
| 插件打包与安装 | bundle（`package.json` 的 `dsh.bundle.patch` + `cordis.patch.yml`），`plugin_manager install_bundle` | 高（`host-plugin.md`） |
| 注册工具 | `ctx.tools.register(def, label)` | 高（`talent-workbench/index.js:430` 实证） |
| 注册技能（Markdown 工作流） | `ctx.get('skills').register({name, description, whenToUse, content, metadata, invocation})` | 高（`talent-workbench/index.js:320-332` 实证） |
| 调指定 provider/model 的模型 | `llm.stream({provider, model, system, messages, temperature, maxTokens, purpose, signal})` | 高（`agent-extract.js:211-220` 用法实证）；**插件内跨 provider 授权需实测**，见 §7 |
| 凭据存储 | `ctx.credentials.modifyRecord()`（**不是** Config） | 高（`configuration.md`） |
| 配置项 | 插件 `Config` + 用户 patch 层 | 高 |
| 会话事件 / 状态 | `ctx.sessionProjections`、`tools/result` | 高（`practices.md`） |
| 客户端 UI | React 组件挂 Slot（设置页 / 状态面板） | 高（`ui-plugin.md`） |
| 子代理 | `subagent` 工具或 `subagents` 服务，模型受白名单约束 | 中（实测：`glm-5-3`、`doubao-seed-2-1-pro` 可用；`glm-5-4` 不可用） |

### 1.2 插件自己负责

| 职责 | 实现方式 |
|---|---|
| 阶段状态机 + 续跑 | `research_run` 工具 + `.research/run.json` |
| 跨模型评审（双通道 + trace） | `research_review` 工具：`llm.stream`（轻）或 `subagent`（重），trace 由插件落盘 |
| 裁决与门禁 | `research_gate`（纯函数迁移表）+ `research_audit`（哈希/结构/数字对账） |
| 能力探测 | `research_capabilities`（TeX / Python-Office / Chromium / Lean 是否存在） |
| 凭据与设置 | 设置页 + credentials 记录（只报“已配置/未配置”，不回显） |
| 工作流本身 | **约 78 条** Markdown 技能，按四档改造、按组注册 |

---

## 2. 机制映射

| ARIS 机制 | ARIS 载体 | DSH 插件载体 | 处置 |
|---|---|---|---|
| 流程定义（87 SKILL.md） | Markdown + 四层解析链 | `skills.register` 注册 **~78 条**（四档改造） | **保留，重写调用方式** |
| 阶段状态机 `done/accepted` | `run_state.py` | `research_run` + `.research/run.json` | **保留（核心）** |
| 停止/升级判定 | `review_gate.py` | `research_gate`（同迁移表，TS） | **保留（核心）** |
| 确定性验证器 | `verify_paper_audits.sh` | `research_audit`（`crypto` + 结构检查） | **保留，去 bash** |
| 跨模型评审 | 12 个 MCP 桥 | **双通道**：`llm.stream` / `subagent` | **保留，换承载** |
| 评审留痕 | `.aris/traces/…` | `.research/traces/…` | **保留** |
| 6 态裁决 | JSON + schema | 工具返回同构 JSON | **保留** |
| 双轴参数 | SKILL.md 常量 | Config + 技能参数 | **保留** |
| 断点续跑 | `run_state.py resume` | `research_run --resume` | **保留** |
| 只给路径 | prompt 约定 | 插件自己读文件再传内容 | **保留并强化** |
| 心跳只驱动不裁决 | `iteration_log.py` | 可选：DSH 定时任务 + 计数器 | 简化（P5） |
| 安装器 / 符号链接 | `install_aris.sh` 78 KB | 无 | **删除** |
| GPU 队列 / watchdog | `experiment_queue`、`watchdog.py` | 无 | **删除** |
| 外部 CLI 桥 | MCP servers | 无 | **删除** |
| Python 依赖 | 400 处 `python3` | 无（插件全 JS；仅 LaTeX/Office 走宿主 Python） | **删除** |

---

## 3. 插件结构

```
dsh-research-harness/
├── package.json                 # dsh.bundle.patch + exports(locale, icon) + files
├── cordis.patch.yml             # insert 插件行 + 默认 Config（groups / reviewer routes / 预算）
├── index.js                     # Host：注册 tools + skills + settings slot
├── lib/
│   ├── run-state.js             # 阶段状态机
│   ├── gate.js                  # 停止/升级迁移表
│   ├── audit.js                 # 哈希 / 结构 / 数字对账
│   ├── review.js                # 双通道评审（llm.stream | subagent）
│   ├── capabilities.js          # TeX / Office / Chromium / Lean 探测
│   ├── groups.js                # 技能分组注册与开关
│   ├── workflows.js             # 工作流发现 / 校验 / 驱动（§4.6）
│   └── store.js                 # .research/ 原子读写
├── skills/                      # ~78 条，按组归档
│   ├── core/                    # pipeline / contracts / review-loop / paper / experiment-bridge
│   ├── search/                  # 文献与检索（13）
│   ├── audit/                   # 评审与审计（9）
│   ├── writing/                 # 论文与图（13）
│   ├── patents/                 # 专利（9）
│   ├── talks/                   # 报告与海报（4）
│   ├── meta/                    # wiki / render / 通知（6）
│   └── optional/                # 需额外工具链（Lean / Chromium / Overleaf…）
├── workflows/                   # 10 个默认工作流（YAML 声明，见 §5.11）
│   ├── w1-idea.yml  w1_5-experiment.yml  w2-review-loop.yml
│   ├── w3-paper.yml  w4-rebuttal.yml  w5-resubmit.yml
│   ├── w6-talk.yml  w7-proof.yml  wiki.yml  m-meta.yml
│   └── schema.json              # 工作流 DSL 的校验 schema
├── client.js                    # 设置页（凭据 + 分组开关 + ★推荐标记）与可选状态面板
├── locale/{en,zh}.json
├── icon.svg
└── docs/DETAIL.md
```

> 与 ARIS 的结构差异：**没有 `tools/` 可执行脚本目录**，逻辑全在插件内；也就没有四层解析链和“脚本找不到就静默降级”的事故。

---

## 4. 六个工具（确定性内核）

工具是插件对模型暴露的唯一接口；技能负责“怎么想”，工具负责“什么算数”。

### 4.1 `research_run` — 阶段状态机

| 参数 | 说明 |
|---|---|
| `action` | `start` / `status` / `set` / `accept` / `resume` |
| `run_id` | `run_<日期>_<hex>` |
| `phase` | 阶段名 |
| `status` | `pending/running/done/failed/skipped`（`accept` 只走 accept 分支） |
| `artifact` | 产物路径（`done` 时记录） |
| `verdict_id` / `reviewer` | `accept` 必填 |

语义照搬 ARIS：**`set` 写不出 `accepted`；`accept` 必须有裁决把手；`resume` 只跳过 `{accepted, skipped}`，`done` 未验收的阶段会被重审。**

### 4.2 `research_review` — 双通道跨模型评审

**v2 核心变化**：评审不再只有一条路径，按“需不需要自己读仓库”选通道。

| 通道 | 触发 | 成本 | 隔离 | 适用 |
|---|---|---|---|---|
| `single`（默认） | `mode: single` | 1 次补全 | 插件读文件后把内容给评审者 | 24 条评审技能的常规轮次 |
| `agent` | `mode: agent` 或 `difficulty: nightmare` | 一次完整 agent run（5–20×） | 子代理只读工具 + 独立上下文 | 取证类、跨文件核查、nightmare |
| `executor` | `role: executor` | 一次 agent run | 子代理可写 | 第二执行者 / 写作工人（替代 codex-exec 类技能） |

```text
single:  读文件 → 拼 prompt → llm.stream(异族 model) → 解析 → 落 trace → 返回 verdict
agent:   读文件清单 → subagent(异族 model, 只读工具) → 收结果 → 落 trace → 返回 verdict
executor: 任务说明 → subagent(异族 model, 可写) → 收 diff → 记录产物路径
```

统一返回：`{ score, verdict, weaknesses[], reviewer_model, reviewer_family, channel, trace_path }`。

**评审者身份由插件记录**（它发起的 provider/model + 返回值），不由模型自报——比 ARIS 的 `manual` 后端更强。

### 4.3 `research_gate` — 纯函数判定

输入 `{score, verdict, round, max_rounds, reviewer_family, executor_family, backend_ok}` → 输出 `{decision: stop|continue|escalate, requires_external_acquittal, reason}`。

| 条件 | 决策 |
|---|---|
| `backend_ok=false` | `escalate`（`REVIEW_UNAVAILABLE`，fail-closed） |
| `score>=6 && verdict∈{ready,almost} && 异族` | `stop` |
| `score>=6 && 同族` | `continue` + `requires_external_acquittal=true` |
| `round>=max_rounds` | `escalate`（强制停轮 ≠ 通过） |
| 其他 | `continue` |

### 4.4 `research_audit` — 确定性检查

| 检查 | 做法 |
|---|---|
| 产物存在且非空 | `fs.stat` + 最小长度 |
| 审计未过期 | 记录 `sha256`，重算比对 → 变了记 `STALE` |
| 章节齐备 | 正则匹配必需小节 |
| 数字可回溯 | 提取数字，逐个在 `results/` 里找 |
| **技能验收断言** | 每条技能声明的 3–6 条断言逐条判定（v2 新增，见 §5.5） |
| 裁决合法性 | 六态枚举校验 |

### 4.5 `research_capabilities` — 能力探测（v2 新增）

| 探测 | 影响 |
|---|---|
| `latexmk` / `pdflatex` / `pdfinfo` | `paper-compile`、`paper-slides`、`resubmit-pipeline` 是否可用 |
| Python + `python-pptx` / `openpyxl` | `paper-slides`、`slides-polish`、`citation-crosscheck` |
| headless Chromium | `paper-poster-html` |
| Lean 工具链 | `lean-formalize` |
| `git` | `overleaf-sync`、`integrity-forensics` |

输出 `{available: [...], missing: [...], toggles: {...}, notes: [...]}`；**缺工具或开关关闭的技能必须显式不可用**，绝不静默降级（ARIS 的 `beast` 档漏审就是这么发生的）。

开关清单与默认值见 §11.3；探测结果与开关状态都写入 `.research/capabilities.json`。

### 4.6 `research_workflow` — 工作流的发现、校验与驱动（v4 新增）

**为什么需要它**：既然技能是“自由混搭”，就必须有一个东西回答三件事——**有哪些现成组合**、**我这条组合能不能跑**、**按什么顺序跑**。它不替用户做决定，只做校验与驱动。

| 动作 | 输入 | 输出 |
|---|---|---|
| `list` | —— | 内置 10 个工作流 + 用户自定义工作流（含 ★ 推荐标记） |
| `show` | `workflow_id` | 步骤链、每步产物、门禁、依赖的能力开关 |
| `validate` | `workflow_id` 或 `path` | `{ok, problems[]}`：技能是否存在、产物契约是否对得上、依赖开关是否已打开、步骤是否有环 |
| `run` | `workflow_id`，`from_step?` | 逐步执行；每步写 `run.json`、过门禁、失败即停并报告 |

**驱动语义**（与 ARIS 一致）：

1. 每步开始前检查 `research_capabilities`（缺工具/开关关闭 → **立即报错**，不跳步）；
2. 每步结束按该步声明的 `produces` 校验产物；
3. 需要评审的步骤走 `research_review`，需要门禁的走 `research_gate`；
4. 全流程写 `run.json`，`run` 支持 `from_step` 续跑；
5. **工作流不是容器**：用户随时可以不用工作流，直接单独调任意技能。

---
## 5. 技能规模与四档改造（v2 核心）

### 5.1 规模与来源

| 档 | 定义 | 条数 | 改造规则 |
|---|---|:--:|---|
| A | 显式要求 Codex / Oracle / MCP | 36 | 规则 1：桥 → 子代理或 `llm.stream` |
| B | 要求账号 / API key / 登录态 | 9 | 规则 2：设置页 + credentials |
| C | 要求 LaTeX / Office | 3 | 规则 3：能力探测 + 保留 |
| D | 无外部依赖 | 24 | 规则 4：全留 + 补验收断言 |
| E | 仅 GPU / SSH | 4 | **待裁决**（§5.6） |
| F | 仅轻依赖（SDK/工具） | 11 | **待裁决**（§5.6） |

逐条功能描述与处置见《四类改造方案评估与全量技能清单》§4（87 行全表）。

> **再看一层**：这 87 条里有多少其实**不需要插件实现**？答案在 §5.8——按“DSH 原生可替代程度”重新分为 R1/R2/R3/R4 四级，R1 降级为薄指南、R3 用 Bash 绕道、R4 需你拍板。

### 5.2 规则 1：MCP → 子代理/直连（A 档 36 条）

**先分类，再改造**——不能一刀切：

| 子类 | 约数 | 代表 | 改法 |
|---|---|------|---|
| 评审/裁决 | 24 | `auto-review-loop`、`paper-claim-audit`、`kill-argument`、`proof-checker` | `research_review(mode:single)`；nightmare 用 `mode:agent` |
| 第二执行者/写作工人 | 8 | `auto-review-loop-llm`、`paper-illustration-image2`、`meta-optimize`、`slides-polish` | 语义重写：`mode:executor` 或删除外部依赖部分 |
| 纯编排 | 4 | `research-pipeline`、`idea-discovery`、`paper-writing`、`resubmit-pipeline` | 只改内部评审调用 |

**约束与现实**：
1. 可用异族模型只有 **2 个**（`glm-5-3-flash`、`doubao-seed-2-1-pro`），24 条评审技能共享 —— 独立性打折，无法按难度选评审者；
2. `agent` 通道单轮成本 5–20 倍，所以默认 `single`，并在 Config 里设 `max_reviews_per_phase`（默认 4）；
3. 子代理不自动留痕，trace 必须由插件写（`request` / `response` / `meta` 三件套）。

### 5.3 规则 2：凭据与设置页（B 档 9 条）

| 类型 | 技能 | 做法 |
|---|---|---|
| 免密默认 | `keenable-search`、`arxiv`、`openalex`、`semantic-scholar`(降级)、`exa`/`firecrawl`(降级) | 不需要任何配置，走 `web_search`/`web_fetch`/公开 API |
| 单一 webhook | `feishu-notify` | 设置页只收一个 URL，填了就能推送 |
| 可选增强（开关 + key） | Exa、Firecrawl、S2、MiniMax、W&B、Overleaf、图像生成 | 开关默认关；打开后把 key/token 存进 `ctx.credentials`（**从不进 Config**） |
| 不提供 | 云 GPU、Chromium 海报、Lean | 按 §11.1 决策移除 |

**三条红线**：
1. 凭据**只能**进 credentials 服务，**绝不进 Config**（Config 会写进 profile 文件、被导出、进日志）；
2. 对外只报“已配置/未配置”，不回显；
3. 请求失败日志脱敏。

### 5.4 规则 3：LaTeX / Office（C 档 3 条 + 写作类）

- 依赖本机 TeX 与 Python Office 库；插件启动调用 `research_capabilities` 探测；
- 缺失时技能标 `unavailable` 并给出安装指引，**不降级、不跳过**；
- Office 操作走宿主 Python（`python-pptx`/`openpyxl`），不引入 npm 重写（保真度优先）。

### 5.5 规则 4：无依赖技能（D 档 24 条）+ 验收断言

每条技能必须带 **3–6 条可检验断言**，交给 `research_audit` 判定，例如：

| 技能 | 断言示例 |
|---|---|
| `paper-write` | 摘要中每个数字都能在 `results/` 找到；每个 `\cite{}` 在 `.bib` 中存在 |
| `paper-plan` | 存在 claims–evidence 矩阵表；每个 headline claim 至少一行证据 |
| `patent-review` | 每条审查意见都标注了权利要求编号 |
| `mermaid-diagram` | 输出通过 Mermaid 语法校验；节点数 ≥ 3 |

**没有断言的技能不算技能**——降级为某条大技能里的一节。这是 78 条规模下唯一能防“提示词膨胀”的手段。

### 5.6 待裁决的 15 条

| 技能 | 档 | 建议 |
|---|:--:|---|
| `experiment-bridge` | E | **保留**（GPU 只是部署目标，改本地执行） |
| `run-experiment` | E | 降级为本地执行器 |
| `experiment-queue`、`qzcli`、`paper-poster` | E/F | 删 |
| `vast-gpu`、`serverless-modal` | B | 删或标可选（需云端账号 + CLI） |
| `deepxiv`、`openalex` | F | 保留，改 `fetch` 直连 |
| `paper-figure`、`system-profile` | F | 保留（宿主 Python / 本地版） |
| `lean-formalize`、`paper-poster-html`、`overleaf-sync`、`training-check` | F/B | 可选能力包 |

### 5.7 注册与分组（防触发冲突）

78 条技能的最大风险不是写不出来，而是**互相抢触发**。对策：

| 手段 | 说明 |
|---|---|
| 命名空间 | 统一前缀 `rh-`（如 `rh-paper-write`），避免与宿主/其它插件重名 |
| 分组注册 | Config 里 `groups: ['core','search','audit','writing',…]`，默认只开 `core`；按需开组 |
| 描述纪律 | 每条 `description` 写“何时用 / 何时不用”，并标出上游依赖（如“需先有 IDEA_REPORT”） |
| 互斥标注 | 同族技能在正文首行写“不要与 X 同时调用” |
| `whenToUse` | 用结构化字段而不是长句，便于模型判断 |

---

### 5.8 DSH 原生能力替代矩阵（哪些技能其实不用做）

这一节回答一个问题：**87 条里有多少其实已经被 DSH 本身“替掉”了，插件只需要写一张薄指南，甚至直接删除？**

分四级：

| 级别 | 含义 | 处置 |
|---|---|---|
| **R1 直接替代** | DSH 内置工具就能做，插件不需要写任何代码 | 技能降级为 10–20 行“怎么用内置工具”的指南，或直接删掉 |
| **R2 机制已具备** | DSH 提供能力，但“判定 / 留痕 / 门禁”要插件补 | 保留技能，正文改为调用插件工具 |
| **R3 可绕道实现** | 用 Bash + 网络 + 现有工具能做，不需要插件代码 | 保留薄技能，走 HTTP/CLI |
| **R4 不可替代** | 需要本机外部工具链、硬件或第三方授权 | **见 §11，需要你拍板** |

#### R1：DSH 直接替代（约 22 条）

| 能力 | ARIS 技能 | DSH 替代物 | 说明 |
|---|---|---|---|
| 网页检索 | `web-debug-search`、`keenable-search` | `web_search` | 多源检索内置；免密钥 |
| 抓正文 / 网页转文本 | `exa-search`、`firecrawl-search`（正文部分） | `web_fetch` | 直接返回解码后的正文 |
| 单篇论文速查 | `alphaxiv`、`arxiv`（阅读部分） | `web_fetch` + `read` | 打开 PDF/HTML 读 |
| 文献发现 | `gemini-search` | 模型自身拆子问题 + `web_search` | 不再需要 Gemini CLI |
| 纯写作/结构指南 | `paper-plan`、`paper-write`、`proof-writer`、`writing-systems-papers`、`grant-proposal`、`interview-cheatsheet`、`patent` 9 条 | 模型自身 + `read`/`write` | 这些本来就是“提示词”，不是“功能” |
| 图表源码 | `figure-spec`、`mermaid-diagram`、`pixel-art` | 模型直出 SVG / Mermaid 源码 + `write` | 缺“渲染校验”，见 R2 |
| HTML 视图 | `render-html`（渲染部分） | `write` 直接写 HTML + `present` | 评审门仍属 R2 |
| 后台长任务 | `monitor-experiment`（观察部分） | `pwsh run_in_background` + `job_output` | 替代 screen/tmux 轮询 |
| 定时/心跳 | `research-pipeline` 心跳段 | `schedule_create` / `schedule_edit` | 不再需要 `iteration_log.py` 那套 |
| 并行扇出 | `idea-creator`、`research-lit` 的并行段 | `subagent` + `team_task_*` | 编排仍归技能 |
| 文件隔离 | `resubmit-pipeline` 的“物理隔离” | `enter_worktree` | git worktree 天然隔离 |
| 交付物呈现 | 全部 | `present` | —— |
| 图像检查 | `paper-figure` 的“看图验收” | `read_image` | —— |

#### R2：DSH 有机制，插件补判定（约 26 条）

| 能力 | ARIS 技能 | DSH 提供 | 插件必须补 |
|---|---|---|---|
| 跨模型评审 | `auto-review-loop`、`research-review`、`paper-claim-audit`、`citation-audit`、`kill-argument`、`proof-checker`、`experiment-audit`、`result-to-claim`、`novelty-check`、`ablation-planner`、`patent-review`、`patent-novelty-check`、`auto-paper-improvement-loop`、`rebuttal`、`slides-polish` 等 | `subagent` / `llm.stream` | 评审 prompt、trace、六态裁决、`research_gate` |
| Office 产出 | `paper-slides`（PPTX）、`citation-crosscheck`（XLSX） | `office_render` / `office_convert` / `office_recalculate` + `python-pptx`/`openpyxl` | 版式验收断言 |
| 编排与状态 | `research-pipeline`、`idea-discovery`、`paper-writing`、`experiment-bridge` | 无 | `research_run` 状态机 + 续跑 |
| 审计门禁 | 5 层审计链 | 无 | `research_audit`（哈希/结构/数字对账） |
| 知识库 | `research-wiki`、`wiki-enrich` | `read`/`write`/`grep` | 目录约定 + 索引脚本（可选） |

#### R3：Bash + 网络绕道（约 12 条，不需要插件代码）

| 能力 | ARIS 技能 | 做法 |
|---|---|---|
| arXiv / S2 / OpenAlex / DeepXiv 元数据 | `arxiv`、`semantic-scholar`、`openalex`、`deepxiv` | `pwsh` 里 `Invoke-RestMethod` / `curl` 直连公开 API |
| Exa / Firecrawl 语义搜索 | `exa-search`、`firecrawl-search` | 同上，key 走设置页 |
| 飞书通知 | `feishu-notify` | `curl` webhook |
| W&B 训练监控 | `training-check` | 官方 API + token |
| Overleaf 同步 | `overleaf-sync` | Git 桥 + token |
| 公式计算 | `formula-derivation` | `wolfram_eval` |
| 结果统计 | `analyze-results` | 自带 Python（pandas/numpy） |
| 系统剖析 | `system-profile` | Bash + 系统工具（本地版） |

#### R2/R4 的界线：为什么“评审”必须留在插件里

DSH 提供的只是**通道**（子代理 / 模型调用），不是**裁决**：它不会因为评审者给 4 分就拦住流程，也不会记录“谁在什么证据上说了算”。ARIS 的价值恰好在这一层，所以 24 条评审技能不能降级为 R1，必须由 `research_review` + `research_gate` 承载。

### 5.9 组合模型：技能自由混搭，工作流只是默认组合

这是对 ARIS 最关键的继承：**没有“必须先跑 A 才能用 B”的硬门禁**。插件只提供三种东西：

| 层 | 是什么 | 谁决定 |
|---|---|---|
| **技能** | 78 条独立单元，每条可单独调用、自带输入/产物契约 | 用户或模型随时挑 |
| **推荐技能 ★** | 10 条“提供机制”的技能，标注后更容易被选中 | 插件标注，用户可忽略 |
| **工作流** | 技能的**默认组合顺序**，只是建议，不是容器 | 内置 10 条 + 用户自定义 |

**三条组合规则**：

1. **可任意串联**：`rh-research-lit` 可以单独跑、接到自己的脚本后面、或插进 W3 中间；插件不检查“是否走了前置工作流”。
2. **产物契约优先于顺序**：只要上游产物存在且结构合法，下游就能跑；顺序错了会因“缺产物”报错，而不是因“违反流程”报错。
3. **用户可定义自己的工作流**：在项目里放 `.research/workflows/<id>.yml`，插件自动发现并注册为 `rh-<id>`，与内置工作流同等对待。

**工作流 DSL（YAML，最小集）**：

```yaml
id: w2
name: 自动科研循环（睡一觉醒来看结果）
entry: rh-w2
description: 评审→修复→复评，直到达标或到轮次上限
requires: [review.cross_model]      # 依赖的能力开关（§11.3）
steps:
  - skill: rh-auto-review-loop
    produces: review-stage/AUTO_REVIEW.md
    gate: research_gate
  - skill: rh-result-to-claim
    produces: research-wiki/claims/
sleepable: true
```

**校验规则**（`research_workflow validate`）：技能存在 → 每步 `produces` 与技能声明一致 → 依赖开关已开 → 无环 → 有入口技能。任一条不满足，`run` 直接拒绝执行。

### 5.10 推荐技能（★，10 条）

这 10 条是 ARIS 里**真正提供机制**的技能（判定标准与逐条详解见《ARIS机制技能清单（10条）》）。插件在注册时给它们打 `recommended: true` 标记，用于：**设置页高亮 / `research_workflow list` 排序 / 模型选技能时的优先级**。

| ★ | 技能 | 机制 | 在工作流中的位置 |
|---|---|---|---|
| ★ | `rh-auto-review-loop` | 循环 + 停止门 | W2 核心 |
| ★ | `rh-research-pipeline`（`research_run` 的编排技能） | 阶段状态机 + 续跑 | W1→W3 串行时使用 |
| ★ | `rh-paper-writing` | 验收契约 + 提交闸门 | W3 核心 |
| ★ | `rh-meta-apply` | 特权落地门 | W M 第二步 |
| ★ | `rh-meta-optimize` | 外循环自我改进 | W M 第一步 |
| ★ | `rh-citation-crosscheck` | 双盲核对 + 确定性裁决 | W3 / W5 审计段 |
| ★ | `rh-integrity-forensics` | 取证台账（报警≠赦免） | W3 提交前 |
| ★ | `rh-proof-orchestrator` | 有状态长任务 + 交接 | W7 核心 |
| ★ | `rh-experiment-bridge` | sanity 优先 + 有界重试 | W1.5 核心 |
| ★ | `rh-rebuttal` | 三重安全门 | W4 核心 |

> 标注只是“推荐”，不是“必需”：用户可以完全不用工作流，直接 `rh-paper-write`；也可以只用工作流里的某几步。

### 5.11 十个可选默认工作流

与 ARIS 的编排一一对应，但**全部可跳过、可拆开、可自选**。每条的“入口”是一个 `rh-w*` 技能名（由 `workflows/*.yml` 渲染），也可以直接按步骤链手工调用。

| 工作流 | 入口 | 步骤链（★ 为推荐技能） | 关键产物 | 门禁 | 可睡 | 依赖开关 |
|---|---|---|---|---|---|---|
| **W1 想法发现与方案精炼** | `rh-w1` | `rh-research-lit` → `rh-idea-creator` → `rh-novelty-check` → `rh-research-review` → `rh-research-refine` → `rh-experiment-plan` | `idea-stage/IDEA_REPORT.md`、`refine-logs/FINAL_PROPOSAL.md`、`refine-logs/EXPERIMENT_PLAN.md` | 新颖性裁决 + 计划评审 | ✅ | 免密可用；增强项可选（`search.exa` / `search.firecrawl` / `search.s2_premium`） |
| **W1.5 实验桥接** | `rh-w1-5` | 读 `EXPERIMENT_PLAN.md` → `rh-research-implement-feature` → 代码评审 → `rh-experiment-bridge`★（sanity→全量）→ `rh-analyze-results` → `rh-ablation-planner` | 代码、`refine-logs/EXPERIMENT_RESULTS.md`、`EXPERIMENT_TRACKER.md` | sanity 通过 + 结果文件齐备 | ✅ | 无（本地执行） |
| **W2 自动科研循环** | `rh-w2` | `rh-auto-review-loop`★（A 评审→B 解析→B.5 记忆→**B.5.1 停止门**→C 修复→D 等结果→E 记录）→ `rh-result-to-claim` | `review-stage/AUTO_REVIEW.md`、`REVIEW_STATE.json` | `research_gate`（分数 AND 裁决 AND 异族） | ✅ | `review.cross_model` |
| **W3 论文写作流水线** | `rh-w3` | `rh-paper-plan` → **验收契约谈判**（10–20 条断言）→ `rh-paper-figure` → `rh-paper-write` → `rh-paper-compile` → `rh-auto-paper-improvement-loop` → `rh-paper-claim-audit` → `rh-citation-audit` → `rh-kill-argument` → `rh-integrity-forensics`★ | `paper/main.tex`、`main.pdf`、各类审计 `*.json` | `research_audit` + 六态裁决 + 验证器退出码 | ✅ | `tex.compile`、`plot.matplotlib` |
| **W4 Rebuttal** | `rh-w4` | 解析审稿意见 → 策略 → （可选）补实验 → 起草 → **provenance / commitment / coverage 三门** → 双版本输出 | `PASTE_READY.txt`、`REBUTTAL_DRAFT_rich.md`、承诺台账 | 三重门全过才定稿 | ✅ | 无 |
| **W5 Resubmit（纯文本移植）** | `rh-w5` | `enter_worktree` 隔离 → 匿名检查 → `--soft-only` 审计 → 白名单微改（`edit_whitelist`）→ `rh-kill-argument` → 编译 | `<新会场目录>/`、`RESUBMIT_REPORT.json` | 白名单 + 7 态台账 + 审计 | ✅ | `tex.compile` |
| **W6 Conference Talk** | `rh-w6` | `rh-paper-talk` → `rh-paper-slides` → `rh-slides-polish` → 断言审计（slides 不能引入论文没有的结论） | `slides/*.pdf`、`*.pptx`、讲稿 | 逐页评审 + 审计 | ✅ | `tex.compile`、Office |
| **W7 Proof Orchestrator（以天计）** | `rh-w7` | `rh-proof-orchestrator`★（run 目录、跨 run 续跑）→ `rh-proof-writer` → `rh-proof-checker` → （可选）`rh-lean-formalize` | 证明 run 目录、`PROOF_LEDGER` | 证明义务台账清零 | ✅（长周期） | Lean（**不提供**） |
| **Research Wiki（贯穿）** | `rh-wiki` | `init` / `ingest` / `query` / `lint`；不是独立流水线，而是**横切服务**，被 W1/W2/W3 读写 | `research-wiki/{papers,ideas,experiments,claims,graph}` | 结构 lint + 覆盖率 | —— | 无 |
| **W M Meta-Optimize** | `rh-wm` | `rh-meta-optimize`★（读 `events.jsonl` → 提案）→ **人工批准** → `rh-meta-apply`★（落地时重跑陪审） | 提案清单、staged diff | 人工门 + 跨模型评审 | ❌（必须人） | 无 |

#### 每条工作流的“可拆开”说明

| 工作流 | 可以怎样拆 |
|---|---|
| W1 | 只跑 `rh-research-lit` 做一次文献扫描；或只跑 `rh-novelty-check` 验一个想法 |
| W1.5 | 只跑 `rh-experiment-bridge` 的 sanity 段；或跳过实现直接 `rh-analyze-results` |
| W2 | 单轮评审（`rh-research-review`）而不进循环 |
| W3 | 只写某一节（`rh-paper-write`）；或只跑某个审计（`rh-citation-audit`） |
| W4 | 只解析审稿意见（不写回复） |
| W5 | 只用 `enter_worktree` 做隔离，审计另算 |
| W6 | 只生成大纲（`rh-paper-talk` 的前半段） |
| W7 | 只做一次证明核查（`rh-proof-checker`），不进入 run 目录模式 |
| Wiki | 只用 `query` 查历史想法 |
| W M | 只看提案（`rh-meta-optimize` 的 dry-run），不落地 |

---
## 6. 状态与产物

```
<project>/
├── .research/
│   ├── run.json                      # 阶段状态机（原子替换）
│   ├── workflows/                    # 用户自定义工作流（.yml，可选；内置的随插件分发）
│   ├── runs/<workflow_id>_<ts>/      # 工作流逐步记录：step.jsonl（每步的 skills/产物/门禁/结果）
│   ├── traces/<skill>/<date>_runNN/{request.json,response.md,meta.json}
│   ├── verdicts/<phase>.json         # 六态 + 哈希 + reviewer 身份 + channel
│   ├── gate.log.jsonl                # 每次 gate 判定（只追加）
│   └── capabilities.json             # 本机能力探测结果（带时间戳）
└── 产物仍放项目里：idea-stage/…、refine-logs/…、review-stage/…、paper/…
```

与 ARIS 一致：**状态在项目内**，项目可整体拷贝/换机/进 git。

工作流的执行记录与技能执行记录**分开存**：`run.json` 记阶段状态，`runs/<workflow_id>_<ts>/step.jsonl` 记“某次工作流跑到第几步、每步产物是什么、门禁判了什么”。这样用户随时可以从任意一步接管（手工跑剩下的步骤），工具不会认为“流程被破坏”。

---

## 7. 必须实测确认（写代码前先验）

| # | 待验证 | 为什么关键 | 失败退路 |
|---|---|---|---|
| 1 | 插件内 `llm.stream({provider:'volcengine', model:'glm-5-3-flash-260828'})` 能否调到**非当前会话**模型 | `single` 通道的唯一支柱 | 全走 `agent` 通道（成本上升） |
| 2 | `ctx.get('skills').register` 在 0.2.3-alpha 上的可用性与 `userInvocable` 行为 | 78 条技能的载体 | 退化为“工具 + 文档路径” |
| 3 | 插件能否拿到当前会话 provider/model | 判定异族 | Config 手填 `executor_family` |
| 4 | `ctx.credentials.modifyRecord()` 的写入/读取与设置页联动 | B 档技能的前提 | 改为“环境变量 + 明确提示” |
| 5 | 子代理白名单是否会因设置变化而扩容 | 决定可用评审模型数量 | 只用现有 2 个异族模型 |

---

## 8. 四个结构性风险（v2 新增）

| # | 风险 | 表现 | 缓解 |
|---|------|------|------|
| R1 | **触发冲突** | 78 条描述互抢，一句“看看这篇论文”命中 4 条 | §5.7 分组 + 前缀 + 描述纪律 |
| R2 | **评审成本爆炸** | `agent` 通道 × 4 轮 × 5 层审计 | 默认 `single`；`max_reviews_per_phase`；nightmare 单独计费 |
| R3 | **维护分叉** | 78 条 × 改写，上游更新要手工合 | 只改流程语义；技能正文 150–300 行；规则收进 `rh-contracts` 一处 |
| R4 | **可判定性不足** | 78 条里真正有门禁的约 20 条 | 每条至少 1 条 `research_audit` 断言；否则降级为某节 |

---

## 9. 与 ARIS 的取舍

| ARIS 的做法 | 本方案 | 理由 |
|---|---|---|
| 87 技能 × 2 镜像 | **~78 条，单份** | 保留内容，去掉镜像与解析链 |
| 4 层 helper 解析链 | 删 | 插件内 `import` |
| Python + bash | 删 | 运行时是 Node（LaTeX/Office 走宿主 Python 属外部工具） |
| 12 个 MCP 桥 | 删，换双通道 | 需求不要外部 CLI |
| 安装器 / manifest | 删 | `install_bundle` |
| GPU 队列 / watchdog | 删 | 不绑 Linux |
| `done/accepted` 拆分 | **留** | 最有价值的一条 |
| Type-A / Type-B 门 | **留** | 决定“谁能判” |
| 六态裁决 + 哈希 | **留** | 让“做完了”可验证 |
| 双轴 `effort`/`assurance` | **留** | 深度与严格度分开 |
| 心跳只驱动 | 留（P5） | 过夜场景 |
| `manual` 人工兜底 | 留 | 异族模型不可用时不停摆 |

---

## 10. 分期与验收

| 阶段 | 交付 | 验收（可观测） | 工期 |
|---|---|---|---|
| **P0 探针** | 最小插件：`research_review`（双通道）+ `research_capabilities` | §7 的 5 条全部有结论；能在同一会话让 GLM/豆包评审一份文件并落 trace | 3–5 天 |
| **P1 内核** | `research_run` + `research_gate` + `research_audit` | 走完 `start→running→done→accept`；kill 后 `resume` 能重跑未完成、重审未验收 | 1 周 |
| **P1.5 组合层** | `research_workflow`（list/show/validate/run）+ 10 个 `workflows/*.yml` + 入口技能 | `validate` 能拦住“缺技能/缺开关/有环”；`run` 能断点续跑；用户自建 YAML 被自动发现 | 2–3 天 |
| **P2 D 档 24 条 + core** | 无依赖技能 + 5 条核心编排 | 每条技能有 3–6 条断言且 `research_audit` 能判 | 1–1.5 周 |
| **P3 A 档 36 条** | 评审类改 `single`/`agent`，执行类改 `executor` | 24 条评审技能全部走通；nightmare 至少 1 条验证 | 1.5–2 周 |
| **P4 C 档 + B 档** | 能力探测接入编译/幻灯片；设置页 + credentials | 缺 TeX 时报错不降级；未配 key 时技能显式不可用 | 1 周 |
| **P5 裁决项 + 面板** | 15 条逐条落地；状态面板 | 面板数据全部来自 `.research/` | 2–3 天 |

**总量估算**：78 条 × 150–300 行 ≈ 1.2–2 万行 Markdown；10 个工作流 ≈ 500 行 YAML；工具与内核 ≈ 2.5–3.5 千行 JS；单人 **5–7 周**。

**明确不做**：安装脚本、MCP 桥、外部 CLI、GPU 调度、Python 运行时依赖。

---

## 11. 不可替代项与决策记录

以下 7 类能力，**DSH 本体与其已安装插件都不提供**，插件也造不出来。2026-12-04 已逐项拍板，结论见 §11.1；未启用的一律在插件里标记为 `unavailable`，不会被静默跳过。

| # | 能力 | 涉及技能 | 缺什么 | 可选处理 | 影响 |
|---|------|---------|--------|---------|------|
| 1 | TeX 编译 | `paper-compile`、`paper-slides`(Beamer)、`paper-talk`、`resubmit-pipeline` | 本机 TeX（latexmk/pdflatex/pdfinfo） | ①装 TeX ②只出 .tex 不编译 ③删编译环节 | ②③会让“PDF 交付”消失，论文段停在源码 |
| 2 | 云/远端 GPU | `run-experiment`(远端)、`experiment-queue`、`vast-gpu`、`serverless-modal`、`qzcli` | 云账号 + SSH/CLI | ①全删 ②只留本地执行 ③保留接口但默认关闭 | ②不影响本机实验；③维护成本高 |
| 3 | 图像生成 | `paper-illustration`、`paper-illustration-image2` | 图像模型 API 或外部 CLI | ①删 ②接图像 API（需 key） ③只用 SVG/绘图兜底 | ①②影响方法示意图产出 |
| 4 | headless Chromium | `paper-poster-html` | Chromium/Playwright | ①装 ②删 ③只出 HTML 不导 PDF | 删则海报只能手工打印 |
| 5 | Lean 形式化 | `lean-formalize` | Lean 工具链 | ①可选能力包 ②删 | 只影响形式化证明场景 |
| 6 | 需账号的 API | `semantic-scholar`(key)、`training-check`(W&B)、`overleaf-sync`(Premium)、`exa`/`firecrawl`(key) | 各自账号/令牌 | ①设置页收 token ②只用免密钥/web_search 降级 ③删 | ②会损失引用数、资助信息等结构化数据 |
| 7 | matplotlib 绘图 | `paper-figure` | DSH 自带 Python **不含** matplotlib | ①装 ②改用 SVG 手绘（质量下降） | ②影响论文图质量 |

### 11.1 已决策（2026-12-04）

| 能力 | 决定 | 插件行为 |
|---|---|---|
| **TeX 编译** | **可选能力包，默认关闭**；用户在装好 TeX 后在设置里打开开关 | 未开启时 `paper-compile`/`paper-slides`/`resubmit-pipeline` 标记 `unavailable`，报错并给出“去设置开启”的指引；开启后正常编译 |
| **matplotlib 绘图** | **支持**（能力包，探测到即启用） | `paper-figure` 走宿主 Python 出图；缺失时显式报错 |
| 云 / 远端 GPU | **不支持** | `run-experiment` 只做本地；`experiment-queue`、`vast-gpu`、`serverless-modal`、`qzcli` 不移植 |
| headless Chromium 海报 | **不支持** | `paper-poster-html` 不移植（只保留 HTML 手写路径） |
| Lean 形式化 | **不支持** | `lean-formalize` 不移植 |
| 图像生成 API | **默认关闭的可选增强**（用户提供 key 并打开开关后可用） | 未开启时 `paper-illustration*` 标 `unavailable`；开启后走用户提供的图像接口 |
| 第三方账号 API | **默认走免密降级；增强项为可选开关**（详见 §11.2） | 不配 key 也能用免密钥路径；配了并打开开关才走增强 |

**缺失时的统一行为**：显式报错 + 标记 `unavailable`，**绝不静默降级**。实现上：`research_capabilities` 在每次技能调用前给出 `{available, missing, toggles}`，技能的第一步就是检查它；缺项直接返回错误对象，并在错误里附上安装/开关指引。

### 11.2 已决策：账号类 9 条技能（2026-12-04）

你的决定：**只留免密降级 + 单一 webhook 作为默认；其余增强项变成“默认关闭的用户可选开关”**。落地如下：

| 技能 | 默认（免密）行为 | 可选增强（需用户开开关 + 提供凭据） |
|---|---|---|
| `semantic-scholar` | 走 `web_search` 查找论文页面与引用线索 | 打开后调 S2 API，拿到精确引用数与 TLDR |
| `exa-search` | 降级为 `web_search` + `web_fetch` | 打开后走 Exa 语义检索 |
| `firecrawl-search` | 降级为 `web_fetch`（不渲染 JS） | 打开后走 Firecrawl 渲染抓取 |
| `keenable-search` | **原生可用**（本身就免密钥） | 可选 key 提升限流 |
| `feishu-notify` | **仅推送**：设置页填 webhook URL 即可用（不算 OAuth） | —— |
| `auto-review-loop-minimax` | 并入统一评审通道（用现有异族模型） | 打开后固定用 MiniMax 作为评审者 |
| `training-check` | 不轮询 W&B；改为读本地日志判断 NaN/发散 | 打开并填 W&B token 后走官方 API |
| `overleaf-sync` | 不启用（涉及 Premium 授权） | 打开并填 token 后走 Git 桥 |
| `paper-illustration` | 不启用 | 打开并填图像接口 key 后可用 |

### 11.3 能力开关总表（设置页的“开关清单”）

设置页只做三件事：**列开关、收可选凭据、显示探测结果**。开关默认值如下：

| 开关 | 默认 | 打开的前提 | 影响范围 |
|---|---|---|---|
| `tex.compile` | **关** | 本机已装 TeX，且用户打开 | 论文编译、幻灯片、换场重投 |
| `plot.matplotlib` | 开（探测到即用） | 宿主 Python 有 matplotlib | 图表生成 |
| `review.cross_model` | **开** | 至少一条异族模型路由可用（当前：`glm-5-3-flash`、`doubao-seed-2-1-pro`） | 全部 24 条评审技能、W2/W3 |
| `search.exa` | 关 | Exa key | 语义检索 |
| `search.firecrawl` | 关 | Firecrawl key | 渲染抓取 |
| `search.s2_premium` | 关 | S2 key | 精确引用数 |
| `notify.feishu` | 关 | webhook URL | 通知 |
| `review.minimax` | 关 | MiniMax key | 评审后端 |
| `monitor.wandb` | 关 | W&B token | 训练监控 |
| `sync.overleaf` | 关 | Overleaf Premium token | 双向同步 |
| `image.generate` | 关 | 图像接口 key | 方法示意图 |
| `gpu.remote` | **不提供** | —— | 远端执行（按你的决定删除） |
| `poster.chromium` | **不提供** | —— | 海报导 PDF |
| `proof.lean` | **不提供** | —— | Lean 形式化 |

**开关语义（三条硬规则）**：

1. **关 = 明确不可用**：对应技能调用直接返回错误与“去设置打开”的指引，不静默降级、不产出半成品；
2. **开但缺凭据 = 明确不可用**，错误里说明缺哪个字段；
3. **开关状态进 `capabilities.json`**，随 `.research/` 一起可审计；评审 trace 里记录当时用的是免密路径还是增强路径。





## 12. 最后一句

ARIS 的价值是三条纪律：**先把“完成”定义成可检验的契约、判定权留给异族模型、每一步状态与证据落盘**。
v2 把“只在 DSH 里复刻这 6 条内核”升级为“保留含 78 条技能的完整工作流”，代价是必须同时解决三件工程之外的事：**触发冲突、评审成本、可判定性覆盖**。这三件事做不好，插件就只是“装了很多说明书的插件”。

v4 又加了一层约束：**技能必须能自由混搭，工作流只是默认组合**。这决定了插件的形态——它不是一个“跑完整流水线的黑盒”，而是“一套可单独调用、也可按需串联的零件 + 十条参考装配图”。装配图可以不用，零件不能被藏起来。
