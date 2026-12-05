# 本地测试

四个脚本都直接打真实插件，不依赖浏览器：

```powershell
# 1. 校验子智能体的 JSON 解析（含代码块包裹、两个对象、字符串里的花括号）
node test/judge-parse.mjs

# 2. 词典守护：中英键必须一一对应、占位符一致、源码引用的键必须存在
node test/locale-tool.mjs check
node test/locale-tool.mjs add <key> <中文> <English>

# 3. 用极简 React 替身把每个视图（含设置页）渲染一遍，检查会不会抛错、表格列数是否一致
node test/render-smoke.mjs

# 4. 真实 API 端到端：中文名工作流 key 去重、默认工作流另存、分叉拒绝、
#    契约编辑、语言切换、运行中任务删除保护。跑完会把自己创建的数据删干净。
node test/e2e.mjs
```

`render-smoke.mjs` 与 `e2e.mjs` 需要 DSH 正在运行（默认 `http://127.0.0.1:2468`，
如需改动请改脚本顶部的 `API` 常量）。

`e2e.mjs` 会临时在工作区同级建一个 `rw-e2e-scratch` 文件夹，结束时删除；
它还会临时把语言切到英文再切回中文，结束前一定复位。
