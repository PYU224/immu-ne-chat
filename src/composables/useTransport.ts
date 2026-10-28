import { maySendMessage } from '@/services/sendLifecycle'
import { packNostrMessage } from '@/services/messageOrder'
import { Capacitor } from '@capacitor/core'
import { sendNativeText } from '@/services/nativeLocal'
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

import { isAttachmentContent } from '@/services/localPayloadPolicy'
import { ref, reactive, computed } from 'vue'
import {
  sendChunkedAwareMessage, registerAwareSendFailed, waitForAwarePeerIdle,
  cancelAwareRecovery,
} from '@/composables/useWifiAware'
import { WifiAware } from '@/plugins/WifiAware'
import { sealForPeer, getAwarePsk, getTransportPubkey } from '@/services/transportCrypto'
import { bleMessaging } from '@/services/bleMessaging'
import { bleService } from '@/services/bleService'
import { nostrService } from '@/services/nostrService'
import { debugLogger } from '@/services/debugLogger'
import { transportPolicy } from '@/services/transportPolicy'

// ── 定数 ────────────────────────────────────────────────────
/** aware follow-upで送る暗号化済みコンテンツの上限。
 * 超過する文章はNAN DataPathへ。添付本体は専用sendAttachment経路のみ。 */
const AWARE_MAX_SEALED_BYTES = 256
/** aware送信後、非同期のmessageSendFailedを待つ猶予。
 * チャンク送信+NACK再送を考慮して8秒。 */
/** awareのフォールバック用に平文を保持する時間。
 *
 * ── 8秒 → 45秒へ延長 (2026-08-08) ────────────────────────────────
 * ネイティブのNAN送信失敗通知は、送信APIが成功を返した「かなり後」に届く。
 * 実測(2026-08-08 03:13:00送信 → 03:13:20失敗通知)では20秒後だった。
 * 旧値8秒ではその時点で _pendingAware から消えており、
 * 「already settled, ignoring」で捨てられてフォールバックが走らなかった。
 * 結果、送信側は「送信済み」と表示するのに相手には届かない、という
 * 最も分かりにくい形の取りこぼしが起きていた。
 *
 * 平文を長く抱えるのはメモリと秘匿の両面で望ましくないが、
 * 保持するのは自分が送ろうとした自分のメッセージであり、
 * プロセス内メモリに留まる。届かないより保持する方が実害が小さい。
 * ネイティブ側のMAX_SEND_ATTEMPTS(3回)分の再送を待てる長さにする。 */
const AWARE_PENDING_TTL_MS = 45_000

/** TCP DataPathの排他制御。
 *
 * ── mid単位 → ピア単位へ変更 (2026-08-08) ──────────────────────────
 * 同一ピア間のNAN DataPathは物理的に1本しか存在できない。
 * 2本目の requestNetwork は新しいリンクを作らず既存リンクに相乗りするため、
 * 両方のコールバックが同じネットワークに対して発火し、
 * 「先に確立した方のポート」だけが相手に伝わる。
 *
 * 実測(2026-08-08 00:19〜00:20):
 *   [送信] responder_listening gid=13a2b5f9 port=39543
 *   [送信] responder_listening gid=1101f523 port=37577
 *   [受信] datapath_up        gid=1101f523 port=39543  ← gidとportが食い違う
 * 受信側は 1101f523 の転送のつもりで 39543 に繋ぎ、そこには
 * 13a2b5f9 のServerSocketが居るためTCPが成立しなかった。
 *
 * 旧実装は mid をキーにしていたため、異なるmidの並行送信を防げなかった。
 * ピア単位に変えて1本ずつ直列化する。
 */
const _awareFileLock = new Map<string, { mid: string; at: number }>()

/** ロックの強制解放期限。finallyでの解放に加えた保険。
 *  解放漏れが起きるとそのピアへのファイル転送が永久に不能になるため、
 *  必ず自己回復させる(2026-08-07のPeer not foundと同じ轍を踏まない)。 */
