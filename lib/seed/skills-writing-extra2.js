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
    name: '报告成品导出（双版本 · docx / pdf / LaTeX）',
    description: '报告定稿后要交付成可打开的文件时使用：润色稿与僵硬稿各出一套 tex / pdf / docx，参考文献在三种格式里都能点开原文链接。只想改正文内容、或还没有定稿报告时不要用。',
    whenToUse: '输入=润色稿与僵硬原稿两版 Markdown 及配图；触发=两版各出 tex/pdf/docx 并使参考文献可点击；不触发=正文还要改',
    category: 'writing',
    requires: ['tex', 'docx', 'filesystem'],
    recommended: false,
    rLevel: 'R2',
    content: `## 目标
把定稿变成可直接交付的文件，而且一次交付两份：润色稿（给人读的）与僵硬原稿（备选备份，用于核对润色有没有走样）。三种格式各两份，参考文献在三种格式里都能点开原文链接。

为什么要两份：润色稿更耐读，但一旦有人怀疑「润色时是不是改了数字」，唯一能自证的办法就是拿原稿逐条对。原稿必须原样一起交付。

## 输入契约
两版 Markdown（REPORT_HUMAN.md 与 REPORT_STIFF.md）、各自的配图、参考文献清单、报告标题与署名、交付语言。作为工作流最后一环时，输入来自上游润色环节的两份产物与其对账记录。

## 步骤
1. 探测工具链：xelatex、python 与 python-docx。任一缺失立即报错并给安装指引，不降级为只交 Markdown；
2. 两版都要验：先确认 REPORT_STIFF.md 的 sha256 与润色环节记录的一致（原稿未被改动），否则停止导出——原稿被改过，reports 之间的差异就说不清了；
3. 从两版各抽一遍数字多重集合与引文编号集合，逐项比对；有差异就停止导出并指出差异位置，不许「先导出来再说」；
4. 生成 LaTeX 源码（每版一份）：中文用 ctexart 并以 xelatex 编译；导言区必须加载 \\usepackage[unicode]{hyperref} 与 \\urlstyle{same}；参考文献用 \\href{原文链接}{条目} 形式，使 PDF 里的条目可点击；
5. 编译 PDF（每版两份各连编两轮，目录与交叉引用要第二轮才稳定），日志错误按行号逐个修，不允许带 Error 交稿；
6. 生成 Word（每版一份）：python-docx 写标题样式与 eastAsia 中文字体；参考文献的链接不能是纯文本——用 python-docx 的 part.relate_to(url, RT.HYPERLINK, is_external=True) 加 <w:hyperlink> 元素，生成真正的 Word 超链接（Ctrl+点击可打开）；同时保证成品有封面、目录与页码（DOCX 的 TOC 域与页脚 PAGE 域；PDF 的 LaTeX 目录与页码）、页眉页脚；调研报告另须有报告说明页；这些内容来自上游 Markdown 或由报告标题生成，报告说明不得由导出环节编造或重写；
7. 参考文献条目规则：每一条要么带原文链接（DOI / arXiv / 出版方页面，取最稳定的一条），要么在条目末尾显式写「（无原文链接：<原因>）」。带链接的比例不低于六成；低于八成要在清单里记一条 warning 说明原因，但不阻断导出——少数文献确实找不到可公开访问的原文；
8. 复核链接：在 LaTeX 源码里数 \\href 的个数，在 docx 的 word/_rels/document.xml.rels 里数 TargetMode="External" 的关系数，在 PDF 字节里数 /URI 动作数，三者都必须等于「带链接的参考文献条数」，缺一条就说明有一个链接在某种格式里退化成了纯文本；
9. 对账与成品一致性：两版的标题数、表格数、图数必须相同（润色只改表达）；同一版的 docx 标题数、表格数与图数要与它的中间稿一致；docx 中不得出现重复段落——同一段 20 字以上在 docx 中出现 3 次及以上即判失败，按位置回查生成脚本并修好；不得有空标题段落；目录域、页码域、页眉页脚存在；PDF 至少包含目录页且 xelatex 日志无未定义引用；
10. 写 EXPORT_MANIFEST.json：两版各三份共六条的格式、路径、字节数、sha256、工具与版本；两版的中间稿 sha256；参考文献统计（总数、带链接数、无链接数及原因）；链接三格式复核结果；两版数字/引文比对结论；结构检查结果（目录、页码、页眉页脚、重复段落、空标题）。

## 产物
六份成品与清单**一律写在项目文件夹根目录（.research 之外）**，不放 .research 里：REPORT_HUMAN.tex / .pdf / .docx、REPORT_STIFF.tex / .pdf / .docx、EXPORT_MANIFEST.json。.research/ 只留工作记录（台账、日志、判定、中间稿），成品是给用户打开的东西，必须和它并列在用户选定的工作目录里——埋进子目录的报告等于用户找不到的报告。清单里每条 path 都是绝对路径且在 .research 之外。

## 验收断言
- 六份成品都存在且字节数大于零；缺任一份即不通过；每份成品有封面、目录与页码（PDF 目录页；DOCX 目录域与页码域），页眉页脚不缺失；调研报告另有报告说明页；
- 参考文献条目总数 = 带链接数 + 显式标注无链接数，没有静默缺链接的条目；带链接比例不低于六成；
- LaTeX 里 \\href 个数、docx 里 TargetMode="External" 关系数、PDF 里 /URI 动作数，三者都等于带链接的条目数；
- 两版的数字多重集合与引文编号集合完全一致，且 REPORT_STIFF.md 的 sha256 与润色环节记录一致；
- 两版的标题数、表格数、图数相同；每版 docx 能被 python-docx 重新打开且标题数、表格数、图数与中间稿一致；同一段 20 字以上在 docx 中不得重复出现 3 次及以上，空标题段落数为零；每版 xelatex 编译退出码为 0，日志里未定义引用与未定义命令计数为零，PDF 至少一页并有 Output written 记录；
- 六份成品与清单都在项目文件夹根目录，路径里不含 .research，清单记录的绝对路径与实际落盘一致。

## 失败处理
工具链缺失时显式报错并给安装指引，不许把「只生成了 Markdown」当成成功；两版数字对不上时停止导出并指出位置，不许挑一版交；链接在某种格式里退化成纯文本时必须修到一致，不许在清单里写一句「已知问题」放过——参考文献能不能点开，是人工核对引文可靠性的最后一道保险。`,
  },
]
