/**
 * storage.ts
 * Capacitor Preferences を使ったローカル永続化
 * メッセージ・コンタクト・設定・アカウントを管理
 */
import { initialLanguage } from './language'
import { normalizeSettings } from './settingsRules'
import { Preferences } from '@capacitor/preferences'
import { SecureKey } from '@/plugins/SecureKey'
import {
  ensureDb, dbLoadConversations, dbSaveConversations,
  dbLoadMessages, dbSaveMessages, dbAppendMessage, dbWipeAll, dbHistoryIncomplete,
} from './db'
import type { Account, Message, Conversation, AppSettings } from '@/types'

// キー定数
const KEYS = {
  ACCOUNT: 'account',
  SETTINGS: 'settings',
  // CONTACTS: 'contacts' — 2026-08-15に到達不能なstores/contacts.tsごと削除
  CONVERSATIONS: 'conversations',
  MESSAGES_PREFIX: 'messages:',
} as const

// ============================================================
// 汎用ヘルパー
// ============================================================

async function getJson<T>(key: string): Promise<T | null> {
  const { value } = await Preferences.get({ key })
  if (!value) return null
  try {
    return JSON.parse(value) as T
  } catch {
    return null
  }
}

async function setJson<T>(key: string, value: T): Promise<void> {
  await Preferences.set({ key, value: JSON.stringify(value) })
}

async function removeKey(key: string): Promise<void> {
  await Preferences.remove({ key })
}

// ============================================================
// アカウント
// ============================================================

// ── 秘密鍵のKeystore保護 (2026-07-18) ──
// 秘密鍵はAndroid Keystore(SecureKeyプラグイン)に保存し、Preferencesの
// アカウントJSONには載せない。既存の平文保存アカウントは2段階コミットで
// 移行する: Keystoreへ書き込み → 読み戻し一致を検証 → 平文から削除。
// 検証に失敗した場合は平文を残す(鍵消失によるアカウントロスを絶対に防ぐ)。
const SECURE_PRIVKEY = 'account_privkey'
/** アカウントJSON側に置く「Keystore保存済み」マーカー */
const PRIVKEY_IN_KEYSTORE = '__keystore__'

async function secureAvailable(): Promise<boolean> {
  try { return (await SecureKey.isAvailable()).available } catch { return false }
}

export async function loadAccount(): Promise<Account | null> {
  const acc = await getJson<Account>(KEYS.ACCOUNT)
  if (!acc) return null

  if (acc.privateKey === PRIVKEY_IN_KEYSTORE) {
    // Keystore保存済み → 復号して合流
    try {
      const { value } = await SecureKey.get({ key: SECURE_PRIVKEY })
      if (value && /^[0-9a-f]{64}$/i.test(value)) {
        return { ...acc, privateKey: value }
      }
    } catch { /* fall through */ }
    // Keystoreから取れない = 鍵消失(再インストール等)。秘密鍵なしでは
    // 動作不能なのでnull扱い(UI側は新規作成/インポートに誘導される)。
    console.error('loadAccount: Keystore privkey unavailable')
    return null
  }

  // 平文保存の既存アカウント → 2段階コミットでKeystoreへ移行
  if (acc.privateKey && await secureAvailable()) {
    try {
      await SecureKey.set({ key: SECURE_PRIVKEY, value: acc.privateKey })
      const { value: verify } = await SecureKey.get({ key: SECURE_PRIVKEY })
      if (verify === acc.privateKey) {
        await setJson(KEYS.ACCOUNT, { ...acc, privateKey: PRIVKEY_IN_KEYSTORE })
        console.info('loadAccount: privkey migrated to Keystore')
      }
      // 検証不一致なら平文のまま維持(次回起動時に再試行)
    } catch (e) {
      console.warn('loadAccount: Keystore migration failed, keeping plaintext', e)
    }
  }
  return acc
}

export async function saveAccount(account: Account): Promise<void> {
  if (account.privateKey && account.privateKey !== PRIVKEY_IN_KEYSTORE && await secureAvailable()) {
    try {
      await SecureKey.set({ key: SECURE_PRIVKEY, value: account.privateKey })
      const { value: verify } = await SecureKey.get({ key: SECURE_PRIVKEY })
      if (verify === account.privateKey) {
        await setJson(KEYS.ACCOUNT, { ...account, privateKey: PRIVKEY_IN_KEYSTORE })
        return
      }
    } catch (e) {
      console.warn('saveAccount: Keystore write failed, falling back to plaintext', e)
    }
  }
  return setJson(KEYS.ACCOUNT, account)
}

export async function deleteAccount(): Promise<void> {
  // アカウント削除時は全データも消去(Keystore側の秘密鍵・SQLiteも)
  try { await SecureKey.remove({ key: SECURE_PRIVKEY }) } catch { /* web等 */ }
  try { await dbWipeAll() } catch { /* web等 */ }
  await Preferences.clear()
}

// ============================================================
// 設定
// ============================================================

export const DEFAULT_SETTINGS: AppSettings = {
  language: 'en',
  theme: 'system',
  deviceSyncInterval: 'off',
  nostrDiscoveryRadius: 10,
  discoveryRangeKm: 10,
  nostrRelays: [
    'wss://relay.damus.io',
    'wss://nos.lol',
    'wss://relay.primal.net',
    'wss://relay.0xchat.com',
    'wss://nostr.mom',
  ],
  torEnabled: false,
  notificationsEnabled: true,
  connectionNotificationsEnabled: true,
  messageNotificationsEnabled: true,
  wifiDirectAutoConnect: false,
  messageRetractHours: 1,
  logRetentionDays: 30,
  ogpAutoPreview: true,
  messagePendingHours: 24,
  transportMode: 'auto',
}

