/**
 * useWifiAware.ts — WiFi Aware (NAN) チャンクプロトコル v2
 *
 * 【2026-07-18 全面書き換えの背景】
 * 旧プロトコルは固定145Bのcontentに約150Bの外装JSON
 * ({"_mid":"msg_…22字","_via":"aware","_src":"64hex",…}) を被せていたため、
 * パケット全体がNANの255B上限を超過し「Payload 294B exceeds NAN 255B limit」で
 * 全送信が失敗していた(E2EE導入で全メッセージが複数チャンク化して顕在化)。
 *
 * v2の設計:
 *   - 外装キーを1文字に短縮: {"m":gid,"i":n,"t":N,"c":"…"}
 *   - 送信者pubkey("s")はチャンク0にのみ載せる(64B×チャンク数の無駄を排除)
 *   - content量は「240B - そのチャンクの実測外装サイズ」で動的計算
 *     → パケットが255Bを超えることが構造的に不可能
 *   - 欠損チャンクのNACK再要求(1バッファ1回、2.5秒無進展で発動)
 *   - 送信済みチャンクを60秒キャッシュしNACKに応答
 *
 * 互換性: なし(旧形式は送受信とも削除済み)。全端末を同時に更新すること。
 *
 * このモジュールはcomposableを持たない(セッション管理・リスナー登録は
 * App.vueが担当する — HANDOFF.md §2.1)。全てモジュールレベルの共有状態。
 */
import { WifiAware } from '@/plugins/WifiAware'
import { debugLogger } from '@/services/debugLogger'
import { sealForPeer, hasTransportKeys, getTransportPubkey } from '@/services/transportCrypto'

// ── プロトコル定数 ───────────────────────────────────────────────
/** NAN Messageの実効上限255Bに対する安全予算 */
const NAN_BUDGET_BYTES = 240
/** 受信互換性のために許容する旧形式の最大チャンク数。新規送信には使わない。 */
const MAX_CHUNKS = 160
/** follow-up は制御面専用。通常データを大量チャンク化しない。 */
const MAX_DATA_FOLLOWUP_CHUNKS = 2
const MAX_CONTROL_FOLLOWUP_CHUNKS = 4
/** チャンク間の送信インターバル(STATUS_QUEUE_FULL回避・実測値) */
/** チャンク間の送信間隔。
 *
 * ── 10ms → 35ms + バースト休止 (2026-08-08) ──────────────────────
 * 実測(2026-08-08 15:40)で、6KBの画像を47チャンクで送ったところ
 * 受信側から NACK missing=34 が返った。47通中34通、実に7割超が
 * 欠落している。NANのfollow-upメッセージ送信キューが溢れており、
 * 10ms間隔では速すぎる。
 *
 * 欠落するとNACK往復で再送するため、結果的に「時間はかかるが届く」
 * 状態になっていた。最初から取りこぼさない方が速い。
 *
 * 47チャンクの場合: 46×35ms + 5×150ms ≒ 2.4秒。
 * NACK往復(数十秒)より遥かに短い。 */
const INTER_CHUNK_DELAY_MS = 35

/** 何チャンクごとに長めの休止を入れるか。
 *  一定間隔で送り続けるとキューが徐々に埋まるため、
 *  区切りでドレインさせる。 */
const CHUNK_BURST_SIZE = 8
const CHUNK_BURST_PAUSE_MS = 150
/** 受信バッファのタイムアウト */
const CHUNK_TIMEOUT_MS = 60_000
/** NACK発動: 最後のチャンク到着からこの時間進展がなければ欠損再要求 */
const NACK_AFTER_MS = 15_000
/** 送信済みチャンクキャッシュ(NACK応答用) */
const SENT_CACHE_MAX = 32
const SENT_CACHE_TTL_MS = 60_000

// ── チャンク外装 ─────────────────────────────────────────────────
interface ChunkEnvelope {
  m: string    // グループID(メッセージmid)
  i: number    // チャンクindex (0始まり)
  t: number    // 総チャンク数
  s?: string   // 送信者pubkey(チャンク0のみ)
  c: string    // content断片
}

interface ChunkBuffer {
  total:     number
  received:  Map<number, string>
  src:       string | null   // チャンク0のsから設定
  peerId:    string          // NACK送信先
  arrivedAt: number
  lastAt:    number          // 最後にチャンクが到着した時刻(NACK判定用)
  nackSent:  boolean
  nackTimer: ReturnType<typeof setTimeout> | null
}

