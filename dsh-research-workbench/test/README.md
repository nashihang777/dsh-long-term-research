# 本地测试

六个脚本，只有最后两个需要 DSH 正在运行：

```powershell
# 1. 种子审计：81 条技能必须与 lib/seed/SPEC.md 逐条对齐（key/分组/依赖/★/R 级），
#    正文字节数、六节结构、3–6 条可判定断言，缺一即失败
node test/seed-audit.mjs

# 2. 注册测试：用临时数据库跑一遍发布逻辑——默认只发 core 13 条 + 分组齐全的
#    工作流入口；全开分组后 81 条 + 10 个入口；入口正文含三段契约与驱动方式；
#    自定义工作流用 rh-wf- 前缀；关分组后对应技能消失
node test/registration.mjs

# 3. 校验子智能体的 JSON 解析（含代码块包裹、两个对象、字符串里的花括号）
node test/judge-parse.mjs

# 4. 词典守护：中英键必须一一对应、占位符一致、禁用 ICU 语法、源码引用的键必须存在
node test/locale-tool.mjs check
node test/locale-tool.mjs add <key> <中文> <English>

# 5. 用极简 React 替身把每个视图（含设置页）渲染一遍，检查会不会抛错、表格列数是否一致
node test/render-smoke.mjs

# 6. 真实 API 端到端：中文名工作流 key 去重、默认工作流另存、分叉拒绝、契约编辑、
#    done/accepted 分离、审计（产物/STALE/数字回溯）、验收需裁决把手、resume 重审、
#    语言切换、分组门、运行中任务删除保护。跑完按 createdAt 清掉自己创建的行，
#    并把语言与分组复位成默认。
node test/e2e.mjs
```

`5` 与 `6` 需要 DSH 正在运行（默认 `http://127.0.0.1:2468`，如需改动请改脚本顶部的 `API` 常量）。
`6` 会临时在工作区同级建一个 `rw-e2e-scratch` 文件夹，结束时删除。
