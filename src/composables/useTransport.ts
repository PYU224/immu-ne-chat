/**
 * useTransport.ts — 統一トランスポート層
 *
 * 【2026-07-18 全面書き換えの背景】
 * 以前は送信経路が3系統に分裂していた:
 *   (a) ChatPage → useTransport.sendMessage (暗号化・チャンクあり)
 *   (b) conversationsStore.flushPendingQueue → 生のWifiAware.sendMessage
 *       (暗号化なし・チャンクなし → 255B超で即死 or 平文送信)
 *   (c) retryAckWaiting → bleMessaging直呼び
 * さらに失敗通知の所有権がChatPageインスタンスに閉じており、(b)(c)の失敗は
 * 「not owned by this instance」で握り潰されて誤って送信済み表示になっていた。
 *
 * v2設計: 送信は本モジュールの transportSend() ただ一つ。
 *   1. WiFi Aware (相手が発見済み・サイズ上限内)
 *   2. BLE (相手のアドレスが既知)
 *   3. Nostr (リレー経由・relay ACK必須)
 * 送信中awareメッセージの追跡(_pendingAware)と失敗パイプラインは
 * モジュールレベル単一所有。「所有者不明の失敗」は構造的に存在しない。
 */

import { ref, reactive, computed } from 'vue'
import {
  sendChunkedAwareMessage, registerAwareSendFailed, checkAwareAvailability,
} from '@/composables/useWifiAware'
import { WifiAware } from '@/plugins/WifiAware'
import { sealForPeer, getAwarePsk } from '@/services/transportCrypto'
import { bleMessaging } from '@/services/bleMessaging'
import { bleService } from '@/services/bleService'
import { nostrService } from '@/services/nostrService'
import { debugLogger } from '@/services/debugLogger'

// ── 定数 ────────────────────────────────────────────────────
/** aware follow-upで送る暗号化済みコンテンツの上限。
 * 超過分(添付等)はBLE/Nostrへ。(将来はWifiAware.sendFileのTCP経路) */
const AWARE_MAX_SEALED_BYTES = 24_000
/** aware送信後、非同期のmessageSendFailedを待つ猶予。
 * チャンク送信+NACK再送を考慮して8秒。 */
const AWARE_PENDING_TTL_MS = 8_000

// ── 重複排除(受信用・512件LRU) ──────────────────────────────
const SEEN_MAX = 512
const seenMids = new Set<string>()
export function isDuplicateMid(mid: string): boolean {
  return seenMids.has(mid)
}
export function markMidSeen(mid: string): void {
  if (seenMids.has(mid)) seenMids.delete(mid)
  seenMids.add(mid)
  if (seenMids.size > SEEN_MAX) {
    const oldest = seenMids.values().next().value
    if (oldest !== undefined) seenMids.delete(oldest)
  }
}

// ── ピア能力マップ（モジュールレベルシングルトン） ──────────
export interface BleAddressInfo {
  /** このBLEアドレスの端末がWiFi Aware対応（peerDiscoveredと同時期にpeerFoundが来た場合true） */
  wifiAwareCapable: boolean
  lastSeen: number
}

export interface PeerCapability {
  wifiAware: boolean
  bleAddresses: Map<string, BleAddressInfo>
  /** WiFi Aware peerDiscovered の最終時刻（BLE相関判定用） */
  wifiAwareDiscoveredAt: number
  lastSeen: number
}

const _peerCapabilities = reactive(new Map<string, PeerCapability>())

/** WiFi Aware対応フラグ(端末自体の対応。App.vue/initTransportが設定) */
export const wifiAwareReady = ref(false)

let _myPubkey = ''

export function getPeerCapabilities(): Map<string, PeerCapability> {
  return _peerCapabilities
}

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
  debugLogger.debug('TRANSPORT', `peerCap[${pubkey.slice(0, 8)}] wifiAware=${available}`)
}

/** BLE発見時にアドレス登録。peerDiscoveredから5秒以内なら同一端末とみなし
 * wifiAwareCapable=true（実測由来の相関窓 — HANDOFF.md §2.2） */
export function updatePeerBle(pubkey: string, deviceAddress: string): void {
  if (!pubkey || !/^[0-9a-f]{16,}/.test(pubkey) || !deviceAddress) return
  let cap = _peerCapabilities.get(pubkey)
  if (!cap) {
    cap = { wifiAware: false, bleAddresses: new Map(), wifiAwareDiscoveredAt: 0, lastSeen: Date.now() }
    _peerCapabilities.set(pubkey, cap)
  }
  const now = Date.now()
  const CORR_WINDOW_MS = 5000
  const wifiAwareCapable = (now - cap.wifiAwareDiscoveredAt) < CORR_WINDOW_MS
  const existing = cap.bleAddresses.get(deviceAddress)
  cap.bleAddresses.set(deviceAddress, {
    wifiAwareCapable: wifiAwareCapable || (existing?.wifiAwareCapable ?? false),
    lastSeen: now,
  })
  cap.lastSeen = now
}