/** 過去バージョンのデフォルトリレーリスト(死んだリレー入り)。
 * ユーザーが自分で編集していない場合のみ新デフォルトへ自動置換する。 */
const LEGACY_DEFAULT_RELAYS = new Set([
  'wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.nostr.band',
  'wss://nostr.mom', 'wss://relay.snort.social',
])

export async function loadSettings(): Promise<AppSettings> {
  const saved = await getJson<Partial<AppSettings>>(KEYS.SETTINGS)
  const language = await initialLanguage(saved?.language)
  const merged = normalizeSettings({ ...DEFAULT_SETTINGS, ...saved, language })
  // 2026-07-19: 保存済みリレーリストが「旧デフォルトそのまま」なら
  // 新デフォルトへ差し替える(手動編集済みリストには触らない)
  const savedRelays = saved?.nostrRelays
  if (savedRelays && savedRelays.length === LEGACY_DEFAULT_RELAYS.size &&
      savedRelays.every(r => LEGACY_DEFAULT_RELAYS.has(r))) {
    merged.nostrRelays = [...(DEFAULT_SETTINGS.nostrRelays ?? [])]
    console.info('loadSettings: legacy default relay list upgraded')
  }
  if (JSON.stringify(saved) !== JSON.stringify(merged)) await setJson(KEYS.SETTINGS, merged)
  return merged
}

export async function saveSettings(settings: AppSettings): Promise<void> {
  return setJson(KEYS.SETTINGS, normalizeSettings(settings))
}

// ============================================================
// コンタクト
//
// 2026-08-15: loadContacts/saveContacts を削除。
// 唯一の呼び出し元だった stores/contacts.ts (relation: friend/following/
// blocked 方式) はどこからもimportされておらず到達不能だった。
// 実際に使われているのは stores/conversations.ts の followTimestamps 方式で、
// そちらは Preferences の 'immunechat_contacts' キーを直接読み書きする。
// 保存キーが別(こちらは 'contacts')なのでデータ衝突は起きていなかったが、
// 「コンタクトの持ち方が2系統ある」状態自体が読み手を誤らせるため整理した。
// 既存端末の 'contacts' キーに残る旧データは参照されないまま残置される
// (削除すると、万一この版を巻き戻したときに復元できなくなるため)。
// ============================================================

// ============================================================
// 会話一覧
// ============================================================

// 2026-07-19: 会話・メッセージの保存先をSQLite(NativeDbプラグイン)へ移行。
// ensureDb()がfalseの場合(Web・DB初期化失敗)は従来のPreferencesを使う。
// 旧データはensureDb()内で2段階コミット移行される(db.ts参照)。

export async function loadConversations(): Promise<Conversation[]> {
  if (await ensureDb()) {
    try { return await dbLoadConversations() }
    catch (e) { console.error('loadConversations(db) failed, falling back', e) }
  }
  return (await getJson<Conversation[]>(KEYS.CONVERSATIONS)) ?? []
}

/** Part of the stored history could not be read; absence from memory proves nothing. */
export const historyIncomplete = dbHistoryIncomplete

export async function saveConversations(conversations: Conversation[]): Promise<void> {
  if (await ensureDb()) {
    try { return await dbSaveConversations(conversations) }
    catch (e) { console.error('saveConversations(db) failed, falling back', e) }
  }
  return setJson(KEYS.CONVERSATIONS, conversations)
}

// ============================================================
// メッセージ（会話ごとに分けて保存）
// ============================================================

export async function loadMessages(conversationId: string, limit?: number): Promise<Message[]> {
  if (await ensureDb()) {
    try { return await dbLoadMessages(conversationId, limit) }
    catch (e) { console.error('loadMessages(db) failed, falling back', e) }
  }
  const all = (await getJson<Message[]>(KEYS.MESSAGES_PREFIX + conversationId)) ?? []
  return limit ? all.slice(-limit) : all
}

export async function saveMessages(conversationId: string, messages: Message[]): Promise<void> {
  if (await ensureDb()) {
    try { return await dbSaveMessages(conversationId, messages) }
    catch (e) { console.error('saveMessages(db) failed, falling back', e) }
  }
  return setJson(KEYS.MESSAGES_PREFIX + conversationId, messages)
}

export async function appendMessage(conversationId: string, message: Message): Promise<void> {
  if (await ensureDb()) {
    try { return await dbAppendMessage(conversationId, message) }
    catch (e) { console.error('appendMessage(db) failed, falling back', e) }
  }
  const messages = (await getJson<Message[]>(KEYS.MESSAGES_PREFIX + conversationId)) ?? []
  messages.push(message)
  // 最新1000件のみ保持
  const trimmed = messages.slice(-1000)
  return setJson(KEYS.MESSAGES_PREFIX + conversationId, trimmed)
}

// ============================================================
// エクスポート（Markdown形式）
// ============================================================

export async function exportConversationAsMarkdown(
  conversationId: string,
  peerHandle: string,
  myHandle: string
): Promise<string> {
  const messages = await loadMessages(conversationId)
  const lines = [
    `# ImmuneChat - ${peerHandle} との会話`,
    `エクスポート日時: ${new Date().toLocaleString()}`,
    '',
    '---',
    '',
  ]
  for (const msg of messages) {
    const sender = msg.senderPubkey === peerHandle ? peerHandle : myHandle
    const date = new Date(msg.createdAt).toLocaleString()
    lines.push(`**${sender}** (${date})`)
    lines.push('')
    lines.push(msg.content)
    lines.push('')
    lines.push('---')
    lines.push('')
  }
  return lines.join('\n')
}

