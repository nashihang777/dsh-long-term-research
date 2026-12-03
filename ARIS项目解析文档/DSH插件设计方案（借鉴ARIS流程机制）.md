# 借鉴 ARIS 流程机制的 DeepSeek Harness 插件：设计方案

> 约束（来自需求）：**不调用外部框架**、**不接 codex/gemini/claude 等 CLI 或 MCP 桥**、**不做 `install_aris.sh` 那类安装脚手架**、**不绑死 Linux 服务器**。只借鉴 ARIS 的**流程机制与工作流**，落成一个 DSH 插件。
>
> 本文是**设计回答**，不含任何代码改动；所有 DSH API 结论都标注了来源与置信度。

## 0. 一句话结论

**可行，而且比“移植 ARIS”简单得多**：ARIS 的流程机制本质上只有三样东西——**分阶段状态机、跨模型裁决、文件即契约**。在 DSH 里，这三样分别对应插件可以直接使用的 `tools.register` + `skills.register` + `llm.stream`，不需要 Python、不需要 MCP、不需要 CLI 桥、不需要安装脚本。

真正要放弃的是 ARIS 的“外部生态部分”（12 个 MCP 桥、GPU 队列、watchdog、安装器），这些恰好是你明确不要的。

---

## 1. 先把边界划清：DSH 给什么，插件自己做什么

### 1.1 DSH 已提供的能力（插件直接用，不必自己造）

| 能力 | DSH 形态 | 置信度 / 来源 |
|---|---|---|
| 插件打包与安装 | bundle（`package.json` 的 `dsh.bundle.patch` + `cordis.patch.yml`），`plugin_manager install_bundle` | 高（`dsh-doc` 的 `host-plugin.md`） |
| 注册工具 | `ctx.tools.register(def, label)` | 高（`talent-workbench/index.js:430` 实证） |
| 注册技能（Markdown 工作流） | `ctx.get('skills').register({name, description, whenToUse, content, metadata, invocation})` | 高（`talent-workbench/index.js:320-332` 实证） |
| 调指定 provider/model 的模型 | `llm.stream({provider, model, system, messages, temperature, maxTokens, purpose, signal})` | 高（`talent-workbench/lib/agent-extract.js:211-220` 实证用法）；**跨 provider 授权是否放行需实测**，见 §7 |
| 配置项 | 插件 `Config` + 用户 patch 层 | 高 |
| 会话事件 / 状态 | `ctx.sessionProjections`、`tools/result` 事件 | 高（`practices.md`） |
| 客户端 UI | React 组件挂 Slot（阶段 2 再做） | 高（`ui-plugin.md`） |
| 子代理（可选） | `subagent` 工具或 `subagents` 服务，模型受白名单约束 | 中（实测：`glm-5-3`/`doubao` 可用，`glm-5-4` 不可用） |

### 1.2 插件自己负责的（ARIS 里也是它自己造的）

| 职责 | 实现方式 |
|---|---|
| 阶段状态机 + 续跑 | 一个 `research_run` 工具 + workspace 内 JSON 状态文件 |
| 跨模型评审（含 trace） | 一个 `research_review` 工具：插件读文件 → `llm.stream` 到异族模型 → 落 trace + verdict |
| 裁决与门禁 | 一个 `research_gate` 工具（纯函数式判定）+ 一个确定性 `research_audit` 工具（哈希/结构检查） |
| 工作流本身 | 6–8 个通过 `skills.register` 注册的 Markdown 技能 |

---

## 2. 机制映射：ARIS 的哪一层搬到 DSH 的哪一层

