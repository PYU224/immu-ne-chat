/**
 * useTransport.ts
 * BLE / WiFi Aware 自動切り替えトランスポートレイヤー
 *
 * 優先順位:
 *   1. WiFi Aware（相手がWiFi Awareで発見済みの場合）
 *   2. BLE（相手の全BLEアドレスに並列送信）
 *   3. Nostr（呼び出し元で並走）
 *
 * ピア能力マップ (peerCapabilities) をモジュールレベルのシングルトンとして管理。
 * App.vue が peerDiscovered / peerFound / peerLost 時に更新する。
 */

import { ref, reactive, computed } from 'vue'
import { WifiAware } from '@/plugins/WifiAware'
import { useWifiAware } from '@/composables/useWifiAware'
import { bleMessaging } from '@/services/bleMessaging'
import { bleService } from '@/services/bleService'
import { debugLogger } from '@/services/debugLogger'

// ── 重複排除セット（全トランスポート共通） ─────────────────
const seenMids = new Set<string>()

// ── ピア能力マップ（モジュールレベルシングルトン） ──────────
export interface BleAddressInfo {
  /** このBLEアドレスの端末がWiFi Aware対応（peerDiscoveredと同時期にpeerFoundが来た場合true） */
  wifiAwareCapable: boolean
  /** 最後にBLEで見えた時刻（古いアドレスの削除用） */
  lastSeen: number
}

export interface PeerCapability {
  /** WiFi Aware NAN経由で発見済みか */
  wifiAware: boolean
  /** BLEで発見済みのアドレス情報（address → BleAddressInfo） */
  bleAddresses: Map<string, BleAddressInfo>
  /** WiFi Aware peerDiscovered の最終時刻（BLE相関判定用） */
  wifiAwareDiscoveredAt: number
  /** 最終更新時刻 */
  lastSeen: number
}

/** pubkey → PeerCapability のシングルトンマップ */
const _peerCapabilities = reactive(new Map<string, PeerCapability>())

/** 自分の公開鍵（BLE直接送信時に必要） */
let _myPubkey = ''

/** 外部（App.vue, DiscoveryPage等）からマップを参照するためのゲッター */
export function getPeerCapabilities(): Map<string, PeerCapability> {
  return _peerCapabilities
}

// ── Capability 更新ヘルパー（App.vue から呼ぶ） ─────────────

/** WiFi Aware でピアが発見された時 */
export function updatePeerWifiAware(pubkey: string, available: boolean): void {
  if (!pubkey || !/^[0-9a-f]{16,}/.test(pubkey)) return
  let cap = _peerCapabilities.get(pubkey)
  if (!cap) {
    cap = { wifiAware: false, bleAddresses: new Map(), wifiAwareDiscoveredAt: 0, lastSeen: Date.now() }
    _peerCapabilities.set(pubkey, cap)
  }
  cap.wifiAware = available
  cap.wifiAwareDiscoveredAt = Date.now()
  cap.lastSeen = Date.now()
  debugLogger.debug('TRANSPORT', `peerCap[${pubkey.slice(0,8)}] wifiAware=${available}`)
}

/** BLE でピアが発見された時（deviceAddress を登録）
 * peerDiscovered から 5秒以内に来た場合は同一端末とみなし wifiAwareCapable=true を付与。
 */
export function updatePeerBle(pubkey: string, deviceAddress: string): void {
  if (!pubkey || !/^[0-9a-f]{16,}/.test(pubkey) || !deviceAddress) return
  let cap = _peerCapabilities.get(pubkey)
  if (!cap) {
    cap = { wifiAware: false, bleAddresses: new Map(), wifiAwareDiscoveredAt: 0, lastSeen: Date.now() }
    _peerCapabilities.set(pubkey, cap)
  }
  const now = Date.now()
  // peerDiscovered から 5秒以内の BLE peerFound は同一端末とみなす
  const CORR_WINDOW_MS = 5000
  const wifiAwareCapable = (now - cap.wifiAwareDiscoveredAt) < CORR_WINDOW_MS
  const existing = cap.bleAddresses.get(deviceAddress)
  cap.bleAddresses.set(deviceAddress, {
    wifiAwareCapable: wifiAwareCapable || (existing?.wifiAwareCapable ?? false),
    lastSeen: now,
  })
  cap.lastSeen = now
  if (wifiAwareCapable) {
    debugLogger.debug('TRANSPORT', `peerCap[${pubkey.slice(0,8)}] BLE ${deviceAddress.slice(-5)} → wifiAwareCapable=true`)
  }
}

