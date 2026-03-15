import { ref, onUnmounted } from 'vue'
import {
  WifiAware,
  type MessageReceivedEvent,
  type PeerDiscoveredEvent,
  type NetworkAvailableEvent,
  type NetworkLostEvent,
} from '@/plugins/WifiAware'

// ── 重複排除セット（BLE/Nostrと共有する場合はstore側に移す） ──
const seenMids = new Set<string>()

// ── composable ────────────────────────────────────────────

export function useWifiAware() {
  // ── 状態 ─────────────────────────────────────────────
  const isAvailable   = ref(false)
  const isPublishing  = ref(false)
  const isSubscribing = ref(false)
  const peers         = ref<string[]>([])
  const messages      = ref<MessageReceivedEvent[]>([])
  const tcpPort       = ref<number | null>(null)
  const error         = ref<string | null>(null)

  // addListener の戻り値を保持してクリーンアップ用に使う
  const listeners: Array<{ remove: () => void }> = []

  // ── デバイス対応チェック ──────────────────────────────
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

  // ── Publish 開始（ホスト側） ──────────────────────────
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

  // ── Subscribe 開始（発見側） ──────────────────────────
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

  // ── メッセージ送信 ────────────────────────────────────
  async function sendMessage(peerId: string, data: string, mid?: string) {
    error.value = null
    try {
      const result = await WifiAware.sendMessage({ peerId, data, mid })
      return result
    } catch (e) {
      error.value = String(e)
      throw e
    }
  }

  // ── TCP用ネットワーク確立 ─────────────────────────────
  async function requestNetwork(peerId: string) {
    error.value = null
    try {
      const result = await WifiAware.requestNetwork({ peerId })
      return result
    } catch (e) {
      error.value = String(e)
      throw e
    }
  }

  // ── セッション停止 ────────────────────────────────────
  async function stopSession() {
    try {
      await WifiAware.stopSession()
    } finally {
      isPublishing.value  = false
      isSubscribing.value = false
      peers.value         = []
      tcpPort.value       = null
    }
  }

  // ── イベントリスナー登録（内部） ──────────────────────
  async function _attachListeners() {
    // すでに登録済みの場合は重複登録しない
    if (listeners.length > 0) return

    const l1 = await WifiAware.addListener('peerDiscovered', (data: PeerDiscoveredEvent) => {
      if (!peers.value.includes(data.peerId)) {
        peers.value.push(data.peerId)
      }
    })

    const l2 = await WifiAware.addListener('messageReceived', (data: MessageReceivedEvent) => {
      // _mid による重複排除（BLE/Nostrと共通ロジック）
      if (data.mid && seenMids.has(data.mid)) return
      if (data.mid) seenMids.add(data.mid)

      messages.value.push(data)
    })

    const l3 = await WifiAware.addListener('networkAvailable', (data: NetworkAvailableEvent) => {
      tcpPort.value = data.port
    })

    const l4 = await WifiAware.addListener('networkLost', (_data: NetworkLostEvent) => {
      tcpPort.value = null
    })

    const l5 = await WifiAware.addListener('networkUnavailable', (_data: NetworkLostEvent) => {
      tcpPort.value = null
      error.value   = 'WiFi Aware network unavailable'
    })

    const l6 = await WifiAware.addListener('sessionTerminated', () => {
      isPublishing.value  = false
      isSubscribing.value = false
    })

    listeners.push(l1, l2, l3, l4, l5, l6)
  }

  // ── クリーンアップ ────────────────────────────────────
  // コンポーネントのアンマウント時に自動実行される
  onUnmounted(() => {
    listeners.forEach(l => l.remove())
    listeners.length = 0
    stopSession()
  })

  // ── 公開API ───────────────────────────────────────────
  return {
    // 状態
    isAvailable,
    isPublishing,
    isSubscribing,
    peers,
    messages,
    tcpPort,
    error,

    // メソッド
    checkAvailability,
    startPublish,
    startSubscribe,
    sendMessage,
    requestNetwork,
    stopSession,
  }
}
