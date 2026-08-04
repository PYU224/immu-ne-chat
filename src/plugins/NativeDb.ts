/**
 * plugins/NativeDb.ts — 自作SQLiteプラグインのブリッジ (2026-07-19)
 *
 * メッセージ・会話の永続化をPreferences(巨大JSON)からSQLiteへ移行するための
 * 最小API。スキーマ・マイグレーションは services/db.ts が担当する。
 * Webでは非対応で、storage.tsが従来のPreferencesにフォールバックする。
 */
import { registerPlugin } from '@capacitor/core'

export type DbParam = string | number | boolean | null

export interface NativeDbPlugin {
  open(): Promise<{ ok: boolean }>
  run(options: { sql: string; params?: DbParam[] }): Promise<{ ok: boolean }>
  batch(options: { statements: { sql: string; params?: DbParam[] }[] }): Promise<{ ok: boolean; count: number }>
  query(options: { sql: string; params?: DbParam[] }): Promise<{ rows: Record<string, unknown>[] }>
}

export const NativeDb = registerPlugin<NativeDbPlugin>('NativeDb', {
  web: {
    open: async () => { throw new Error('NativeDb is not available on web') },
    run: async () => { throw new Error('NativeDb is not available on web') },
    batch: async () => { throw new Error('NativeDb is not available on web') },
    query: async () => { throw new Error('NativeDb is not available on web') },
  },
})
