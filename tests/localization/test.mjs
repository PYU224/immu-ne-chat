import assert from 'node:assert/strict'
import { readFile, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { build } from 'esbuild'
import { createI18n } from 'vue-i18n'

const root = fileURLToPath(new URL('../../', import.meta.url))
const bundle = path.join(root, 'tests/localization/.test-bundle.mjs')
const stub = `
export const state = { settings: null, device: 'en-US', failDevice: false };
export const Preferences = {
  async get() { return { value: state.settings } },
  async set({value}) { state.settings = value }, async remove() {},
};
export const Device = { async getLanguageTag() {
  if (state.failDevice) throw new Error('unavailable');
  return { value: state.device };
}};
export const SecureKey = {};
export async function ensureDb() { return false }
export const dbLoadConversations = () => [];
export const dbSaveConversations = () => {};
export const dbLoadMessages = () => [];
export const dbSaveMessages = () => {};
export const dbAppendMessage = () => {};
export const dbHistoryIncomplete=()=>false,dbWipeAll = () => {};
`
try {
  await build({
    stdin: { contents: `export { loadSettings, saveSettings, DEFAULT_SETTINGS } from './src/services/storage';
export { resolveLanguage } from './src/services/languageRules';
export { initialLanguage } from './src/services/language';
export { state } from '@capacitor/preferences';`, resolveDir: root, loader: 'ts' },
    bundle: true, format: 'esm', platform: 'node', outfile: bundle,
    plugins: [{ name: 'device-and-storage', setup(b) {
      b.onResolve({ filter: /^(@capacitor\/(device|preferences)|@\/plugins\/SecureKey|\.\/db)$/ }, () => ({ path: 'environment', namespace: 'test' }))
      b.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: stub, loader: 'js' }))
    }}],
  })
  const { state, resolveLanguage, loadSettings, saveSettings, initialLanguage, DEFAULT_SETTINGS } = await import(bundle)
  assert.equal(DEFAULT_SETTINGS.language, 'en')
  for (const tag of ['ja', 'ja-JP', 'JA_jp']) assert.equal(resolveLanguage(null, tag), 'ja')
  for (const tag of ['en-US', 'ro-MD', 'fr', '', undefined]) assert.equal(resolveLanguage(null, tag), 'en')
  assert.equal(resolveLanguage('en', 'ja-JP'), 'en')
  assert.equal(resolveLanguage('ja', 'en-US'), 'ja')

  state.device = 'ja-JP'
  assert.equal((await loadSettings()).language, 'ja')
  assert.equal(JSON.parse(state.settings).language, 'ja', 'first choice is persisted')
  state.device = 'en-US'
  assert.equal((await loadSettings()).language, 'ja', 'restart retains choice')
  await saveSettings({ ...(await loadSettings()), language: 'en', transportMode: 'local-only' })
  state.device = 'ja-JP'
  assert.equal((await loadSettings()).language, 'en', 'manual override wins')
  assert.equal((await loadSettings()).transportMode, 'local-only', 'transport policy is preserved')
  state.settings = JSON.stringify({ language: 'unsupported', darkMode: true, transportMode: 'ble-only' })
  assert.equal((await loadSettings()).language, 'ja')
  assert.equal((await loadSettings()).theme, 'dark')
  assert.equal((await loadSettings()).darkMode, undefined)
  assert.equal((await loadSettings()).transportMode, 'ble-only')
  state.settings = null; state.device = 'ro-MD'
  assert.equal((await loadSettings()).language, 'en')
  state.failDevice = true
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'ja-JP' }, configurable: true })
  assert.equal(await initialLanguage(null), 'ja', 'web fallback works without native Device')
  assert.equal(await initialLanguage('en'), 'en')

  const messages = Object.fromEntries(await Promise.all(['en','ja'].map(async lang => [lang, JSON.parse(await readFile(path.join(root, `src/locales/${lang}.json`), 'utf8'))])))
  function flatten(object, prefix = '') {
    return Object.fromEntries(Object.entries(object).flatMap(([key, value]) =>
      typeof value === 'string' ? [[prefix + key, value]] : Object.entries(flatten(value, `${prefix}${key}.`))))
  }
  const en = flatten(messages.en), ja = flatten(messages.ja)
  assert.deepEqual(Object.keys(en).sort(), Object.keys(ja).sort(), 'translation key parity')
  const params = value => [...value.matchAll(/\{([a-zA-Z]\w*)\}/g)].map(m => m[1]).sort()
  const i18n = createI18n({ legacy: false, locale: 'en', fallbackLocale: 'en', messages })
  for (const key of Object.keys(en)) {
    assert.deepEqual(params(en[key]), params(ja[key]), `parameter parity: ${key}`)
    for (const lang of ['en','ja']) {
      i18n.global.locale.value = lang
      const values = Object.fromEntries(params(messages[lang] === messages.en ? en[key] : ja[key]).map(p => [p, 'TEST']))
      const output = i18n.global.t(key, values)
      assert.notEqual(output, key, `message compiles: ${lang}/${key}`)
      assert.equal(/\{p\d+\}/.test(output), false, `parameters interpolated: ${lang}/${key}`)
    }
  }
  assert.equal(resolveLanguage(undefined, 'de-DE'), 'en')
  i18n.global.locale.value = 'en'; assert.match(i18n.global.t('about.purpose'), /PYU.*Moldova/)
  i18n.global.locale.value = 'ja'; assert.match(i18n.global.t('about.purpose'), /PYU.*モルドバ/)
  console.log(`PASS: initial language, saved overrides, persistence, device fallback, and ${Object.keys(en).length} bilingual messages`)
} finally { await rm(bundle, { force: true }) }

