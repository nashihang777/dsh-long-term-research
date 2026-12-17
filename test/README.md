# 本地测试

十二个脚本，只有最后两个需要 DSH 正在运行：

```powershell
# 0. 包元信息：locale/ 下每个文件名必须是语言 id、meta 字段齐全、files 覆盖所有引用、
#    界面词典不得放在 locale/（这条抓到过 ui.en.json 的 metadata 报错）
node test/bundle-meta.mjs

# 0b. Hook 依赖：useCallback 里读了组件状态就必须列进依赖数组
#     （这条抓到过「勾了技能分组、点保存却没保存」的 stale closure）
node test/hook-deps.mjs

# 1. 种子审计：95 条主账技能必须与 lib/seed/SPEC.md 逐条对齐（key/分组/依赖/★/R 级；
#    辅助技能 rh-contracts 不在主账内），
#    正文字节数、六节结构、3–6 条可判定断言，缺一即失败
node test/seed-audit.mjs

# 2. 注册测试：用临时数据库跑一遍发布逻辑——默认只发 core 13 条 + 分组齐全的
#    工作流入口；全开分组后 95 条 + 13 个入口；入口正文含三段契约与驱动方式；
#    自定义工作流用 rh-wf- 前缀；关分组后对应技能消失
node test/registration.mjs

# 3. 项目落盘：任务是否同时写进 <研究文件夹>/.research/（run.json、traces/events.jsonl、
#    verdicts/、gate.log.jsonl、capabilities.json），文件夹被删掉时镜像失败是否不阻断，
#    以及能否从 run.json 把任务导入回一个新的 profile
node test/project-state.mjs

# 4. 能力开关：探测型缺工具链不能开、凭据型缺 key 不能开、不提供的永远开不了；
#    关掉后相关技能不再注册，校验里 toggles-on 判失败
node test/toggles.mjs

# 4b. 环境安装智能体：每个可装能力都有配方与验证命令；提示词带上探测原话、验证命令与
#     pip target 的坑；安装是后台跑的、同时只允许一个；成败由探测决定（agent 自称成功
#     但探测失败记为 unverified，回合失败记为 failed）；已经可用的能力不浪费一次 agent
node test/env-installer.mjs

# 5. 状态面板：95 行对账（R 级 29/48/9/9）、★ 与技能库一致、已发布集合与注册一致、
#    分组/开关摘要、每个任务的 .research 证据与门禁尾部、文件夹消失时不崩
node test/status-panel.mjs

# 6. 项目内工作流 DSL：最小 YAML 子集解析（拒绝标签/块标量/流式集合）、
#    字段校验逐条报错、发现 .research/workflows/、用文件建任务、改文件即改流程
node test/workflow-dsl.mjs

# 5b. 阶段门禁：每个工作流都声明 stagePolicy（评审轮次/重做次数/回退边）、
#     轮次由插件计数并在超限时拒绝、显式 reopen 计入 attempts、escalate 会暂停流程
#     并阻止开工与验收、resolve 后回到可工作状态、五类判定都进 gate.log.jsonl
node test/stage-gates.mjs

# 5d. 报告成品导出：W9/W10 末环是导出环节，本机 xelatex 与 python-docx 能真的产出
#     tex / pdf / docx 三份，并验证数字在转换中未被改写
node test/report-export.mjs

# 5e. 导出包的链接校验：真造一套 tex/pdf/docx，断言 verifier 放过合格件、
#     抓住 docx 里退化成纯文本的链接，并确认审计把它判成 fail 而不是 warn
node test/export-links.mjs

# 5e-2. 检索协议：多式检索（≥6 查询/≥4 策略/≥2 通道/≥5 锚点）、四条饱和判据
#       （双重阈值 min(5%,5条) + 每类策略各自收敛 + 跑题率≤15% + 锚点召回≥90%）、
#       三态终局、未用策略需交代、结论保质期、去重合并算式自洽
node test/search-protocol.mjs

# 5f. 图表配比：Aquantity = Conclusion_N × AMethod_N，Charts = k×Aquantity×(1±t)，
#     下限两图两表；造假数据、事后加结论、改论证地图都必须失败
node test/chart-budget.mjs

# 5g. 复制任务：新任务是同级副本（parentId 为 null）、入口参数与工作流快照相同、
#     进度不复制、目录必须独立（同目录会互相覆盖 .research）、占用目录被拒
node test/duplicate.mjs

# 5h. 分组开关就地可开：校验报告带 groupNeeds（本工作流需要哪些分组、各覆盖几步、是否已启用），
#     任务页把它渲染成勾选框；插件仍不会自己开组，只是不再把用户赶去设置页
node test/group-switcher.mjs

# 5i. 调试任务：只有已完成的任务可调试；调试任务与原件同级、目录独立、多出「调试与批改」一环；
#     成品渲染成带稳定 id 的块，标记必须指向真实块且引文真在块内；标记编译成教训，
#     自改进先预览后确认，确认才创建 WM 任务
node test/debug-task.mjs

# 5j. 执行实况流：环形缓冲与游标增量、磁盘镜像与重启重建、坏行跳过、
#     agent 帧的折叠映射（叙述保留换行/空行）、环节自动跟随规则（执行中 > 等待验收 > 第一个未完成）；
#     render-smoke 里另查叙述 Markdown 渲染（标题/列表/表格/粗体/链接/行内代码）与折叠不截断源码
node test/run-feed.mjs

# 5j-2. 循环比对（W9/W10）：权威文献去重、**原文全文落盘与哈希核验**（没有原文/只有摘要/
#       sha 不符/引文在原文中查不到都判 fail）、逐字引文必须引用每一篇原文、五类元数据模板入库、
#       全文获取尝试记录与上限（默认 10、可设 1–100；缺记录/超限/失败不写原因/失败又入选都判 fail）、
#       新模板挂载、原始环节重置重跑、轮次上限（默认 2）、达到上限只做最后重跑
node test/loop-compare.mjs

# 5j-3. 模板库：深度解析（品类/整体分析/逐节论证路径/数据来源/论证结果/文图表占比）入库与展示、
#       服务端多词检索+类型/来源/品类/标签过滤+排序+分页+facets、详情与删除、导航位于技能库与工作流库之间
node test/templates-library.mjs

# 5j-4. W9 读者导向升级：报告类型/一手数据通道、一页纸执行摘要、判断句标题与章节小结、
#       行动卡与优先级、读者版图表、读者体验/视觉表达评审维度、目录/页码与 DOCX 重复段落校验
node test/survey-quality.mjs

# 5k. 两条新审计规则：patent-coverage（BRIEF 要专利就得交 PATENTS.md）
#     与 body-clean（正文不得出现过程性自述，缺口写 GAPS.md）
node test/audit-rules.mjs

# 6a. 工作流入口入参：每个工作流声明 entryInputs、缺必填不能建任务、
#     BRIEF.md 落盘内容正确、旧任务能被识别出缺必填
node test/entry-inputs.mjs

# 6b. 技能库 / 工作流库的检索与筛选：多词 AND 匹配、分组计数与筛选结果一致、
#     辅助技能不与 core 混算、只看可跑的判断依据、搜不到时为空
node test/library-filter.mjs

# 7. 评审通道：提示词内容、六态裁决解析（容忍代码块、拒绝越界分数）、
#    族别识别、trace 落盘、agent 通道的六种不可用原因
node test/review.mjs

# 7b. 真实跑一次评审（手动执行：会消耗模型额度，也可能撞上游 TPM 限流）
node test/review-live.mjs

# 8. 校验子智能体的 JSON 解析（含代码块包裹、两个对象、字符串里的花括号）
node test/judge-parse.mjs

# 9. 词典守护：中英键必须一一对应、占位符一致、禁用 ICU 语法、源码引用的键必须存在
node test/locale-tool.mjs check
node test/locale-tool.mjs add <key> <中文> <English>

# 10. 用极简 React 替身把每个视图（含设置页）渲染一遍，检查会不会抛错、表格列数是否一致
node test/render-smoke.mjs

# 11. 真实 API 端到端：中文名工作流 key 去重、默认工作流另存、分叉拒绝、契约编辑、
#    done/accepted 分离、审计（产物/STALE/数字回溯）、验收需裁决把手、resume 重审、
#    语言切换、分组门、能力开关、项目落盘与导入、运行中任务删除保护。跑完按 createdAt 清掉
#    自己创建的行，并把语言与分组复位成默认。
node test/e2e.mjs
```

`10` 与 `11` 需要 DSH 正在运行（默认 `http://127.0.0.1:2468`，如需改动请改脚本顶部的 `API` 常量）。
`11` 会临时在工作区同级建 `rw-e2e-scratch`、`rw-e2e-project`、`rw-e2e-dsl` 三个文件夹，结束时删除。
