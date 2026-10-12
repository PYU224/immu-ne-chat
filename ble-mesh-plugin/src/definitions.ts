import type { PluginListenerHandle } from '@capacitor/core'

/**
 * ImmuneChat BLE Mesh Plugin
 * Android専用 - BLEによるピア発見と多段メッシュリレー（最大3ホップ）
 */

export type MeshMessageType = 'announce' | 'message' | 'wd_invite'

/** BLEメッシュで送受信するメッセージ */
export interface MeshMessage {
  /** 一意なメッセージID（ループ防止） */
  msgId: string
  /** 残りホップ数（最大3、リレー毎に-1） */
  ttl: number
  type: MeshMessageType
  /** 送信元の公開鍵（Nostr pubkey hex） */
  srcPubkey: string
  /** 宛先の公開鍵（nullはブロードキャスト） */
  dstPubkey: string | null
  /** Base64エンコードされたペイロード */
  payload: string
}

/** 発見されたピアの情報 */
export interface DiscoveredPeer {
  /** BLEデバイスアドレス */
  deviceAddress: string
  /** 公開鍵（アナウンスを受信した場合のみ） */
  pubkey?: string
  handle?: string
  displayName?: string
  /** 信号強度 dBm（距離推定に使用） */
  rssi: number
  /** 直接接続かリレー経由か */
  reachability: 'direct' | 'relayed'
  /** リレー経由の場合、中継デバイスのアドレス */
  relayAddress?: string
  discoveredAt: number
}

export interface InitializeOptions {
  /** 自分の公開鍵 */
  pubkey: string
  handle: string
  displayName: string
  /** アナウンス間隔（ms） デフォルト30000 */
  announceInterval?: number
  /** 最大ホップ数 デフォルト3 */
  maxHops?: number
}

export interface StartResult {
  success: boolean
}

export interface SendOptions {
  /** 宛先デバイスアドレス（直接接続） */
  deviceAddress: string
  message: MeshMessage
}

export interface BroadcastOptions {
  message: MeshMessage
}

export interface PermissionStatus {
  bluetooth: 'granted' | 'denied' | 'prompt'
  location: 'granted' | 'denied' | 'prompt'
}

// イベントペイロード
export interface PeerFoundEvent {
  peer: DiscoveredPeer
}
export interface PeerLostEvent {
  deviceAddress: string
  pubkey?: string
}
export interface RSSIUpdatedEvent {
  deviceAddress: string
  pubkey?: string
  rssi: number
}
export interface MessageReceivedEvent {
  message: MeshMessage
  /** 受信した経路（直接 or リレー） */
  fromAddress: string
  /** リレー経由の場合のホップ数 */
  hopCount: number
}

export interface PendingMessageEntry extends MessageReceivedEvent {
  wireId: string
  receivedAt: number
}

export interface BleMeshPlugin {
  sendConnectionControl(options: { message: MeshMessage; replyAddress?: string }): Promise<void>
  setAppLanguage(options: { language: 'en' | 'ja' }): Promise<void>
  getBackgroundDiagnostics(): Promise<Record<string, unknown>>
  clearBackgroundDiagnostics(): Promise<void>
  getPendingMessages(): Promise<{ messages: PendingMessageEntry[] }>
  acknowledgePendingMessage(options: { wireId: string }): Promise<{ removed: boolean }>
  /** 権限を確認 */
  startForegroundService(): Promise<void>
  stopForegroundService(): Promise<void>
  checkPermissions(): Promise<PermissionStatus>
  /** 権限をリクエスト */
  requestPermissions(): Promise<PermissionStatus>
  /** プラグインを初期化 */
  initialize(options: InitializeOptions): Promise<void>
  /** BLEメッシュを開始（アドバタイズ＋スキャン） */
  start(): Promise<StartResult>
  requestDiscovery(): Promise<StartResult>
  /** BLEメッシュを停止 */
  stop(): Promise<void>
  /** 特定デバイスにメッセージ送信（GATT Write） */
  send(options: SendOptions): Promise<void>
  /** 全接続デバイスにブロードキャスト */
  broadcast(options: BroadcastOptions): Promise<void>
  /** 接続済みピア一覧取得（距離順） */
  getConnectedPeers(): Promise<{ peers: DiscoveredPeer[] }>

  addListener(eventName: 'peerFound', listenerFunc: (event: PeerFoundEvent) => void): Promise<{ remove: () => void }>
  addListener(eventName: 'peerLost', listenerFunc: (event: PeerLostEvent) => void): Promise<{ remove: () => void }>
  addListener(eventName: 'rssiUpdated', listenerFunc: (event: RSSIUpdatedEvent) => void): Promise<{ remove: () => void }>
  addListener(eventName: 'messageReceived', listenerFunc: (event: MessageReceivedEvent) => void): Promise<{ remove: () => void }>
  addListener(eventName: 'wifiDirectMessage', listenerFunc: (event: WifiDirectMessageEvent) => void): Promise<{ remove: () => void }>
  addListener(eventName: 'fileSendProgress',
    listenerFunc: (data: { transferId: string; sent: number; total: number }) => void
  ): Promise<PluginListenerHandle>
  addListener(eventName: 'fileReceived',
    listenerFunc: (data: { transferId: string; fileName: string; mimeType: string; data: string }) => void
  ): Promise<PluginListenerHandle>
  addListener(eventName: 'fileSendProgress',
    listenerFunc: (data: { transferId: string; sent: number; total: number }) => void
  ): Promise<PluginListenerHandle>
  addListener(eventName: 'fileReceived',
    listenerFunc: (data: { transferId: string; fileName: string; mimeType: string; data: string }) => void
  ): Promise<PluginListenerHandle>
  addListener(eventName: 'wifiDirectPeerConnected', listenerFunc: (event: WifiDirectConnectedEvent) => void): Promise<{ remove: () => void }>
  addListener(eventName: 'wifiDirectPeerDisconnected', listenerFunc: (event: { pubkey: string }) => void): Promise<{ remove: () => void }>
  addListener(eventName: 'wifiDirectAddressReady', listenerFunc: (event: { address: string }) => void): Promise<{ remove: () => void }>
  removeAllListeners(): Promise<void>

  // ── WiFi Direct メソッド ──
  sendFileViaWifiDirect(options: {
    dstPubkey: string
    transferId: string
    fileName: string
    mimeType: string
    data: string
  }): Promise<void>
  wifiDirectConnect(options: WifiDirectConnectOptions): Promise<void>
  wifiDirectSend(options: WifiDirectSendOptions): Promise<void>
  wifiDirectDisconnect(options: { peerPubkey: string }): Promise<void>
  isWifiDirectConnected(options: { peerPubkey: string }): Promise<{ connected: boolean }>
}


// ── WiFi Direct ────────────────────────────────────────────────────────────

export interface WifiDirectConnectOptions {
  /** 相手の WiFi Direct MAC アドレス（BLE wd_invite から取得） */
  wdAddress: string
  /** 相手の Nostr 公開鍵 */
  peerPubkey: string
}

export interface WifiDirectSendOptions {
  dstPubkey: string
  message: MeshMessage
}

export interface WifiDirectConnectedEvent {
  pubkey: string
  isGroupOwner: boolean
}

export interface WifiDirectMessageEvent {
  message: MeshMessage
  fromPubkey: string
}

