import { AbstractSimplePool } from 'nostr-tools/abstract-pool'
import { normalizeURL } from 'nostr-tools/utils'
import { tracedRelaySocket } from './dmWireDiagnostics'
import { RelayPublishGate } from './relayPublishGate'
import { unpackNostrMessage } from './messageOrder'
import { openDmSubscription } from './dmSubscription'
import { androidRetryClock } from './androidRetryClock'
import { DmRelayRecovery } from './dmRelayRecovery'
/**
 * nostrService.ts
 *
 * DM層はNIP-17 (kind:14 rumor → kind:13 seal → kind:1059 gift wrap) を使用。
 *
 * 2026-07-07: NIP-04 (kind:4) から移行。
 *   NIP-04はevent.pubkey(=送信者本人の鍵)と 'p' タグ(=受信者本人の鍵)が
 *   平文でリレーに乗るため、リレー運営者は暗号文を一切復号せずに
 *   「いつ誰から誰へ送ったか」を丸ごと把握できてしまっていた。
 *
 *   NIP-17ではgift wrap(kind:1059)の署名鍵をメッセージ毎に使い捨て生成することで
 *   送信者の身元をリレーから隠し、seal/wrapのcreated_atを最大48時間ランダムにずらす
 *   ことで送信時刻の相関も崩す。受信者のpubkeyは仕様上 'p' タグに平文で残るため、
 *   これは別途「会話ごとの受信用ローテーション鍵」で対応する(次のステップ)。
 */
import {
  generateSecretKey, getPublicKey, getEventHash, finalizeEvent, verifyEvent,
  SimplePool,
  type Filter, type Event, type UnsignedEvent,
} from 'nostr-tools'
import ngeohash from 'ngeohash'
import { encodeNostrContact, findNostrContact, normalizeRelayHints } from './nostrContact'
import type { Account, PeerProfile } from '@/types'
import { debugLogger } from './debugLogger'
import { openGiftWrap } from './openGiftWrap'
import { encryptNip44, generateKeyPair } from './crypto'
import { connectionLedger, type ConnectionIdentity } from './connectionLedger'
import { Preferences } from '@capacitor/preferences'

export const CONNECT_REQUEST_TYPE = 'immunechat_connect_request'
export const CONNECT_ACCEPT_TYPE  = 'immunechat_connect_accept'
export const CONNECT_REJECT_TYPE  = 'immunechat_connect_reject'

export interface ConnectRequestPayload {
  type: typeof CONNECT_REQUEST_TYPE
  displayName: string
  handle: string
  avatarUri?: string
  /** v2: retries and responses for one logical request share this id. */
  requestId?: string
  createdAt?: number
  expiresAt?: number
}

export interface ConnectResponsePayload {
  type: typeof CONNECT_ACCEPT_TYPE | typeof CONNECT_REJECT_TYPE
  requestId?: string
  createdAt?: number
  expiresAt?: number
}


const CONNECT_CONTROL_TTL_MS = 24 * 60 * 60_000
const SEEN_WRAP_LIMIT = 4096
// v1 marked wraps before durable processing; replay the existing seven-day window once.
const SEEN_WRAP_KEY_PREFIX = 'immunechat_nostr_seen_wraps_v2:'

function hexToBytes(hex: string): Uint8Array {
  const arr = new Uint8Array(hex.length / 2)
  for (let i = 0; i < hex.length; i += 2) arr[i / 2] = parseInt(hex.slice(i, i + 2), 16)
  return arr
}

// NIP-50検索対応リレー（優先）
const NIP50_RELAYS = [
  'wss://relay.nostr.band',
  'wss://nostr.mom',
  'wss://search.nos.today',
  'wss://nos.lol',
  'wss://nostr.wine',
]

// 2026-07-18更新: 実機テストで relay.nostr.band / relay.snort.social が
// 応答なし(empty)だったため入れ替え。NIP-17(kind:1059 gift wrap)を
// 受け付ける汎用リレーを優先。リレーは設定画面から変更可能。
export const DEFAULT_RELAYS = [
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://relay.primal.net',
  'wss://relay.0xchat.com',
  'wss://nostr.mom',
]

const GEOHASH_PRECISION_MAP = [
  { precision: 7, rangeKm: 0.15 },
  { precision: 6, rangeKm: 1.2 },
  { precision: 5, rangeKm: 5 },
  { precision: 4, rangeKm: 40 },
  { precision: 3, rangeKm: 300 },
  { precision: 2, rangeKm: 2500 },
]

/** 発行する階層geohashの下限(約±1250km)と上限(約±0.6km)。
 *  上限を7にしない理由は publishProfile 内のコメントを参照。 */
export const GEOHASH_MIN_PRECISION = 2
export const GEOHASH_PUBLISH_MAX_PRECISION = 6

export function rangeToGeohashPrecision(rangeKm: number): number {
  for (const entry of GEOHASH_PRECISION_MAP) {
    if (rangeKm <= entry.rangeKm) {
      // 発行していない精度で検索しても完全一致しないため、上限で頭打ちにする
      return Math.min(entry.precision, GEOHASH_PUBLISH_MAX_PRECISION)
    }
  }
  return GEOHASH_MIN_PRECISION
}

export function generateAccount(handle: string, displayName: string): Account {
  const privateKeyBytes = generateSecretKey()
  const privateKeyHex = Buffer.from(privateKeyBytes).toString('hex')
  const publicKeyHex = getPublicKey(privateKeyBytes)
  return { handle, displayName, avatarUri: undefined, privateKey: privateKeyHex, publicKey: publicKeyHex, createdAt: Date.now() }
}

export function restoreAccount(privateKeyHex: string, handle: string, displayName: string): Account {
  const privateKeyBytes = Uint8Array.from(Buffer.from(privateKeyHex, 'hex'))
  const publicKeyHex = getPublicKey(privateKeyBytes)
  return { handle, displayName, avatarUri: undefined, privateKey: privateKeyHex, publicKey: publicKeyHex, createdAt: Date.now() }
}