export function removePeerBle(pubkey: string, deviceAddress: string): void {
  const cap = _peerCapabilities.get(pubkey)
  if (!cap) return
  cap.bleAddresses.delete(deviceAddress)
  if (!cap.wifiAware && cap.bleAddresses.size === 0) {
    _peerCapabilities.delete(pubkey)
  }
}

/** WiFi Awareセッション消滅時のリセット(PeerHandle無効化) */
export function clearAllWifiAware(): void {
  for (const [pubkey, cap] of _peerCapabilities) {
    cap.wifiAware = false
    cap.wifiAwareDiscoveredAt = 0
    for (const [addr, info] of cap.bleAddresses) {
      cap.bleAddresses.set(addr, { ...info, wifiAwareCapable: false })
    }
    if (cap.bleAddresses.size === 0) {
      _peerCapabilities.delete(pubkey)
    }
  }
}

// ── 型 ──────────────────────────────────────────────────────
export type TransportKind = 'aware' | 'ble' | 'nostr'

// ── 統一送信(唯一の送信経路) ────────────────────────────────

/** aware送信中メッセージ(失敗フォールバック用)。モジュール単一所有。
 * inFlight: transportSendのaware試行が同期実行中(この間の失敗通知は
 * フラグ記録のみ行い、フォールバックは同期側が引き取る) */
const _pendingAware = new Map<string, {
  content: string; dstPubkey: string; timer: ReturnType<typeof setTimeout>
  inFlight: boolean; failedInFlight: boolean
}>()

/** 全経路失敗時のハンドラ(App.vue/ChatPageが登録 → markSendFailed) */
let _totalFailureHandler: ((mid: string, dstPubkey: string) => void) | null = null
export function setTransportFailureHandler(cb: (mid: string, dstPubkey: string) => void): void {
  _totalFailureHandler = cb
}

/** BLEアドレス解決(能力マップ → bleService) */
function _resolveBleAddress(dstPubkey: string, fallback?: string): string | undefined {
  const cap = _peerCapabilities.get(dstPubkey)
  return (cap && cap.bleAddresses.size > 0 ? [...cap.bleAddresses.keys()][0] : undefined)
    ?? fallback
    ?? bleService.getDeviceAddressByPubkey(dstPubkey)
    ?? undefined
}

/** Nostr送信(既存のNIP-17ラッパー形式 {_mid, c}) */
async function _sendViaNostr(dstPubkey: string, content: string, mid: string): Promise<boolean> {
  try {
    await nostrService.sendEncryptedDM(dstPubkey, JSON.stringify({ _mid: mid, c: content }))
    return true
  } catch (e) {
    debugLogger.warn('TRANSPORT', `Nostr send failed: ${e}`)
    return false
  }
}

/** BLE→Nostrの順で試すフォールバック(aware失敗時の共通処理) */
async function _fallbackBleNostr(
  dstPubkey: string, content: string, mid: string, allowNostr: boolean,
): Promise<TransportKind | null> {
  const bleAddr = _resolveBleAddress(dstPubkey)
  if (bleAddr) {
    const ok = await bleMessaging.sendMessage(bleAddr, dstPubkey, content, mid).catch(() => false)
    if (ok) {
      debugLogger.success('TRANSPORT', `fallback via BLE OK → ${dstPubkey.slice(0, 16)}`)
      return 'ble'
    }
  }
  if (allowNostr && await _sendViaNostr(dstPubkey, content, mid)) {
    debugLogger.success('TRANSPORT', `fallback via Nostr OK → ${dstPubkey.slice(0, 16)}`)
    return 'nostr'
  }
  return null
}

export interface TransportSendOptions {
  /** BLEフォールバックアドレス(能力マップ未登録時) */
  deviceAddress?: string
  /** Nostr経路を使うか(既定true。ACK等のローカル限定メッセージはfalse) */
  allowNostr?: boolean
}

/**
 * メッセージ送信の唯一の入口。
 * WiFi Aware → BLE → Nostr の順に試行し、使った経路を返す(全滅はnull)。
 * awareは送信キュー受理後に非同期で失敗し得るため、その場合は
 * モジュールレベルのフォールバックパイプラインがBLE→Nostr→失敗ハンドラを回す。
 */
