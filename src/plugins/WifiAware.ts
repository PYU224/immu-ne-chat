import { registerPlugin } from '@capacitor/core'

// ── 型定義 ────────────────────────────────────────────────

export interface WifiAwareAvailableResult {
  available: boolean
  reason?: string
}

export interface WifiAwareStatusResult {
  status: 'publishing' | 'subscribing' | 'requesting' | 'stopped' | 'sent'
  port?: number
  mid?: string
}

export interface WifiAwareSendOptions {
  /** 送信先のpeerId（発見時に受け取ったID） */
  peerId: string
  /** 送信するメッセージ本文（JSON文字列 or プレーンテキスト） */
  data: string
  /** 重複排除用メッセージID。省略時はKotlin側でUUID生成 */
  mid?: string
}

export interface WifiAwareNetworkOptions {
  /** TCP接続を確立したいpeerId */
  peerId: string
}

export interface WifiAwareStartOptions {
  /** 自分自身のpeerId（相手に通知される） */
  peerId: string
}

// ── イベントペイロード型 ──────────────────────────────────

export interface PeerDiscoveredEvent {
  peerId: string
}

export interface MessageReceivedEvent {
  mid: string
  via: 'aware' | 'ble' | 'nostr'
  content: string
  peerId: string
}

export interface NetworkAvailableEvent {
  peerId: string
  port: number
}

export interface NetworkLostEvent {
  peerId: string
}

// ── プラグインインターフェース ────────────────────────────

export interface WifiAwarePlugin {
  /** WiFi Aware がこのデバイスで使用可能か確認 */
  isAvailable(): Promise<WifiAwareAvailableResult>

  /**
   * Publishを開始（ホスト側）
   * 他デバイスのSubscribeに対して自分を公開する
   */
  startPublish(options: WifiAwareStartOptions): Promise<WifiAwareStatusResult>

  /**
   * Subscribeを開始（発見側）
   * Publishしているデバイスを検出する → peerDiscovered イベントが発火
   */
  startSubscribe(options: WifiAwareStartOptions): Promise<WifiAwareStatusResult>

  /**
   * メッセージ送信
   * _mid/_via ラッパーはKotlin側で付与される
   */
  sendMessage(options: WifiAwareSendOptions): Promise<WifiAwareStatusResult>

  /**
   * TCP用WiFi Awareネットワークを確立（ファイル転送向け）
   * 成功時に networkAvailable イベントが発火
   */
  requestNetwork(options: WifiAwareNetworkOptions): Promise<WifiAwareStatusResult>

  /** セッションをすべて停止・クリーンアップ */
  stopSession(): Promise<WifiAwareStatusResult>

  // ── イベントリスナー ──────────────────────────────────

  /** 新しいピアを発見したとき（Subscribe側で発火） */
  addListener(
    event: 'peerDiscovered',
    listenerFunc: (data: PeerDiscoveredEvent) => void
  ): Promise<{ remove: () => void }>

  /** メッセージを受信したとき */
  addListener(
    event: 'messageReceived',
    listenerFunc: (data: MessageReceivedEvent) => void
  ): Promise<{ remove: () => void }>

  /** TCP用ネットワークが確立されたとき */
  addListener(
    event: 'networkAvailable',
    listenerFunc: (data: NetworkAvailableEvent) => void
  ): Promise<{ remove: () => void }>

  /** TCP用ネットワークが切断されたとき */
  addListener(
    event: 'networkLost',
    listenerFunc: (data: NetworkLostEvent) => void
  ): Promise<{ remove: () => void }>

  /** セッションが予期せず終了したとき */
  addListener(
    event: 'networkUnavailable',
    listenerFunc: (data: NetworkLostEvent) => void
  ): Promise<{ remove: () => void }>

  /** DiscoverySession が終了したとき */
  addListener(
    event: 'sessionTerminated',
    listenerFunc: () => void
  ): Promise<{ remove: () => void }>
}

// ── プラグイン登録 ────────────────────────────────────────

export const WifiAware = registerPlugin<WifiAwarePlugin>('WifiAware', {
  // Webフォールバック（実機のみ対応、ブラウザでは常に unavailable を返す）
  web: {
    isAvailable: async () => ({ available: false, reason: 'web_not_supported' }),
    startPublish: async () => { throw new Error('WiFi Aware is not available on web') },
    startSubscribe: async () => { throw new Error('WiFi Aware is not available on web') },
    sendMessage: async () => { throw new Error('WiFi Aware is not available on web') },
    requestNetwork: async () => { throw new Error('WiFi Aware is not available on web') },
    stopSession: async () => ({ status: 'stopped' }),
    addListener: async () => ({ remove: () => {} }),
  },
})