function eventToProfile(event: Event): PeerProfile {
  const metadata = JSON.parse(event.content)
  return {
    publicKey: event.pubkey,
    handle: metadata.name ?? event.pubkey.slice(0, 8),
    displayName: metadata.display_name ?? metadata.name ?? 'Unknown',
    avatarUri: metadata.picture ?? null,
    bio: typeof metadata.about === 'string' ? metadata.about.slice(0, 1000) : undefined,
    nip05: metadata.nip05 ?? null,
    rssi: undefined,
    geohash: null,
    following: false,
    blocked: false,
    lastSeen: event.created_at * 1000,
    profileUpdatedAt: event.created_at,
  }
}

// NIP-17: seal/wrapのcreated_atを最大48時間ランダムにずらす（タイミング相関対策）
function jitteredTimestamp(): number {
  return Math.floor(Date.now() / 1000 - Math.random() * 172800)
}

function createRelayPool(): SimplePool {
  if (typeof WebSocket === 'undefined') return new SimplePool()
  return new AbstractSimplePool({
    verifyEvent, maxWaitForConnection: 3000,
    websocketImplementation: tracedRelaySocket(WebSocket, (stage, detail) =>
      debugLogger.info('NOSTR', stage, detail)),
  })
}

export class NostrService {
  private pool: SimplePool
  private relays: string[]
  private readonly publishGate = new RelayPublishGate({
    load: async () => (await Preferences.get({ key: 'immunechat_relay_publish_cooldown_v1' })).value,
    save: value => Preferences.set({ key: 'immunechat_relay_publish_cooldown_v1', value }),
  }, (relay, stage, detail) => {
    const label = relay ? new URL(relay).origin : ''
    debugLogger.info('NOSTR', `publish_${stage}`, `relay=${label} ${detail}`)
  })
  private enabled = true
  account: Account | null = null  // conversations.ts から参照するためpublic
  private _lastProfilePublishKey = ''
  private _lastProfilePublishAt = 0
  private _profilePublishInFlight: Promise<void> | null = null
  private readonly _profileRepublishIntervalMs = 6 * 60 * 60_000
  private _inboundGeneration = 0
  private _inboundQueue: Promise<void> = Promise.resolve()
  private _processingWraps = new Set<string>()
  private _contactRelayHints = new Map<string, string[]>()
  private _dmRelayCache = new Map<string, { relays: string[]; expiresAt: number }>()
  private readonly _dmRelayCacheMs = 10 * 60_000

  onConnectRequest?: (fromPubkey: string, payload: ConnectRequestPayload) => void | Promise<void>
  onConnectResponse?: (fromPubkey: string, accepted: boolean, payload?: ConnectResponsePayload) => void | Promise<void>

  constructor(relays: string[] = DEFAULT_RELAYS) {
    this.pool = createRelayPool()
    this.relays = relays
  }

  setAccount(account: Account) {
    if (this.account?.publicKey !== account.publicKey) {
      this._inboundGeneration++
      this._dmHandler = undefined
      this._dmStartGeneration++
      this._dmSub?.close()
      this._dmSub = null
      this._contactRelayHints.clear()
      this._dmRelayCache.clear()
      this._lastProfilePublishKey = ''
      this._lastProfilePublishAt = 0
      this._resetInboundLedger()
    }
    this.account = account
  }
  setRelays(relays: string[]) {
    const clean = normalizeRelayHints(relays, 16)
    const next = clean.length > 0 ? clean : DEFAULT_RELAYS
    if (JSON.stringify(next) === JSON.stringify(this.relays)) return
    this.relays = next
    this._dmRelayCache.clear()
    this.closeDiscovery()
    if (this.enabled && this._dmHandler) {
      this.subscribeDMs(0, this._dmHandler)
      void this.publishDmRelayList().catch(error => debugLogger.warn('NOSTR', 'inbox_republish_failed', String(error)))
    }
  }

  setContactRelayHints(publicKey: string, hints: string[] = []) {
    if (!/^[0-9a-f]{64}$/.test(publicKey)) return
    const clean = normalizeRelayHints(hints)
    if (!clean.length) return
    if (JSON.stringify(this._contactRelayHints.get(publicKey)) === JSON.stringify(clean)) return
    this._contactRelayHints.delete(publicKey)
    this._contactRelayHints.set(publicKey, clean)
    if (this._contactRelayHints.size > 256) this._contactRelayHints.delete(this._contactRelayHints.keys().next().value!)
    this._dmRelayCache.delete(publicKey)
  }

  contactReference(): string {
    if (!this.account) throw new Error('No account set')
    return encodeNostrContact(this.account.publicKey, this.dmInboxRelays)
  }

  /** TransportPolicyからNostrの全ソケット・購読を一括で停止/再開する。 */
  setEnabled(enabled: boolean, reason = 'runtime'): void {
    if (this.enabled === enabled) return
    this.enabled = enabled
    debugLogger.info('POLICY', `Nostr ${enabled ? 'enabled' : 'disabled'}`, reason)
    if (!enabled) {
      this._inboundGeneration++
      this._processingWraps.clear()
      try { this._dmSub?.close() } catch { /* ignore */ }
      this._dmSub = null
      this._dmHandler = undefined
      this._dmStartGeneration++
      this.closeDiscovery()
      if (this._dmResubTimer) clearInterval(this._dmResubTimer)
      this._dmResubTimer = null
      this.pool.destroy()
      // 再度有効化された場合に古いWebSocketを再利用しない。
      this.pool = createRelayPool()
    }
  }

  isEnabled(): boolean { return this.enabled }

  private requireEnabled(operation: string): void {
    if (this.enabled) return
    debugLogger.info('POLICY', `Nostr operation blocked: ${operation}`)
    throw new Error('NOSTR_DISABLED_BY_TRANSPORT_POLICY')
  }

  /** NIP-17 Inboxとして公開・購読するリレー。仕様推奨の1〜3件に制限する。 */
  get dmInboxRelays(): string[] {
    return [...new Set(this.relays)].slice(0, 3)
  }

