/**
 * Repository hygiene: no secrets, no personal paths, no private data.
 *
 *   node test/hygiene.mjs
 *
 * Why this exists: the plugin is pushed to two public remotes, and a manual audit
 * only catches what someone remembers to look for. A real audit found three kinds of
 * leak in this repo — absolute paths from the author's disk, the author's research
 * field baked into shipped examples, and vendor catalogue model ids in fixtures — so
 * the shapes are now checked on every run.
 *
 * Deliberately detects CATEGORIES, not the specific strings that were removed: a test
 * that hardcodes the secret it guards puts the secret back in the repo.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

/** Every tracked file, relative to the repo root. */
function trackedFiles() {
  const out = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
  return String(out).split(/\r?\n/).map(line => line.trim()).filter(Boolean)
}

const files = trackedFiles()
check('能列出受版本控制的文件', files.length > 0, String(files.length))

// A file we cannot read as text is binary; skip its content checks.
function readText(relative) {
  try {
    const text = readFileSync(join(root, relative), 'utf8')
    // Crude binary guard: NUL bytes mean "not source".
    return text.includes('\u0000') ? null : text
  } catch {
    return null
  }
}

const RULES = [
  {
    id: 'private-key',
    label: '私钥块',
    re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/g,
  },
  {
    id: 'known-token-prefix',
    label: '已知的密钥前缀（sk-/ghp_/xox/AKIA 等）',
    re: /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bxox[baprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b/g,
  },
  {
    id: 'bearer-token',
    label: '内联的 Bearer token',
    re: /Bearer\s+[A-Za-z0-9._~+/-]{24,}/g,
  },
  {
    id: 'secret-assignment',
    label: '疑似写死的密钥赋值',
    re: /\b(?:api[_-]?key|secret|password|token)\s*[:=]\s*['"][^'"\s]{16,}['"]/gi,
  },
  {
    id: 'email',
    label: '邮箱地址',
    // 忽略占位与文档里明确标注为示例的写法
    re: /\b[A-Za-z0-9._%+-]+@(?!example\.(?:com|org)|localhost)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g,
  },
  {
    id: 'home-path',
    label: '用户主目录绝对路径（Users\\ / /home/ / AppData 等）',
    re: /[A-Za-z]:[\\/]+(?:Users|Documents and Settings)[\\/][^\\/\s'"]+|\/(?:home|Users)\/[A-Za-z0-9._-]+\/|[A-Za-z]:[\\/]+[^\\/\s'"]*AppData[\\/]|OneDrive[\\/]/g,
  },
  {
    id: 'phone-or-id',
    label: '手机号或身份证号样式的长数字',
    re: /\b1[3-9]\d{9}\b|\b\d{17}[\dXx]\b/g,
  },
]

const hits = []
for (const relative of files) {
  const text = readText(relative)
  if (text === null) continue
  const lines = text.split(/\r?\n/)
  for (const rule of RULES) {
    for (let index = 0; index < lines.length; index += 1) {
      rule.re.lastIndex = 0
      const match = rule.re.exec(lines[index])
      if (match === null) continue
      // Report the location and the rule, never the matched value: quoting a secret
      // into CI output is how secrets end up in logs.
      hits.push({ file: relative, line: index + 1, rule: rule.id, label: rule.label })
    }
  }
}

for (const rule of RULES) {
  const found = hits.filter(hit => hit.rule === rule.id)
  check(`没有${rule.label}`, found.length === 0,
    found.slice(0, 4).map(hit => `${hit.file}:${hit.line}`).join(', '))
}

// --- private project data must never be tracked -------------------------
const FORBIDDEN_PATHS = [
  { re: /(^|\/)\.research\//, label: '研究项目的 .research 运行数据' },
  { re: /(^|\/)db\.json$/, label: '插件数据库' },
  { re: /(^|\/)\.env(\.|$)/, label: '环境变量文件' },
  { re: /(^|\/)\.claude\//, label: 'Claude Code 本地配置' },
  { re: /(^|\/)node_modules\//, label: 'node_modules' },
  { re: /(^|\/)ARIS原项目\//, label: '上游项目原文件' },
  { re: /(^|\/)ARIS项目解析文档\//, label: '本地解析文档' },
]
for (const rule of FORBIDDEN_PATHS) {
  const found = files.filter(file => rule.re.test(file))
  check(`没有把${rule.label}提交进版本库`, found.length === 0, found.slice(0, 3).join(', '))
}

// --- tests must write to temp, not to a fixed path on someone's disk ----
//
// A fixture that hard-codes `D:\somewhere` passes only on the machine that owns that
// path, and quietly publishes the owner's directory naming.
const testFiles = files.filter(file => /(^|\/)test\/[^/]+\.mjs$/.test(file))
check('找得到测试文件', testFiles.length >= 8, String(testFiles.length))
{
  const offenders = []
  for (const relative of testFiles) {
    const text = readText(relative)
    if (text === null) continue
    // Allow placeholder paths inside strings that are clearly examples for the user
    // (they use a `work` folder); flag anything that names a drive path with a
    // non-placeholder segment as the scratch root of a test.
    const re = /mkdtempSync|tmpdir\(\)/g
    const usesTemp = re.test(text)
    const hardcodedRoot = /const\s+(?:FOLDER_ROOT|folder)\s*=\s*['"][A-Za-z]:\\/.exec(text)
    if (hardcodedRoot !== null && usesTemp === false) offenders.push(`${relative}:${hardcodedRoot[1]}`)
  }
  check('测试的临时目录来自 os.tmpdir()，不写死盘符路径', offenders.length === 0, offenders.join(', '))
}

// --- the package must not name a personal author or repository ----------
{
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  check('package.json 没有个人信息字段',
    pkg.author === undefined && pkg.contributors === undefined && pkg.repository === undefined,
    [pkg.author, pkg.repository].filter(Boolean).join(','))
  check('package.json 有 license', typeof pkg.license === 'string' && pkg.license !== '')
}

// --- no shipped example may name a particular research field -------------
//
// The plugin ships example text (placeholders, the tour's sample task). That text
// must not describe one person's research topic: that is their intent, not a
// feature, and a shared plugin should not advertise it.
//
// The deny-list lives in an untracked local file, `.hygiene-deny.txt`, because
// writing the words into this test would put them straight back into the repo —
// which is exactly the mistake this whole check exists to prevent. Without that
// file the check is skipped rather than silently passing.
{
  const denyFile = join(root, '.hygiene-deny.txt')
  let denyWords = []
  try {
    denyWords = readFileSync(denyFile, 'utf8')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line !== '' && !line.startsWith('#'))
  } catch {
    denyWords = []
  }
  if (denyWords.length === 0) {
    console.log('SKIP  示例文案的领域检查（没有本地 .hygiene-deny.txt 词表）')
  } else {
    const samples = ['lib/locale/ui.zh.json', 'lib/locale/ui.en.json', 'lib/seed/workflows.js']
      .filter(relative => files.includes(relative))
    check('找得到示例文案文件', samples.length === 3, samples.join(','))
    const offenders = []
    for (const relative of samples) {
      const text = readText(relative)
      if (text === null) continue
      for (const word of denyWords) {
        if (text.includes(word)) offenders.push(`${relative}:${word}`)
      }
    }
    check('示例文案没有绑定某一具体研究领域', offenders.length === 0, offenders.join(', '))
  }
}

console.log(failures === 0 ? '\nHYGIENE OK' : `\nHYGIENE FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