| ARIS 机制 | ARIS 载体 | DSH 插件载体 | 是否保留 |
|---|---|---|---|
| 流程定义（87 个 SKILL.md） | Markdown 文件 + 四层路径解析链 | `skills.register` 注册 6–8 个精简技能 | **保留，大幅精简** |
| 阶段状态机 `done/accepted` | `tools/run_state.py` | `research_run` 工具 + `.research/run.json` | **保留（核心）** |
| 停止/升级判定 | `tools/review_gate.py` | `research_gate` 工具（同迁移表，TS 重写） | **保留（核心）** |
| 确定性验证器 | `verify_paper_audits.sh`（bash+sha） | `research_audit` 工具（`crypto` + 结构检查） | **保留，去 bash** |
| 跨模型评审 | 12 个 MCP 桥 | `llm.stream` 直连异族 provider/model | **保留，换承载** |
| 评审留痕 | `.aris/traces/...` | `.research/traces/...`（插件写文件） | **保留** |
| 6 态裁决 + `NOT_APPLICABLE` | JSON 产物 + schema | 工具返回同构 JSON | **保留** |
| 双轴参数 `effort`/`assurance` | SKILL.md 常量 | 插件 Config + 技能参数 | **保留** |
| 断点续跑 | `run_state.py resume` | `research_run --resume` | **保留** |
| 只给路径、不给摘要 | prompt 约定 | 插件**自己读文件**再把内容给评审者 | **保留并强化** |
| 心跳只驱动不裁决 | `iteration_log.py` | 可选：DSH 定时任务 + 计数器 | 简化 / 阶段 3 |
| 安装器 / 符号链接 / manifest | `install_aris.sh` 78 KB | 无（`install_bundle` 一条命令） | **删除** |
| GPU 队列 / watchdog / screen | `experiment_queue`、`watchdog.py` | 无 | **删除**（正好是“不绑 Linux”） |
| 外部 CLI 桥 | `codex-exec`、`gemini-review`… | 无 | **删除** |
| Python 依赖 | `python3` × 400 处调用 | 无（全 TS/JS） | **删除** |

---

## 3. 插件结构（一个 workspace 目录即可）

```
dsh-research-harness/
├── package.json            # dsh.bundle.patch + exports(locale, icon) + files
├── cordis.patch.yml        # insert: 一行插件行 + 默认 Config
├── index.js                # Host 插件：注册 tools + skills
├── lib/
│   ├── run-state.js        # 状态机（移植 run_state.py 的语义）
│   ├── gate.js             # 停止/升级迁移表（移植 review_gate.py）
│   ├── audit.js            # 确定性检查（哈希/结构/数字对账）
│   ├── review.js           # 组装 prompt + 调 llm.stream + 落 trace
│   └── store.js            # .research/ 目录读写（原子替换）
├── skills/                 # 6–8 个 Markdown 工作流（编译进 content 或运行时读取）
│   ├── rh-pipeline/SKILL.md
│   ├── rh-idea/SKILL.md
│   ├── rh-experiment-bridge/SKILL.md
│   ├── rh-review-loop/SKILL.md
│   ├── rh-paper/SKILL.md
│   └── rh-contracts/SKILL.md
├── locale/{en,zh}.json     # meta.title / meta.description（Plugin 页面展示必需）
├── icon.svg
└── docs/DETAIL.md
```

> 与 ARIS 的最大结构差异：**没有 `tools/` 可执行脚本目录**——逻辑全在插件内，模型看不到“脚本路径”，也就不存在四层解析链和“脚本找不到就静默降级”的那类事故。

---

## 4. 四个工具（插件的“确定性内核”）

工具是插件对模型暴露的唯一接口；技能（Markdown）负责“怎么想”，工具负责“什么算数”。

### 4.1 `research_run` — 阶段状态机

| 参数 | 说明 |
|---|---|
| `action` | `start` / `status` / `set` / `accept` / `resume` |
| `run_id` | 运行标识（`run_<日期>_<hex>`） |
| `phase` | 阶段名 |
| `status` | `pending/running/done/failed/skipped`（**`accept` 只走 accept 分支**） |
| `artifact` | 产物路径（`done` 时记录） |
| `verdict_id` / `reviewer` | `accept` 必填（少了就拒绝） |

语义完全照搬 ARIS：**`set` 永远写不出 `accepted`；`accept` 必须有裁决把手；`resume` 只跳过 `{accepted, skipped}`，`done` 但未验收的阶段会被重审。**

### 4.2 `research_review` — 跨模型评审

流程（全部在插件进程内完成，无外部进程）：

