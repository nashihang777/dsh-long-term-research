/**
 * W9 的两条补充技能：
 *   rh-survey-cite   —— 从材料台账生成可核查的数据源清单，逐数字对账（替代面向论文 .bib 的引用核查）
 *   rh-survey-revise —— 把 blocking 意见变成改稿，并记录轮次与收敛判据
 */
export const SKILLS = [
  {
    key: 'rh-survey-cite',
    name: '调研数字对账与数据源清单',
    description: '报告写完后核对正文数字能否回到材料台账时使用：先从台账生成数据源清单，再逐数字对账给出 ok/不符/无出处三值判定。要核查论文参考文献或 DOI 时不要用，那属于 rh-citation-audit；台账未建时也不要用。',
    whenToUse: '输入=调研报告正文+材料台账；触发=核对正文数字与数据口径能否回到台账；不触发=台账未建或核查对象是论文参考文献',
    category: 'writing',
    requires: ['filesystem'],
    recommended: false,
    rLevel: 'R2',
    content: `## 目标
让报告里每个数字都能指回台账里的一条数据，并把「数据源清单」做成可直接交给审阅者的可核查产物——调研报告通常没有 references.bib，它的引用对象是台账条目与外部来源。

## 输入契约
调研报告正文（含表与图注）与材料台账（含数据表、案例清单、来源清单）。台账条目必须已有编号；没有编号时先按「来源-序号」补编号再对账，不许边对账边编号。作为工作流第一个环节时，输入来自 .research/BRIEF.md；此处通常是第 5 环，输入为上游产出的报告与台账。

## 步骤
1. 从台账生成 DATA_SOURCES.md（数据源清单）：每条一行，字段固定为「条目编号、指标名、数值、单位、口径（统计范围与统计期）、来源名称、来源 URL 或文号、取回时间」。一件来源支撑多个数值时拆成多行，不许合并成一行；
2. 从报告正文、表格与图注中抽出全部数字，建成待核清单，每个数字记「出现位置（章节+段落或图表编号）、原值、单位」；
3. 逐数字在 DATA_SOURCES.md 中检索同指标同口径的记录：数值与单位都一致判 ok；能找到同指标但数值或口径不一致判 mismatch；找不到判 missing；
4. 对 mismatch 与 missing 分别给出可执行处置：mismatch 说明是取错口径、改了单位还是算错；missing 说明是台账缺条目还是正文多写了数字；
5. 按条目汇总成对账表与结论，写机器可读的 SURVEY_CITE_AUDIT.json（verdict 只取 PASS / WARN / FAIL / NOT_APPLICABLE / BLOCKED / ERROR，附 ok、mismatch、missing 三个计数与对账时的报告哈希）。

## 产物
DATA_SOURCES.md（数据源清单）、SURVEY_CITE_AUDIT.md（逐数字对账表与处置建议）、SURVEY_CITE_AUDIT.json（含三值计数与报告哈希）。

## 验收断言
- 台账每条都有编号，且 DATA_SOURCES.md 覆盖台账全部条目，漏项数为零；
- 报告里每个数字在对账表中恰好一行，无遗漏；
- 每行判定只取 ok、mismatch、missing 三值之一，并写明依据的条目编号；
- 存在 mismatch 或 missing 时 JSON 的 verdict 不得为 PASS；
- JSON 里三个计数与对账表逐项相加一致，且记录的哈希可用于判断报告此后是否被改动；
- 对账不引用报告正文自证：判定依据只能是 DATA_SOURCES.md 里的台账条目。

## 失败处理
台账缺条目就标 missing 并把「需要补哪条台账」写清楚，不许用正文里的说法为数字背书；口径不明的数据单列为「口径存疑」，不并入 ok。`,
  },
  {
    key: 'rh-doc-revise',
    name: '修订与复评收敛',
    description: '评审已给出 blocking 意见、需要把意见变成改稿并复评到收敛时使用：逐条闭环 blocking，记录修订轮次与每轮结论，到停止门或轮次上限即停。没有评审意见、或意见全是 minor 时不要用。',
    whenToUse: '输入=正文或报告+评审意见（含 blocking 项）；触发=按 blocking 意见改稿并复评；不触发=无评审意见或只有 minor 建议',
    category: 'writing',
    requires: ['filesystem'],
    recommended: false,
    rLevel: 'R2',
    content: `## 目标
让「评审发现问题」和「把问题改掉」之间有明确的一环：blocking 意见逐条闭环，改完再评，轮次与结论都有账。适用于调研报告、文献综述这类以正文交付的产物。

## 输入契约
待修订的正文（调研报告或文献综述）与评审意见（REVIEW.md 或评审记录，须含 blocking / important / minor 分档与证据位置）、当前轮次与轮次上限（由插件记在环节的 reviewRounds / maxRounds，不要自己数）。作为工作流第一个环节时，输入来自 .research/BRIEF.md；此处通常是第 4 环之后，输入为上游评审产出。

## 步骤
1. 把评审意见逐条编号，只把 blocking 与 important 列入本轮修订范围；minor 记入待办不占用轮次；
2. 为每条 blocking 写修订方案：改哪一节、改成什么、依据哪条材料或哪个目标编号；无法在本轮解决的写明原因并标 escalate 候选；
3. 按方案改稿，每处改动对应意见编号，禁止顺手改动未被点名的段落；
4. 自检：改后是否引入了新的无出处数字或未挂引文的结论句、是否让结论与目标编号脱钩、是否削弱了原有观点——三项任一成立即回滚该处；
5. 交复评：把改后稿与意见闭环表一起交给评审方，逐条确认 closed 或 still-open；
6. 记录本轮结论：closed 数、still-open 数与下一步动作；still-open 为空且复评无新增 blocking 时收敛，否则进入下一轮；
7. 轮次由插件计数：reviewRounds 到 maxRounds 仍不收敛时不得自行再评，必须调用 escalate 交人工。

## 产物
REVISION_LOG.md（逐条意见编号、修订位置、修订前后差异、复评结论）、改后正文、待办清单（minor 项）、闭环表（closed / still-open 计数）。

## 验收断言
- 每条 blocking 意见都有对应修订位置或明确的 escalate 理由，未处理数为零；
- 修订仅落在意见点名的位置，未被点名的段落哈希不变；
- 复评记录含 reviewer 与逐条 closed / still-open 结论，缺任一条即本轮无效；
- REVISION_LOG.md 记录本轮 reviewRounds 与剩余轮次，与插件计数一致；
- 收敛判据为「仍有 blocking 时不得标记完成」；still-open 非空而声称收敛的，本轮作废；
- 改后稿不含新出现的无出处数字（与第 5 环对账口径一致）。

## 失败处理
无法在本轮闭环的 blocking 写明原因并转 escalate，不许把 blocking 降级为 important 绕过；轮次用尽仍不收敛时停下并把 still-open 清单交人工，不许开新轮。`,
  },
  {
    key: 'rh-report-export',
    name: '报告成品导出（docx / pdf / LaTeX）',
    description: '报告定稿后要交付成可打开的文件时使用：由 Markdown 正文生成 LaTeX 源码、编译出的 PDF 与 Word 文档，三份都出并写清单。只想改正文内容、或还没有定稿报告时不要用。',
    whenToUse: '输入=定稿的 Markdown 报告与配图；触发=导出 docx / pdf / tex 三份成品；不触发=正文还要改，或只要一份纯文本',
    category: 'writing',
    requires: ['tex', 'docx', 'filesystem'],
    recommended: false,
    rLevel: 'R2',
    content: `## 目标
把定稿的 Markdown 报告变成可直接交给读者的三份成品：LaTeX 源码（可改）、PDF（可打印）、Word（可批注）。三份必须同源、同内容，不允许只交其中一两份。

## 输入契约
定稿报告正文（Markdown，含标题层级、表格、图注与来源清单）、配图文件路径、报告标题与署名信息、交付语言。作为工作流最后一环时，输入来自上游成文与修订环节的最终产物。

## 步骤
1. 探测工具链：xelatex（或 latexmk）、python 与 python-docx。任一缺失立即报错并给出安装指引，不降级为只交 Markdown；
2. 先固化一份「导出中间稿」：把 Markdown 的标题层级、表格、图注、脚注、引用编号解析成统一结构，三份成品都从这一份生成，避免三者内容漂移；
3. 生成 LaTeX 源码：中文用 ctexart + xelatex（不用 pdflatex，中文会缺字），设置封面（标题、副标题、日期、任务标识）、目录、页边距与图表浮动；表格转 tabular 并在超宽时用 longtable；图用 graphicx 引用相对路径；数学保持 $...$；源码里不留 TODO 与占位符；
4. 编译 PDF：xelatex 连编两轮（目录与交叉引用需要第二轮才稳定），日志里的错误按行号定位逐个修，不允许带着 Error 交稿；
5. 生成 Word：用 python-docx，标题用 Word 内置标题样式（便于生成导航与目录），正文设置中文字体（中文用等线或宋体、西文用 Times New Roman，均通过 rFonts 的 eastAsia 设置），表格用真实 Word 表格而非制表符对齐，图片按正文宽度插入；
6. 三份对账：从中间稿统计标题数、表格数、图数，逐项与 PDF 页数、docx 段落与表格数比对，数量不符就说明有内容在转换中丢失，必须修到一致；
7. 写 EXPORT_MANIFEST.json：每份成品的格式、绝对路径、字节数、sha256、生成工具与版本、以及中间稿的 sha256。

## 产物
REPORT.tex（LaTeX 源码）、REPORT.pdf（编译成品）、REPORT.docx（Word 成品）、EXPORT_MANIFEST.json（三份的路径/大小/sha256/工具版本）。

## 验收断言
- tex、pdf、docx 三份都存在且字节数大于零，缺任一份即不通过；
- 三份的 sha256 都记入清单，且清单里的中间稿 sha256 与当前中间稿一致（说明三份同源）；
- xelatex 编译退出码为 0，日志中未定义引用与未定义命令计数为零；
- PDF 页数不少于一页，且能在日志里找到 Output written 记录；
- docx 能被 python-docx 重新打开，其标题数与表格数与中间稿一致；
- 三份成品的标题数量一致，正文首段文字一致（抽查一处即可，用于发现「导出了但只导出了一部分」）。

## 失败处理
工具链缺失时显式报错并给安装指引（缺 pdflatex/xelatex 装 TeX Live，缺 python-docx 装 python-docx），不许把「只生成了 Markdown」当成成功；编译错误修不动就定位最小可复现片段单独报，不许用跳过章节的方式换一份能编过的稿子；docx 与 PDF 内容不一致时以中间稿为准重导，不许手工修补其中一份。`,
  },
]