/** BLE でピアが消えた時（deviceAddress を削除） */
export function removePeerBle(pubkey: string, deviceAddress: string): void {
  const cap = _peerCapabilities.get(pubkey)
  if (!cap) return
  cap.bleAddresses.delete(deviceAddress)
  if (!cap.wifiAware && cap.bleAddresses.size === 0) {
    _peerCapabilities.delete(pubkey)
  }
}

/** WiFi Aware セッション消滅時に全ピアの wifiAware フラグをリセット */
export function clearAllWifiAware(): void {
  for (const [pubkey, cap] of _peerCapabilities) {
    cap.wifiAware = false
    cap.wifiAwareDiscoveredAt = 0
    // BLEアドレスのwifiAwareCapableフラグもリセット（セッション消滅でPeerHandle無効化）
    for (const [addr, info] of cap.bleAddresses) {
      cap.bleAddresses.set(addr, { ...info, wifiAwareCapable: false })
    }
    if (cap.bleAddresses.size === 0) {
      _peerCapabilities.delete(pubkey)
    }
  }
}

// ── 型定義 ─────────────────────────────────────────────────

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
  /** BLE到達に使うデバイスアドレス（capabilityマップにない場合のフォールバック） */
  deviceAddress?: string
  /** メッセージ本文 */
  content: string
  /** 重複排除用ID（省略時は自動生成） */
  mid?: string
}

// ── composable ─────────────────────────────────────────────

