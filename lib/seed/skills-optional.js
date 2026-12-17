// 内置种子技能：optional 组 1 条（默认关的可选能力包）。
// 纯数据模块，无 import、无副作用，只有 SKILLS 一个具名导出。

export const SKILLS = [
  {
    key: 'rh-lean-formalize',
    name: '命题形式化核验',
    description: '已有数学命题、需要形式化到 Lean 并核验时使用：先确认 Lean 工具链与 Mathlib，再把命题逐条写成声明，编译到零错误、零 sorry。纯文字推导、只想检查证明思路、或本机无 Lean 工具链时不要用；开关未开一律标不可用，不静默降级。',
    whenToUse: '输入=命题原文+Mathlib 版本+工程目录；触发=要把命题形式化并核验；不触发=无 Lean 工具链或只需文字推导',
    category: 'optional',
    requires: ['lean', 'filesystem'],
    recommended: false,
    rLevel: 'R4',
    content: `## 目标
把自然语言命题变成能编译的 Lean 声明，并让核验结果可复查。

## 输入契约
命题原文、允许的 Mathlib 版本与 axiom 白名单、Lean 工程目录。

## 步骤
1. 检查 proof.lean 开关与 lean 工具链，缺失直接报错并给安装指引；
2. 把命题拆成声明草案，先写类型再写证明，逐条记录对应原文；
3. 在工程里编译，按报错逐个收敛，不引入白名单外的 axiom；
4. 出现 sorry 就停，逐个登记理由与待补条件；
5. 输出声明清单与原文对照表。

## 产物
Lean 源文件、编译日志、声明与原文对照表、sorry 登记表。

## 验收断言
- 最终声明与命题文本一致，对照表逐条可查；
- 只依赖 Mathlib 允许的 axiom，无自造公理；
- sorry 数量为 0，或逐个登记了理由与缺口；
- 编译日志退出码为 0，无未解决报错。

## 失败处理
编译不过就退回声明草案并记录卡点；不许用 sorry 或新公理换编译通过。`,
  },
]