  private publishControlled(relays: string[], event: Event): Promise<string>[] {
    const generation = this._inboundGeneration, account = this.account?.publicKey
    return relays.map(relay => this.publishGate.run(relay,
      () => this.enabled && generation === this._inboundGeneration && account === this.account?.publicKey,
      async () => {
        const subscription = this._dmSub
        let result: string
        try {
          result = await this.pool.publish([relay], event, {
            onauth: async template => {
              if (!this.enabled || generation !== this._inboundGeneration || account !== this.account?.publicKey) throw new Error('NOSTR_SESSION_CHANGED')
              return finalizeEvent(template, this.privateKeyBytes)
            },
          })[0]
        } catch (error) {
          // An open socket that never answers is a dead connection the WebView
          // has not noticed (typically after hours of suspension). Replace it,
          // or every later publish and subscription on it times out as well.
          if (/publish timed out/i.test(String((error as Error)?.message ?? error))) this.resetRelays([relay], 'publish_timeout')
          throw error
        }
        if (result.startsWith('connection failure:')) throw new Error(result)
        if (this.enabled && generation === this._inboundGeneration && account === this.account?.publicKey
          && subscription === this._dmSub) {
          subscription?.publishAccepted(relay)
        }
        return result
      }))
  }

  /** pool.publish()が返すPromise配列のうち、少なくとも1リレーのOKを待つ。 */
  private async publishAtLeastOne(relays: string[], event: Event, label: string): Promise<string> {
    this.requireEnabled(label)
    if (relays.length === 0) throw new Error(`${label}: no relay configured`)
    const attempts = this.publishControlled(relays, event).map(p => p.then(reason => {
      // nostr-tools 2.23.5 は初回接続失敗を reject ではなく
      // "connection failure: ..." という解決値で返すため、受理成功と区別する。
      if (reason.startsWith('connection failure:')) throw new Error(reason)
      return reason
    }))
    const result = await Promise.any(attempts)
    debugLogger.success('NOSTR', `${label}: relay accepted`, String(result ?? ''))
    return String(result ?? '')
  }

  private get privateKeyBytes(): Uint8Array {
    if (!this.account) throw new Error('No account set')
    return hexToBytes(this.account.privateKey)
  }

  /**
   * プロフィールをNostrリレーに公開
   * kind:0は仕様上も発見用途の公開データなのでNIP-17でラップしない
   * ★ 全リレーに並列発行し、geohashタグも付与して検索・発見しやすくする
   */
  /** Resolves once a profile publish in progress (if any) has finished, at most after `timeoutMs`. */
  async profilePublishSettled(timeoutMs = 10_000): Promise<void> {
    const inFlight = this._profilePublishInFlight
    if (!inFlight) return
    await Promise.race([inFlight.catch(() => {}), new Promise(resolve => setTimeout(resolve, timeoutMs))])
  }

  async publishProfile(lat?: number, lng?: number): Promise<void> {
    if (!this.enabled) {
      debugLogger.info('POLICY', 'Nostr operation blocked: publishProfile')
      return
    }
    if (!this.account) return
    const locationKey = lat !== undefined && lng !== undefined
      ? ngeohash.encode(lat, lng, GEOHASH_PUBLISH_MAX_PRECISION) : ''
    const publishKey = JSON.stringify({
      p: this.account.publicKey,
      h: this.account.handle,
      n: this.account.displayName,
      a: this.account.avatar ?? this.account.avatarUri ?? '',
      b: this.account.bio ?? '',
      g: locationKey,
    })
    const now = Date.now()
    if (publishKey === this._lastProfilePublishKey &&
        now - this._lastProfilePublishAt < this._profileRepublishIntervalMs) {
      debugLogger.debug('NOSTR', 'publishProfile skipped (unchanged)',
        `age=${now - this._lastProfilePublishAt}ms`)
      return
    }
    if (this._profilePublishInFlight) {
      debugLogger.debug('NOSTR', 'publishProfile joined in-flight request')
      return this._profilePublishInFlight
    }
    const tags: string[][] = []
    if (lat !== undefined && lng !== undefined) {
      // ── 階層geohashタグ (2026-08-06 修正) ────────────────────
      // Nostrのタグフィルタ('#g')は完全一致で、前方一致に対応しない。
      // 従来は精度6固定で発行していたが、検索側は
      // rangeToGeohashPrecision(rangeKm) で桁数を決めるため
      // (既定10km → 精度4)、文字列が一致せず発見が常に0件だった。
      //
      // 対策として精度2〜GEOHASH_PUBLISH_MAX_PRECISIONの全階層を付与する。
      // Nostrの位置情報系で一般的な手法で、検索側は無変更で動く。
      //
      // 上限を6に留める理由:
      //   精度7は約±76mまで位置が絞られ、公開リレーに恒久的に残る。
      //   リレーは削除要求に応じない前提で運用すべきなので、
      //   近距離チャットに不要な精度は最初から発行しない。
      //   精度6は約±0.6kmで、BLE/WiFi Awareの実効距離を十分覆う。
      // 副作用: 検索範囲0.15km(精度7)を選ぶとNostr発見は成立しなくなるが、
      //   その距離帯はBLE/WiFi Awareの担当領域なので実害はない。
      for (let p = GEOHASH_MIN_PRECISION; p <= GEOHASH_PUBLISH_MAX_PRECISION; p++) {
        tags.push(['g', ngeohash.encode(lat, lng, p)])
      }
    }
    const event: UnsignedEvent = {
      kind: 0,
      created_at: Math.floor(Date.now() / 1000),
      tags,
      content: JSON.stringify({
        name: this.account.handle,
        display_name: this.account.displayName,
        picture: this.account.avatar ?? this.account.avatarUri ?? '',
        ...(this.account.bio ? { about: this.account.bio } : {}),
        immunechat: true,
      }),
      pubkey: this.account.publicKey,
    }
    const signed = finalizeEvent(event, this.privateKeyBytes)
    const allRelays = [...new Set([...this.relays, ...NIP50_RELAYS])]
    debugLogger.info('NOSTR', 'publishProfile()', `handle=${this.account.handle} lat=${lat?.toFixed(4)} to ${allRelays.length} relays`)
    this._profilePublishInFlight = (async () => {
      try {
        await this.publishAtLeastOne(allRelays, signed, 'publishProfile')
        this._lastProfilePublishKey = publishKey
        this._lastProfilePublishAt = Date.now()
        debugLogger.success('NOSTR', 'publishProfile OK')
      } catch(e: any) {
        debugLogger.error('NOSTR', 'publishProfile failed', e?.message)
      }
    })()
    try {
      await this._profilePublishInFlight
    } finally {
      this._profilePublishInFlight = null
    }
  }

