/**
 * services/db.ts — 会話・メッセージのSQLite永続層 (2026-07-19)
 *
 * 【設計】
 * - スキーマは「id/整列キーだけ列に出し、本体はJSONのdata列」方式。
 *   Message/Conversation型の進化にスキーマ変更なしで追従できる。
 * - saveMessages(convId, list) は従来のPreferences実装と同じ
 *   「その会話の完全な状態を渡す」契約を維持する(呼び出し側は無変更)。
 * - 旧Preferencesデータからの移行は2段階コミット:
 *   読み出し→SQLiteへ挿入→件数検証→フラグ確定→旧キー削除。
 *   検証に失敗した場合は旧データを残す(データ消失を絶対に防ぐ)。
 * - SQLiteのバインド変数上限(既定999)を超えるIN/NOT IN句は使わない:
 *   削除対象はJS側で差分計算し900個ずつIN句で消す。
 *
 * Webでは利用不可(storage.tsがPreferencesにフォールバックする)。
 */
import { Capacitor } from '@capacitor/core'
import { Preferences } from '@capacitor/preferences'
import { NativeDb } from '@/plugins/NativeDb'
import type { Conversation, Message } from '@/types'
import { debugLogger } from './debugLogger'

const MIGRATED_FLAG = 'sqlite_migrated_v1'

export function dbSupported(): boolean {
  return Capacitor.getPlatform() !== 'web'
}

let _ready: Promise<boolean> | null = null

/** DBを開き、スキーマを保証し、必要ならPreferencesから移行する。
 * 失敗時はfalse(呼び出し側はPreferencesへフォールバック)。 */
export function ensureDb(): Promise<boolean> {
  if (_ready) return _ready
  _ready = (async () => {
    if (!dbSupported()) return false
    try {
      await NativeDb.open()
      await NativeDb.batch({ statements: [
        { sql: `CREATE TABLE IF NOT EXISTS conversations(
                  id TEXT PRIMARY KEY,
                  updated_at INTEGER NOT NULL DEFAULT 0,
                  data TEXT NOT NULL)` },
        { sql: `CREATE TABLE IF NOT EXISTS messages(
                  conv_id TEXT NOT NULL,
                  id TEXT NOT NULL,
                  ts INTEGER NOT NULL DEFAULT 0,
                  data TEXT NOT NULL,
                  PRIMARY KEY(conv_id, id))` },
        { sql: `CREATE INDEX IF NOT EXISTS idx_messages_conv_ts ON messages(conv_id, ts)` },
        { sql: `CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT NOT NULL)` },
      ]})
      await migrateFromPreferencesIfNeeded()
      return true
    } catch (e) {
      debugLogger.error('DB', `SQLite init failed — Preferencesで継続: ${e}`)
      return false
    }
  })()
  return _ready
}

async function kvGet(key: string): Promise<string | null> {
  const { rows } = await NativeDb.query({ sql: 'SELECT v FROM kv WHERE k = ?', params: [key] })
  return rows.length > 0 ? String(rows[0].v) : null
}

async function kvSet(key: string, value: string): Promise<void> {
  await NativeDb.run({ sql: 'INSERT OR REPLACE INTO kv(k, v) VALUES(?, ?)', params: [key, value] })
}

