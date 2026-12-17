/**
 * Shared UI dictionary loader.
 *
 * One source of truth: `locale/ui.<lang>.json`. The Host reads it from disk
 * (so system messages, validation labels and errors follow the same language as
 * the page) and the Client fetches it over the local API (so switching language
 * needs no rebuild). Chinese is the fallback layer, so a missing English key
 * degrades to readable Chinese instead of a raw key.
 */
import { readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Where the interface dictionaries live.
 *
 * They deliberately sit outside `locale/`: the bundle exports `./locale/*.json`
 * so Plugin Manager can read per-language display metadata, and every file in
 * that export must be named after a language id. The UI dictionaries are much
 * larger and are loaded through the plugin's own API instead, so they live here.
 */
const LOCALE_DIR = join(dirname(fileURLToPath(import.meta.url)), 'locale')

export const LANGS = ['zh', 'en']
export const LANG_LABELS = { zh: '中文', en: 'English' }

const cache = new Map()

export function normalizeLang(value) {
  const text = String(value ?? '').toLowerCase()
  if (text.startsWith('zh')) return 'zh'
  if (text.startsWith('en')) return 'en'
  return 'zh'
}

/**
 * Read one dictionary, keyed by the file's modification time.
 *
 * The cache must not outlive an edited locale file: during development a stale
 * dictionary makes the plugin look like it ignored a change.
 */
function load(lang) {
  const file = join(LOCALE_DIR, `ui.${lang}.json`)
  let stamp = 0
  try {
    stamp = statSync(file).mtimeMs
  } catch {
    stamp = -1
  }
  const hit = cache.get(lang)
  if (hit !== undefined && hit.stamp === stamp) return hit.dict
  let dict = {}
  if (stamp !== -1) {
    try {
      dict = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      dict = {}
    }
  }
  cache.set(lang, { stamp, dict })
  return dict
}

/** The merged dictionary for one language (requested language over Chinese). */
export function dictionary(lang) {
  const requested = normalizeLang(lang)
  if (requested === 'zh') return { ...load('zh') }
  return { ...load('zh'), ...load(requested) }
}

/** Translate one key; `{name}` placeholders are filled from `params`. */
export function translate(lang, key, params) {
  const dict = dictionary(lang)
  let text = dict[key]
  if (typeof text !== 'string') text = key
  if (params !== undefined && params !== null) {
    for (const [name, value] of Object.entries(params)) {
      text = text.split(`{${name}}`).join(String(value))
    }
  }
  return text
}

/** A bound translator for one language. */
export function makeT(lang) {
  return (key, params) => translate(lang, key, params)
}