// ── 重複排除(512件LRU) ───────────────────────────────────────────
const SEEN_MAX = 512
const seenIds = new Set<string>()
function markSeen(id: string): void {
  if (seenIds.has(id)) seenIds.delete(id)
  seenIds.add(id)
  if (seenIds.size > SEEN_MAX) {
    const oldest = seenIds.values().next().value
    if (oldest !== undefined) seenIds.delete(oldest)
  }
}

// ── 送信失敗コールバックレジストリ ───────────────────────────────
// App.vueのmessageSendFailedリスナー → notifyAwareSendFailed → 登録済みcb
// (useTransportのモジュールレベル失敗パイプラインが登録する)
export type AwareSendFailedCallback = (mid: string, peerId: string) => void
const _sendFailedCallbacks = new Set<AwareSendFailedCallback>()
export function registerAwareSendFailed(cb: AwareSendFailedCallback): () => void {
  _sendFailedCallbacks.add(cb)
  return () => _sendFailedCallbacks.delete(cb)
}
export function notifyAwareSendFailed(mid: string, peerId: string): void {
  for (const cb of _sendFailedCallbacks) {
    try { cb(mid, peerId) } catch (e) { debugLogger.warn('WIFI_AWARE', `sendFailed cb error: ${e}`) }
  }
}

// ── 送信済みチャンクキャッシュ(NACK応答用・LRU) ──────────────────
interface SentEntry { peerId: string; packets: string[]; at: number }
export interface AwareSendOptions { control?: boolean }
const _sentCache = new Map<string, SentEntry>()

/**
 * 上位層がBLE/Nostrへフォールバックした、または配達ACKを受けた時に、
 * NAN側のNACK再送権を明示的に破棄する。これが無いとフォールバック後も
 * 遅れて届いたNACKへ応答し、同じ本文を複数経路で送って輻輳を増やす。
 */
export function cancelAwareRecovery(mid: string, reason = 'settled'): void {
  const removed = _sentCache.delete(mid)
  if (removed) {
    debugLogger.debug('WIFI_AWARE',
      `aware recovery cancelled mid=${mid.slice(0, 12)} reason=${reason}`)
  }
}

// ── ピア単位の送信スケジューラ ──────────────────────────────────
// Native の sendMessage callback は「その呼び出しの完了」しか直列化しない。
// 複数 coroutine (通常送信 / ACK / NACK / 再送) が同時に走ると、端末の
// NAN follow-up キューへ並列投入されるため、JS側でも全呼び出しを1本化する。
interface QueuedAwarePacket {
  peerId: string
  data: string
  mid: string
  control: boolean
  enqueuedAt: number
  resolve: () => void
  reject: (reason: unknown) => void
}
interface PeerSendQueue {
  running: boolean
  control: QueuedAwarePacket[]
  normal: QueuedAwarePacket[]
}
const _peerSendQueues = new Map<string, PeerSendQueue>()

function _enqueueAwarePacket(
  peerId: string, data: string, mid: string, control = false,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let q = _peerSendQueues.get(peerId)
    if (!q) {
      q = { running: false, control: [], normal: [] }
      _peerSendQueues.set(peerId, q)
    }
    const item: QueuedAwarePacket = {
      peerId, data, mid, control, enqueuedAt: Date.now(), resolve, reject,
    }
    ;(control ? q.control : q.normal).push(item)
    debugLogger.debug('WIFI_AWARE',
      `awareQueue enqueue mid=${mid.slice(0, 18)} control=${control}`,
      `peer=${peerId.slice(0, 16)} controlQ=${q.control.length} normalQ=${q.normal.length}`)
    void _drainAwareQueue(peerId, q)
  })
}

