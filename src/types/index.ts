// ============================================================
// ImmuneChat 型定義
// ============================================================

export type InternalID = string
export type ExternalHandle = string

export interface Account {
  privateKey: string
  publicKey: InternalID
  handle: ExternalHandle
  displayName: string
  avatar?: string
  avatarUri?: string   // avatar のエイリアス
  bio?: string
  createdAt: number
  /** Seconds. When handle, display name or avatar last changed; dates the local profile proof. */
  profileUpdatedAt?: number
}

// --- ピアプロフィール ---
export interface PeerProfile {
  /** Untrusted relay hints for locating signed NIP-17 inbox metadata. */
  relayHints?: string[]
  publicKey: InternalID
  handle: ExternalHandle
  displayName: string
  avatarUri?: string
  bio?: string
  nip05?: string
  rssi?: number          // BLE RSSI（PeerProfilePage表示用）
  geohash?: string | null
  lastSeen?: number
  /** created_at (seconds) of the signed kind 0 this profile came from. */
  profileUpdatedAt?: number
  following?: boolean
  blocked?: boolean
}

// --- メッセージ ---
export type MessageStatus = 'sending' | 'sent' | 'delivered' | 'failed' | 'retracted' | 'pending' | 'cancelled'
// 'wifi-direct' と 'wifidirect' 両方受け付ける
export type TransportType = 'nostr' | 'ble' | 'wifi-direct' | 'wifidirect' | 'wifiaware'
export type MessageTransport = TransportType

export interface Message {
  id: string
  senderPubkey: InternalID
  senderPublicKey?: InternalID  // エイリアス
  recipientPubkey: InternalID
  recipientPublicKey?: InternalID  // エイリアス
  conversationId?: string
  content: string
  attachments?: Attachment[]
  read?: boolean
  transport: TransportType
  status: MessageStatus
  createdAt: number
  readAt?: number
}

export interface Attachment {
  id: string
  type: 'image' | 'video' | 'file'
  localPath: string
  uri?: string       // localPath のエイリアス
  fileName: string
  name?: string      // fileName のエイリアス
  mimeType: string
  size: number
  /** Phase 2: 転送単位IDと検証済みSHA-256。 */
  transferId?: string
  sha256?: string
  /** The app-owned received body has been removed; history remains. */
  localDeleted?: boolean
  sourceUri?: string
  contentUri?: string
  transferState?: 'offered' | 'accepted' | 'transferring' | 'complete' | 'failed' | 'cancelled'
  progress?: number
  error?: string
}

// --- コンタクト ---
export type ContactRelation = 'friend' | 'following' | 'blocked'

export interface Contact {
  pubkey: InternalID
  handle: ExternalHandle
  displayName: string
  avatar?: string
  bio?: string
  relation: ContactRelation
  lastRssi?: number
  lastSeen?: TransportType
  lastSeenAt?: number
  addedAt: number
}

// --- 近接ピア ---
export interface NearbyPeer {
  peerId: string
  pubkey?: InternalID
  publicKey?: InternalID   // pubkey のエイリアス（DiscoveryPage互換）
  handle?: ExternalHandle
  displayName?: string
  avatar?: string
  rssi?: number
  geohashDistance?: number
  geohashPrecision?: number | null
  estimatedDistanceMeters?: number | null
  profile?: PeerProfile    // フラット化プロフィールキャッシュ
  transport: TransportType
  discoveredAt: number
}

// --- 会話 ---
export interface Conversation {
  id: string
  peerPubkey: InternalID          // 正規フィールド
  peerPublicKey?: InternalID      // エイリアス（後方互換）
  peerProfile?: PeerProfile | null
  lastMessage?: Message | null
  unreadCount: number
  createdAt: number
  updatedAt: number
}

// --- エクスポート ---
export type ExportFormat = 'markdown' | 'html'

// --- 設定 ---
export type Language = 'ja' | 'en'
export type Theme = 'dark' | 'light' | 'system'
export type NostrDiscoveryRadius = 5 | 10 | 20 | 40
/**
 * 通信経路ポリシー。
 * auto/local-only は利用者向け、単一経路モードは問題切り分け用。
 */
export type TransportMode =
  | 'auto'
  | 'local-only'
  | 'ble-only'
  | 'wifi-aware-only'
  | 'nostr-only'

export interface AppSettings {
  language: Language
  theme: Theme
  darkMode?: boolean
  nostrDiscoveryRadius: NostrDiscoveryRadius
  discoveryRangeKm?: number
  nostrRelays?: string[]
  torProxyHost?: string
  torProxyPort?: number
  torSocksHost?: string
  torSocksPort?: number
  torEnabled: boolean
  notificationsEnabled: boolean
  connectionNotificationsEnabled?: boolean   // 接続リクエスト通知（デフォルトtrue）
  messageNotificationsEnabled?: boolean      // 新着メッセージ通知（デフォルトtrue）
  wifiDirectAutoConnect: boolean
  logRetentionDays?: number
  messageRetractHours?: number               // メッセージ取り消し可能時間（デフォルト1h）
  deviceSyncInterval?: 'off' | '1h' | '6h' | '1d'  // 同一アカウント端末間の自動同期間隔
  ogpAutoPreview?: boolean                   // リンクプレビュー自動表示（デフォルトtrue）
  messagePendingHours?: number | null        // 保留メッセージ保持時間(null=無期限, 0=保留なし)
  transportMode?: TransportMode              // 通信経路。既定はauto
}


