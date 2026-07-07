import { ref, onUnmounted } from 'vue'
import {
  WifiAware,
  type MessageReceivedEvent,
  type PeerDiscoveredEvent,
  type NetworkAvailableEvent,
  type NetworkLostEvent,
  type FileReceivedEvent,
} from '@/plugins/WifiAware'
import { debugLogger } from '@/services/debugLogger'

// ── チャンク設定 ───────────────────────────────────────────────
// NAN Message の上限は 255 バイト。
// JSONラッパー（_mid/_via/_i/_t）のオーバーヘッドは約100B なので
// コンテンツに使えるバイトは 155B。安全マージンを引いて 145B。
const CHUNK_CONTENT_BYTES = 145

// ── 型定義 ──────────────────────────────────────────────────────
interface ChunkPacket {
  _mid: string   // メッセージID（全チャンク共通）
  _via: string
  _src: string   // 送信者のpubkey（WiFi Aware受信時のpeerId逆引き用）
  _i:   number   // チャンクインデックス (0始まり)
  _t:   number   // 総チャンク数
  content: string
}

interface ChunkBuffer {
  total:     number
  received:  Map<number, string>  // index → content
  arrivedAt: number               // 最初のチャンク受信時刻（タイムアウト検出用）
}

// ── 重複排除セット ───────────────────────────────────────────────
const seenMids = new Set<string>()

// ── コールバック型 ───────────────────────────────────────────────
export type FileReceivedCallback  = (event: FileReceivedEvent) => void
export type TextMessageCallback   = (event: MessageReceivedEvent) => void
export type SendFailedCallback    = (mid: string, peerId: string) => void

// ── composable ────────────────────────────────────────────────────

