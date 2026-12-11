import { Capacitor, registerPlugin } from '@capacitor/core'

// ── 型定義 ────────────────────────────────────────────────

export interface WifiAwareAvailableResult {
  available: boolean
  /** false when the device has no Wi-Fi Aware hardware at all (it will never become available). */
  supported?: boolean
  reason?: string
}

export interface WifiAwareAvailabilityChangedEvent extends WifiAwareAvailableResult {}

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
  /** ACK/NACKなどの小さい制御メッセージ。ファイル転送中も送信を許可する。 */
  control?: boolean
}

export interface WifiAwareNetworkOptions {
  /** TCP接続を確立したいpeerId */
  peerId: string
}

export interface WifiAwareStartOptions {
  /** 自分自身のpeerId（相手に通知される） */
  peerId: string
  /** NAN SSIに同梱する最小プロフィール（任意、旧版は無視） */
  handle?: string
  displayName?: string
}

// ── イベントペイロード型 ──────────────────────────────────

export interface PeerDiscoveredEvent {
  peerId: string
  /** SSI v2で取得できた場合のみ設定 */
  handle?: string
  displayName?: string
  profileVersion?: number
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
  /** チャット層の元メッセージID。配達ACKはこのIDへ返す。 */
  messageId: string
  fileName: string
  mimeType: string
  size: number
  /** v1互換経路のみ。v2添付はファイル本体をBridgeへ渡さない。 */
  data?: string
  /** v2: Androidアプリ内に確定保存された検証済みファイル */
  localPath?: string
  contentUri?: string
  sha256?: string
  protocolVersion?: number
}

/** file_meta受信(受信側がacceptFileを呼ぶとハンドシェイクが進む) */
export interface FileOfferEvent {
  peerId: string
  gid: string
  messageId: string
  fileName: string
  mimeType: string
  size: number
  sha256?: string
  protocolVersion?: number
}

export interface PickedAttachment {
  uri: string
  fileName: string
  mimeType: string
  size: number
  sha256: string
}

export interface FileSentEvent {
  peerId: string
  gid: string
  messageId: string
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
    /** JS側で先に発行する転送ID。明示キャンセルに使用する。 */
    gid: string
    /** チャット層の論理メッセージID。gidとは分離して維持する。 */
    messageId: string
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
   * 二段階送信(1/2): 小さい file_meta だけをNANで送り、相手の
   * file_acceptを待つ。大きいbase64はまだNative Bridgeへ渡さない。
   */
  prepareFile(options: {
    peerId: string
    gid: string
    messageId: string
    fileName: string
    mimeType: string
    size: number
    psk: string
    srcPubkey: string
  }): Promise<WifiAwareStatusResult>

  /** 二段階送信(2/2): accept済み転送へ実データを渡してDataPathを開始する。 */
  sendPreparedFile(options: {
    gid: string
    data: string
  }): Promise<WifiAwareStatusResult>

  /** Androidのファイル選択UIを開き、URIとメタデータだけを返す。 */
  pickAttachment(): Promise<PickedAttachment>

  /**
   * Phase 2添付。ファイル本体はcontent:// URIからNativeで読み、
   * AES-256-GCMで暗号化してTCPへストリーミングする。
   */
  sendAttachment(options: {
    peerId: string
    gid: string
    uri: string
    fileName: string
    mimeType: string
    size: number
    sha256: string
    psk: string
    fileKey: string
    srcPubkey: string
  }): Promise<WifiAwareStatusResult>

  /** 検証済み受信ファイルを利用者が選んだ場所へ保存する。 */
  saveReceivedFile(options: {
    localPath: string
    fileName: string
    mimeType: string
  }): Promise<{ uri: string }>

  /** Native側のセッション・キュー・転送状態をログへ添付する。 */
  getInteractiveState(): Promise<{ interactive: boolean }>
  getDiagnostics(): Promise<Record<string, unknown>>

  /**
   * 受信側: fileOfferイベントを受けて転送を承諾する。
   * Initiatorとして DataPath を確立しTCP受信、完了時にfileReceivedが発火。
   */
  acceptFile(options: {
    peerId: string
    gid: string
    messageId: string
    psk: string
    expectedSize: number
    attachmentV2?: boolean
    fileName?: string
    mimeType?: string
    sha256?: string
    fileKey?: string
    srcPubkey?: string
  }): Promise<WifiAwareStatusResult>

  /** 受信できないfileOfferへ理由を即時返し、送信側の45秒待ちを解除する。 */
  rejectFile(options: {
    peerId: string
    gid: string
    reason: 'not_followed' | 'invalid_offer' | 'blocked' | 'peer_busy' | string
  }): Promise<{ status: 'rejected'; gid: string }>

  /** 進行中の転送をNetworkCallback/ServerSocketごと明示的に中止する。 */
  cancelFile(options: {
    gid: string
    reason?: string
    peerId?: string
    fileKey?: string
    notifyPeer?: boolean
  }): Promise<{ status: 'cancelled' | 'not_found' | 'complete'; gid: string; notification?: string }>