```text
1. 读配置里的 reviewer route（provider/model，必须与 executor 异族）
2. 插件自己读取 artifact 路径下的文件（不信任模型给的摘要）
3. 拼 prompt：文件内容 + 评分要求 + 输出契约（Score / Verdict / Weaknesses）
4. llm.stream({provider, model, ...}) → 拿文本
5. 解析 → 落 .research/traces/<skill>/<date>_runNN/{request,response,meta}
6. 返回 { score, verdict, weaknesses[], reviewer_model, reviewer_family, trace_path }
```

参数：`artifact_paths[]`、`skill`、`purpose`、`difficulty`（`medium|hard|nightmare`）、`memory_path?`。

**关键设计**：评审者身份由插件记录（`provider` + `model` + 返回值），不由模型自报——这一点比 ARIS 的 `manual` 后端更强（ARIS 那里靠人诚实）。

### 4.3 `research_gate` — 纯函数判定

输入 `{score, verdict, round, max_rounds, reviewer_family, executor_family, backend_ok}`，输出 `{decision: stop|continue|escalate, requires_external_acquittal, reason}`。

迁移表照抄 ARIS：
| 条件 | 决策 |
|---|---|
| `backend_ok=false` | `escalate`（`REVIEW_UNAVAILABLE`，fail-closed） |
| `score>=6 && verdict∈{ready,almost} && 异族` | `stop` |
| `score>=6 && 同族` | `continue` + `requires_external_acquittal=true` |
| `round>=max_rounds` | `escalate`（强制停轮，不等于通过） |
| 其他 | `continue` |

### 4.4 `research_audit` — 确定性检查（替代 bash 验证器）

| 检查 | 做法 |
|---|---|
| 产物存在且非空 | `fs.stat` + 最小长度 |
| 审计未过期 | 记录 `sha256(artifact)`，重算比对 → 变了就是 `STALE` |
| 章节/段落齐备 | 正则匹配必需小节标题 |
| 数字可回溯 | 从产物提取数字，逐个在 `results/` 文件里找（替代 ARIS 的 `evidence_check.py` 思路） |
| 裁决合法性 | 六态枚举校验 |

输出六态之一 + `details`，与 ARIS 的 `assurance-contract.md` 对齐。

---

## 5. 技能（工作流本身）：6 个就够

不建议把 87 个技能搬过来。按“入口 + 契约”两个维度保留 6 个：

| 技能 | 作用 | 对应 ARIS |
|---|---|---|
| `rh-pipeline` | 一条命令跑完“计划 → 执行 → 评审 → 收尾”，支持 `--resume` | `/research-pipeline` |
| `rh-idea` | 方向 → 可检验的研究计划 + 验收契约 | `/idea-discovery` 精简版 |
| `rh-experiment-bridge` | 计划 → 代码/实验 → 结果文件（不绑定 GPU 平台，用宿主自己的 Bash） | `/experiment-bridge` 精简版 |
| `rh-review-loop` | 评审 → 修复 → 复评，直到 `research_gate` 说 stop | `/auto-review-loop` |
| `rh-paper` | 叙事 → 结构 → 起草 → 审计门禁 | `/paper-writing` 精简版 |
| `rh-contracts` | 契约本身：Type-A/B 门、六态裁决、`done/accepted`、双轴参数（被其它技能引用） | `shared-references/*` 合集 |

每个技能正文控制在 150–300 行（ARIS 的 `auto-review-loop` 是 1008 行，规则自相矛盾就是这样来的）。

---

## 6. 状态与产物：仍然“文件即契约”

```
<project>/
├── .research/
│   ├── run.json                 # 阶段状态机（原子替换写）
│   ├── traces/<skill>/<date>_runNN/{request.json,response.md,meta.json}
│   ├── verdicts/<phase>.json    # 六态裁决 + 哈希 + reviewer 身份
│   └── gate.log.jsonl           # 每次 gate 判定（只追加）
└── 产物仍放项目里：idea-stage/…、refine-logs/…、review-stage/…、paper/…
```

