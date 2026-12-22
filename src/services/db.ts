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

/**
 * Read failures must never look like "nothing stored". The app saves the whole list
 * right after loading it, so an empty result from a failed read used to delete every
 * conversation and message. Only rows this session has read or written are deleted,
 * and nothing is deleted from a conversation whose messages could not all be read.
 */
let knownConversations = new Set<string>()
let conversationsUnreadable = false
const unreadableMessages = new Set<string>()

/** True when part of the stored history could not be read in this session. */
export function dbHistoryIncomplete(): boolean {
  return conversationsUnreadable || unreadableMessages.size > 0
}

/** Characters per read: at most 800 KB in UTF-8, below Android's 2 MB CursorWindow. */
const READ_CHUNK_CHARS = 200_000

/** Read one stored JSON value; a row larger than the CursorWindow is read in parts. */
async function readData(table: 'conversations' | 'messages', where: string, params: string[]): Promise<string | null> {
  try {
    const { rows } = await NativeDb.query({ sql: `SELECT data FROM ${table} WHERE ${where}`, params })
    return rows.length > 0 ? String(rows[0].data) : null
  } catch { /* too large for one read */ }
  const { rows } = await NativeDb.query({ sql: `SELECT length(data) AS n FROM ${table} WHERE ${where}`, params })
  if (rows.length === 0) return null
  const length = Number(rows[0].n)
  let data = ''
  for (let start = 1; start <= length; start += READ_CHUNK_CHARS) {
    const part = await NativeDb.query({
      sql: `SELECT substr(data, ${start}, ${READ_CHUNK_CHARS}) AS part FROM ${table} WHERE ${where}`, params,
    })
    if (part.rows.length === 0) return null
    data += String(part.rows[0].part)
  }
  return data
}

/** Row by row, so that one unreadable row does not hide the others. */
async function readEach(table: 'conversations' | 'messages', idsSql: string, idsParams: string[],
  where: string, params: (id: string) => string[]): Promise<{ data: string[]; complete: boolean }> {
  const data: string[] = []
  let complete = true
  try {
    const { rows } = await NativeDb.query({ sql: idsSql, params: idsParams })
    for (const row of rows) {
      try {
        const value = await readData(table, where, params(String(row.id)))
        if (value !== null) data.push(value)
      } catch (e) {
        complete = false
        debugLogger.error('DB', `${table} row unreadable; kept on disk`, String(e))
      }
    }
  } catch (e) {
    complete = false
    debugLogger.error('DB', `${table} unreadable; kept on disk`, String(e))
  }
  return { data, complete }
}

export async function dbLoadConversations(): Promise<Conversation[]> {
  let stored: string[]
  conversationsUnreadable = false
  try {
    const { rows } = await NativeDb.query({ sql: 'SELECT data FROM conversations ORDER BY updated_at DESC' })
    stored = rows.map(r => String(r.data))
  } catch (e) {
    debugLogger.warn('DB', 'conversation list read failed; reading row by row', String(e))
    const result = await readEach('conversations',
      'SELECT id FROM conversations ORDER BY updated_at DESC', [], 'id = ?', id => [id])
    stored = result.data
    conversationsUnreadable = !result.complete
  }
  const out: Conversation[] = []
  for (const data of stored) {
    try { out.push(JSON.parse(data)) } catch { /* 破損行はスキップ */ }
  }
  knownConversations = new Set(out.map(c => c.id))
  return out
}

export async function dbSaveConversations(conversations: Conversation[]): Promise<void> {
  const statements: { sql: string; params: (string | number)[] }[] = conversations.map(c => ({
    sql: 'INSERT OR REPLACE INTO conversations(id, updated_at, data) VALUES(?, ?, ?)',
    params: [c.id, (c as any).lastMessageAt ?? (c as any).updatedAt ?? 0, JSON.stringify(c)],
  }))
  if (statements.length > 0) await NativeDb.batch({ statements })
  // リストから消えた会話(とそのメッセージ)は削除。読めなかった会話は既知でないため残る。
  const keep = new Set(conversations.map(c => c.id))
  for (const id of keep) knownConversations.add(id)
  const toDelete = [...knownConversations].filter(id => !keep.has(id))
  for (let i = 0; i < toDelete.length; i += 900) {
    const chunk = toDelete.slice(i, i + 900)
    for (const id of chunk) savedRows.delete(id)
    const ph = chunk.map(() => '?').join(',')
    await NativeDb.batch({ statements: [
      { sql: `DELETE FROM conversations WHERE id IN (${ph})`, params: chunk },
      { sql: `DELETE FROM messages WHERE conv_id IN (${ph})`, params: chunk },
    ]})
    for (const id of chunk) { knownConversations.delete(id); unreadableMessages.delete(id) }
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
  let stored: string[]
  unreadableMessages.delete(conversationId)
  try {
    stored = (await NativeDb.query({ sql, params: [conversationId] })).rows.map(r => String(r.data))
  } catch (e) {
    debugLogger.warn('DB', 'message read failed; reading row by row', String(e))
    const result = await readEach('messages',
      'SELECT id FROM messages WHERE conv_id = ? ORDER BY ts ASC', [conversationId],
      'conv_id = ? AND id = ?', id => [conversationId, id])
    stored = limit ? result.data.slice(-limit) : result.data
    if (!result.complete) unreadableMessages.add(conversationId)
  }
  const out: Message[] = []
  const cached = new Map<string, string>()
  for (const data of stored) {
    try {
      const message: Message = JSON.parse(data)
      out.push(message)
      cached.set(message.id, data)
    } catch { /* skip */ }
  }
  // Only a full read knows every stored row; a partial one cannot tell which rows to delete.
  if (!limit && !unreadableMessages.has(conversationId)) savedRows.set(conversationId, cached)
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
  // The caller's list lacks the rows that could not be read, so it cannot say what to
  // delete. The same holds for a conversation that was missing from an incomplete list.
  if (unreadableMessages.has(conversationId) || (conversationsUnreadable && !cached)) return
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
  knownConversations.clear()
  unreadableMessages.clear()
  conversationsUnreadable = false
  try {
    await NativeDb.batch({ statements: [
      { sql: 'DELETE FROM messages' },
      { sql: 'DELETE FROM conversations' },
      { sql: 'DELETE FROM kv' },
    ]})
  } catch { /* DB未初期化なら何もしない */ }
}
