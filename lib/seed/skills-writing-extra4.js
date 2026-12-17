/**
 * 循环比对与模板自进化：
 *   rh-loop-compare       —— 循环比对agent：找权威综述/调研报告并逐项对标，产出新模板草案
 *   rh-template-autostore —— 自动存储模板agent：校验元数据并以工具动作把模板写入模板库
 */
export const SKILLS = [
  {
    key: 'rh-loop-compare',
    name: '循环比对与权威综述/调研报告对标',
    description: '要对已有综述或调研报告做权威对标时使用：下载几篇本方向权威综述/调研报告的原文全文，据原文逐项比对出不足、结构差异与更高维度的整合意见，产出含元数据的新模板草案与重跑指导。只想润色、或没有成稿时不要用。',
    whenToUse: '输入=工作流成稿+本方向权威综述/调研报告原文全文；触发=读原文逐项比对并生成新模板草案；不触发=只需润色或尚未成稿',
    category: 'writing',
    requires: ['web', 'filesystem'],
    recommended: false,
    rLevel: 'R2',
    content: `## 目标
在当前工作流已经产出人类可读的综述或调研报告后，以「循环比对agent」的身份发起本轮对标：先指导「文献综述比对agent」或「调研报告比对agent」找到几篇本方向权威且与本轮之前不重复的综述/调研报告，**下载它们的原文全文**，用原文（不是题名、年份、链接或摘要）与当前成稿逐项比对，指出不足与模板结构差异，并据此提出创新角度或更高维度的整合意见。最后从原文的真实章节骨架中提炼结构，与当前范围、方向、创新意见合成一个新模板草案，供自动存储模板agent入库、下一轮按新模板重跑。

## 输入契约
- 当前任务文件夹（一切路径相对它）、.research/BRIEF.md（含入口信息、当前结构模板、循环轮次、已用过的权威文献清单、全文获取尝试次数上限）；
- 当前工作流产出的人类可读成稿（根目录 REPORT_HUMAN.md 或同类主交付物）与 .research/ 下的证据表、论证地图等；
- 若为第 2 轮及以后：.research/loop/round-<前一轮>/LOOP_COMPARE.json、RE_RUN_DIRECTIVE.md，以及归档的上一轮交付物。

## 步骤
1. 先读 BRIEF 与 .research/loop/LOOP_STATE.json（若存在），确认当前轮次、循环上限与本轮之前已用的权威文献；本轮所选文献不得与清单中任何一篇重复（DOI、arXiv id、URL 或规范化题名任一相同即算重复）。
2. 以「循环比对agent」身份写一句本轮比对指令：明确要比对的对象、范围与要回答的问题（写进 COMPARISON.md 开头），再切换到「文献综述比对agent」（文献综述工作流）或「调研报告比对agent」（调研工作流）执行后续步骤。
3. 检索并挑选至少 3 篇本方向权威的综述或调研报告：优先近五年、高被引、顶刊或权威机构、或领域公认的奠基性综述。每篇先确认能拿到**原文全文**（期刊/出版社/机构 HTML 全文、PDF、预印本全文或官方报告全文均可）；只有摘要页、目录、摘要库条目、新闻稿或被付费墙挡住的首页，都不算原文。为每篇分配 id（A1、A2、A3…），记下 id、题名、年份、发表 venue 或机构、可访问的 URL 或 DOI、以及为什么算权威。
4. 取得并保存原文（直接下载或浏览器自动化）：先尝试直接抓取/下载（HTTP 抓取、内置文档读取等）。遇到以下情况必须改用浏览器自动化工具（computer-use / 桌面浏览器或环境里的浏览器工具）逐步操作页面，而不是只记一个链接：取回的是跳转页、验证页或脚本渲染页；下载地址不是直接给出的、需要等一段时间才显示；页面像研报站那样要按「搜索 → 进入条目 → 点击『下载地址』→ 跳转下载页 → 点击『点击此处，显示下载地址』→ 等待倒计时或异步结果 → 点击带 .zip 后缀的下载按钮」才能触发下载。在浏览器里按页面流程点击并等待下载完成（核对文件已落盘且大小大于 0）；不要绕过验证码、登录或付费墙。把下载到的原文文件原样存到 .research/loop/round-<轮次>/sources/<id>-original.<pdf|html|...>；若下载的是压缩包（如 .zip），把压缩包也留在 sources/（如 <id>-download.zip），解压后取其中的研报正文文件作为 <id>-original.<ext>。再从原文抽取可读的全文文本，存为同目录 <id>-fulltext.md 或 .txt（保留原文语言、数字与章节标题，不要转述成摘要，不要只摘开头几段；扫描版 PDF 无文本层时先 OCR 或换有文本层的版本；.docx/.doc 用 python-docx 或等价工具抽取）。抽取文本的非空白字符数不少于 2500（正常全文远高于此）。计算两个文件的 sha256 与文本字符数，把 originalPath、textPath、retrievedAt、chars、textSha256、originalSha256 写入 LOOP_COMPARE.json 对应 work.fullText，并记 method（direct 或 browser）与 sourcePage（实际取得下载入口的页面 URL）以便回查。每次尝试一篇候选文献（无论最终拿到还是失败）都必须在 LOOP_COMPARE.json 的 fullTextAttempts 里追加一条：title、year、url 或 DOI、outcome（拿到写 obtained 并填 workId；没拿到写 failed 并填 reason，如付费墙、只有摘要页、扫描版无文本层、链接打不开、浏览器下载超时/压缩包损坏）、尝试时间；浏览器取得的可加记 method:"browser" 与 sourcePage。拿到可读全文的才进入 authoritativeWorks；凑不齐 3 篇时**不要立即升级人工**，继续换下一篇候选权威文献尝试，直到凑齐 3 篇或尝试条数达到 BRIEF 写明的「全文获取尝试次数上限」（设置页可改，默认 10；成功与失败都计入）。同一次尝试内部允许刷新、重新点击或重试下载，但只有最终结果才记一条 outcome。用尽上限仍不足 3 篇时按「失败处理」升级，并保留完整尝试记录；始终不得用摘要级信息充数。
5. 逐篇读原文并比对（至少覆盖）：范围与方向（关注了哪些子问题、排除了什么）、章节结构与论证顺序、证据与数据组织方式、图表类型与数量、方法与局限的讨论深度、结论与展望的高度。每一条不足写成一条 deficiencies：area、ourLocation（当前成稿的章节或段落）、detail，并附 evidence: {workId, locator, quote}——locator 是原文中的章节号、小标题或页码位置，quote 是从该篇 <id>-fulltext 文本中**逐字复制**的一段原文（不少于 12 个字符，不省略、不改写、不加省略号）。审计会在该 work 的 textPath 文件里检索 quote，查不到即判未通过。
6. 从原文实际讨论的范围与方向出发，给出当前成稿可以吸收的 3 条以上创新角度（innovationAngles）和 2 条以上更高维度的整合意见（higherLevelIntegration，例如跨子领域合并、统一评价口径、把现状描述提升为机制解释、把建议提升为可执行路线）。
7. 深度解析原文并合成新模板：调研报告品类很广（舆情监控、行业研究、用户画像、股市个股、市场份额、消费分析、市场趋势、价格监控、评价分析、个案专项研究、数据调研、数据可视化、年度重磅行业报告、定制月度产业行情分析报告、电商产品、投资并购数据等，不限于此），一篇权威成果的模板远不止章节标题，必须把它的论证方法一并解析下来。（1）逐章逐节解析：每一节记录 argumentPath（该节论证路径：从哪些证据/数据、经过什么推理，得到什么判断）、dataSources（论证数据来源的非空数组：具体机构、统计口径、样本、公开数据/财报/问卷/访谈/舆情数据等）、argumentResult（该节论证结果/判断）、visualRatio（该节文/图/表比例：text、figures、tables 三个 0 到 1 的数，和为 1；按原文该节的正文篇幅与图、表数量估算）。（2）整篇解析：analysis.overallLogic（整体分析思路：从何出发、以什么主线推进、各章如何衔接）、analysis.conclusionPath（整体结论的论证路径：总论点由哪些章节结果与证据、经什么逻辑推出）、analysis.visualRatio（全文文/图/表比例）。（3）表达层解析（读者体验）：同时把原文如何“让读者读懂”解析进 proposedTemplate.expression：frontMatter（前置结构数组，如封面／报告说明／目录／数据口径／隐私声明）、hasExecutiveSummary（有没有一页纸执行摘要）、hasChapterSummary（有没有章末小结）、titleStyle（判断句还是主题词，写清特征）、pagePattern（每页／每节的动作结构：判断＋证据＋图表＋来源行等）、chartStyle（图型、是否标注关键值／变化／基准、图注长度等，非空数组）、recommendationStyle（行动卡／优先级矩阵／策略清单等）、sourceStyle（页脚来源／句内编号／文末参考文献等）；按原文实际情况填，没有的标 false 或写“无”，不照抄商业宣传内容。
（4）结合当前范围、方向与第 6 步创新/整合意见，从原文真实章节骨架合成新模板 proposedTemplate：name、kind（文献综述填 review，调研报告填 survey）、notes、genres（适用品类数组，可以是上面列出的品类，也可以自拟并写清；文献综述可填理论方法/材料体系/领域进展等综述类型）、analysis{overallLogic,conclusionPath,visualRatio{text,figures,tables}}、expression{frontMatter[],hasExecutiveSummary,hasChapterSummary,titleStyle,pagePattern,chartStyle[],recommendationStyle,sourceStyle}、sections[{title,intent,minWords,required,argumentPath,dataSources[],argumentResult,visualRatio{text,figures,tables}}]，以及 metadata 的 topics、sourceReports（把被对标的原文报告列进去）、applicableProblems、keywords、tags。每个 sections 都必须带完整深度解析字段；模板只保留结构、论证路径与意图，不抄原文段落或数据。
8. 写 COMPARISON.md：逐篇写明读了哪篇原文、用原文哪一处的逐字引文支撑哪条判断，列出当前成稿的不足、结构差异和创新/整合意见；再写 RE_RUN_DIRECTIVE.md，用可直接交给下一轮各环节的口吻，逐节说明重跑时要落实哪些结构差异、加入哪些创新角度、哪些结论要提升维度，并明确「不要照抄权威综述的原文与数据」。
9. 不要手改 .research/loop/LOOP_STATE.json：插件在验收本环节时会把本轮 authoritativeWorks 追加进台账供下一轮去重。
10. 落地全部产物后调用 research_workbench action=complete_stage，把 LOOP_COMPARE.json、COMPARISON.md、RE_RUN_DIRECTIVE.md 以及 sources 目录下每篇原文的 original 与 fulltext 文件的绝对路径都写入 artifacts；summary 至少 30 字，交代本轮读了对标了哪几篇原文、得出几条不足与创新角度。

## 产物
全部写在 .research/loop/round-<轮次>/（轮次取 BRIEF 中的当前轮次）：
- LOOP_COMPARE.json：机器可读比对结果，字段：round、topic、authoritativeWorks[]（id/title/year/venue/url/doi/whyAuthoritative/fullText{originalPath,textPath,retrievedAt,chars,textSha256,originalSha256}）、fullTextAttempts[]（每次候选尝试一条：title/year/url/doi/outcome[obtained|failed]/workId 或 reason/at）、deficiencies[]（area/ourLocation/detail/evidence{workId,locator,quote}）、templateDifferences[]（dimension/ours/theirs/implication/evidence{workId,locator,quote}）、innovationAngles[]、higherLevelIntegration[]、scopeDirection、proposedTemplate{name,kind,notes,genres[],analysis{overallLogic,conclusionPath,visualRatio{text,figures,tables}},expression{frontMatter[],hasExecutiveSummary,hasChapterSummary,titleStyle,pagePattern,chartStyle[],recommendationStyle,sourceStyle},sections[{title,intent,minWords,required,argumentPath,dataSources[],argumentResult,visualRatio{text,figures,tables}}],metadata{topics,sourceReports,applicableProblems,keywords,tags}}。
- sources/<id>-original.<ext>：下载到的原文文件（原样保存；若来自压缩包，压缩包原文件也可一并保留如 <id>-download.zip）；sources/<id>-fulltext.md|txt：从原文抽取的可读全文文本（审计用来核对逐字引文）。
- COMPARISON.md：人类可读的逐篇比对与创新/整合意见（含原文位置与逐字引文）。
- RE_RUN_DIRECTIVE.md：给下一轮重跑的分节指导。
- .research/loop/LOOP_STATE.json：已用权威文献台账（由插件维护，追加不覆盖历史）。

## 验收断言
- authoritativeWorks 至少 3 篇，每篇有 id、title、year、URL 或 DOI，与已用清单无重复；fullTextAttempts 非空，每次尝试有 title、URL 或 DOI 与 outcome，outcome 为 obtained 的必须有对应 workId，为 failed 的必须写 reason；尝试条数不超过 BRIEF 的尝试上限；每篇入选文献都有 obtained 记录，且没有 failed 的候选又被列为 authoritativeWorks；
- 每篇的 fullText.originalPath 与 fullText.textPath 都是 .research/loop/ 内的真实非空文件，sha256 与记录一致，抽取文本非空白字符不少于 2500（摘要级内容不算原文）；
- LOOP_COMPARE.json 含非空的 deficiencies、templateDifferences、innovationAngles、higherLevelIntegration 四个数组；每条不足有 ourLocation 与 detail；每条不足与每条模板差异都带 evidence{workId,locator,quote}，quote 逐字出现在对应 work 的抽取原文全文中，且不少于 12 个字符；
- 每篇权威原文都至少被一条 evidence 的逐字引文引用（三篇都被实际比对，不是只下载）；
- proposedTemplate 的 sections 至少 3 节、每节有 title、intent、非空 argumentPath、非空 dataSources 数组、非空 argumentResult 与 visualRatio（text/figures/tables 在 0–1 且和为 1，容差 0.05）；metadata 的 topics、sourceReports、applicableProblems、keywords、tags 五个字段都非空，genres 非空，analysis 含非空 overallLogic、conclusionPath 与 visualRatio，expression 含非空 frontMatter、hasExecutiveSummary 与 hasChapterSummary 为布尔值、非空 titleStyle/pagePattern/recommendationStyle/sourceStyle 与非空 chartStyle 数组，kind 与当前工作流一致；
- 模板只保留结构、论证路径与意图，没有把权威原文的段落或数据抄进 proposedTemplate。

## 失败处理
- 某篇候选拿不到可读原文全文（只能拿到摘要、目录或付费墙首页）：不要凑数、不要把摘要当原文、不要用低相关文献冒充；把它记成 fullTextAttempts 里一条 outcome:failed 并写清 reason，然后**继续换下一篇本方向权威候选**，直到凑齐 3 篇或尝试条数达到 BRIEF 的「全文获取尝试次数上限」。只有用尽上限仍不足 3 篇时，才调用 research_workbench action=escalate_stage，附上完整尝试清单、每篇卡在哪（如付费墙、扫描版无文本层、链接失效）与上限值，由人决定提高尝试上限或换范围。
- 原文是扫描版 PDF 且没有文本层：先做 OCR 或换同一篇的 HTML/文本版；仍得不到可读全文时该篇不计入三篇之内。
- 浏览器下载超时、点击显示下载地址后仍无文件、压缩包损坏或需要密码、站点要求登录/验证码，或环境里没有可用的浏览器自动化工具：把这次尝试记成 failed 并写明卡在哪一步（页面、按钮、等待时长），继续换下一篇候选；不要绕过验证码、登录或付费墙，也不要把跳转页或下载页的 HTML 当成原文。
- 原文或抽取文本的 sha256 与记录不一致：重新下载/抽取并重新计算哈希后再写回 LOOP_COMPARE.json；不能改成正确值却留着旧文件。
- 比对后确认当前成稿已无明显结构差距：仍须给出至少一条可提升的创新角度或整合意见并写进 COMPARISON.md，不许交空数组。`,
  },
  {
    key: 'rh-template-autostore',
    name: '自动存储模板（含元数据）',
    description: '循环比对产出新模板草案后使用：由自动存储模板agent校验元数据、品类与每节深度解析并调用工具写入模板库，返回模板 id 与入库记录，供本轮重跑使用。只想改模板文字、或草案不全时不要用。',
    whenToUse: '输入=LOOP_COMPARE.json 中的 proposedTemplate 草案（含深度解析）；触发=模板入库并标记轮次；不触发=草案或深度解析缺失',
    category: 'writing',
    requires: ['filesystem'],
    recommended: false,
    rLevel: 'R2',
    content: `## 目标
作为「自动存储模板agent」，把循环比对环节产出的 proposedTemplate 草案校验后写入研究工作台的模板库，确保模板带着完整的适用标记，并把入库结果写回任务记录，供插件在下一轮重跑时自动启用。

## 输入契约
- 当前任务文件夹与 .research/BRIEF.md（含当前轮次）；
- .research/loop/round-<轮次>/LOOP_COMPARE.json（含 proposedTemplate）；
- 上一步已经产出的比对报告；不得改动 proposedTemplate 的结构内容，只做校验与补全记录。

## 步骤
1. 读取 BRIEF 与 LOOP_COMPARE.json，取出 proposedTemplate；轮次取 BRIEF 中当前轮次，缺一不可。
2. 逐项校验：name 非空；kind 只能是 review 或 survey（与当前工作流一致）；sections 至少 3 节，每节有 title、intent、非空字符串 argumentPath、非空字符串数组 dataSources、非空字符串 argumentResult 与 visualRatio（text/figures/tables 为 0 到 1 的数且三者和为 1，容差 0.05）；genres 为非空字符串数组；analysis 含非空 overallLogic、conclusionPath 与 visualRatio；expression 含非空 frontMatter 数组、布尔值 hasExecutiveSummary 与 hasChapterSummary、非空 titleStyle/pagePattern/recommendationStyle/sourceStyle 与非空 chartStyle 数组；metadata 的 topics、sourceReports、applicableProblems、keywords、tags 都是非空字符串数组。缺任何一项就回到循环比对环节补，不要自行编造。
3. 调用 research_workbench 工具：action=store_template，参数：taskId、round、name、kind、notes、genres、analysis（含 overallLogic、conclusionPath、visualRatio）、expression（含 frontMatter、hasExecutiveSummary、hasChapterSummary、titleStyle、pagePattern、chartStyle、recommendationStyle、sourceStyle）、sections（含 title、intent、minWords、required、argumentPath、dataSources、argumentResult、visualRatio）、topics、sourceReports、applicableProblems、keywords、tags。工具会把模板写入模板库，并自动记录来源任务、来源工作流、轮次与生成者，返回 templateId 与入库文件路径。
4. 工具返回后核对 templateId 确实存在；如果工具报错，按报错补齐元数据后重试一次，仍失败则调用 escalate_stage。
5. 核对 .research/loop/round-<轮次>/TEMPLATE_STORED.json（store_template 会写入该回执）：templateId、模板名、round、metadata 与入库时一致；不一致时只更新回执使其与模板库记录一致。
6. 调用 complete_stage，把 LOOP_COMPARE.json、TEMPLATE_STORED.json 与本轮比对报告的绝对路径写入 artifacts；summary 写清入库的模板 id、名称、适用品类数、五类标记各有多少项、多少节带完整深度解析。

## 产物
- 模板库中的新模板记录（由 store_template 写入，包含 name/kind/genres/analysis/深度解析后的 sections/topics/sourceReports/applicableProblems/keywords/tags 与来源标记）；
- .research/loop/round-<轮次>/TEMPLATE_STORED.json（入库回执，含 templateId 与元数据）。

## 验收断言
- 模板库里存在本次返回的 templateId，且该模板的 sections 至少 3 节、required 字段为布尔值，每节带非空 argumentPath、dataSources、argumentResult 与合法的 visualRatio（三份占比和为 1）；
- 模板记录带齐 topics、sourceReports、applicableProblems、keywords、tags 五个非空数组，genres 非空，analysis 含非空 overallLogic、conclusionPath 与 visualRatio，且带 sourceTaskId、sourceWorkflowKey、sourceRound 三个来源标记；
- 模板记录带非空 expression（frontMatter、hasExecutiveSummary、hasChapterSummary、titleStyle、pagePattern、chartStyle、recommendationStyle、sourceStyle），缺失或不合法时不得入库；
- TEMPLATE_STORED.json 已落盘，其 templateId 与模板库里记录一致，round 等于 BRIEF 写明的当前轮次；
- 没有直接编辑数据库文件，模板只通过 research_workbench 的 store_template 动作入库。

## 失败处理
- proposedTemplate 缺失或元数据不全：不要补造，写清缺哪一项并调用 escalate_stage 回到循环比对环节；
- store_template 报错且重试一次仍失败：调用 escalate_stage，保留错误原文，不要改用手写 db.json 的方式绕过；
- 模板库里已存在同名模板：不要覆盖旧模板，在调用 store_template 时用带轮次的新名称，由工具生成新 id，并在 TEMPLATE_STORED.json 里说明。`,
  },
]