export function useTransport() {

  // ── 状態 ──────────────────────────────────────────────
  const activeTransport   = ref<TransportKind>('ble')
  const wifiAwareReady    = ref(false)
  // WiFi Aware送信中メッセージ一時保持（失敗時BLEフォールバック用）
  // mid → {content, dstPubkey}
  const _pendingWifiAwareMsgs = new Map<string, { content: string; dstPubkey: string }>()
  const messages          = ref<TransportMessage[]>([])
  const lastError         = ref<string | null>(null)
  // WiFi Aware失敗→BLEフォールバックも失敗した場合に呼ばれるコールバック。
  // useTransport自体はconversationsStoreに依存させたくないため、実際の
  // markSendFailed呼び出しは登録側(ChatPage.vue)に任せる。
  let _onTotalFailure: ((mid: string, dstPubkey: string) => void) | null = null

  // useWifiAware インスタンス（チャンク分割・file_meta対応）
  const wifiAware = useWifiAware()

  const transportLabel = computed(() => {
    if (wifiAwareReady.value) return 'WiFi Aware + BLE'
    return 'BLE'
  })

  // ── WiFi Aware 対応チェック ────────────────────────────
  // ChatPage から呼ばれる。
  // セッション管理（startPublish/Subscribe）は App.vue が担当するため、
  // ここでは対応チェックと ready フラグの設定のみ行う。
  async function initTransport(peerId: string): Promise<void> {
    _myPubkey = peerId
    try {
      const result = await WifiAware.isAvailable()
      if (result.available) {
        wifiAwareReady.value = true
        activeTransport.value = 'aware'
        debugLogger.success('TRANSPORT', 'WiFi Aware ready — session managed by App.vue')
      } else {
        wifiAwareReady.value = false
        activeTransport.value = 'ble'
        debugLogger.info('TRANSPORT', `WiFi Aware unavailable (${result.reason}) — BLE only`)
      }
    } catch (e) {
      wifiAwareReady.value = false
      activeTransport.value = 'ble'
      debugLogger.warn('TRANSPORT', `WiFi Aware check error: ${e} — falling back to BLE`)
    }

    // WiFi Aware送信失敗時のBLEフォールバック登録
    // messageSendFailed イベント（非同期）を受けてBLEで再送する
    wifiAware.setOnSendFailed(async (mid: string, dstPubkey: string) => {
      debugLogger.warn('TRANSPORT', `WiFi Aware send failed mid=${mid.slice(0,16)} → BLE fallback`)
      const cap = _peerCapabilities.get(dstPubkey)
      const fallbackAddr =
        (cap && cap.bleAddresses.size > 0 ? [...cap.bleAddresses.keys()][0] : undefined)
        ?? bleService.getDeviceAddressByPubkey(dstPubkey)
      if (!fallbackAddr) {
        debugLogger.warn('TRANSPORT', `WiFi Aware fallback: no BLE address for ${dstPubkey.slice(0,16)}`)
        // ★ 修正: ここで何もしないとメッセージが「送信済み」表示のまま静かに
        // 消えていた(sendMessage()は最初にsentVia='aware'を同期的に返してしまう
        // ため、後から届くこの失敗はconversationsStore側に一切伝わっていなかった)。
        _onTotalFailure?.(mid, dstPubkey)
        return
      }
      // pendingWifiAwareMsgsからcontentを取得して再送
      const entry = _pendingWifiAwareMsgs.get(mid)
      if (!entry) {
        debugLogger.warn('TRANSPORT', `WiFi Aware fallback: content not found for mid=${mid.slice(0,16)}`)
        _onTotalFailure?.(mid, dstPubkey)
        return
      }
      const { content } = entry
      try {
        const ok = await bleMessaging.sendMessage(fallbackAddr, dstPubkey, content, mid)
        if (ok) {
          debugLogger.success('TRANSPORT', `WiFi Aware fallback via BLE OK → ${dstPubkey.slice(0,16)}`)
          _pendingWifiAwareMsgs.delete(mid)
        } else {
          debugLogger.warn('TRANSPORT', `WiFi Aware fallback via BLE also failed → ${dstPubkey.slice(0,16)}`)
          _onTotalFailure?.(mid, dstPubkey)
        }
      } catch (e) {
        debugLogger.warn('TRANSPORT', `WiFi Aware fallback error: ${e}`)
        _onTotalFailure?.(mid, dstPubkey)
      }
    })
  }

  // ── メッセージ送信（ピア能力マップベース） ──────────────
  //
  // 送信戦略:
  //   1. WiFi Aware が使える → 試みる
  //   2. BLE-only のアドレス（wifiAwareCapable=false）にのみBLEで送る
  //      ＋ WiFi Aware が失敗した場合は全BLEアドレスにフォールバック
  //
  // これにより:
  //   - WiFi Aware対応機 + BLE-only機 混在 → 両方に届く、WiFi Aware対応機への二重送信なし
  //   - WiFi Aware対応機でも不安定でBLE-onlyになった場合 → BLEで届く
  async function sendMessage(opts: SendOptions): Promise<TransportKind | null> {
    const mid = opts.mid ?? crypto.randomUUID()
    const cap = _peerCapabilities.get(opts.dstPubkey)

    let sentVia: TransportKind | null = null
    let wifiAwareSent = false

    // ── Step 1: WiFi Aware 送信 ────────────────────────────
    if (wifiAwareReady.value && cap?.wifiAware) {
      // 失敗時のBLEフォールバック用にcontentを一時保持（messageSendFailedは非同期で届く）
      _pendingWifiAwareMsgs.set(mid, { content: opts.content, dstPubkey: opts.dstPubkey })
      try {
        await wifiAware.sendMessage(opts.dstPubkey, opts.content, mid, _myPubkey)
        debugLogger.success('TRANSPORT', `sendMessage via WiFi Aware → ${opts.dstPubkey.slice(0, 16)}`)
        wifiAwareSent = true
        sentVia = 'aware'
        // sendMessage自体が成功しても非同期でmessageSendFailedが来ることがある
        // そのためpendingは即削除せず、5秒後にクリーンアップする
        setTimeout(() => _pendingWifiAwareMsgs.delete(mid), 5000)
      } catch (e) {
        debugLogger.warn('TRANSPORT', `WiFi Aware send failed: ${e} — BLE fallback`)
        _pendingWifiAwareMsgs.delete(mid)
      }
    }

    // ── Step 2 & 3: BLE 送信 ─────────────────────────────────
    //
    // bleMessaging.sendMessage は内部で bleService.getAllDeviceAddressesByPubkey を呼び、
    // 同一pubkeyの全デバイスに自動的に送信する（multi-device対応済み）。
    // → ここでは「呼ぶか呼ばないか」だけを制御する。1回呼べば全台に届く。
    //
    // WiFi Aware成功時の例外:
    //   WiFi Aware対応機（wifiAwareCapable=true）はWiFi Awareで届いているためBLEスキップ。
    //   ただし bleService.peerMap は全台持っているため、BLE-only端末だけを個別に送る必要がある。
    //   その場合のみ bleService.sendToAddress を直接呼ぶ（bleMessagingを使わない）。

    try {
      if (!wifiAwareSent) {
        // ── WiFi Aware未使用/失敗: bleMessagingに全台への送信を任せる ──
        const fallbackAddr =
          (cap && cap.bleAddresses.size > 0 ? [...cap.bleAddresses.keys()][0] : undefined)
          ?? opts.deviceAddress
          ?? bleService.getDeviceAddressByPubkey(opts.dstPubkey)

        if (fallbackAddr) {
          const bleSent = await bleMessaging.sendMessage(fallbackAddr, opts.dstPubkey, opts.content, mid)
          if (bleSent) {
            const totalDevices = bleService.getAllDeviceAddressesByPubkey(opts.dstPubkey).length || 1
            debugLogger.success('TRANSPORT', `sendMessage via BLE (${totalDevices}台) → ${opts.dstPubkey.slice(0, 16)}`)
            sentVia = 'ble'
          } else {
            debugLogger.warn('TRANSPORT', `BLE send failed → ${opts.dstPubkey.slice(0, 16)}`)
            lastError.value = 'BLE send failed'
          }
        } else {
          debugLogger.warn('TRANSPORT', 'sendMessage: no BLE address available')
        }
      } else {
        // ── WiFi Aware成功: BLE-only端末（wifiAwareCapable=false）のみ個別送信 ──
        if (cap && cap.bleAddresses.size > 0) {
          const bleOnlyAddrs = [...cap.bleAddresses.entries()]
            .filter(([, info]) => !info.wifiAwareCapable)
            .map(([addr]) => addr)

          if (bleOnlyAddrs.length > 0) {
            debugLogger.debug('TRANSPORT', `BLE-only端末 ${bleOnlyAddrs.length}台に追加送信`)
            const results = await Promise.allSettled(
              bleOnlyAddrs.map(addr =>
                bleMessaging.sendMessageToAddress(addr, opts.dstPubkey, opts.content, mid)
              )
            )
            const anySent = results.some(r => r.status === 'fulfilled' && r.value)
            if (anySent) {
              debugLogger.success('TRANSPORT', `BLE-only端末への送信完了 (${bleOnlyAddrs.length}台)`)
            }
          }
        }
      }
    } catch (e) {
      if (!wifiAwareSent) {
        debugLogger.warn('TRANSPORT', `BLE send error: ${e}`)
        lastError.value = String(e)
      }
    }



    return sentVia
  }

  // ── 接続リクエスト送信 ─────────────────────────────────
  async function sendConnectRequest(
    deviceAddress: string,
    dstPubkey: string
  ): Promise<TransportKind> {
    try {
      await bleMessaging.sendConnectRequest(deviceAddress, dstPubkey)
      return 'ble'
    } catch (e) {
      debugLogger.warn('TRANSPORT', `sendConnectRequest failed: ${e}`)
      lastError.value = String(e)
      return 'ble'
    }
  }

  // ── WiFi Aware 受信メッセージを統合 ───────────────────
  function _handleAwareMessage(mid: string, fromPubkey: string, content: string) {
    if (seenMids.has(mid)) {
      debugLogger.debug('TRANSPORT', `duplicate mid skipped (aware): ${mid}`)
      return
    }
    seenMids.add(mid)

    const msg: TransportMessage = {
      mid, fromPubkey, content,
      transport: 'aware',
      ts: Date.now(),
    }
    messages.value.push(msg)
  }

  // ── WiFi Aware セッション状態監視（内部） ────────────
  // セッション管理は App.vue が担当するため、ここでは何もしない。
  // eslint-disable-next-line @typescript-eslint/no-empty-function
  function _listenWifiAware() {}

  // ── BLE受信メッセージを統合 ───────────────────────────
  function handleBleMessage(fromPubkey: string, content: string, mid?: string) {
    if (mid && seenMids.has(mid)) {
      debugLogger.debug('TRANSPORT', `duplicate mid skipped (ble): ${mid}`)
      return
    }
    if (mid) seenMids.add(mid)

    const msg: TransportMessage = {
      mid: mid ?? crypto.randomUUID(),
      fromPubkey, content,
      transport: 'ble',
      ts: Date.now(),
    }
    messages.value.push(msg)
  }

  // ── Nostr受信メッセージを統合 ─────────────────────────
  function handleNostrMessage(fromPubkey: string, content: string, eventId?: string) {
    const mid = eventId ?? crypto.randomUUID()
    if (seenMids.has(mid)) {
      debugLogger.debug('TRANSPORT', `duplicate mid skipped (nostr): ${mid}`)
      return
    }
    seenMids.add(mid)

    const msg: TransportMessage = {
      mid, fromPubkey, content,
      transport: 'nostr',
      ts: Date.now(),
    }
    messages.value.push(msg)
  }

  // ── 停止 ──────────────────────────────────────────────
  async function stopTransport() {
    wifiAwareReady.value = false
    activeTransport.value = 'ble'
  }

  function setOnTotalFailure(cb: (mid: string, dstPubkey: string) => void): void {
    _onTotalFailure = cb
  }

  // ── 公開API ────────────────────────────────────────────
  return {
    // 状態
    activeTransport,
    wifiAwareReady,
    transportLabel,
    messages,
    lastError,

    // Capability マップ（読み取り専用参照）
    peerCapabilities: _peerCapabilities,

    // メソッド
    initTransport,
    sendMessage,
    sendConnectRequest,
    handleBleMessage,
    handleNostrMessage,
    stopTransport,
    setOnTotalFailure,
  }
}
