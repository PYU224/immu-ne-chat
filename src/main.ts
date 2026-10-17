// ─── Buffer polyfill ───
import { Buffer } from 'buffer'
;(globalThis as any).Buffer = Buffer
// ────────────────────────

import { createApp } from 'vue'
import { watchTheme } from './services/theme'
import { IonicVue } from '@ionic/vue'
import { createPinia } from 'pinia'
import { i18n, applyLanguage } from './i18n'
import { useSettingsStore } from './stores/settings'
import App from './App.vue'
import router from './router'

/* Ionic CSS */
import '@ionic/vue/css/core.css'
import '@ionic/vue/css/normalize.css'
import '@ionic/vue/css/structure.css'
import '@ionic/vue/css/typography.css'
import '@ionic/vue/css/padding.css'
import '@ionic/vue/css/float-elements.css'
import '@ionic/vue/css/text-alignment.css'
import '@ionic/vue/css/text-transformation.css'
import '@ionic/vue/css/flex-utils.css'
import '@ionic/vue/css/display.css'
import '@ionic/vue/css/palettes/dark.class.css'

/* アプリ固有スタイル */
import './assets/theme/variables.css'

const pinia = createPinia()

const app = createApp(App)
  .use(IonicVue, { mode: 'md' })
  .use(router)
  .use(pinia)
  .use(i18n)

async function bootstrap() {
  const settingsStore = useSettingsStore(pinia)
  await settingsStore.init()
  await applyLanguage(settingsStore.settings.language)
  watchTheme(() => settingsStore.settings.theme)
  await router.isReady()
  app.mount('#app')
}
void bootstrap()

