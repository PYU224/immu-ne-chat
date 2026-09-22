import { createI18n } from 'vue-i18n'
import { BleMesh } from '../ble-mesh-plugin/src/index'
import { resolveLanguage } from './services/languageRules'
import en from './locales/en.json'
import ja from './locales/ja.json'

export const i18n = createI18n({
  legacy: false,
  locale: 'en',
  fallbackLocale: 'en',
  messages: { en, ja },
})

export async function applyLanguage(value: unknown): Promise<void> {
  const language = resolveLanguage(value)
  i18n.global.locale.value = language
  document.documentElement.lang = language
  // Persist the same choice for notifications delivered while the WebView is absent.
  try { await BleMesh.setAppLanguage({ language }) }
  catch { console.warn('Native notification language could not be updated') }
}