  /**
   * NIP-17 kind:10050 Inboxリレー一覧を公開する。
   * DM本体はこの一覧へだけ送り、一覧イベント自体は探索可能な広いリレー群へ複製する。
   */
  async publishDmRelayList(): Promise<void> {
    if (!this.enabled) return
    if (!this.account) return
    const inboxRelays = this.dmInboxRelays
    if (inboxRelays.length === 0) throw new Error('No DM inbox relay configured')
    const event = finalizeEvent({
      kind: 10050,
      created_at: Math.floor(Date.now() / 1000),
      tags: inboxRelays.map(url => ['relay', url]),
      content: '',
    }, this.privateKeyBytes)
    const indexRelays = [...new Set([...this.relays, ...DEFAULT_RELAYS])]
    await this.publishAtLeastOne(indexRelays, event, 'publishDmRelayList')
    this._dmRelayCache.set(this.account.publicKey, {
      relays: inboxRelays,
      expiresAt: Date.now() + this._dmRelayCacheMs,
    })
  }

  /** 受信者の最新kind:10050を検証して取得する。見つからなければ送信しない。 */
  private async fetchDmInboxRelays(publicKey: string): Promise<string[]> {
    this.requireEnabled('fetchDmInboxRelays')
    const cached = this._dmRelayCache.get(publicKey)
    if (cached && cached.expiresAt > Date.now()) return cached.relays
    const lookupRelays = [...new Set([...(this._contactRelayHints.get(publicKey) ?? []), ...this.relays, ...DEFAULT_RELAYS])]
    return new Promise((resolve) => {
      let latest: Event | null = null
      let settled = false
      let sub: { close: () => void } | null = null
      let timer: ReturnType<typeof setTimeout> | null = null
      const finish = () => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        try { sub?.close() } catch { /* ignore */ }
        const relays = latest
          ? normalizeRelayHints(latest.tags.filter(tag => tag[0] === 'relay').map(tag => tag[1]))
          : []
        if (relays.length > 0) {
          this._dmRelayCache.set(publicKey, {
            relays,
            expiresAt: Date.now() + this._dmRelayCacheMs,
          })
        }
        resolve(relays)
      }
      sub = this.pool.subscribeMany(lookupRelays, {
        kinds: [10050], authors: [publicKey], limit: 5,
      }, {
        onevent: (event) => {
          if (event.pubkey !== publicKey || !verifyEvent(event)) return
          if (event.kind !== 10050 || event.created_at > Math.floor(Date.now() / 1000) + 60) return
          if (!latest || event.created_at > latest.created_at || (event.created_at === latest.created_at && event.id < latest.id)) latest = event
        },
        oneose: finish,
      })
      timer = setTimeout(finish, 5000)
    })
  }

  /**
   * NIP-17 gift wrap でDMを送信する
   * rumor(kind:14, 平文, 未署名) → seal(kind:13, 本鍵で署名しNIP-44暗号化)
   *   → wrap(kind:1059, 使い捨て鍵で署名しNIP-44で再暗号化)
   */
  async sendEncryptedDM(recipientPublicKey: string, plaintext: string, canSend: () => boolean = () => true): Promise<Event> {
    if (!canSend()) throw new Error('MESSAGE_CANCELLED')
    this.requireEnabled('sendEncryptedDM')
    if (!this.account) throw new Error('No account set')
    if (!/^[0-9a-f]{64}$/.test(recipientPublicKey))
      throw new Error(`invalid recipientPublicKey: "${recipientPublicKey?.slice(0,20)}"`)

    const sendGeneration = this._inboundGeneration
    const senderPrivHex = this.account.privateKey
    const senderPubkey = this.account.publicKey
    debugLogger.info('NOSTR', `sendEncryptedDM(NIP-17) → ${recipientPublicKey.slice(0,16)}`,
      `relays=${this.relays.length}`)

    // 1. rumor: 実際のメッセージ本体。平文のまま・署名なし（seal/wrapの暗号化で保護される）
    const rumorTemplate: UnsignedEvent = {
      kind: 14,
      created_at: Math.floor(unpackNostrMessage({ id: '', created_at: Math.floor(Date.now() / 1000) }, plaintext).createdAt / 1000),
      tags: [['p', recipientPublicKey]],
      content: plaintext,
      pubkey: senderPubkey,
    }
    // NIP-17 kind:14 is unsigned, but its canonical id is still required and is
    // the stable logical identity beneath independently generated gift wraps.
    const rumor = { ...rumorTemplate, id: getEventHash(rumorTemplate) }

    // 2. seal: rumorをNIP-44で暗号化し、送信者の本鍵で署名する
    const sealContent = encryptNip44(JSON.stringify(rumor), senderPrivHex, recipientPublicKey)
    const seal = finalizeEvent(
      { kind: 13, created_at: jitteredTimestamp(), tags: [], content: sealContent },
      hexToBytes(senderPrivHex)
    )

    // 3. gift wrap: sealをNIP-44で再暗号化し、使い捨て鍵で署名する（送信者の身元を隠す）
    const wrapKey = generateKeyPair()
    const wrapContent = encryptNip44(JSON.stringify(seal), wrapKey.privateKey, recipientPublicKey)
    const wrap = finalizeEvent(
      { kind: 1059, created_at: jitteredTimestamp(), tags: [['p', recipientPublicKey]], content: wrapContent },
      hexToBytes(wrapKey.privateKey)
    )

    // ACK確認: 少なくとも1リレーがOK(true)を返すまで待つ（最大8秒）。
    // ★ 2026-07-19 重大修正: nostr-toolsのpool.publish()が返すPromiseは
    // 「resolve = リレーがOK(true)で受理」「reject = OK(false)や接続失敗」であり、
    // resolve値は理由文字列(成功時は空が正常)。以前は空文字列を失敗扱いに
    // していたため、実際にはリレーに届いているのに全滅と誤判定して例外を投げ、
    // 全メッセージが保留中に落ちていた(実機ログの「relay response: (empty)」×N
    // →「all relays failed」はすべてこの誤判定)。
    const allSendRelays = await this.fetchDmInboxRelays(recipientPublicKey)
    // 設定変更中に非同期lookupが完了しても、無効化後の新しいpoolへ送らない。
    this.requireEnabled('sendEncryptedDM:publish')
    if (this.account?.publicKey !== senderPubkey || sendGeneration !== this._inboundGeneration) throw new Error('NOSTR_ACCOUNT_CHANGED')
    if (allSendRelays.length === 0) {
      debugLogger.warn('NOSTR', 'recipient_inbox_unavailable', `peer=${recipientPublicKey.slice(0,16)}`)
      throw new Error('Recipient inbox relay information is unavailable; reconnect and retry')
    }
    if (!canSend()) throw new Error('MESSAGE_CANCELLED')
    const pubResults = this.publishControlled(allSendRelays, wrap)
    let ackOk = false
    const ackPromise = Promise.any(
      pubResults.map((p: Promise<string>, i: number) =>
        p.then((reason: string) => {
          if (reason.startsWith('connection failure:')) throw new Error(reason)
          // resolve = 受理。理由は空でも成功。
          debugLogger.success('NOSTR', `relay OK: ${allSendRelays[i]}`, reason || '')
          return allSendRelays[i]
        }).catch((err: any) => {
          debugLogger.warn('NOSTR', `relay NG: ${allSendRelays[i]}`, String(err?.message ?? err))
          throw err
        })
      )
    ).then(url => { ackOk = true; debugLogger.success('NOSTR', `relay ACK OK: ${url}`); return url })
     .catch(() => { debugLogger.warn('NOSTR', 'all relays rejected or unreachable'); return null })
    let ackTimer: ReturnType<typeof setTimeout> | undefined
    try { await Promise.race([ackPromise, new Promise(res => { ackTimer = setTimeout(res, 8000) })]) }
    finally { clearTimeout(ackTimer) }
    if (!ackOk) {
      // どのリレーにも受理されなかった場合のみ失敗(呼び出し元が保留キューへ)
      debugLogger.warn('NOSTR', 'no relay ACK — message may not be delivered')
      throw new Error('No relay acknowledged the message within timeout')
    }
    return wrap
  }

  async sendConnectionRequest(recipientPublicKey: string, identity?: ConnectionIdentity): Promise<string> {
    if (!this.account) throw new Error('No account set')
    const owner = this.account.publicKey
    const request = identity ?? await connectionLedger.begin(owner, recipientPublicKey)
    if (this.account?.publicKey !== owner) throw new Error('Account changed')
    const { requestId, createdAt, expiresAt } = request
    const traceId = `request:${requestId}`
    const payload: ConnectRequestPayload = {
      type: CONNECT_REQUEST_TYPE,
      displayName: this.account.displayName,
      handle: this.account.handle,
      avatarUri: this.account.avatarUri,
      requestId,
      createdAt, expiresAt,
    }
    debugLogger.trace('INFO', {
      traceId, operation: 'connection_request', stage: 'ROUTE_ATTEMPT',
      transport: 'nostr', peerPubkey: recipientPublicKey, requestId,
    })
    await this.sendEncryptedDM(recipientPublicKey, JSON.stringify(payload))
    debugLogger.trace('SUCCESS', {
      traceId, operation: 'connection_request', stage: 'TRANSPORT_ACCEPTED',
      transport: 'nostr', peerPubkey: recipientPublicKey, requestId, outcome: 'success',
    })
    await connectionLedger.markSent(owner, recipientPublicKey, requestId, 'nostr')
    return requestId
  }

  async sendConnectionResponse(recipientPublicKey: string, accepted: boolean, requestId?: string): Promise<void> {
    const now = Date.now()
    const payload: ConnectResponsePayload = {
      type: accepted ? CONNECT_ACCEPT_TYPE : CONNECT_REJECT_TYPE,
      requestId,
      createdAt: now,
      expiresAt: now + CONNECT_CONTROL_TTL_MS,
    }
    await this.sendEncryptedDM(recipientPublicKey, JSON.stringify(payload))
    debugLogger.trace('SUCCESS', {
      traceId: `request:${requestId ?? 'legacy'}`, operation: 'connection_response',
      stage: 'TRANSPORT_ACCEPTED', transport: 'nostr', peerPubkey: recipientPublicKey,
      requestId, outcome: 'success', reason: accepted ? 'accepted' : 'rejected',
    })
  }

  /**
   * NIP-17 gift wrap の受信・復号
   * wrap(使い捨て鍵で復号) → seal(署名検証 必須) → rumor(実送信者・実時刻)
   */
  private _dmSub: DmRelayRecovery | null = null
  private _dmHandler?: (event: Event, plaintext: string) => void | Promise<void>
  private _dmStartGeneration = 0
  /** discoverNearbyUsers の購読。scan()が30秒ごとに呼ぶため、保持して
   *  次回呼び出し時に必ず閉じる。放置すると購読が単調増加し、
   *  各購読が全リレーへのWebSocketを保持し続けて電池を消費する。
   *  (2026-08-06: 実測13分で14本リークしていた) */
  private _discoverySub: { close: () => void } | null = null
  private _dmResubTimer: ReturnType<typeof setInterval> | null = null

  /** Per-relay recovery plus a low-frequency refresh for silently stale sockets. */
  subscribeDMs(_since: number, onMessage: (event: Event, plaintext: string) => void | Promise<void>) {
    if (!this.enabled || !this.account) return
    this._dmHandler = onMessage
    const generation = ++this._dmStartGeneration
    if (this._dmResubTimer) clearInterval(this._dmResubTimer)
    this._dmSub?.close()
    this._dmSub = null
    this._dmResubTimer = setInterval(() => this.recoverDMs('periodic_5min'), 5 * 60_000)
    void this._ensureInboundLedgerLoaded().then(() => {
      if (this.enabled && generation === this._dmStartGeneration) this._openDmSub(onMessage)
    })
  }

  private _relayResetAt = new Map<string, number>()

  /** Discard pooled sockets and reopen the DM subscription on fresh ones.
   * A socket left open while the WebView was frozen or the network changed can
   * be half-open: the WebView still reports it open, but nothing arrives. Its
   * REQ never gets EOSE and its EVENTs never get OK, and nostr-tools keeps using
   * it until the app restarts. Pass no relays to replace every connection. */
  resetRelays(relays: string[] | undefined, reason: string): void {
    if (!this.enabled) return
    const now = Date.now()
    const targets = (relays ?? [...this.pool.listConnectionStatus().keys()]).filter(relay => {
      const key = normalizeURL(relay)
      // Several publishes can time out together; one replacement is enough.
      if (now - (this._relayResetAt.get(key) ?? -Infinity) < 10_000) return false
      this._relayResetAt.set(key, now)
      return true
    })
    if (targets.length === 0) return
    debugLogger.info('NOSTR', 'relay_connections_reset', `reason=${reason} relays=${targets.join(',')}`)
    try { this.pool.close(targets) } catch (error) { debugLogger.warn('NOSTR', 'relay_reset_failed', String(error)) }
    this._dmSub?.reconnect(reason, relays ? targets : undefined)
  }

  recoverDMs(reason: 'app_resume' | 'network_online' | 'periodic_5min'): void {
    if (!this.enabled || !this.account) return
    this._dmSub?.refresh(reason)
  }

  private _seenWraps = new Set<string>()
  private _seenWrapOrder: string[] = []
  private _seenWrapsLoadedFor = ''
  private _seenWrapLoad: Promise<void> | null = null
  private _seenWrapSaveTimer: ReturnType<typeof setTimeout> | null = null

  private _resetInboundLedger() {
    if (this._seenWrapSaveTimer) clearTimeout(this._seenWrapSaveTimer)
    this._seenWrapSaveTimer = null
    this._seenWrapLoad = null
    this._seenWrapsLoadedFor = ''
    this._processingWraps.clear()
    this._seenWraps.clear()
    this._seenWrapOrder = []
  }

  private async _ensureInboundLedgerLoaded(): Promise<void> {
    if (!this.account) return
    const pubkey = this.account.publicKey
    if (this._seenWrapsLoadedFor === pubkey) return
    if (this._seenWrapLoad) return this._seenWrapLoad
    const generation = this._inboundGeneration
    const loading = (async () => {
      try {
        const { value } = await Preferences.get({ key: SEEN_WRAP_KEY_PREFIX + pubkey })
        if (this.account?.publicKey !== pubkey || generation !== this._inboundGeneration) return
        const parsed = value ? JSON.parse(value) : []
        const ids = Array.isArray(parsed) ? parsed.filter(id => typeof id === 'string').slice(-SEEN_WRAP_LIMIT) : []
        this._seenWrapOrder = ids
        this._seenWraps = new Set(ids)
        debugLogger.info('NOSTR', `inbound ledger restored: ${ids.length} wrap ids`)
      } catch (e: any) {
        if (generation !== this._inboundGeneration) return
        this._seenWrapOrder = []
        this._seenWraps.clear()
        debugLogger.warn('NOSTR', 'inbound ledger restore failed; starting empty', e?.message)
      }
      if (this.account?.publicKey === pubkey) this._seenWrapsLoadedFor = pubkey
    })().finally(() => { if (this._seenWrapLoad === loading) this._seenWrapLoad = null })
    this._seenWrapLoad = loading
    return loading
  }

  private _scheduleInboundLedgerSave() {
    if (this._seenWrapSaveTimer || !this.account) return
    this._seenWrapSaveTimer = setTimeout(() => {
      this._seenWrapSaveTimer = null
      const pubkey = this.account?.publicKey
      if (!pubkey || pubkey !== this._seenWrapsLoadedFor) return
      void Preferences.set({
        key: SEEN_WRAP_KEY_PREFIX + pubkey,
        value: JSON.stringify(this._seenWrapOrder),
      }).catch((e: any) => debugLogger.warn('NOSTR', 'inbound ledger save failed', e?.message))
    }, 250)
  }

  private _markWrapSeen(id: string): boolean {
    if (this._seenWraps.has(id)) return false
    this._seenWraps.add(id)
    this._seenWrapOrder.push(id)
    if (this._seenWrapOrder.length > SEEN_WRAP_LIMIT) {
      const oldest = this._seenWrapOrder.shift()
      if (oldest !== undefined) this._seenWraps.delete(oldest)
    }
    this._scheduleInboundLedgerSave()
    return true
  }

  private async _acceptsConnectionResponse(fromPubkey: string, payload: ConnectResponsePayload): Promise<boolean> {
    if (!this.account || (payload.expiresAt ?? Infinity) < Date.now()) return false
    return connectionLedger.matches(this.account.publicKey, fromPubkey, payload.requestId)
  }

  private _openDmSub(onMessage: (event: Event, plaintext: string) => void | Promise<void>) {
    if (!this.account || !this.enabled) return
    try { this._dmSub?.close() } catch { /* ignore */ }
    const allSubRelays = this.dmInboxRelays
    debugLogger.info('NOSTR', `subscribeDMs(NIP-17): listening on ${allSubRelays.length} relays`, `pubkey=${this.account.publicKey.slice(0,16)}`)
    const generation = this._inboundGeneration
    const account = this.account
    const myPrivHex = account.privateKey
    const active = () => this.enabled && this.account?.publicKey === account.publicKey && generation === this._inboundGeneration
    const onEvent = (wrap: Event) => {
        if (!active()) return
        if (this._seenWraps.has(wrap.id) || this._processingWraps.has(wrap.id)) return
        this._processingWraps.add(wrap.id)
        // Process in order: two relay copies must not race persistence or notifications.
        const task = this._inboundQueue.then(async () => {
        if (!active()) return
        // ── 入口ログ (2026-08-07 追加) ──────────────────────────────
        // 従来は wrap が届いたかどうかを示すログが一切なく、
        // 「リレーはACKを返すのに相手に届かない」現象(2026-08-07実測)が
        // 「そもそも配信されていない」のか「復号に失敗している」のか
        // 判別できなかった。まず到達を可視化する。
        // 再購読で7日窓を再取得するため、同じwrapが繰り返し届く → idで排除
        debugLogger.debug('NOSTR', `gift wrap受信 id=${wrap.id.slice(0, 12)}`,
          `kind=${wrap.kind} created_at=${wrap.created_at} tags=${wrap.tags.length}`)
        try {
          const rumor = openGiftWrap(wrap, account.publicKey, hexToBytes(myPrivHex))
          if (!rumor) {
            debugLogger.warn('NOSTR', 'gift wrap verification failed')
            return
          }
          const plaintext = rumor.content

          let parsed: any = null
          try { parsed = JSON.parse(plaintext) } catch { /* ordinary text */ }
          if (parsed && typeof parsed === 'object') {
            if (parsed.type === CONNECT_REQUEST_TYPE) {
              const createdAt = typeof parsed.createdAt === 'number' ? parsed.createdAt : rumor.created_at * 1000
              const expiresAt = typeof parsed.expiresAt === 'number' ? parsed.expiresAt : createdAt + CONNECT_CONTROL_TTL_MS
              if (expiresAt < Date.now()) {
                debugLogger.debug('NOSTR', `expired connect request skipped from ${rumor.pubkey.slice(0, 16)}`)
                return
              }
              debugLogger.trace('INFO', {
                traceId: `request:${parsed.requestId ?? rumor.id ?? wrap.id}`,
                operation: 'connection_request', stage: 'REMOTE_RECEIVED',
                transport: 'nostr', peerPubkey: rumor.pubkey,
                requestId: parsed.requestId ?? rumor.id ?? wrap.id,
              })
              await this.onConnectRequest?.(rumor.pubkey, {
                ...parsed,
                requestId: parsed.requestId ?? rumor.id ?? wrap.id,
                createdAt,
                expiresAt,
              } as ConnectRequestPayload)
              if (active()) this._markWrapSeen(wrap.id)
              return
            }
            if (parsed.type === CONNECT_ACCEPT_TYPE || parsed.type === CONNECT_REJECT_TYPE) {
              const response: ConnectResponsePayload = {
                ...parsed,
                createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : rumor.created_at * 1000,
              }
              if (!await this._acceptsConnectionResponse(rumor.pubkey, response)) {
                debugLogger.debug('NOSTR', `stale/unsolicited connect response skipped from ${rumor.pubkey.slice(0, 16)}`)
                return
              }
              debugLogger.trace('INFO', {
                traceId: `request:${response.requestId ?? rumor.id ?? wrap.id}`,
                operation: 'connection_response', stage: 'REMOTE_RECEIVED',
                transport: 'nostr', peerPubkey: rumor.pubkey, requestId: response.requestId,
                reason: parsed.type === CONNECT_ACCEPT_TYPE ? 'accepted' : 'rejected',
              })
              await this.onConnectResponse?.(rumor.pubkey, parsed.type === CONNECT_ACCEPT_TYPE, response)
              if (active()) {
                this._markWrapSeen(wrap.id)
              }
              return
            }
          }

          // 呼び出し元(App.vue等)には実送信者・実時刻を持つ論理イベントを渡す
          // (wrap自体のpubkey/created_atは使い捨て鍵・ジッター済み時刻なので会話の紐付けに使えない)
          const logicalEvent: Event = {
            ...wrap,
            id: typeof rumor.id === 'string' ? rumor.id : wrap.id,
            pubkey: rumor.pubkey,
            created_at: rumor.created_at,
          }
          debugLogger.success('NOSTR', `DM復号OK from ${rumor.pubkey.slice(0, 16)}`,
            `${plaintext.length}chars`)
          await onMessage(logicalEvent, plaintext)
          if (active()) {
            this._markWrapSeen(wrap.id)
            debugLogger.info('NOSTR', 'inbound_committed', `event=${rumor.id?.slice(0, 12)}`)
          }
        } catch (e: any) {
          // 自分宛てでないgift wrap、または復号失敗
          debugLogger.warn('NOSTR', 'inbound_not_committed; retry on next subscription', e?.message)
        }
        }).finally(() => { if (generation === this._inboundGeneration) this._processingWraps.delete(wrap.id) })
        this._inboundQueue = task.catch(() => {})
        return task
    }
    this._dmSub = new DmRelayRecovery(allSubRelays, (relay, hooks) => {
      const filter: Filter = { kinds: [1059], '#p': [account.publicKey], since: Math.floor(Date.now() / 1000) - 7 * 86400 }
      return openDmSubscription(this.pool, relay, filter,
        template => finalizeEvent(template, hexToBytes(myPrivHex)), hooks, onEvent,
        (stage, detail = '') => {
          let label = 'relay'
          try { label = new URL(relay).origin } catch { /* invalid URL */ }
          debugLogger.info('NOSTR', `dm_subscription_${stage}`, `relay=${label} ${detail}`)
        })
    }, (relay, stage, detail) => {
      // Do not log credentials/query parameters from user-configured relay URLs.
      let label = 'relay'
      try { const url = new URL(relay); label = url.origin + url.pathname } catch { /* invalid URL */ }
      debugLogger.info('NOSTR', `dm_subscription_${stage}`, `relay=${label} ${detail}`)
    }, androidRetryClock)
    return this._dmSub
  }

  async discoverNearbyUsers(lat: number, lng: number, rangeKm: number, onFound: (profile: PeerProfile) => void) {
    if (!this.enabled) return
    debugLogger.info('NOSTR', 'discoverNearbyUsers()', `lat=${lat.toFixed(4)} lng=${lng.toFixed(4)} range=${rangeKm}km`)
    // 前回の購読を必ず閉じてから新規購読する(P2: 購読リーク対策)
    this.closeDiscovery()
    const precision = rangeToGeohashPrecision(rangeKm)
    const geohash = ngeohash.encode(lat, lng, precision)
    const filter: Filter = { kinds: [0], '#g': [geohash], since: Math.floor(Date.now() / 1000) - 86400 }
    debugLogger.debug('NOSTR', `discovery filter g=${geohash} (precision=${precision})`)
    const sub = this.pool.subscribeMany(this.relays, filter, {
      onevent: (event) => {
        if (!verifyEvent(event)) return
        if (event.pubkey === this.account?.publicKey) return
        try { const p = eventToProfile(event); debugLogger.success('NOSTR', `found: ${p.displayName}`, `@${p.handle}`); onFound(p) } catch { }
      },
    })
    this._discoverySub = sub
    return sub
  }

  /** 近傍探索の購読を閉じる。DiscoveryPageのonUnmountedからも呼ぶこと。 */
  closeDiscovery(): void {
    if (!this._discoverySub) return
    try { this._discoverySub.close() } catch { /* ignore */ }
    this._discoverySub = null
  }

  async broadcastLocation(lat: number, lng: number): Promise<void> {
    await this.publishProfile(lat, lng)
  }

  async fetchProfile(publicKey: string): Promise<PeerProfile | null> {
    if (!/^[0-9a-f]{64}$/i.test(publicKey)) return null
    return (await this.fetchProfiles([publicKey])).get(publicKey.toLowerCase()) ?? null
  }

  /**
   * Fetch the newest kind 0 of each author. Relays can hold stale copies, so
   * the first answer is not trusted to be current: every valid event is
   * compared by created_at until all relays reach EOSE (or a short grace
   * period after the first answer, so one slow relay does not stall the UI).
   * Keys of the returned map are lowercase public keys.
   */
  async fetchProfiles(publicKeys: string[]): Promise<Map<string, PeerProfile>> {
    const result = new Map<string, PeerProfile>()
    if (!this.enabled) return result
    const authors = [...new Set(publicKeys.map(k => k.toLowerCase()).filter(k => /^[0-9a-f]{64}$/.test(k)))]
    for (let i = 0; i < authors.length; i += 100) {
      const batch = authors.slice(i, i + 100)
      const relays = new Set(this.relays)
      for (const key of batch) for (const hint of this._contactRelayHints.get(key) ?? []) relays.add(hint)
      const newest = await new Promise<Map<string, Event>>((resolve) => {
        const found = new Map<string, Event>()
        let done = false
        let grace: ReturnType<typeof setTimeout> | undefined
        let timeout: ReturnType<typeof setTimeout> | undefined
        let sub: { close: () => void } | undefined
        const finish = () => {
          if (done) return
          done = true
          if (grace) clearTimeout(grace)
          if (timeout) clearTimeout(timeout)
          sub?.close()
          resolve(found)
        }
        sub = this.pool.subscribeMany([...relays], { kinds: [0], authors: batch }, {
          onevent: (event) => {
            const author = event.pubkey.toLowerCase()
            // authorsフィルタはリレーを信用した場合の条件に過ぎない。
            // 必ず署名とpubkeyを端末側でも検証してからプロフィールへ変換する。
            if (!batch.includes(author) || !verifyEvent(event)) {
              debugLogger.warn('NOSTR', `fetchProfile: invalid event for ${author.slice(0, 16)}`)
              return
            }
            const known = found.get(author)
            if (!known || event.created_at > known.created_at) found.set(author, event)
            if (!grace) grace = setTimeout(finish, 2500)
          },
          oneose: finish,
        })
        if (done) sub.close()
        else timeout = setTimeout(finish, 8000)
      })
      for (const [author, event] of newest) {
        try { result.set(author, eventToProfile(event)) } catch { /* malformed metadata */ }
      }
    }
    return result
  }

  async lookupByHandle(handle: string): Promise<PeerProfile | null> {
    if (!this.enabled) return null
    const allRelays = [...new Set([...NIP50_RELAYS, ...this.relays])]
    return new Promise((resolve) => {
      let resolved = false
      const sub = this.pool.subscribeMany(
        allRelays,
        { kinds: [0], search: handle, limit: 10 } as Filter,
        {
          onevent: (event) => {
            if (resolved) return
            if (!verifyEvent(event)) return
            try {
              const metadata = JSON.parse(event.content)
              const eventHandle = (metadata.name ?? metadata.username ?? '').toLowerCase()
              const displayName = (metadata.display_name ?? metadata.displayName ?? '').toLowerCase()
              if (eventHandle === handle.toLowerCase() || displayName.includes(handle.toLowerCase())) {
                resolved = true
                sub.close()
                resolve(eventToProfile(event))
              }
            } catch { }
          },
          oneose: () => { if (!resolved) { resolved = true; resolve(null) } },
        }
      )
      setTimeout(() => { if (!resolved) { resolved = true; sub.close(); resolve(null) } }, 8000)
    })
  }

  /**
   * ユーザー検索
   * NIP-50検索 + 公開鍵直接検索のみに絞る
   */
  async searchUsers(query: string, onFound: (profile: PeerProfile) => void): Promise<() => void> {
    const trimmed = query.trim().replace(/^@/, '')
    if (!trimmed) return () => {}

    const subs: { close: () => void }[] = []

    const reference = findNostrContact(query)
    if (reference) {
      if (reference.publicKey === this.account?.publicKey) return () => {}
      this.setContactRelayHints(reference.publicKey, reference.relayHints)
      const profile = await this.fetchProfile(reference.publicKey)
      onFound({
        ...(profile ?? {
          publicKey: reference.publicKey,
          handle: reference.handle ?? reference.publicKey.slice(0, 12),
          displayName: reference.displayName ?? reference.publicKey.slice(0, 12),
        }),
        relayHints: reference.relayHints,
      })
      return () => {}
    }
    if (!this.enabled) return () => {}
    // Never forward a mistyped public identifier or a secret/account export to search relays.
    if (/^(?:nostr:|\{)/i.test(query.trim()) || /(?:nsec1|npub1|nprofile1)/i.test(query)) return () => {}

    if (/^[a-zA-Z0-9_]{1,30}$/.test(trimmed)) {
      this.lookupByHandle(trimmed).then(profile => {
        if (profile) { debugLogger.success('NOSTR', `handle lookup found: ${profile.displayName}`); onFound(profile) }
      }).catch(() => {})
    }

    const nip50Sub = this.pool.subscribeMany(
      NIP50_RELAYS,
      { kinds: [0], search: trimmed, limit: 30 } as Filter,
      {
        onevent: (event) => {
          if (!verifyEvent(event)) return
          if (event.pubkey === this.account?.publicKey) return
          try { const p = eventToProfile(event); debugLogger.success('NOSTR', `found: ${p.displayName}`, `@${p.handle}`); onFound(p) } catch { }
        },
      }
    )
    subs.push(nip50Sub)

    const localSub = this.pool.subscribeMany(
      this.relays,
      { kinds: [0], search: trimmed, limit: 20 } as Filter,
      {
        onevent: (event) => {
          if (!verifyEvent(event)) return
          if (event.pubkey === this.account?.publicKey) return
          try { const p = eventToProfile(event); debugLogger.success('NOSTR', `found: ${p.displayName}`, `@${p.handle}`); onFound(p) } catch { }
        },
      }
    )
    subs.push(localSub)

    return () => subs.forEach(s => s.close())
  }

  destroy() {
    this.setEnabled(false, 'destroy')
  }
}

export const nostrService = new NostrService()