async function _drainAwareQueue(peerId: string, q: PeerSendQueue): Promise<void> {
  if (q.running) return
  q.running = true
  try {
    for (;;) {
      const item = q.control.shift() ?? q.normal.shift()
      if (!item) break
      const startedAt = Date.now()
      try {
        await WifiAware.sendMessage({
          peerId: item.peerId,
          data: item.data,
          mid: item.mid,
          control: item.control,
        })
        debugLogger.debug('WIFI_AWARE',
          `awareQueue sent mid=${item.mid.slice(0, 18)}`,
          `wait=${startedAt - item.enqueuedAt}ms callback=${Date.now() - startedAt}ms ` +
          `controlQ=${q.control.length} normalQ=${q.normal.length}`)
        item.resolve()
      } catch (e) {
        debugLogger.warn('WIFI_AWARE',
          `awareQueue failed mid=${item.mid.slice(0, 18)}: ${e}`,
          `wait=${startedAt - item.enqueuedAt}ms callback=${Date.now() - startedAt}ms`)
        item.reject(e)
      }
    }
  } finally {
    q.running = false
    if (q.control.length === 0 && q.normal.length === 0) {
      _peerSendQueues.delete(peerId)
    } else {
      void _drainAwareQueue(peerId, q)
    }
  }
}

/** file_metaをNativeから直接送る前に、JS follow-upキューの完了を待つ。 */
export async function waitForAwarePeerIdle(peerId: string, timeoutMs = 15_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    const q = _peerSendQueues.get(peerId)
    if (!q || (!q.running && q.control.length === 0 && q.normal.length === 0)) return
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`aware peer queue did not become idle within ${timeoutMs}ms`)
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}
function _cacheSent(gid: string, peerId: string, packets: string[]): void {
  if (_sentCache.has(gid)) _sentCache.delete(gid)
  _sentCache.set(gid, { peerId, packets, at: Date.now() })
  // TTL掃除 + サイズ上限
  const now = Date.now()
  for (const [k, v] of _sentCache) {
    if (now - v.at > SENT_CACHE_TTL_MS) _sentCache.delete(k)
  }
  while (_sentCache.size > SENT_CACHE_MAX) {
    const oldest = _sentCache.keys().next().value
    if (oldest === undefined) break
    _sentCache.delete(oldest)
  }
}

// ── チャンク分割送信 ─────────────────────────────────────────────
/**
 * dataをチャンク分割してNAN follow-upで送る。
 * dataはASCII前提(sealForPeerの出力=ENCv2プレフィックス+base64)。
 * 各パケットは実測外装サイズを差し引いた動的サイズで詰めるため
 * 240Bを超えない。throwした場合は1チャンクも保証されない。
 */
export async function sendChunkedAwareMessage(
  peerId: string, data: string, mid: string, options: AwareSendOptions = {},
): Promise<void> {
  const src = getTransportPubkey()
  const encoder = new TextEncoder()
  const dataBytes = encoder.encode(data)

  // チャンク列を構築(動的サイズ: チャンク0はsの分だけ小さくなる)
  // contentはASCII(1文字=1バイト)前提。非ASCIIが混ざる場合も
  // バイト単位で正しく分割する。
  const pieces: string[] = []
  let offset = 0
  let idx = 0
  while (offset < dataBytes.length) {
    // 外装サイズを実測: contentを空にしたJSONのバイト長
    // tは後で確定するため最大3桁(160まで)として概算に+2の余裕を持たせる
    const env: ChunkEnvelope = idx === 0
      ? { m: mid, i: idx, t: MAX_CHUNKS, s: src, c: '' }
      : { m: mid, i: idx, t: MAX_CHUNKS, c: '' }
    const overhead = encoder.encode(JSON.stringify(env)).length + 2
    const capacity = NAN_BUDGET_BYTES - overhead
    if (capacity <= 0) throw new Error(`aware chunk overhead too large (mid=${mid})`)
    // バイト単位でスライスし、UTF-8境界を壊さないようデコード検証
    let end = Math.min(offset + capacity, dataBytes.length)
    let piece = ''
    for (;;) {
      try {
        piece = new TextDecoder('utf-8', { fatal: true }).decode(dataBytes.subarray(offset, end))
        break
      } catch {
        end--  // マルチバイト境界を跨いだ場合は1バイト戻す
        if (end <= offset) throw new Error('chunk split failed')
      }
    }
    pieces.push(piece)
    offset = end
    idx++
    if (idx > MAX_CHUNKS) {
      throw new Error(`message too large for aware (${dataBytes.length}B > ~${MAX_CHUNKS}chunks)`)
    }
  }

  const total = pieces.length
  const sendLimit = options.control
    ? MAX_CONTROL_FOLLOWUP_CHUNKS : MAX_DATA_FOLLOWUP_CHUNKS
  if (total > sendLimit) {
    throw new Error(
      `aware follow-up is control-only (${total} chunks > ${sendLimit}); use TCP/BLE/Nostr`,
    )
  }
  const packets: string[] = pieces.map((c, i) => JSON.stringify(
    i === 0 ? { m: mid, i, t: total, s: src, c } : { m: mid, i, t: total, c }
  ))

  // 240B保証の自己検査(万一超えていたらバグなので送信前に止める)
  for (const p of packets) {
    const size = encoder.encode(p).length
    if (size > 255) throw new Error(`chunk packet ${size}B exceeds NAN limit — protocol bug`)
  }

  debugLogger.info('WIFI_AWARE',
    `sendChunked → ${peerId.slice(0, 16)} chunks=${total} mid=${mid.slice(0, 12)}`,
    `totalBytes=${dataBytes.length}B`)

  _cacheSent(mid, peerId, packets)

  for (let i = 0; i < total; i++) {
    await _enqueueAwarePacket(peerId, packets[i], `${mid}#${i}`, options.control === true)
    if (total > 1 && i < total - 1) {
      // 一定数ごとに長めに休んでNANの送信キューをドレインさせる
      const pause = ((i + 1) % CHUNK_BURST_SIZE === 0)
        ? CHUNK_BURST_PAUSE_MS : INTER_CHUNK_DELAY_MS
      await new Promise(r => setTimeout(r, pause))
    }
  }
  debugLogger.debug('WIFI_AWARE',
    `sendChunked完了 mid=${mid.slice(0, 12)} chunks=${total}`)
}