/** 旧Preferences(conversations + messages:*)からの2段階コミット移行 */
async function migrateFromPreferencesIfNeeded(): Promise<void> {
  if (await kvGet(MIGRATED_FLAG) === '1') return

  const { value: convJson } = await Preferences.get({ key: 'conversations' })
  const { keys } = await Preferences.keys()
  const msgKeys = keys.filter(k => k.startsWith('messages:'))

  if (!convJson && msgKeys.length === 0) {
    // 移行対象なし(新規インストール)
    await kvSet(MIGRATED_FLAG, '1')
    debugLogger.info('DB', 'SQLite有効化(新規・移行対象なし)')
    return
  }

  debugLogger.info('DB', `Preferences→SQLite移行開始: 会話JSON=${convJson ? 'あり' : 'なし'} メッセージキー=${msgKeys.length}`)

  // ── Phase 1: 読み出してSQLiteへ挿入 ──
  let convCount = 0
  const statements: { sql: string; params: (string | number)[] }[] = []
  try {
    if (convJson) {
      const convs = JSON.parse(convJson) as Conversation[]
      for (const c of convs) {
        if (!c?.id) continue
        convCount++
        statements.push({
          sql: 'INSERT OR REPLACE INTO conversations(id, updated_at, data) VALUES(?, ?, ?)',
          params: [c.id, (c as any).lastMessageAt ?? (c as any).updatedAt ?? 0, JSON.stringify(c)],
        })
      }
    }
  } catch (e) {
    debugLogger.error('DB', `移行中断: 会話JSONのパース失敗(旧データは温存) ${e}`)
    return
  }

  let msgCount = 0
  for (const key of msgKeys) {
    const convId = key.slice('messages:'.length)
    try {
      const { value } = await Preferences.get({ key })
      if (!value) continue
      const msgs = JSON.parse(value) as Message[]
      for (const m of msgs) {
        if (!m?.id) continue
        msgCount++
        statements.push({
          sql: 'INSERT OR REPLACE INTO messages(conv_id, id, ts, data) VALUES(?, ?, ?, ?)',
          params: [convId, m.id, (m as any).timestamp ?? (m as any).ts ?? 0, JSON.stringify(m)],
        })
      }
    } catch (e) {
      debugLogger.error('DB', `移行中断: ${key} のパース失敗(旧データは温存) ${e}`)
      return
    }
  }

  // バッチは500文ずつ(Bridge転送量・トランザクション肥大対策)
  for (let i = 0; i < statements.length; i += 500) {
    await NativeDb.batch({ statements: statements.slice(i, i + 500) })
  }

  // ── Phase 2: 件数検証 ──
  const { rows: cr } = await NativeDb.query({ sql: 'SELECT COUNT(*) AS n FROM conversations' })
  const { rows: mr } = await NativeDb.query({ sql: 'SELECT COUNT(*) AS n FROM messages' })
  const dbConv = Number(cr[0]?.n ?? 0)
  const dbMsg = Number(mr[0]?.n ?? 0)
  if (dbConv < convCount || dbMsg < msgCount) {
    debugLogger.error('DB',
      `移行検証失敗: conv ${dbConv}/${convCount} msg ${dbMsg}/${msgCount} — 旧データ温存・次回再試行`)
    return
  }

  // ── Phase 3: フラグ確定 → 旧キー削除 ──
  await kvSet(MIGRATED_FLAG, '1')
  for (const key of msgKeys) await Preferences.remove({ key })
  await Preferences.remove({ key: 'conversations' })
  debugLogger.success('DB', `Preferences→SQLite移行完了: 会話${convCount}件 / メッセージ${msgCount}件`)
}

// ============================================================
// 会話
// ============================================================

export async function dbLoadConversations(): Promise<Conversation[]> {
  const { rows } = await NativeDb.query({
    sql: 'SELECT data FROM conversations ORDER BY updated_at DESC',
  })
  const out: Conversation[] = []
  for (const r of rows) {
    try { out.push(JSON.parse(String(r.data))) } catch { /* 破損行はスキップ */ }
  }
  return out
}

export async function dbSaveConversations(conversations: Conversation[]): Promise<void> {
  const statements: { sql: string; params: (string | number)[] }[] = conversations.map(c => ({
    sql: 'INSERT OR REPLACE INTO conversations(id, updated_at, data) VALUES(?, ?, ?)',
    params: [c.id, (c as any).lastMessageAt ?? (c as any).updatedAt ?? 0, JSON.stringify(c)],
  }))
  if (statements.length > 0) await NativeDb.batch({ statements })
  // リストに無い会話(とそのメッセージ)は削除(従来の「全量置き換え」契約の維持)
  const keep = new Set(conversations.map(c => c.id))
  const { rows } = await NativeDb.query({ sql: 'SELECT id FROM conversations' })
  const toDelete = rows.map(r => String(r.id)).filter(id => !keep.has(id))
  for (let i = 0; i < toDelete.length; i += 900) {
    const chunk = toDelete.slice(i, i + 900)
    for (const id of chunk) savedRows.delete(id)
    const ph = chunk.map(() => '?').join(',')
    await NativeDb.batch({ statements: [
      { sql: `DELETE FROM conversations WHERE id IN (${ph})`, params: chunk },
      { sql: `DELETE FROM messages WHERE conv_id IN (${ph})`, params: chunk },
    ]})
  }
}

// ============================================================
// メッセージ
// ============================================================

