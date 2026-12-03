# 借鉴 ARIS 流程机制的 DeepSeek Harness 插件：设计方案（v2）

> 约束（来自需求）：**不调用外部框架**、**不接 codex/gemini/claude 等 CLI 或 MCP 桥**、**不做 `install_aris.sh` 那类安装脚手架**、**不绑死 Linux 服务器**。只借鉴 ARIS 的**流程机制与工作流**，落成一个 DSH 插件。
>
> **v2 变更**：应《四类改造方案评估与全量技能清单》的结论，把 v1 的“只留 6 个技能”改为**“保留约 78 条，按四档改造”**，并补上由此带来的双通道评审、凭据设置页、能力探测、分组注册与触发冲突治理。
>
> 本文是**设计文档**，不含任何代码改动；所有 DSH API 结论都标注了来源与置信度。

## 0. 一句话结论

**可行，且规模从“验证内核”升级为“完整产品”。** ARIS 的流程机制本质上只有三样东西——**分阶段状态机、跨模型裁决、文件即契约**；在 DSH 里分别对应 `tools.register` + `skills.register` + `llm.stream`。

按《四类改造方案评估》的统计，87 条技能中 **72 条**可被四条规则覆盖（A 档 36 / B 档 9 / C 档 3 / D 档 24），另有 **15 条**待裁决（E 档 4 + F 档 11）；最终保留约 **77–80 条**。

**代价**：从 1 周变成 **4–6 周**，并且要正面处理两个新问题——**评审成本**（子代理模式下单轮贵 5–20 倍）与**触发冲突**（78 条描述互相抢）。这两件事才是决定成品可用性的关键，见 §8。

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
├── client.js                    # 设置页（凭据 + 分组开关）与可选状态面板
├── locale/{en,zh}.json
├── icon.svg
└── docs/DETAIL.md
```

> 与 ARIS 的结构差异：**没有 `tools/` 可执行脚本目录**，逻辑全在插件内；也就没有四层解析链和“脚本找不到就静默降级”的事故。

---

## 4. 五个工具（确定性内核）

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

输出 `{available: [...], missing: [...], notes: [...]}`；**缺工具的技能必须显式不可用**，绝不静默降级（ARIS 的 `beast` 档漏审就是这么发生的）。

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
| 纯 key / webhook | `exa-search`、`firecrawl-search`、`semantic-scholar`、`feishu-notify`、`auto-review-loop-minimax` | 设置页收字段 → `ctx.credentials` |
| 平台账号 + 浏览器授权 | `overleaf-sync`、`training-check`、`vast-gpu`、`serverless-modal` | 插件代不了 OAuth：只提供“粘贴 token + 打开授权页”，未配置则技能不可用 |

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

## 6. 状态与产物

```
<project>/
├── .research/
│   ├── run.json                      # 阶段状态机（原子替换）
│   ├── traces/<skill>/<date>_runNN/{request.json,response.md,meta.json}
│   ├── verdicts/<phase>.json         # 六态 + 哈希 + reviewer 身份 + channel
│   ├── gate.log.jsonl                # 每次 gate 判定（只追加）
│   └── capabilities.json             # 本机能力探测结果（带时间戳）
└── 产物仍放项目里：idea-stage/…、refine-logs/…、review-stage/…、paper/…
```

与 ARIS 一致：**状态在项目内**，项目可整体拷贝/换机/进 git。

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
| **P2 D 档 24 条 + core** | 无依赖技能 + 5 条核心编排 | 每条技能有 3–6 条断言且 `research_audit` 能判 | 1–1.5 周 |
| **P3 A 档 36 条** | 评审类改 `single`/`agent`，执行类改 `executor` | 24 条评审技能全部走通；nightmare 至少 1 条验证 | 1.5–2 周 |
| **P4 C 档 + B 档** | 能力探测接入编译/幻灯片；设置页 + credentials | 缺 TeX 时报错不降级；未配 key 时技能显式不可用 | 1 周 |
| **P5 裁决项 + 面板** | 15 条逐条落地；状态面板 | 面板数据全部来自 `.research/` | 2–3 天 |

**总量估算**：78 条 × 150–300 行 ≈ 1.2–2 万行 Markdown；工具与内核 ≈ 2–3 千行 JS；单人 **4–6 周**。

**明确不做**：安装脚本、MCP 桥、外部 CLI、GPU 调度、Python 运行时依赖。

---

## 11. 最后一句

ARIS 的价值是三条纪律：**先把“完成”定义成可检验的契约、判定权留给异族模型、每一步状态与证据落盘**。
v2 把“只在 DSH 里复刻这 6 条内核”升级为“保留含 78 条技能的完整工作流”，代价是必须同时解决三件工程之外的事：**触发冲突、评审成本、可判定性覆盖**。这三件事做不好，插件就只是“装了很多说明书的插件”。
