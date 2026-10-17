/**
 * stores/settings.ts
 */
import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { AppSettings } from '@/types'
import { loadSettings, saveSettings, DEFAULT_SETTINGS } from '@/services/storage'
import { normalizeSettings } from '@/services/settingsRules'

export const useSettingsStore = defineStore('settings', () => {
  const settings = ref<AppSettings>({ ...DEFAULT_SETTINGS })
  let initialization: Promise<void> | undefined
  let writes: Promise<void> = Promise.resolve()

  async function init(): Promise<void> {
    initialization ??= loadSettings().then(value => { settings.value = value }).catch(error => {
      initialization = undefined
      throw error
    })
    await initialization
  }

  async function update(partial: Partial<AppSettings>): Promise<void> {
    await init()
    settings.value = normalizeSettings({ ...settings.value, ...partial })
    await save()
  }

  /** init の別名（App.vue / 旧コードとの互換用） */
  const load = init

  /** update して即保存する別名（SettingsPage.vue 互換用） */
  async function save(): Promise<void> {
    // Snapshot before awaiting: later edits must not overtake an older write.
    const snapshot = JSON.parse(JSON.stringify(normalizeSettings(settings.value))) as AppSettings
    const task = writes.catch(() => {}).then(() => saveSettings(snapshot))
    writes = task
    await task
  }

  return { settings, init, update, load, save }
})