const AWARE_FILE_LOCK_TTL_MS = 150_000

function _acquireAwareFileLock(peerId: string, mid: string): boolean {
  const cur = _awareFileLock.get(peerId)
  if (cur) {
    const age = Date.now() - cur.at
    if (age < AWARE_FILE_LOCK_TTL_MS) return false
    debugLogger.warn('TRANSPORT',
      `awareFileLock: 強制解放 peer=${peerId.slice(0, 16)} (${Math.round(age / 1000)}s超過)`,
      `stale=${cur.mid.slice(0, 20)}`)
  }
  _awareFileLock.set(peerId, { mid, at: Date.now() })
  debugLogger.debug('TRANSPORT',
    `awareFileLock: 取得 peer=${peerId.slice(0, 16)} mid=${mid.slice(0, 20)}`)
  return true
}

function _releaseAwareFileLock(peerId: string, mid: string): void {
  const cur = _awareFileLock.get(peerId)
  // 強制解放後に別の転送がロックを取得していたら触らない
  if (!cur || cur.mid !== mid) return
  _awareFileLock.delete(peerId)
  debugLogger.debug('TRANSPORT',
    `awareFileLock: 解放 peer=${peerId.slice(0, 16)} 経過${((Date.now() - cur.at) / 1000).toFixed(1)}s`)
}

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

/** 自分のpubkey。transportCryptoの鍵ストアを唯一の情報源とし、
 *  未設定なら空文字を返す(呼び出し側で弾く)。 */
function _selfPubkey(): string {
  return getTransportPubkey() || _myPubkey
}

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
/** BLEアドレスの有効期限。AndroidはBLE広告MACを約15分で無作為に変更するため、
 *  古いアドレスは相手が生きていても必ず死ぬ。peerLostを取りこぼした分が
 *  永久に残らないよう、登録のたびに期限切れを掃除する。
 *  (2026-08-06: 実測13分で1台の相手が5アドレスまで増殖し、
 *   BLE送信が20/20で失敗していた) */
const BLE_ADDRESS_TTL_MS = 90_000

/** 同一pubkeyへ同時にBLE送信する最大アドレス数。
 *  「同一アカウントの複数台」を想定した機能だが、実際にはMACローテーション後の
 *  古いアドレスが混ざるため上限を設ける。2台持ちまでは救済できる。 */
const MAX_BLE_FANOUT = 2

/** 期限切れのBLEアドレスを除去する。1件でも消したらtrueを返す。 */
function _pruneBleAddresses(cap: PeerCapability, now: number): boolean {
  let pruned = false
  for (const [addr, info] of cap.bleAddresses) {
    if (now - info.lastSeen > BLE_ADDRESS_TTL_MS) {
      cap.bleAddresses.delete(addr)
      pruned = true
    }
  }
  return pruned
}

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
  // 今登録したものは now なので消えない
  if (_pruneBleAddresses(cap, now)) {
    debugLogger.debug('TRANSPORT',
      `peerCap[${pubkey.slice(0, 8)}] 期限切れBLEアドレスを除去 → ${cap.bleAddresses.size}件`)
  }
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

/** BLEアドレス解決(能力マップ → bleService)
 *  MACローテーションがあるため、必ず lastSeen が最新のものを選ぶ。
 *  従来は [...keys()][0] で「挿入順の先頭 = 最も古い死んだアドレス」を
 *  返しており、これがBLE送信失敗の直接原因だった。 */
