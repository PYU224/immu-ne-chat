/**
 * stores/settings.ts
 */
import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { AppSettings } from '@/types'
import { loadSettings, saveSettings, DEFAULT_SETTINGS } from '@/services/storage'

export const useSettingsStore = defineStore('settings', () => {
  const settings = ref<AppSettings>({ ...DEFAULT_SETTINGS })

  async function init(): Promise<void> {
    settings.value = await loadSettings()
  }

  async function update(partial: Partial<AppSettings>): Promise<void> {
    settings.value = { ...settings.value, ...partial }
    await saveSettings(settings.value)
  }

  /** init の別名（App.vue / 旧コードとの互換用） */
  const load = init

  /** update して即保存する別名（SettingsPage.vue 互換用） */
  async function save(): Promise<void> {
    await saveSettings(settings.value)
  }

  return { settings, init, update, load, save }
})