export async function transportSend(
  dstPubkey: string, content: string, mid: string, opts: TransportSendOptions = {},
): Promise<TransportKind | null> {
  if (!dstPubkey || !/^[0-9a-f]{64}$/i.test(dstPubkey)) {
    debugLogger.error('TRANSPORT', `transportSend: invalid dstPubkey "${dstPubkey?.slice(0, 16)}"`)
    return null
  }
  const allowNostr = opts.allowNostr !== false
  const cap = _peerCapabilities.get(dstPubkey)

  // ── 暗号化(1回だけ・fail-closed) ──
  let sealed: string
  try {
    sealed = await sealForPeer(dstPubkey, content)
  } catch (e) {
    debugLogger.error('TRANSPORT', `encrypt failed — send aborted (fail-closed): ${e}`)
    return null
  }
  const sealedBytes = new TextEncoder().encode(sealed).length

  // ── Step 1: WiFi Aware ──
  if (wifiAwareReady.value && cap?.wifiAware && sealedBytes <= AWARE_MAX_SEALED_BYTES) {
    // 失敗フォールバック用に平文を保持(BLE/Nostrは各自暗号化する)
    const existing = _pendingAware.get(mid)
    if (existing) clearTimeout(existing.timer)
    const timer = setTimeout(() => _pendingAware.delete(mid), AWARE_PENDING_TTL_MS)
    const entry = { content, dstPubkey, timer, inFlight: true, failedInFlight: false }
    _pendingAware.set(mid, entry)
    try {
      await sendChunkedAwareMessage(dstPubkey, sealed, mid)
      // ★ 2026-07-19: チャンク送信のawait完了前にネイティブの非同期失敗が
      // 届くことがある(実機で「failed→フォールバック開始」と「sent via aware」が
      // 同時に走る競合を確認)。in-flight中の失敗はフラグに記録させ、
      // ここで同期的に引き取ってフォールバックする。成功リターン値が常に
      // 真実を語るようにするための仕組み。
      if (entry.failedInFlight) {
        clearTimeout(entry.timer)
        _pendingAware.delete(mid)
        debugLogger.warn('TRANSPORT', `aware failed during send mid=${mid.slice(0, 12)} — 同期フォールバック`)
        const via = await _fallbackBleNostr(dstPubkey, content, mid, allowNostr)
        return via  // null=全滅(呼び出し元がpending処理)
      }
      entry.inFlight = false
      debugLogger.success('TRANSPORT', `sent via WiFi Aware → ${dstPubkey.slice(0, 16)} (${sealedBytes}B)`)
      // WiFi Aware成功時: BLE-only端末(同一アカウント複数台)にだけ追加送信
      _sendToBleOnlyDevices(dstPubkey, content, mid)
      return 'aware'
    } catch (e) {
      clearTimeout(entry.timer)
      _pendingAware.delete(mid)
      debugLogger.warn('TRANSPORT', `WiFi Aware send failed: ${e} — BLEへ`)
    }
  } else if (wifiAwareReady.value && cap?.wifiAware && sealedBytes > AWARE_MAX_SEALED_BYTES) {
    // ── Step 1b: 大容量はNAN follow-upではなくTCP DataPath(sendFile)で送る ──
    // 中身はseal済み文字列のバイト列(fileName等のメタデータは実質ダミー)。
    // 受信側はfileReceived → openFromPeer → 通常のメッセージ処理に合流する。
    try {
      const psk = await getAwarePsk(dstPubkey)
      const b64 = _asciiToBase64(sealed)
      await WifiAware.sendFile({
        peerId: dstPubkey,
        fileName: `${mid}.enc`,
        mimeType: 'application/octet-stream',
        data: b64,
        psk,
      })
      debugLogger.success('TRANSPORT', `sent via WiFi Aware TCP → ${dstPubkey.slice(0, 16)} (${sealedBytes}B)`)
      return 'aware'
    } catch (e) {
      debugLogger.warn('TRANSPORT', `aware TCP file send failed: ${e} — BLE/Nostrへ`)
    }
  }

  // ── Step 2: BLE ──
  const bleAddr = _resolveBleAddress(dstPubkey, opts.deviceAddress)
  if (bleAddr) {
    const ok = await bleMessaging.sendMessage(bleAddr, dstPubkey, content, mid).catch(() => false)
    if (ok) {
      const devices = bleService.getAllDeviceAddressesByPubkey(dstPubkey).length || 1
      debugLogger.success('TRANSPORT', `sent via BLE (${devices}台) → ${dstPubkey.slice(0, 16)}`)
      return 'ble'
    }
    debugLogger.warn('TRANSPORT', `BLE send failed → ${dstPubkey.slice(0, 16)}`)
  } else {
    debugLogger.info('TRANSPORT', 'no BLE address — Nostrへ')
  }

  // ── Step 3: Nostr ──
  if (allowNostr) {
    if (await _sendViaNostr(dstPubkey, content, mid)) {
      debugLogger.success('TRANSPORT', `sent via Nostr → ${dstPubkey.slice(0, 16)}`)
      return 'nostr'
    }
  }

  return null
}

