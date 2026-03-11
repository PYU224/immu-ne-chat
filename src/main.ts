// ─── Buffer polyfill ───
import { Buffer } from 'buffer'
;(globalThis as any).Buffer = Buffer
// ────────────────────────

import { createApp } from 'vue'
import { IonicVue } from '@ionic/vue'
import { createPinia } from 'pinia'
import { createI18n } from 'vue-i18n'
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

/* i18n ロケール */
import ja from './locales/ja.json'
import en from './locales/en.json'

const deviceLocale = navigator.language.startsWith('ja') ? 'ja' : 'en'

export const i18n = createI18n({
  legacy: false,
  locale: deviceLocale,
  fallbackLocale: 'en',
  messages: { ja, en },
})

const pinia = createPinia()

const app = createApp(App)
  .use(IonicVue, { mode: 'md' })
  .use(router)
  .use(pinia)
  .use(i18n)

router.isReady().then(() => {
  app.mount('#app')
})
