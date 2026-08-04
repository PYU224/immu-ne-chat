/**
 * plugins/SecureKey.ts — Android Keystore secure storage (2026-07-18)
 *
 * アカウント秘密鍵をKeystore暗号化で保存するためのブリッジ。
 * Webでは非対応(available=false)を返し、呼び出し側(storage.ts)が
 * 従来のPreferences平文保存にフォールバックする。
 */
import { registerPlugin } from '@capacitor/core'

export interface SecureKeyPlugin {
  isAvailable(): Promise<{ available: boolean; reason?: string }>
  set(options: { key: string; value: string }): Promise<{ ok: boolean }>
  get(options: { key: string }): Promise<{ value: string | null }>
  remove(options: { key: string }): Promise<{ ok: boolean }>
}

export const SecureKey = registerPlugin<SecureKeyPlugin>('SecureKey', {
  web: {
    isAvailable: async () => ({ available: false, reason: 'web_not_supported' }),
    set: async () => { throw new Error('SecureKey is not available on web') },
    get: async () => ({ value: null }),
    remove: async () => ({ ok: true }),
  },
})