function _asciiToBase64(str: string): string {
  const bytes = new TextEncoder().encode(str)
  let binary = ''
  bytes.forEach(b => binary += String.fromCharCode(b))
  return btoa(binary)
}

/** WiFi Aware成功時のBLE-only端末(wifiAwareCapable=false)への追加送信 */
function _sendToBleOnlyDevices(dstPubkey: string, content: string, mid: string): void {
  const cap = _peerCapabilities.get(dstPubkey)
  if (!cap || cap.bleAddresses.size === 0) return
  const bleOnly = [...cap.bleAddresses.entries()]
    .filter(([, info]) => !info.wifiAwareCapable)
    .map(([addr]) => addr)
  if (bleOnly.length === 0) return
  debugLogger.debug('TRANSPORT', `BLE-only端末 ${bleOnly.length}台に追加送信`)
  for (const addr of bleOnly) {
    void bleMessaging.sendMessage(addr, dstPubkey, content, mid).catch(() => false)
  }
}

// ── aware非同期失敗のフォールバックパイプライン ──────────────
// App.vueのmessageSendFailedリスナー → notifyAwareSendFailed → ここ。
// モジュール単一所有なので「所有者不明」は存在しない。
// entryが無い場合 = TTL経過後の遅延通知(NACK再送で回復した可能性が高い)。
registerAwareSendFailed(async (mid: string, dstPubkey: string) => {
  const entry = _pendingAware.get(mid)
  if (!entry || entry.dstPubkey !== dstPubkey) {
    debugLogger.debug('TRANSPORT', `aware late-failure for ${mid.slice(0, 12)} — already settled, ignoring`)
    return
  }
  if (entry.inFlight) {
    // transportSendの同期処理がまだ走っている → そちらに引き取らせる
    // (二重フォールバック・「sent via aware」誤ログの競合防止)
    entry.failedInFlight = true
    return
  }
  clearTimeout(entry.timer)
  _pendingAware.delete(mid)
  debugLogger.warn('TRANSPORT', `WiFi Aware failed mid=${mid.slice(0, 12)} → BLE/Nostrフォールバック`)
  const via = await _fallbackBleNostr(dstPubkey, entry.content, mid, true)
  if (via === null) {
    debugLogger.warn('TRANSPORT', `all fallbacks failed mid=${mid.slice(0, 12)}`)
    _totalFailureHandler?.(mid, dstPubkey)
  }
})

// ── composable(ChatPage向けの薄いラッパー) ───────────────────
export interface SendOptions {
  dstPubkey: string
  deviceAddress?: string
  content: string
  mid?: string
}

export function useTransport() {
  const activeTransport = ref<TransportKind>('ble')

  const transportLabel = computed(() =>
    wifiAwareReady.value ? 'WiFi Aware + BLE' : 'BLE')

  /** 端末のWiFi Aware対応チェック(セッション管理はApp.vue担当) */
  async function initTransport(myPubkey: string): Promise<void> {
    _myPubkey = myPubkey
    const r = await checkAwareAvailability()
    wifiAwareReady.value = r.available
    activeTransport.value = r.available ? 'aware' : 'ble'
    if (r.available) {
      debugLogger.success('TRANSPORT', 'WiFi Aware ready — session managed by App.vue')
    } else {
      debugLogger.info('TRANSPORT', `WiFi Aware unavailable (${r.reason}) — BLE/Nostr only`)
    }
  }

  async function sendMessage(opts: SendOptions): Promise<TransportKind | null> {
    const mid = opts.mid ?? crypto.randomUUID()
    return transportSend(opts.dstPubkey, opts.content, mid, { deviceAddress: opts.deviceAddress })
  }

  function setOnTotalFailure(cb: (mid: string, dstPubkey: string) => void): void {
    setTransportFailureHandler(cb)
  }

  async function stopTransport() {
    activeTransport.value = 'ble'
  }

  return {
    activeTransport,
    wifiAwareReady,
    transportLabel,
    peerCapabilities: _peerCapabilities,
    initTransport,
    sendMessage,
    setOnTotalFailure,
    stopTransport,
  }
}