function _resolveBleAddress(dstPubkey: string, fallback?: string): string | undefined {
  const cap = _peerCapabilities.get(dstPubkey)
  // ネイティブ側がREADYと判定しているアドレスだけを送信候補にする。
  // capability mapはUI/経路相関用のキャッシュであり、peerLostイベントがBridge上で
  // 遅延している間は古いMACを含み得るため、単独では生存判定に使わない。
  const liveAddresses = bleService.getAllDeviceAddressesByPubkey(dstPubkey)
  const liveSet = new Set(liveAddresses)
  let newest: string | undefined
  if (cap && cap.bleAddresses.size > 0) {
    _pruneBleAddresses(cap, Date.now())
    let removed = 0
    for (const addr of cap.bleAddresses.keys()) {
      if (!liveSet.has(addr)) {
        cap.bleAddresses.delete(addr)
        removed++
      }
    }
    if (removed > 0) {
      debugLogger.debug('TRANSPORT',
        `peerCap[${dstPubkey.slice(0, 8)}] 非READY BLEアドレスを除去`,
        `removed=${removed} live=${liveAddresses.length}`)
    }
    let newestSeen = -1
    for (const [addr, info] of cap.bleAddresses) {
      if (info.lastSeen > newestSeen) { newestSeen = info.lastSeen; newest = addr }
    }
  }
  return newest
    ?? (fallback && liveSet.has(fallback) ? fallback : undefined)
    ?? liveAddresses[0]
    ?? undefined
}

/** Nostr送信(既存のNIP-17ラッパー形式 {_mid, c}) */
async function _sendViaNostr(dstPubkey: string, content: string, mid: string): Promise<boolean> {
  if (!maySendMessage(dstPubkey, mid)) return false
  const traceId = `msg:${mid}`
  if (!transportPolicy.guard('nostr', 'send_message', traceId, dstPubkey)) return false
  const startedAt = Date.now()
  debugLogger.trace('INFO', {
    traceId, operation: 'send_message', stage: 'ROUTE_ATTEMPT', transport: 'nostr',
    peerPubkey: dstPubkey, messageId: mid,
  })
  try {
    await nostrService.sendEncryptedDM(dstPubkey, packNostrMessage(mid, content), () => maySendMessage(dstPubkey, mid))
    debugLogger.trace('SUCCESS', {
      traceId, operation: 'send_message', stage: 'TRANSPORT_ACCEPTED', transport: 'nostr',
      peerPubkey: dstPubkey, messageId: mid, elapsedMs: Date.now() - startedAt, outcome: 'success',
    })
    return true
  } catch (e) {
    debugLogger.trace('WARN', {
      traceId, operation: 'send_message', stage: 'FAILED', transport: 'nostr',
      peerPubkey: dstPubkey, messageId: mid, elapsedMs: Date.now() - startedAt,
      outcome: 'failure', reason: String(e),
    })
    debugLogger.warn('TRANSPORT', `Nostr send failed: ${e}`)
    return false
  }
}