export function useWifiAware() {

  // ── 状態 ────────────────────────────────────────────────────────
  const isAvailable   = ref(false)
  const isPublishing  = ref(false)
  const isSubscribing = ref(false)
  const peers         = ref<string[]>([])
  const messages      = ref<MessageReceivedEvent[]>([])
  const tcpPort       = ref<number | null>(null)
  const error         = ref<string | null>(null)

  // チャンク受信バッファ: messageId → ChunkBuffer
  const chunkBuffers     = new Map<string, ChunkBuffer>()
  const CHUNK_TIMEOUT_MS = 60_000   // 不完全バッファのタイムアウト

  let onFileReceived: FileReceivedCallback  | null = null
  let onTextMessage:  TextMessageCallback   | null = null
  let onSendFailed:   SendFailedCallback    | null = null

  const listeners:       Array<{ remove: () => void }> = []
  const pendingDataPaths = new Set<string>()

  // ── チャンク分割 ─────────────────────────────────────────────────
  // UTF-8 文字境界を意識してバイト上限内に収める
  function _splitIntoChunks(text: string, maxBytes: number): string[] {
    const encoder = new TextEncoder()
    const chunks: string[] = []
    let current = ''

    for (const char of text) {
      const candidate = current + char
      if (encoder.encode(candidate).length > maxBytes) {
        if (current) chunks.push(current)
        current = char
      } else {
        current = candidate
      }
    }
    if (current) chunks.push(current)
    return chunks
  }

  // ── チャンク再組み立て ───────────────────────────────────────────
  // 全チャンク揃ったら結合文字列を返す。揃っていなければ null。
  function _tryAssemble(mid: string): string | null {
    const buf = chunkBuffers.get(mid)
    if (!buf || buf.received.size < buf.total) return null

    const parts: string[] = []
    for (let i = 0; i < buf.total; i++) {
      const part = buf.received.get(i)
      if (part === undefined) return null
      parts.push(part)
    }

    chunkBuffers.delete(mid)
    return parts.join('')
  }

  // ── 期限切れバッファ掃除 ─────────────────────────────────────────
  function _pruneChunkBuffers() {
    const now = Date.now()
    for (const [mid, buf] of chunkBuffers) {
      if (now - buf.arrivedAt > CHUNK_TIMEOUT_MS) {
        debugLogger.warn('WIFI_AWARE',
          `Chunk timeout: mid=${mid.slice(0, 8)} got ${buf.received.size}/${buf.total}`)
        chunkBuffers.delete(mid)
      }
    }
  }

  // ── デバイス対応チェック ──────────────────────────────────────────
  async function checkAvailability(): Promise<boolean> {
    try {
      const result = await WifiAware.isAvailable()
      isAvailable.value = result.available
      return result.available
    } catch (e) {
      isAvailable.value = false
      error.value = String(e)
      return false
    }
  }

  // ── Publish 開始 ──────────────────────────────────────────────────
  async function startPublish(peerId: string) {
    error.value = null
    try {
      await WifiAware.startPublish({ peerId })
      isPublishing.value = true
      await _attachListeners()
    } catch (e) {
      error.value = String(e)
      isPublishing.value = false
    }
  }

  // ── Subscribe 開始 ────────────────────────────────────────────────
  async function startSubscribe(peerId: string) {
    error.value = null
    try {
      await WifiAware.startSubscribe({ peerId })
      isSubscribing.value = true
      await _attachListeners()
    } catch (e) {
      error.value = String(e)
      isSubscribing.value = false
    }
  }

  // ── メッセージ送信（自動チャンク分割） ───────────────────────────
  // 145B以下 → 1パケット送信
  // 145Bより大きい → 自動でチャンク分割して連続送信
  //
  // チャンクパケットフォーマット:
  //   { _mid, _via, _i, _t, content }
  //   _mid: メッセージID（全チャンク共通）
  //   _i  : チャンクインデックス (0始まり)
  //   _t  : 総チャンク数
  async function sendMessage(peerId: string, data: string, mid?: string, myPeerId?: string): Promise<void> {
    error.value = null
    const msgId  = mid ?? crypto.randomUUID()
    const chunks = _splitIntoChunks(data, CHUNK_CONTENT_BYTES)
    const total  = chunks.length

    debugLogger.info('WIFI_AWARE',
      `sendMessage → ${peerId.slice(0, 16)} chunks=${total} mid=${msgId.slice(0, 8)}`,
      `totalBytes=${new TextEncoder().encode(data).length}B`)

    for (let i = 0; i < total; i++) {
      const packet: ChunkPacket = {
        _mid: msgId, _via: 'aware', _src: myPeerId ?? '', _i: i, _t: total, content: chunks[i],
      }

      try {
        // チャンクIDを mid として渡す（Kotlin側の messageSendFailed 追跡に使用）
        debugLogger.debug('WIFI_AWARE',
          `chunk[${i+1}/${total}] sending → ${peerId.slice(0,16)}`,
          `mid=${msgId.slice(0,16)} bytes=${JSON.stringify(packet).length}B`)
        await WifiAware.sendMessage({ peerId, data: JSON.stringify(packet), mid: `${msgId}#${i}` })
        debugLogger.debug('WIFI_AWARE', `chunk[${i+1}/${total}] queued OK`)

        // 連続送信時のみフロー制御インターバル（10ms）
        if (total > 1 && i < total - 1) {
          await new Promise(r => setTimeout(r, 10))
        }
      } catch (e) {
        debugLogger.error('WIFI_AWARE', `Chunk ${i}/${total} send failed: ${e}`)
        error.value = String(e)
        throw e
      }
    }
  }

  // ── ファイル送信（TCP Data Path 経由） ───────────────────────────
  async function sendFile(peerId: string, fileName: string, data: string, mimeType: string) {
    error.value = null
    try {
      return await WifiAware.sendFile({ peerId, fileName, data, mimeType })
    } catch (e) {
      error.value = String(e)
      throw e
    }
  }

  // ── TCP用ネットワーク確立（手動呼び出し用） ───────────────────────
  async function requestNetwork(peerId: string) {
    error.value = null
    try {
      return await WifiAware.requestNetwork({ peerId })
    } catch (e) {
      error.value = String(e)
      throw e
    }
  }

  // ── セッション停止 ────────────────────────────────────────────────
  async function stopSession() {
    try {
      await WifiAware.stopSession()
    } finally {
      isPublishing.value  = false
      isSubscribing.value = false
      peers.value         = []
      tcpPort.value       = null
      pendingDataPaths.clear()
      chunkBuffers.clear()
    }
  }

  // ── イベントリスナー登録（内部） ─────────────────────────────────
  async function _attachListeners() {
    if (listeners.length > 0) return

    // peerDiscovered
    const l1 = await WifiAware.addListener('peerDiscovered', (data: PeerDiscoveredEvent) => {
      if (!peers.value.includes(data.peerId)) {
        peers.value.push(data.peerId)
        debugLogger.info('WIFI_AWARE', `Peer discovered: ${data.peerId.slice(0, 16)}`)
      }
    })

    // messageReceived — チャンク再組み立て + file_meta 自動 requestNetwork
    const l2 = await WifiAware.addListener('messageReceived', async (data: MessageReceivedEvent) => {

      let parsed: Record<string, unknown> | null = null
      try { parsed = JSON.parse(data.content) } catch { /* プレーンテキスト */ }

      // ── チャンクパケット ─────────────────────────────────────
      if (parsed && '_i' in parsed && '_t' in parsed && '_mid' in parsed) {
        const pkt = parsed as unknown as ChunkPacket
        const { _mid: msgId, _i: idx, _t: total, content } = pkt

        // チャンク単位の重複排除
        const chunkKey = `${msgId}#${idx}`
        if (seenMids.has(chunkKey)) return
        seenMids.add(chunkKey)

        _pruneChunkBuffers()
        if (!chunkBuffers.has(msgId)) {
          chunkBuffers.set(msgId, { total, received: new Map(), arrivedAt: Date.now() })
        }
        chunkBuffers.get(msgId)!.received.set(idx, content)

        debugLogger.debug('WIFI_AWARE',
          `Chunk ${idx + 1}/${total} mid=${msgId.slice(0, 8)} from=${data.peerId.slice(0, 16)}`)

        const assembled = _tryAssemble(msgId)
        if (assembled === null) return   // まだ揃っていない

        // 組み立て完了後のメッセージID重複排除
        if (seenMids.has(msgId)) return
        seenMids.add(msgId)

        debugLogger.success('WIFI_AWARE', `Assembled ${total} chunks mid=${msgId.slice(0, 8)}`)

        const fullMsg: MessageReceivedEvent = {
          mid: msgId, via: 'aware', content: assembled, peerId: data.peerId,
        }
        messages.value.push(fullMsg)
        onTextMessage?.(fullMsg)
        return
      }

      // ── file_meta（TCP Data Path の予告） ─────────────────────
      if (parsed && parsed['_type'] === 'file_meta') {
        const fromPeerId = data.peerId
        debugLogger.info('WIFI_AWARE', `file_meta from ${fromPeerId.slice(0, 16)}`,
          `file=${parsed['fileName']} size=${parsed['size']}B`)

        if (!pendingDataPaths.has(fromPeerId)) {
          pendingDataPaths.add(fromPeerId)
          try {
            await WifiAware.requestNetwork({ peerId: fromPeerId })
          } catch (e) {
            debugLogger.warn('WIFI_AWARE', `requestNetwork failed: ${e}`)
            pendingDataPaths.delete(fromPeerId)
          }
        }
        return
      }

      // ── 通常テキスト（単一パケット） ──────────────────────────
      if (data.mid && seenMids.has(data.mid)) return
      if (data.mid) seenMids.add(data.mid)
      messages.value.push(data)
      onTextMessage?.(data)
    })

    const l3 = await WifiAware.addListener('networkAvailable', (data: NetworkAvailableEvent) => {
      tcpPort.value = data.port
      pendingDataPaths.delete(data.peerId)
      debugLogger.success('WIFI_AWARE', `Data Path ready port=${data.port}`)
    })

    const l4 = await WifiAware.addListener('networkLost', (data: NetworkLostEvent) => {
      tcpPort.value = null
      pendingDataPaths.delete(data.peerId)
      debugLogger.info('WIFI_AWARE', `Data Path lost peer=${data.peerId.slice(0, 16)}`)
    })

    const l5 = await WifiAware.addListener('networkUnavailable', (data: NetworkLostEvent) => {
      tcpPort.value = null
      pendingDataPaths.delete(data.peerId)
      error.value = 'WiFi Aware network unavailable'
      debugLogger.warn('WIFI_AWARE', `Network unavailable peer=${data.peerId.slice(0, 16)}`)
    })

    const l6 = await WifiAware.addListener('sessionTerminated', () => {
      isPublishing.value  = false
      isSubscribing.value = false
      pendingDataPaths.clear()
      chunkBuffers.clear()
      debugLogger.warn('WIFI_AWARE', 'Session terminated')
    })

    const l7 = await WifiAware.addListener('fileReceived', (data: FileReceivedEvent) => {
      debugLogger.success('WIFI_AWARE', `File received: ${data.fileName} (${data.size}B)`)
      onFileReceived?.(data)
    })

    const l8 = await WifiAware.addListener('messageSendFailed',
      (data: { mid: string; peerId: string; errorCode?: number; reason?: string; elapsedMs?: number; session?: string; peerHandleCount?: number }) => {
        // チャンクIDから元メッセージIDを復元（例: "abc#2" → "abc"）
        const originalMid = data.mid.includes('#') ? data.mid.split('#')[0] : data.mid
        const errCode = data.errorCode != null ? `code=${data.errorCode}` : 'code=unknown'
        const errReason = data.reason ? ` (${data.reason})` : ''
        // errorCodeの意味:
        //   1 = STATUS_NO_OPP (機会なし/相手が応答しない)
        //   2 = STATUS_QUEUE_FULL (送信キュー満杯)
        //   3 = STATUS_UNSPECIFIED (不明なエラー)
        const elapsed = data.elapsedMs != null ? ` elapsed=${data.elapsedMs}ms` : ''
        const session = data.session ? ` session=${data.session}` : ''
        const handles = data.peerHandleCount != null ? ` handles=${data.peerHandleCount}` : ''
        debugLogger.warn('WIFI_AWARE',
          `Send failed ${errCode}${errReason}${elapsed}${session}${handles}`,
          `mid=${originalMid.slice(0, 16)} peer=${data.peerId.slice(0, 16)}`)
        // BLEフォールバックコールバックを呼ぶ
        onSendFailed?.(originalMid, data.peerId)
      }
    )

    listeners.push(l1, l2, l3, l4, l5, l6, l7, l8)
  }

  // ── クリーンアップ ────────────────────────────────────────────────
  onUnmounted(() => {
    listeners.forEach(l => l.remove())
    listeners.length = 0
    stopSession()
  })

  // ── 公開API ───────────────────────────────────────────────────────
  return {
    isAvailable, isPublishing, isSubscribing,
    peers, messages, tcpPort, error,
    setOnFileReceived: (cb: FileReceivedCallback)  => { onFileReceived = cb },
    setOnTextMessage:  (cb: TextMessageCallback)   => { onTextMessage  = cb },
    setOnSendFailed:   (cb: SendFailedCallback)    => { onSendFailed   = cb },
    checkAvailability,
    startPublish,
    startSubscribe,
    sendMessage,
    sendFile,
    requestNetwork,
    stopSession,
  }
}
