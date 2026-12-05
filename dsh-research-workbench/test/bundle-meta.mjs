/**
 * Bundle metadata test: everything Plugin Manager reads without activating the
 * plugin must be shaped the way it requires.
 *
 *   node test/bundle-meta.mjs
 *
 * The check that caught a real bug: the bundle exports `./locale/*.json` for
 * per-language display metadata, and every file in that export must be named
 * after a language id. Interface dictionaries had been put in `locale/` too,
 * which made `ui.en.json` a hard metadata error.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`PASS  ${label}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

// --- locale export: one file per language id ---------------------------
const localeEntries = Object.keys(pkg.exports ?? {}).filter(key => key.startsWith('./locale/'))
check('bundle 导出 ./locale/*.json', localeEntries.length > 0)

const localeDir = join(root, 'locale')
const languageIds = /^[a-z]{2}(?:-[A-Za-z]{2,4})?$/
const localeFiles = existsSync(localeDir)
  ? (await import('node:fs')).readdirSync(localeDir).filter(name => name.endsWith('.json'))
  : []
check('locale/ 里至少有一份语言文件', localeFiles.length > 0, String(localeFiles.length))
const badNames = localeFiles.filter(name => !languageIds.test(name.replace(/\.json$/, '')))
check('locale/ 下每个文件名都是语言 id（ui.en.json 这类会报 metadata 错误）',
  badNames.length === 0, badNames.join(', '))

// --- each locale file carries the display metadata ---------------------
for (const name of localeFiles) {
  let parsed = null
  try {
    parsed = JSON.parse(readFileSync(join(localeDir, name), 'utf8'))
  } catch (error) {
    failures += 1
    console.log(`FAIL  ${name} 不是合法 JSON — ${error.message}`)
    continue
  }
  const title = parsed?.meta?.title
  const description = parsed?.meta?.description
  check(`${name} 有 meta.title`, typeof title === 'string' && title.trim() !== '')
  check(`${name} 有 meta.description`, typeof description === 'string' && description.trim().length > 30,
    String(description?.length))
  if (parsed?.meta?.detail !== undefined) {
    check(`${name} 的 meta.detail 指向真实文件`,
      existsSync(join(root, String(parsed.meta.detail))), String(parsed.meta.detail))
  }
}

// --- interface dictionaries live outside the export --------------------
const uiDir = join(root, 'lib', 'locale')
check('界面词典放在 lib/locale', existsSync(join(uiDir, 'ui.zh.json')) && existsSync(join(uiDir, 'ui.en.json')))
check('界面词典没有污染 locale/', !existsSync(join(localeDir, 'ui.zh.json')) && !existsSync(join(localeDir, 'ui.en.json')))

const zh = JSON.parse(readFileSync(join(uiDir, 'ui.zh.json'), 'utf8'))
const en = JSON.parse(readFileSync(join(uiDir, 'ui.en.json'), 'utf8'))
check('中英词典键数一致', Object.keys(zh).length === Object.keys(en).length,
  `${Object.keys(zh).length} vs ${Object.keys(en).length}`)

// --- icon and patch ----------------------------------------------------
check('导出了图标', typeof pkg.exports?.['./icon'] === 'string')
check('图标文件存在', existsSync(join(root, 'icon.svg')))

const patchRel = pkg.dsh?.bundle?.patch
check('声明了 bundle patch', typeof patchRel === 'string')
check('patch 文件存在', patchRel !== undefined && existsSync(join(root, patchRel)))
if (patchRel !== undefined && existsSync(join(root, patchRel))) {
  const patch = readFileSync(join(root, patchRel), 'utf8')
  check('patch 里引用了本包名', patch.includes(pkg.name), pkg.name)
}

// --- files list actually covers what is referenced ---------------------
const files = Array.isArray(pkg.files) ? pkg.files : []
check('files 覆盖 lib（界面词典在其中）', files.includes('lib'))
check('files 覆盖 locale', files.some(entry => entry.startsWith('locale')))
check('files 覆盖 docs（meta.detail 用）', files.includes('docs'))
check('files 覆盖 cordis.patch.yml', files.some(entry => entry.includes('cordis.patch.yml')))
check('入口文件都在 files 里',
  ['index.js', 'client.js'].every(entry => files.includes(entry)))

// --- host/client entry points -----------------------------------------
for (const key of ['.', './client']) {
  const target = pkg.exports?.[key]
  check(`导出 ${key}`, typeof target === 'string')
  if (typeof target === 'string') check(`${key} 指向的文件存在`, existsSync(join(root, target)), target)
}
check('声明了 dsh.client', pkg.dsh?.client?.platform === 'web')

console.log(failures === 0 ? '\nBUNDLE META OK' : `\nBUNDLE META FAILURES ${failures}`)
process.exit(failures === 0 ? 0 : 1)