/** BLE→Nostrの順で試すフォールバック(aware失敗時の共通処理) */
async function _fallbackBleNostr(
  dstPubkey: string, content: string, mid: string, allowNostr: boolean,
): Promise<TransportKind | null> {
  // ここから先は別経路が所有する。同じmidのNAN NACK再送を停止する。
  if (!maySendMessage(dstPubkey, mid)) return null
  cancelAwareRecovery(mid, 'transport_fallback')
  const bleAddr = transportPolicy.isAllowed('ble') ? _resolveBleAddress(dstPubkey) : undefined
  if (bleAddr) {
    const ok = await bleMessaging.sendMessage(bleAddr, dstPubkey, content, mid).catch(() => false)
    if (ok) {
      debugLogger.success('TRANSPORT', `fallback via BLE OK → ${dstPubkey.slice(0, 16)}`)
      return 'ble'
    }
  }
  if (allowNostr && transportPolicy.isAllowed('nostr') && await _sendViaNostr(dstPubkey, content, mid)) {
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
  /** 再配達など、即時P2Pより確実性を優先する場合はNostrを先に試す。 */
  preferNostr?: boolean
  /** 大きい自動再配達を近接経路へ戻さず、新規通信を優先する。 */
  nostrOnlyOnPreferredFailure?: boolean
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
  if (!maySendMessage(dstPubkey, mid)) return null
  if (!dstPubkey || !/^[0-9a-f]{64}$/i.test(dstPubkey)) {
    debugLogger.error('TRANSPORT', `transportSend: invalid dstPubkey "${dstPubkey?.slice(0, 16)}"`)
    return null
  }
  // Legacy inline attachments must never enter text fallback or automatic retries.
  if (isAttachmentContent(content)) {
    debugLogger.warn('TRANSPORT', 'Inline attachment rejected: use explicit Wi-Fi Aware attachment transfer')
    return null
  }
  const traceId = `msg:${mid}`
  const allowNostr = opts.allowNostr !== false && transportPolicy.isAllowed('nostr')
  if (opts.preferNostr && opts.nostrOnlyOnPreferredFailure && !allowNostr) return null
  const cap = _peerCapabilities.get(dstPubkey)

  // ── 経路判定の入力値を必ず残す (2026-08-06 追加) ─────────────
  // 添付送信が「送信中...」のまま止まる不具合で、ログに sendChunked も
  // fileError も一切出ず、どの段階で止まったか特定できなかった。
  // transportSendに到達したかどうかが最初の分岐点なので、
  // 経路選択に使う全変数をここで記録する。
  const kind = content.startsWith('__IMG__') ? 'IMG'
    : content.startsWith('__FILE__') ? 'FILE' : 'text'
  debugLogger.info('TRANSPORT',
    `transportSend[${kind}] → ${dstPubkey.slice(0, 16)}`,
    `plain=${content.length}chars mid=${mid.slice(0, 20)} ` +
    `awareReady=${wifiAwareReady.value} peerAware=${cap?.wifiAware ?? false} ` +
    `bleAddrs=${cap?.bleAddresses.size ?? 0} allowNostr=${allowNostr} policy=${transportPolicy.snapshot().mode}`)
  debugLogger.trace('INFO', {
    traceId, operation: 'send_message', stage: 'POLICY_EVALUATED',
    peerPubkey: dstPubkey, messageId: mid, outcome: 'success',
    reason: JSON.stringify(transportPolicy.snapshot().enabled),
  })

  if (Capacitor.getPlatform() === 'android') {
    if (opts.preferNostr && allowNostr) {
      if (await _sendViaNostr(dstPubkey, content, mid)) return 'nostr'
      if (opts.nostrOnlyOnPreferredFailure) return null
    }
    if (!maySendMessage(dstPubkey, mid)) return null
    if (transportPolicy.isAllowed('ble') || transportPolicy.isAllowed('aware')) {
      try { return (await sendNativeText(dstPubkey,content,mid)).route }
      catch (e) { debugLogger.warn('TRANSPORT','Native local send pending',String(e)) }
    }
    return allowNostr && await _sendViaNostr(dstPubkey,content,mid) ? 'nostr' : null
  }

  // ── 暗号化(1回だけ・fail-closed) ──
  let sealed: string
  const sealStart = Date.now()
  try {
    sealed = await sealForPeer(dstPubkey, content)
  } catch (e) {
    debugLogger.error('TRANSPORT', `encrypt failed — send aborted (fail-closed): ${e}`)
    return null
  }
  const sealedBytes = new TextEncoder().encode(sealed).length
  // 経路は「サイズ」だけでなく「相手がWiFi Awareで見えているか」でも決まる。
  // 旧実装はサイズだけで "→ TCP sendFile" と出していたため、
  // peerAware=false で実際はBLEに直行しているのに TCP を使ったように
  // 読める誤解を招いていた(2026-08-07 実測ログ)。実際の分岐を出す。
  const awareUsable = transportPolicy.isAllowed('aware') && wifiAwareReady.value && !!cap?.wifiAware
  const route = !awareUsable ? 'BLE/Nostr (aware不可)'
    : sealedBytes <= AWARE_MAX_SEALED_BYTES ? 'aware follow-up'
    : 'aware TCP sendFile'
  debugLogger.debug('TRANSPORT',
    `sealed[${kind}] ${sealedBytes}B in ${Date.now() - sealStart}ms`,
    `awareLimit=${AWARE_MAX_SEALED_BYTES}B → ${route}`)

  // ACK待ちの再配達は「近接を検出する度にP2Pへ再投入」すると、新しい通信を
  // 古い画像が塞ぐ。利用可能ならリレーを先に使い、失敗時だけP2Pへ戻す。
  if (opts.preferNostr && allowNostr) {
    debugLogger.info('TRANSPORT',
      `preferNostr retry → ${dstPubkey.slice(0, 16)} mid=${mid.slice(0, 20)}`)
    if (await _sendViaNostr(dstPubkey, content, mid)) return 'nostr'
    if (opts.nostrOnlyOnPreferredFailure) {
      debugLogger.info('TRANSPORT',
        `automatic large retry deferred — local P2P queue is reserved for new traffic`)
      return null
    }
  }

  if (!maySendMessage(dstPubkey, mid)) return null
  // ── Step 1: WiFi Aware ──
  if (transportPolicy.isAllowed('aware') && wifiAwareReady.value && cap?.wifiAware && sealedBytes <= AWARE_MAX_SEALED_BYTES) {
    // 失敗フォールバック用に平文を保持(BLE/Nostrは各自暗号化する)
    const existing = _pendingAware.get(mid)
    if (existing) clearTimeout(existing.timer)
    const timer = setTimeout(() => _pendingAware.delete(mid), AWARE_PENDING_TTL_MS)
    const entry = { content, dstPubkey, timer, inFlight: true, failedInFlight: false }
    _pendingAware.set(mid, entry)
    try {
      const attemptAt = Date.now()
      debugLogger.trace('INFO', {
        traceId, operation: 'send_message', stage: 'ROUTE_ATTEMPT', transport: 'aware',
        peerPubkey: dstPubkey, messageId: mid,
      })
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
      debugLogger.trace('SUCCESS', {
        traceId, operation: 'send_message', stage: 'TRANSPORT_ACCEPTED', transport: 'aware',
        peerPubkey: dstPubkey, messageId: mid, elapsedMs: Date.now() - attemptAt, outcome: 'success',
      })
      debugLogger.success('TRANSPORT', `sent via WiFi Aware → ${dstPubkey.slice(0, 16)} (${sealedBytes}B)`)
      // WiFi Aware成功時: BLE-only端末(同一アカウント複数台)にだけ追加送信
      _sendToBleOnlyDevices(dstPubkey, content, mid)
      return 'aware'
    } catch (e) {
      clearTimeout(entry.timer)
      _pendingAware.delete(mid)
      cancelAwareRecovery(mid, 'aware_send_failed')
      debugLogger.warn('TRANSPORT', `WiFi Aware send failed: ${e} — BLEへ`)
    }
  } else if (transportPolicy.isAllowed('aware') && wifiAwareReady.value && cap?.wifiAware && sealedBytes > AWARE_MAX_SEALED_BYTES) {
    // ── Step 1b: 大容量はNAN follow-upではなくTCP DataPath(sendFile)で送る ──
    // 中身はseal済み文字列のバイト列(fileName等のメタデータは実質ダミー)。
    // 受信側はfileReceived → openFromPeer → 通常のメッセージ処理に合流する。
    //
    // 2026-08-06: この経路は添付送信のバグ(ChatPage.attachFileがtransportSendを
    // 呼んでいなかった)により一度も実行されたことがなかった。初回実行に備え、
    // 各段階のログとタイムアウトを入れる。
    // ── 同一ピアへのDataPathを直列化 (2026-08-08) ──────────────────
    // 同一ピア間のNAN DataPathは1本しか張れない(詳細は _awareFileLock 参照)。
    // 先行転送が走っている間は開始せず、BLE/Nostrへ回す。
    // 待機して順番に流す案もあるが、待つ間UIが「送信中」で固まるより
    // 別経路で確実に届けた方が体験がよい。
    // ── 自分のpubkeyが無ければTCPを試さない (2026-08-13 追加) ──────
    // srcPubkey が空だと file_meta に "s" が載らず、受信側が
    // 「送信元を特定できません」で必ず破棄する。そうと分かっている
    // 転送を開始すると、ロックを45秒占有した挙句に失敗するだけで、
    // その間ほかのファイル転送も全てブロックされる(2026-08-13実測)。
    // 最初からNostr/BLEへ回す。
    const selfPk = _selfPubkey()
    if (!/^[0-9a-f]{64}$/i.test(selfPk)) {
      debugLogger.warn('TRANSPORT',
        `aware TCP: 自分のpubkeyが未設定 — TCP経路をスキップ`,
        `selfPk="${selfPk.slice(0, 16)}" mid=${mid.slice(0, 20)}`)
    } else if (!_acquireAwareFileLock(dstPubkey, mid)) {
      debugLogger.info('TRANSPORT',
        `aware TCP: peer=${dstPubkey.slice(0, 16)} は別ファイル転送中 — BLE/Nostrへ`)
    } else {
    try {
      const t0 = Date.now()
      debugLogger.trace('INFO', {
        traceId, operation: 'send_message', stage: 'ROUTE_ATTEMPT', transport: 'aware',
        peerPubkey: dstPubkey, messageId: mid,
      })
      await waitForAwarePeerIdle(dstPubkey)
      const psk = await getAwarePsk(dstPubkey)
      if (!maySendMessage(dstPubkey, mid)) return null
      const transferGid = `wf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
      debugLogger.info('TRANSPORT',
        `aware TCP: prepareFile開始 → ${dstPubkey.slice(0, 16)}`,
        `sealed=${sealedBytes}B prep=${Date.now() - t0}ms mid=${mid.slice(0, 20)}`)

      // タイムアウトの所有者はネイティブ側だけにする。以前のPromise.raceは
      // JSだけを50秒で解放し、NetworkCallback/ServerSocketを残したため、
      // フォールバック後も「file transfer already active」が続いていた。
      await WifiAware.prepareFile({
          peerId: dstPubkey,
          gid: transferGid,
          messageId: mid,
          fileName: `${mid}.enc`,
          mimeType: 'application/octet-stream',
          size: sealedBytes,
          psk,
          // ── _myPubkey ではなく鍵ストアから取る (2026-08-13 修正) ──────
          // _myPubkey は initTransport() でしか設定されないが、
          // その関数はどこからも呼ばれていなかった(=常に空文字)。
          // 結果 file_meta に "s" が載らず、受信側が送信元を解決できず
          // 「fileOffer rejected: 送信元を特定できません」で破棄していた。
          // (2026-08-13 16:18:50 実測)
          // setTransportKeys はアカウント確定直後に必ず呼ばれるので、
          // そちらを唯一の情報源にする。
          srcPubkey: selfPk,
        })
      debugLogger.info('TRANSPORT',
        `aware TCP: file_accept受信 gid=${transferGid.slice(0, 18)}`,
        `acceptWait=${Date.now() - t0}ms — payloadをBridgeへ渡します`)

      const bridgeStart = Date.now()
      const b64 = _asciiToBase64(sealed)
      await WifiAware.sendPreparedFile({ gid: transferGid, data: b64 })
      debugLogger.trace('SUCCESS', {
        traceId, operation: 'send_message', stage: 'TRANSPORT_ACCEPTED', transport: 'aware',
        peerPubkey: dstPubkey, messageId: mid, elapsedMs: Date.now() - t0, outcome: 'success',
      })
      debugLogger.success('TRANSPORT',
        `sent via WiFi Aware TCP → ${dstPubkey.slice(0, 16)} (${sealedBytes}B)`,
        `total=${Date.now() - t0}ms bridgeAndTransfer=${Date.now() - bridgeStart}ms b64=${b64.length}chars`)
      return 'aware'
    } catch (e) {
      debugLogger.warn('TRANSPORT', `aware TCP file send failed: ${e} — BLE/Nostrへ`)
    } finally {
      _releaseAwareFileLock(dstPubkey, mid)
    }
    }
  }

  if (!maySendMessage(dstPubkey, mid)) return null
  // ── Step 2: BLE ──
  const bleAddr = transportPolicy.isAllowed('ble')
    ? _resolveBleAddress(dstPubkey, opts.deviceAddress) : undefined
  if (bleAddr) {
    const attemptAt = Date.now()
    debugLogger.trace('INFO', {
      traceId, operation: 'send_message', stage: 'ROUTE_ATTEMPT', transport: 'ble',
      peerPubkey: dstPubkey, messageId: mid,
    })
    const ok = await bleMessaging.sendMessage(bleAddr, dstPubkey, content, mid).catch(() => false)
    if (ok) {
      debugLogger.trace('SUCCESS', {
        traceId, operation: 'send_message', stage: 'TRANSPORT_ACCEPTED', transport: 'ble',
        peerPubkey: dstPubkey, messageId: mid, elapsedMs: Date.now() - attemptAt, outcome: 'success',
      })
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

  debugLogger.trace('WARN', {
    traceId, operation: 'send_message', stage: 'FAILED', peerPubkey: dstPubkey,
    messageId: mid, outcome: 'failure', reason: 'no_allowed_route_succeeded',
  })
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
  if (!transportPolicy.isAllowed('ble')) return
  const cap = _peerCapabilities.get(dstPubkey)
  if (!cap || cap.bleAddresses.size === 0) return
  _pruneBleAddresses(cap, Date.now())
  const liveSet = new Set(bleService.getAllDeviceAddressesByPubkey(dstPubkey))
  const bleOnly = [...cap.bleAddresses.entries()]
    .filter(([addr, info]) => liveSet.has(addr) && !info.wifiAwareCapable)
    // 新しい順。同一端末のローテーション後アドレスが複数残っていても、
    // 総当たり送信をせず最新1件だけに送る。
    .sort((a, b) => b[1].lastSeen - a[1].lastSeen)
    .map(([addr]) => addr)
    .slice(0, MAX_BLE_FANOUT)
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
  const via = await _fallbackBleNostr(
    dstPubkey, entry.content, mid, transportPolicy.isAllowed('nostr'),
  )
  if (via === null) {
    debugLogger.warn('TRANSPORT', `all fallbacks failed mid=${mid.slice(0, 12)}`)
    _totalFailureHandler?.(mid, dstPubkey)
  }
})

// ── composable(ChatPage向けの薄いラッパー) ───────────────────
/** 配達ACKを受け取ったmidを保留から外す (2026-08-08 追加)。
 *
 * AWARE_PENDING_TTL_MS を45秒に延ばしたことで、遅延した失敗通知でも
 * フォールバックできるようになった。しかしその副作用として、
 * 「実際には相手に届いてACKも返ってきたのに、後からネイティブの
 * 失敗通知が届いてBLE/Nostrへ再送してしまう」二重送信が起こりうる。
 * 受信側はmidで重複排除するので致命傷ではないが、無駄な送信は避ける。
 * ACKが来た時点で保留を解除し、以降の失敗通知は無視させる。 */
export function notifyAwareDelivered(mid: string): void {
  cancelAwareRecovery(mid, 'delivery_ack')
  const entry = _pendingAware.get(mid)
  if (!entry) return
  clearTimeout(entry.timer)
  _pendingAware.delete(mid)
  debugLogger.debug('TRANSPORT', `aware delivered (ACK) mid=${mid.slice(0, 12)} — 保留解除`)
}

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

  /** 送信者IDだけを設定する。セッションと可用性はApp.vueの単一状態機械が所有する。 */
  async function initTransport(myPubkey: string): Promise<void> {
    _myPubkey = myPubkey
    activeTransport.value = wifiAwareReady.value
      ? 'aware'
      : (transportPolicy.isAllowed('ble') ? 'ble' : 'nostr')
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