export async function dbLoadMessages(conversationId: string, limit?: number): Promise<Message[]> {
  // limit指定時は「最新limit件を時系列順で」返す
  const sql = limit
    ? `SELECT data FROM (
         SELECT data, ts FROM messages WHERE conv_id = ? ORDER BY ts DESC LIMIT ${Math.max(1, Math.floor(limit))}
       ) ORDER BY ts ASC`
    : 'SELECT data FROM messages WHERE conv_id = ? ORDER BY ts ASC'
  const { rows } = await NativeDb.query({ sql, params: [conversationId] })
  const out: Message[] = []
  const cached = new Map<string, string>()
  for (const r of rows) {
    try {
      const message: Message = JSON.parse(String(r.data))
      out.push(message)
      cached.set(message.id, String(r.data))
    } catch { /* skip */ }
  }
  // Only a full read knows every stored row; a partial one cannot tell which rows to delete.
  if (!limit) savedRows.set(conversationId, cached)
  else savedRows.delete(conversationId)
  return out
}

/**
 * Rows of each conversation as last read or written: message id -> stored JSON.
 * dbSaveMessages keeps its full-list contract, but compares the list with this and
 * writes only the rows that changed. Rewriting every row on each message or receipt
 * took 0.2-0.8 s per save on devices in a long conversation.
 */
const savedRows = new Map<string, Map<string, string>>()

function messageRow(conversationId: string, message: Message, data: string) {
  return {
    sql: 'INSERT OR REPLACE INTO messages(conv_id, id, ts, data) VALUES(?, ?, ?, ?)',
    params: [conversationId, message.id, (message as any).timestamp ?? (message as any).ts ?? 0, data],
  }
}

export async function dbSaveMessages(conversationId: string, messages: Message[]): Promise<void> {
  const cached = savedRows.get(conversationId)
  const next = new Map<string, string>()
  const statements: { sql: string; params: (string | number)[] }[] = []
  for (const m of messages) {
    const data = JSON.stringify(m)
    next.set(m.id, data)
    if (cached?.get(m.id) !== data) statements.push(messageRow(conversationId, m, data))
  }
  // Forget the cache until this save completes, so a failed write is redone in full.
  savedRows.delete(conversationId)
  for (let i = 0; i < statements.length; i += 500) {
    await NativeDb.batch({ statements: statements.slice(i, i + 500) })
  }
  // 渡されたリストが完全な状態(従来契約)なので、リスト外の行(取り消し・削除分)を消す。
  // ★ SQLiteのバインド変数上限(既定999)のためNOT IN(?×1000)は使えない。
  //   JS側で差分を取り、900個ずつIN句で削除する。保存済みの行が分かっていればSELECTも省く。
  const stored = cached ? [...cached.keys()] : (await NativeDb.query({
    sql: 'SELECT id FROM messages WHERE conv_id = ?', params: [conversationId],
  })).rows.map(r => String(r.id))
  const toDelete = stored.filter(id => !next.has(id))
  for (let i = 0; i < toDelete.length; i += 900) {
    const chunk = toDelete.slice(i, i + 900)
    await NativeDb.run({
      sql: `DELETE FROM messages WHERE conv_id = ? AND id IN (${chunk.map(() => '?').join(',')})`,
      params: [conversationId, ...chunk],
    })
  }
  savedRows.set(conversationId, next)
}

export async function dbAppendMessage(conversationId: string, message: Message): Promise<void> {
  savedRows.delete(conversationId)
  await NativeDb.batch({ statements: [
    {
      sql: 'INSERT OR REPLACE INTO messages(conv_id, id, ts, data) VALUES(?, ?, ?, ?)',
      params: [conversationId, message.id,
               (message as any).timestamp ?? (message as any).ts ?? 0, JSON.stringify(message)],
    },
    {
      // 最新1000件のみ保持(従来のappendMessageと同じポリシー)
      sql: `DELETE FROM messages WHERE conv_id = ? AND id NOT IN (
              SELECT id FROM messages WHERE conv_id = ? ORDER BY ts DESC LIMIT 1000)`,
      params: [conversationId, conversationId],
    },
  ]})
}

/** アカウント削除時の全消去 */
export async function dbWipeAll(): Promise<void> {
  savedRows.clear()
  try {
    await NativeDb.batch({ statements: [
      { sql: 'DELETE FROM messages' },
      { sql: 'DELETE FROM conversations' },
      { sql: 'DELETE FROM kv' },
    ]})
  } catch { /* DB未初期化なら何もしない */ }
}