与 ARIS 一致：**状态在项目内、不放 profile 存储**——这样项目可以整体拷贝/换机/进 git。

---

## 7. 必须实测确认的三件事（写代码前先验）

| # | 待验证 | 为什么关键 | 失败的退路 |
|---|---|---|---|
| 1 | `llm.stream({provider:'volcengine', model:'glm-5-3-flash-260828'})` 在插件里能否直接调到**非当前会话**的模型 | 这是“跨族评审”的唯一支柱；若被授权层拦住，整个设计要改回子代理路线 | 用 `subagent` 工具（受白名单，目前 `glm-5-3`/`doubao` 可用） |
| 2 | `ctx.get('skills').register` 在**当前 DSH 版本（0.2.3-alpha）**仍可用、且 `userInvocable` 能触发 | 技能是工作流的载体 | 退化为“一个工具 + 一份 Markdown 文档路径”，由用户在对话里引用 |
| 3 | 插件能否拿到当前会话的 provider/model（用于判定“是否异族”） | 判定异族需要执行者身份 | 退化为插件 Config 里手填 `executor_family` |

这三条任一为否，设计的某一块要换承载；但**流程语义（第 2 节表格）不受影响**，因为它与承载无关。

---

## 8. 与 ARIS 的取舍对照（为什么这么砍）

| ARIS 的做法 | 保留/删除 | 理由 |
|---|---|---|
| 87 技能 × 2 镜像 | 删到 6 个 | 技能是“流程文本”，不是“功能”；镜像纯属多宿主兼容成本 |
| 4 层 helper 解析链 | 删 | 插件内 `import` 即可，不存在路径问题 |
| Python + bash | 删 | 目标运行时就是 Node |
| 12 个 MCP 桥 | 删 | 需求明确不要外部框架/CLI |
| 安装器 / manifest / 符号链接 | 删 | `install_bundle` 一条命令 |
| GPU 队列 / watchdog / screen | 删 | 需求明确不绑 Linux |
| `done/accepted` 拆分 | **留** | ARIS 最有价值的一条 |
| Type-A / Type-B 门 | **留** | 决定“谁能判” |
| 六态裁决 + 哈希防陈旧 | **留** | 让“做完了”可验证 |
| 双轴 `effort`/`assurance` | **留** | 深度与严格度分开，是被事故验证过的 |
| 心跳只驱动不裁决 | 留（阶段 3） | 过夜场景才需要 |
| `manual-review` 人工兜底 | 留（配置项） | 无可用异族模型时不至于停摆 |

---

## 9. 分期计划与验收标准

| 阶段 | 交付 | 验收（可观测） |
|---|---|---|
| **P0** 可行性探针（半天） | 一个最小插件：只注册 `research_review` | 在同一会话里让 GLM/豆包评审一份文件，返回 `score/verdict` 且 trace 落盘；§7 的三条全部有结论 |
| **P1** 内核（1–2 天） | `research_run` + `research_gate` + `research_audit` | 走完一轮：`start → running → done → accept`；中途 kill 后 `resume` 能重跑未完成、重审未验收 |
| **P2** 工作流（2–3 天） | `rh-pipeline` + `rh-review-loop` + `rh-contracts` | 给一个方向，能无人值守跑出 `review-stage/AUTO_REVIEW.md`；门禁拒绝时确实停下而不是硬推 |
| **P3** 体验（可选） | 客户端面板（阶段进度 + 评审分数曲线）、`rh-paper`、心跳 | 面板数据全部来自 `.research/`，可重建 |

**明确不做**：安装脚本、MCP 桥、外部 CLI、GPU 调度、87 技能迁移、Python 依赖。

---

## 10. 最后一句

ARIS 的“流程”其实不依赖它那套工程：**它的价值是三条纪律**——先把“完成”定义成可检验的契约、判定权留给异族模型、每一步状态与证据落盘。
这三条在 DSH 里用**一个插件 + 四个工具 + 六个技能**就能完整表达，而且比原版更短、更可控：没有路径解析、没有解释器、没有外部进程，评审者的身份由插件自己记录而不是靠人自报。
