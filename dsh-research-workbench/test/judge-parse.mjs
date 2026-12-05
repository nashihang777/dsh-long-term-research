import { parseJudge } from '../lib/validator.js'

const cases = [
  ['plain', '{"ok":true,"risks":[{"level":"warn","title":"a","detail":"b"}],"notes":["n"]}'],
  ['fenced', '好的，判断如下：\n```json\n{"ok":false,"risks":[{"level":"fail","title":"x","detail":"y"}],"notes":[]}\n```\n以上。'],
  ['two objects', '先看这个 {"ok":true,"risks":[]} 再看 {"ok":false,"risks":[{"level":"fail","title":"z","detail":"w"}]}'],
  ['braces in strings', '{"ok":true,"risks":[{"level":"warn","title":"含 } 花括号","detail":"a{b}c"}],"notes":[]}'],
]

let failed = 0
for (const [name, text] of cases) {
  try {
    const result = parseJudge(text)
    console.log(name, '->', result.ok, result.risks.length)
  } catch (error) {
    failed += 1
    console.log(name, '-> ERROR', error.message)
  }
}
try {
  parseJudge('完全不是 JSON 的回答')
  console.log('nonjson -> UNEXPECTED OK')
  failed += 1
} catch (error) {
  console.log('nonjson -> rejected as expected')
}
process.exit(failed === 0 ? 0 : 1)
