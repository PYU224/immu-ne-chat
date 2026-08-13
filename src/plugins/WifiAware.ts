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

export interface FileReceivedEvent {
  peerId: string
  /** 転送単位のグループID(file_metaと対応) */
  gid: string
  fileName: string
  mimeType: string
  size: number
  /** base64(生バイト列)。E2EE経路ではsealされた文字列のバイト列 */
  data: string
}

/** file_meta受信(受信側がacceptFileを呼ぶとハンドシェイクが進む) */
export interface FileOfferEvent {
  peerId: string
  gid: string
  fileName: string
  mimeType: string
  size: number
}

export interface FileSentEvent {
  peerId: string
  gid: string
  size: number
}

export interface FileErrorEvent {
  peerId: string
  gid?: string
  error: string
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

  /** セッションをすべて停止・クリーンアップ */
  stopSession(): Promise<WifiAwareStatusResult>

  /**
   * WiFi Aware TCP Data Path経由でファイルを送信（高速・255B制限なし）。
   * file_meta送信→受信側のacceptFile→DataPath確立→TCP送出まで一括で行う。
   * pskはgetAwarePsk(peerPubkey)で導出したペア固有値を渡す(必須)。
   */
  sendFile(options: {
    peerId: string
    fileName: string
    data: string       // base64 or data:mime;base64,xxx
    mimeType: string
    psk: string
    /** 自分のpubkey(64hex)。file_metaの "s" として送出される。
     *  これが無いと受信側がPeerHandle逆引きに失敗した際、送信元を
     *  peer_<ts> という仮IDとしか認識できず、fileOfferが黙って
     *  拒否されて転送が必ずタイムアウトする(2026-08-06 実測)。 */
    srcPubkey: string
  }): Promise<WifiAwareStatusResult>

  /**
   * 受信側: fileOfferイベントを受けて転送を承諾する。
   * Initiatorとして DataPath を確立しTCP受信、完了時にfileReceivedが発火。
   */
  acceptFile(options: {
    peerId: string
    gid: string
    psk: string
    expectedSize: number
  }): Promise<WifiAwareStatusResult>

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

  /** WiFi Aware メッセージ送信失敗（サイレント失敗の検出） */
  addListener(
    event: 'messageSendFailed',
    listenerFunc: (data: {
      mid: string
      peerId: string
      /** Android NAN errorCode (例: 1=NO_OPP, 2=QUEUE_FULL, 3=UNSPECIFIED) */
      errorCode?: number
      /** エラーの説明文字列 */
      reason?: string
      /** 送信試行から失敗通知までの経過時間(ms) */
      elapsedMs?: number
      /** 送信セッション種別: "pub" | "sub" | "file_meta" */
      session?: string
      /** 失敗時点のPeerHandle数 */
      peerHandleCount?: number
    }) => void
  ): Promise<{ remove: () => void }>

  /** file_meta受信(転送のオファー) */
  addListener(
    event: 'fileOffer',
    listenerFunc: (data: FileOfferEvent) => void
  ): Promise<{ remove: () => void }>

  /** ファイル受信完了 */
  addListener(
    event: 'fileReceived',
    listenerFunc: (data: FileReceivedEvent) => void
  ): Promise<{ remove: () => void }>

  /** ファイル送信完了 */
  addListener(
    event: 'fileSent',
    listenerFunc: (data: FileSentEvent) => void
  ): Promise<{ remove: () => void }>

  /** ファイル転送エラー */
  addListener(
    event: 'fileError',
    listenerFunc: (data: FileErrorEvent) => void
  ): Promise<{ remove: () => void }>

  /** ファイル転送の握手進捗。デバッグ計測用。
   *  stage の遷移で、どの段階で止まったかが一意に決まる。 */
  addListener(
    event: 'fileProgress',
    listenerFunc: (data: {
      gid: string; peerId: string; stage: string; detail?: string
    }) => void
  ): Promise<{ remove: () => void }>

  /** 指定ピアのPeerHandleが尽きた。capabilityマップをfalseに戻すこと。
   *  これを無視すると、JSは送れないピアにWiFi Awareを選び続ける。 */
  addListener(
    event: 'peerHandleLost',
    listenerFunc: (data: { peerId: string }) => void
  ): Promise<{ remove: () => void }>

  /** ネイティブがsubscribeSessionを閉じた。JS側でstartSubscribeし直すこと。
   *  NANのサービス発見は一度マッチすると再発火しないため、
   *  張り直さないとPeerHandleが更新されない。 */
  addListener(
    event: 'rediscoveryNeeded',
    listenerFunc: (data: { peerId: string }) => void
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
    sendFile: async () => { throw new Error('WiFi Aware is not available on web') },
    acceptFile: async () => { throw new Error('WiFi Aware is not available on web') },
    stopSession: async () => ({ status: 'stopped' }),
    addListener: async () => ({ remove: () => {} }),
  },
})
