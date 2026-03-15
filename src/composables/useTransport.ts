/**
 * useTransport.ts
 * BLE / WiFi Aware 自動切り替えトランスポートレイヤー
 *
 * 優先順位:
 *   1. WiFi Aware（対応機・利用可能時）
 *   2. BLE（常に使用可能なフォールバック）
 *   3. Nostr（常時並走する保険トランスポート）
 *
 * 呼び出し側は transport.sendMessage() だけ呼べば良く、
 * どのトランスポートが使われたかを意識しなくて済む。
 */

import { ref, computed } from 'vue'
import { WifiAware } from '@/plugins/WifiAware'
import { bleMessaging } from '@/services/bleMessaging'
import { bleService } from '@/services/bleService'
import { nostrService } from '@/services/nostrService'
import { debugLogger } from '@/services/debugLogger'

// ── 重複排除セット（全トランスポート共通） ────────────────
// bleMessaging.ts の mid と useWifiAware.ts の mid を統合管理
const seenMids = new Set<string>()

export type TransportKind = 'aware' | 'ble' | 'nostr'

export interface TransportMessage {
  mid: string
  fromPubkey: string
  content: string
  transport: TransportKind
  ts: number
}

export interface SendOptions {
  /** 送信先 pubkey */
  dstPubkey: string
  /** BLE到達に使うデバイスアドレス（BLE経由時に必要） */
  deviceAddress?: string
  /** メッセージ本文 */
  content: string
  /** 重複排除用ID（省略時は自動生成） */
  mid?: string
}

// ── composable ────────────────────────────────────────────