/** NACK要求を受けた側: キャッシュから該当チャンクだけ再送する */
export async function resendChunks(gid: string, need: number[], requesterPeerId: string): Promise<void> {
  const entry = _sentCache.get(gid)
  if (!entry) {
    debugLogger.warn('WIFI_AWARE', `resendChunks: gid=${gid.slice(0, 12)} not in cache — ignoring`)
    return
  }
  const targets = need.filter(i => Number.isInteger(i) && i >= 0 && i < entry.packets.length)
  debugLogger.info('WIFI_AWARE', `resendChunks: gid=${gid.slice(0, 12)} → ${targets.length} chunks`)
  for (const i of targets) {
    try {
      await _enqueueAwarePacket(requesterPeerId, entry.packets[i], `${gid}#${i}r`)
      await new Promise(r => setTimeout(r, INTER_CHUNK_DELAY_MS))
    } catch (e) {
      const reason = String((e as any)?.message ?? e)
      if (reason.includes('file_transfer_busy') || reason.includes('file transfer active')) {
        // TCP転送中は通常チャンクが意図的に拒否される。残りを連打せず、
        // 次回NACKまたは上位トランスポートの再試行に委ねる。
        debugLogger.info('WIFI_AWARE',
          `resendChunks: file transfer busy — stopped at chunk ${i}`)
        break
      }
      debugLogger.warn('WIFI_AWARE', `resendChunks: chunk ${i} failed: ${e}`)
    }
  }
}

// ── 受信・再組立 ─────────────────────────────────────────────────
const _buffers = new Map<string, ChunkBuffer>()

function _pruneBuffers(): void {
  const now = Date.now()
  for (const [gid, buf] of _buffers) {
    if (now - buf.arrivedAt > CHUNK_TIMEOUT_MS) {
      debugLogger.warn('WIFI_AWARE',
        `Chunk buffer timeout gid=${gid.slice(0, 12)} (${buf.received.size}/${buf.total})`)
      if (buf.nackTimer) clearTimeout(buf.nackTimer)
      _buffers.delete(gid)
    }
  }
}

/** 欠損チャンクのNACK再要求(1バッファ1回だけ) */
async function _maybeRequestMissing(gid: string): Promise<void> {
  const buf = _buffers.get(gid)
  if (!buf || buf.nackSent || !hasTransportKeys()) return
  // NACK/ACK自身へNACKを返すと、制御メッセージが再帰的に増殖する。
  if (gid.startsWith('nk_') || gid.startsWith('ak_')) return
  if (buf.received.size >= buf.total) return
  if (Date.now() - buf.lastAt < NACK_AFTER_MS) return
  const src = buf.src
  if (!src || !/^[0-9a-f]{64}$/i.test(src)) return  // 送信元不明では要求できない

  const need: number[] = []
  for (let i = 0; i < buf.total; i++) if (!buf.received.has(i)) need.push(i)
  if (need.length === 0) return
  buf.nackSent = true

  try {
    const sealed = await sealForPeer(src, JSON.stringify({ type: 'nack', m: gid, need }))
    const nackId = `nk_${Math.random().toString(36).slice(2, 10)}`
    debugLogger.info('WIFI_AWARE', `NACK → ${src.slice(0, 16)} gid=${gid.slice(0, 12)} missing=${need.length}`)
    await sendChunkedAwareMessage(buf.peerId, sealed, nackId, { control: true })
  } catch (e) {
    debugLogger.warn('WIFI_AWARE', `NACK send failed: ${e}`)
  }
}

