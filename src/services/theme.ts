import { watch } from 'vue'
import type { Theme } from '@/types'
import { isDarkTheme } from './settingsRules'

export function applyTheme(theme: Theme, systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches) {
  const dark = isDarkTheme(theme, systemDark)
  document.documentElement.classList.toggle('ion-palette-dark', dark)
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
}

/** Install before mount so a saved explicit choice also wins on cold start. */
export function watchTheme(getTheme: () => Theme): () => void {
  const media = window.matchMedia('(prefers-color-scheme: dark)')
  const update = () => applyTheme(getTheme(), media.matches)
  const stop = watch(getTheme, update, { immediate: true, flush: 'sync' })
  media.addEventListener('change', update)
  return () => { stop(); media.removeEventListener('change', update) }
}