  getFileTransferStatus(options: { peerId: string }): Promise<{ busy: boolean }>

  addListener(event: 'fileCancel', listenerFunc: (data: {
    gid: string; peerId: string; auth: string
  }) => void): Promise<{ remove: () => void }>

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

  /** OSによるWi-Fi Aware可用性の変化。false時は既存Session/PeerHandleが無効。 */
  addListener(
    event: 'availabilityChanged',
    listenerFunc: (data: WifiAwareAvailabilityChangedEvent) => void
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
      transferred?: number; total?: number
    }) => void
  ): Promise<{ remove: () => void }>

  /** 計測専用。nativeElapsedMsはAndroid起動からの単調時刻で、JSのmonoMsとは原点が異なる。 */
  addListener(
    event: 'fileDiagnostic',
    listenerFunc: (data: {
      gid: string; peerId: string; stage: string; direction: string
      nativeTs: number; nativeElapsedMs: number; detail: string
    }) => void
  ): Promise<{ remove: () => void }>

  /** 指定ピアのPeerHandleが尽きた。capabilityマップをfalseに戻すこと。
   *  これを無視すると、JSは送れないピアにWiFi Awareを選び続ける。 */
  addListener(
    event: 'peerHandleLost',
    listenerFunc: (data: { peerId: string }) => void
  ): Promise<{ remove: () => void }>

}

// ── プラグイン登録 ────────────────────────────────────────

const NativeWifiAware = registerPlugin<WifiAwarePlugin>('WifiAware', {
  // Webフォールバック（実機のみ対応、ブラウザでは常に unavailable を返す）
  web: {
    isAvailable: async () => ({ available: false, reason: 'web_not_supported' }),
    startPublish: async () => { throw new Error('WiFi Aware is not available on web') },
    startSubscribe: async () => { throw new Error('WiFi Aware is not available on web') },
    rejectFile: async (options: any) => ({ status: 'rejected', gid: options?.gid ?? '' }),
    sendMessage: async () => { throw new Error('WiFi Aware is not available on web') },
    sendFile: async () => { throw new Error('WiFi Aware is not available on web') },
    pickAttachment: async () => { throw new Error('Native file picker is not available on web') },
    sendAttachment: async () => { throw new Error('WiFi Aware is not available on web') },
    saveReceivedFile: async () => { throw new Error('Native file save is not available on web') },
    acceptFile: async () => { throw new Error('WiFi Aware is not available on web') },
    getFileTransferStatus: async () => ({ busy: false }),
    cancelFile: async () => { throw new Error('WiFi Aware is not available on web') },
    stopSession: async () => ({ status: 'stopped' }),
    addListener: async () => ({ remove: () => {} }),
  },
})

// Live and persisted events share the same handlers. Remove a durable row only after
// the application handler has completed its database write successfully.
const localHandlers = new Map<string, Set<(data: any) => any>>()
export const WifiAware: WifiAwarePlugin = new Proxy(NativeWifiAware, {
  get(target, property) {
    if (property !== 'addListener') return Reflect.get(target, property)
    return async (name: string, listener: (data: any) => any) => {
      let set = localHandlers.get(name)
      if (!set) { set = new Set(); localHandlers.set(name,set) }
      set.add(listener)
      const subscription = await (target.addListener as any)(name,listener)
      return { remove: () => { set!.delete(listener); return subscription.remove() } }
    }
  },
})
let draining = false
let again = false
export async function drainLocalEvents(): Promise<void> {
  if (Capacitor.getPlatform() !== 'android') return
  if (draining) { again = true; return }
  draining = true
  try {
    do {
      again = false
      const { events } = await (NativeWifiAware as any).drainLocalEvents()
      let imported = 0
      for (const event of events ?? []) {
        const handlers = localHandlers.get(event.name)
        if (!handlers?.size) continue
        if (!event.eventId) {
          // Route a notification tap before presenting its consent dialog.
          if (event.name === 'fileNotificationOpened') {
            for (const h of handlers) await h(event.data)
          } else {
            // A consent dialog must not block text receipt import.
            for (const h of handlers) void Promise.resolve(h(event.data)).catch(console.warn)
          }
          continue
        }
        for (const h of handlers) await h(event.data)
        await (NativeWifiAware as any).acknowledgeLocalEvent({eventId:event.eventId})
        imported++
      }
      if (imported >= 16) again = true
    } while (again)
  } finally { draining = false }
}
let pumpStarted = false
export async function startLocalEventPump() {
  if (Capacitor.getPlatform() !== 'android' || pumpStarted) return
  pumpStarted = true
  await (NativeWifiAware.addListener as any)('localEventsAvailable', () => { void drainLocalEvents().catch(console.warn) })
  const { App } = await import('@capacitor/app')
  await App.addListener('appStateChange', ({isActive}) => { if(isActive) void drainLocalEvents().catch(console.warn) })
  await drainLocalEvents()
}