export interface IngestResult {
  /** complete=完成 / partial=チャンク待ちor重複 / invalid=不正パケット(破棄) */
  kind: 'complete' | 'partial' | 'invalid'
  mid?: string
  /** チャンク0の申告src(参考値。真の認証は復号成功) */
  src?: string
  content?: string
}

/**
 * WiFi Aware messageReceivedの生データを1件処理する。
 * v2チャンク形式以外は全て invalid(旧形式・平文は受理しない)。
 */
export function ingestAwarePacket(rawContent: string, fromPeerId: string): IngestResult {
  let parsed: Record<string, unknown> | null = null
  try { parsed = JSON.parse(rawContent) } catch { return { kind: 'invalid' } }
  if (!parsed || typeof parsed !== 'object') return { kind: 'invalid' }

  const gid   = parsed['m']
  const idx   = parsed['i']
  const total = parsed['t']
  const c     = parsed['c']
  const s     = parsed['s']

  // 厳格な検証(ネイティブChunkAssemblerのNPE型クラッシュと同種の事故を防ぐ)
  if (typeof gid !== 'string' || gid.length === 0 || gid.length > 64) return { kind: 'invalid' }
  if (!Number.isInteger(idx) || !Number.isInteger(total)) return { kind: 'invalid' }
  if ((total as number) < 1 || (total as number) > MAX_CHUNKS) return { kind: 'invalid' }
  if ((idx as number) < 0 || (idx as number) >= (total as number)) return { kind: 'invalid' }
  if (typeof c !== 'string' || c.length > 255) return { kind: 'invalid' }
  if (s !== undefined && (typeof s !== 'string' || !/^[0-9a-f]{64}$/i.test(s))) return { kind: 'invalid' }

  const chunkKey = `${gid}#${idx}`
  if (seenIds.has(chunkKey)) return { kind: 'partial', mid: gid }
  markSeen(chunkKey)

  _pruneBuffers()
  let buf = _buffers.get(gid)
  if (!buf) {
    buf = {
      total: total as number, received: new Map(), src: null,
      peerId: fromPeerId, arrivedAt: Date.now(), lastAt: Date.now(),
      nackSent: false, nackTimer: null,
    }
    _buffers.set(gid, buf)
  }
  if ((total as number) !== buf.total) return { kind: 'invalid' }  // total矛盾パケット
  buf.received.set(idx as number, c as string)
  buf.lastAt = Date.now()
  if (typeof s === 'string') buf.src = s.toLowerCase()

  if (buf.received.size < buf.total) {
    // 欠損検出タイマー(進展のたびに張り直し)
    if (buf.nackTimer) clearTimeout(buf.nackTimer)
    buf.nackTimer = setTimeout(() => { _maybeRequestMissing(gid) }, NACK_AFTER_MS + 50)
    return { kind: 'partial', mid: gid }
  }

  // 全チャンク到達 → index順に結合
  if (buf.nackTimer) clearTimeout(buf.nackTimer)
  const parts: string[] = []
  for (let i = 0; i < buf.total; i++) {
    const part = buf.received.get(i)
    if (part === undefined) return { kind: 'partial', mid: gid }
    parts.push(part)
  }
  _buffers.delete(gid)

  if (seenIds.has(gid)) return { kind: 'partial', mid: gid }  // メッセージ単位の重複
  markSeen(gid)

  return { kind: 'complete', mid: gid, src: buf.src ?? undefined, content: parts.join('') }
}

// ── 対応チェック ─────────────────────────────────────────────────
export async function checkAwareAvailability(): Promise<{ available: boolean; reason?: string }> {
  try {
    const r = await WifiAware.isAvailable()
    return { available: !!r.available, reason: (r as any).reason }
  } catch (e) {
    return { available: false, reason: String(e) }
  }
}