export function useTransport() {

  // ── 状態 ─────────────────────────────────────────────
  const activeTransport   = ref<TransportKind>('ble')
  const wifiAwareReady    = ref(false)
  const messages          = ref<TransportMessage[]>([])
  const lastError         = ref<string | null>(null)

  const transportLabel = computed(() => {
    if (wifiAwareReady.value) return 'WiFi Aware + BLE'
    return 'BLE'
  })

  // ── WiFi Aware 対応チェック ───────────────────────────
  // アプリ起動時に1回だけ呼ぶ
  async function initTransport(peerId: string): Promise<void> {
    try {
      const result = await WifiAware.isAvailable()
      if (result.available) {
        // WiFi Aware 対応機: Publish と Subscribe を両方起動
        await WifiAware.startPublish({ peerId })
        await WifiAware.startSubscribe({ peerId })
        wifiAwareReady.value = true
        activeTransport.value = 'aware'
        debugLogger.success('TRANSPORT', 'WiFi Aware ready — using as primary')
        _listenWifiAware()
      } else {
        wifiAwareReady.value = false
        activeTransport.value = 'ble'
        debugLogger.info('TRANSPORT', `WiFi Aware unavailable (${result.reason}) — BLE only`)
      }
    } catch (e) {
      wifiAwareReady.value = false
      activeTransport.value = 'ble'
      debugLogger.warn('TRANSPORT', `WiFi Aware init error: ${e} — falling back to BLE`)
    }
  }

  // ── メッセージ送信（自動トランスポート選択） ──────────
  async function sendMessage(opts: SendOptions): Promise<TransportKind> {
    const mid = opts.mid ?? crypto.randomUUID()

    // WiFi Aware が使える場合は優先
    if (wifiAwareReady.value) {
      try {
        await WifiAware.sendMessage({
          peerId: opts.dstPubkey,
          data: opts.content,
          mid,
        })
        debugLogger.success('TRANSPORT', `sendMessage via WiFi Aware → ${opts.dstPubkey.slice(0, 16)}`)
        return 'aware'
      } catch (e) {
        // WiFi Aware 失敗 → BLEにフォールバック
        debugLogger.warn('TRANSPORT', `WiFi Aware send failed: ${e} — falling back to BLE`)
      }
    }

    // BLE フォールバック
    if (opts.deviceAddress) {
      try {
        await bleMessaging.sendMessage(opts.deviceAddress, opts.dstPubkey, opts.content, mid)
        debugLogger.success('TRANSPORT', `sendMessage via BLE → ${opts.dstPubkey.slice(0, 16)}`)
        return 'ble'
      } catch (e) {
        debugLogger.warn('TRANSPORT', `BLE send failed: ${e}`)
        lastError.value = String(e)
      }
    } else {
      debugLogger.warn('TRANSPORT', 'sendMessage: no deviceAddress — BLE skipped')
    }

    return 'ble' // どちらも失敗してもNostrは呼び出し元で並走
  }

  // ── 接続リクエスト送信 ────────────────────────────────
  async function sendConnectRequest(
    deviceAddress: string,
    dstPubkey: string
  ): Promise<TransportKind> {
    // 接続リクエストは常にBLE（WiFi Awareはピア発見後に使う）
    try {
      await bleMessaging.sendConnectRequest(deviceAddress, dstPubkey)
      return 'ble'
    } catch (e) {
      debugLogger.warn('TRANSPORT', `sendConnectRequest failed: ${e}`)
      lastError.value = String(e)
      return 'ble'
    }
  }

  // ── WiFi Aware イベント受信登録（内部） ──────────────
  function _listenWifiAware() {
    WifiAware.addListener('messageReceived', (data) => {
      // _mid による重複排除（BLE/Nostrと共通）
      if (data.mid && seenMids.has(data.mid)) {
        debugLogger.debug('TRANSPORT', `duplicate mid skipped (aware): ${data.mid}`)
        return
      }
      if (data.mid) seenMids.add(data.mid)

      const msg: TransportMessage = {
        mid: data.mid,
        fromPubkey: data.peerId,
        content: data.content,
        transport: 'aware',
        ts: Date.now(),
      }
      messages.value.push(msg)
    })

    // WiFi Aware が一時的に使えなくなったときBLEに切り替え
    WifiAware.addListener('sessionTerminated', () => {
      debugLogger.warn('TRANSPORT', 'WiFi Aware session terminated — switching to BLE')
      wifiAwareReady.value = false
      activeTransport.value = 'ble'
    })

    WifiAware.addListener('networkUnavailable', (_data) => {
      debugLogger.warn('TRANSPORT', 'WiFi Aware network unavailable — BLE active')
      wifiAwareReady.value = false
      activeTransport.value = 'ble'
    })
  }

  // ── BLE受信メッセージを統合（外部から呼ぶ） ──────────
  // bleMessaging.onMessage に登録されたコールバックを
  // このcomposableに流し込む際に使う
  function handleBleMessage(fromPubkey: string, content: string, mid?: string) {
    if (mid && seenMids.has(mid)) {
      debugLogger.debug('TRANSPORT', `duplicate mid skipped (ble): ${mid}`)
      return
    }
    if (mid) seenMids.add(mid)

    const msg: TransportMessage = {
      mid: mid ?? crypto.randomUUID(),
      fromPubkey,
      content,
      transport: 'ble',
      ts: Date.now(),
    }
    messages.value.push(msg)
  }

  // ── Nostr受信メッセージを統合（外部から呼ぶ） ────────
  function handleNostrMessage(fromPubkey: string, content: string, eventId?: string) {
    const mid = eventId ?? crypto.randomUUID()
    if (seenMids.has(mid)) {
      debugLogger.debug('TRANSPORT', `duplicate mid skipped (nostr): ${mid}`)
      return
    }
    seenMids.add(mid)

    const msg: TransportMessage = {
      mid,
      fromPubkey,
      content,
      transport: 'nostr',
      ts: Date.now(),
    }
    messages.value.push(msg)
  }

  // ── 停止 ─────────────────────────────────────────────
  async function stopTransport() {
    if (wifiAwareReady.value) {
      await WifiAware.stopSession()
      wifiAwareReady.value = false
    }
    activeTransport.value = 'ble'
  }

  // ── 公開API ───────────────────────────────────────────
  return {
    // 状態
    activeTransport,
    wifiAwareReady,
    transportLabel,
    messages,
    lastError,

    // メソッド
    initTransport,
    sendMessage,
    sendConnectRequest,
    handleBleMessage,
    handleNostrMessage,
    stopTransport,
  }
}
