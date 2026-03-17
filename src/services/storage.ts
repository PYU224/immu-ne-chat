/**
 * storage.ts
 * Capacitor Preferences を使ったローカル永続化
 * メッセージ・コンタクト・設定・アカウントを管理
 */
import { Preferences } from '@capacitor/preferences'
import type { Account, Message, Contact, Conversation, AppSettings } from '@/types'

// キー定数
const KEYS = {
  ACCOUNT: 'account',
  SETTINGS: 'settings',
  CONTACTS: 'contacts',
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

export async function loadAccount(): Promise<Account | null> {
  return getJson<Account>(KEYS.ACCOUNT)
}

export async function saveAccount(account: Account): Promise<void> {
  return setJson(KEYS.ACCOUNT, account)
}

export async function deleteAccount(): Promise<void> {
  // アカウント削除時は全データも消去
  await Preferences.clear()
}

// ============================================================
// 設定
// ============================================================

export const DEFAULT_SETTINGS: AppSettings = {
  language: 'ja',
  theme: 'system',
  darkMode: false,
  nostrDiscoveryRadius: 10,
  discoveryRangeKm: 0.15,
  nostrRelays: [
    'wss://relay.damus.io',
    'wss://nos.lol',
    'wss://relay.nostr.band',
    'wss://nostr.mom',
    'wss://relay.snort.social',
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
}

export async function loadSettings(): Promise<AppSettings> {
  const saved = await getJson<Partial<AppSettings>>(KEYS.SETTINGS)
  return { ...DEFAULT_SETTINGS, ...saved }
}

export async function saveSettings(settings: AppSettings): Promise<void> {
  return setJson(KEYS.SETTINGS, settings)
}

// ============================================================
// コンタクト
// ============================================================

export async function loadContacts(): Promise<Contact[]> {
  return (await getJson<Contact[]>(KEYS.CONTACTS)) ?? []
}

export async function saveContacts(contacts: Contact[]): Promise<void> {
  return setJson(KEYS.CONTACTS, contacts)
}

// ============================================================
// 会話一覧
// ============================================================

export async function loadConversations(): Promise<Conversation[]> {
  return (await getJson<Conversation[]>(KEYS.CONVERSATIONS)) ?? []
}

export async function saveConversations(conversations: Conversation[]): Promise<void> {
  return setJson(KEYS.CONVERSATIONS, conversations)
}

// ============================================================
// メッセージ（会話ごとに分けて保存）
// ============================================================

export async function loadMessages(conversationId: string): Promise<Message[]> {
  return (await getJson<Message[]>(KEYS.MESSAGES_PREFIX + conversationId)) ?? []
}

export async function saveMessages(conversationId: string, messages: Message[]): Promise<void> {
  return setJson(KEYS.MESSAGES_PREFIX + conversationId, messages)
}

export async function appendMessage(conversationId: string, message: Message): Promise<void> {
  const messages = await loadMessages(conversationId)
  messages.push(message)
  // 最新1000件のみ保持
  const trimmed = messages.slice(-1000)
  return saveMessages(conversationId, trimmed)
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
