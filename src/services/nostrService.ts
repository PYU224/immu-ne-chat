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
  generateSecretKey, getPublicKey, finalizeEvent, verifyEvent,
  SimplePool,
  type Filter, type Event, type UnsignedEvent,
} from 'nostr-tools'
import ngeohash from 'ngeohash'
import type { Account, PeerProfile } from '@/types'
import { debugLogger } from './debugLogger'
import { encryptNip44, decryptNip44, generateKeyPair } from './crypto'

export const CONNECT_REQUEST_TYPE = 'immunechat_connect_request'
export const CONNECT_ACCEPT_TYPE  = 'immunechat_connect_accept'
export const CONNECT_REJECT_TYPE  = 'immunechat_connect_reject'

export interface ConnectRequestPayload {
  type: typeof CONNECT_REQUEST_TYPE
  displayName: string
  handle: string
  avatarUri?: string
}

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
    nip05: metadata.nip05 ?? null,
    rssi: undefined,
    geohash: null,
    following: false,
    blocked: false,
    lastSeen: event.created_at * 1000,
  }
}

// NIP-17: seal/wrapのcreated_atを最大48時間ランダムにずらす（タイミング相関対策）
function jitteredTimestamp(): number {
  return Math.floor(Date.now() / 1000 - Math.random() * 172800)
}

export class NostrService {
  private pool: SimplePool
  private relays: string[]
  account: Account | null = null  // conversations.ts から参照するためpublic
  private _lastProfilePublishKey = ''
  private _lastProfilePublishAt = 0
  private _profilePublishInFlight: Promise<void> | null = null
  private readonly _profileRepublishIntervalMs = 6 * 60 * 60_000
  private _dmRelayCache = new Map<string, { relays: string[]; expiresAt: number }>()
  private readonly _dmRelayCacheMs = 10 * 60_000

  onConnectRequest?: (fromPubkey: string, payload: ConnectRequestPayload) => void
  onConnectResponse?: (fromPubkey: string, accepted: boolean) => void

  constructor(relays: string[] = DEFAULT_RELAYS) {
    this.pool = new SimplePool()
    this.relays = relays
  }

  setAccount(account: Account) {
    if (this.account?.publicKey !== account.publicKey) {
      this._lastProfilePublishKey = ''
      this._lastProfilePublishAt = 0
    }
    this.account = account
  }
  setRelays(relays: string[]) { this.relays = relays.length > 0 ? relays : DEFAULT_RELAYS }

  /** NIP-17 Inboxとして公開・購読するリレー。仕様推奨の1〜3件に制限する。 */
  private get dmInboxRelays(): string[] {
    return [...new Set(this.relays)].slice(0, 3)
  }

  /** pool.publish()が返すPromise配列のうち、少なくとも1リレーのOKを待つ。 */
  private async publishAtLeastOne(relays: string[], event: Event, label: string): Promise<string> {
    if (relays.length === 0) throw new Error(`${label}: no relay configured`)
    const attempts = this.pool.publish(relays, event, {
      onauth: async template => finalizeEvent(template, this.privateKeyBytes),
    }).map(p => p.then(reason => {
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
  async publishProfile(lat?: number, lng?: number): Promise<void> {
    if (!this.account) return
    const locationKey = lat !== undefined && lng !== undefined
      ? ngeohash.encode(lat, lng, GEOHASH_PUBLISH_MAX_PRECISION) : ''
    const publishKey = JSON.stringify({
      p: this.account.publicKey,
      h: this.account.handle,
      n: this.account.displayName,
      a: this.account.avatar ?? this.account.avatarUri ?? '',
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
    const cached = this._dmRelayCache.get(publicKey)
    if (cached && cached.expiresAt > Date.now()) return cached.relays
    const lookupRelays = [...new Set([...this.relays, ...DEFAULT_RELAYS])]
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
          ? latest.tags
              .filter(tag => tag[0] === 'relay' && typeof tag[1] === 'string')
              .map(tag => tag[1])
              .filter(url => /^wss:\/\//i.test(url))
              .slice(0, 3)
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
          if (!latest || event.created_at > latest.created_at) latest = event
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
  async sendEncryptedDM(recipientPublicKey: string, plaintext: string): Promise<Event> {
    if (!this.account) throw new Error('No account set')
    if (!recipientPublicKey || recipientPublicKey.length !== 64)
      throw new Error(`invalid recipientPublicKey: "${recipientPublicKey?.slice(0,20)}"`)

    const senderPrivHex = this.account.privateKey
    const senderPubkey = this.account.publicKey
    debugLogger.info('NOSTR', `sendEncryptedDM(NIP-17) → ${recipientPublicKey.slice(0,16)}`,
      `relays=${this.relays.length}`)

    // 1. rumor: 実際のメッセージ本体。平文のまま・署名なし（seal/wrapの暗号化で保護される）
    const rumor: UnsignedEvent = {
      kind: 14,
      created_at: Math.floor(Date.now() / 1000), // 表示順のため実時刻を保持
      tags: [['p', recipientPublicKey]],
      content: plaintext,
      pubkey: senderPubkey,
    }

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
    if (allSendRelays.length === 0) {
      debugLogger.warn('NOSTR', `recipient has no NIP-17 inbox relay: ${recipientPublicKey.slice(0,16)}`)
      throw new Error('Recipient has not published a NIP-17 inbox relay list (kind 10050)')
    }
    const pubResults = this.pool.publish(allSendRelays, wrap, {
      onauth: async template => finalizeEvent(template, this.privateKeyBytes),
    })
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
    await Promise.race([ackPromise, new Promise(res => setTimeout(res, 8000))])
    if (!ackOk) {
      // どのリレーにも受理されなかった場合のみ失敗(呼び出し元が保留キューへ)
      debugLogger.warn('NOSTR', 'no relay ACK — message may not be delivered')
      throw new Error('No relay acknowledged the message within timeout')
    }
    return wrap
  }

  async sendConnectionRequest(recipientPublicKey: string): Promise<void> {
    if (!this.account) throw new Error('No account set')
    const payload: ConnectRequestPayload = {
      type: CONNECT_REQUEST_TYPE,
      displayName: this.account.displayName,
      handle: this.account.handle,
      avatarUri: this.account.avatarUri,
    }
    await this.sendEncryptedDM(recipientPublicKey, JSON.stringify(payload))
  }

  async sendConnectionResponse(recipientPublicKey: string, accepted: boolean): Promise<void> {
    const payload = { type: accepted ? CONNECT_ACCEPT_TYPE : CONNECT_REJECT_TYPE }
    await this.sendEncryptedDM(recipientPublicKey, JSON.stringify(payload))
  }

  /**
   * NIP-17 gift wrap の受信・復号
   * wrap(使い捨て鍵で復号) → seal(署名検証 必須) → rumor(実送信者・実時刻)
   */
  private _dmSub: { close: () => void } | null = null
  /** discoverNearbyUsers の購読。scan()が30秒ごとに呼ぶため、保持して
   *  次回呼び出し時に必ず閉じる。放置すると購読が単調増加し、
   *  各購読が全リレーへのWebSocketを保持し続けて電池を消費する。
   *  (2026-08-06: 実測13分で14本リークしていた) */
  private _discoverySub: { close: () => void } | null = null
  private _dmResubTimer: ReturnType<typeof setInterval> | null = null

  /**
   * NIP-17 DM購読。
   * ★ 2026-07-19: WebSocketはアイドル切断・ネットワーク切替で沈黙死し、
   * nostr-toolsのsubscribeManyは自動再接続しないため、5分ごとに購読を
   * 張り直す(重複受信はwrap idのLRUで排除)。sinceは常に「今−7日」で
   * 再計算(NIP-17のcreated_atジッター最大48hをカバー)。
   */
  subscribeDMs(_since: number, onMessage: (event: Event, plaintext: string) => void) {
    if (!this.account) return
    if (this._dmResubTimer) clearInterval(this._dmResubTimer)
    this._dmResubTimer = setInterval(() => {
      debugLogger.debug('NOSTR', 'DM subscription refresh (5min)')
      this._openDmSub(onMessage)
    }, 5 * 60_000)
    this._openDmSub(onMessage)
  }

  private _seenWraps = new Set<string>()
  private _markWrapSeen(id: string): boolean {
    if (this._seenWraps.has(id)) return false
    this._seenWraps.add(id)
    if (this._seenWraps.size > 1024) {
      const oldest = this._seenWraps.values().next().value
      if (oldest !== undefined) this._seenWraps.delete(oldest)
    }
    return true
  }

  private _openDmSub(onMessage: (event: Event, plaintext: string) => void) {
    if (!this.account) return
    try { this._dmSub?.close() } catch { /* ignore */ }
    const since = Math.floor(Date.now() / 1000) - 7 * 86400
    const allSubRelays = this.dmInboxRelays
    debugLogger.info('NOSTR', `subscribeDMs(NIP-17): listening on ${allSubRelays.length} relays`, `pubkey=${this.account.publicKey.slice(0,16)}`)
    const myPrivHex = this.account.privateKey
    const filter: Filter = { kinds: [1059], '#p': [this.account.publicKey], since }
    const sub = this.pool.subscribeMany(allSubRelays, filter, {
      onevent: async (wrap) => {
        // ── 入口ログ (2026-08-07 追加) ──────────────────────────────
        // 従来は wrap が届いたかどうかを示すログが一切なく、
        // 「リレーはACKを返すのに相手に届かない」現象(2026-08-07実測)が
        // 「そもそも配信されていない」のか「復号に失敗している」のか
        // 判別できなかった。まず到達を可視化する。
        debugLogger.debug('NOSTR', `gift wrap受信 id=${wrap.id.slice(0, 12)}`,
          `kind=${wrap.kind} created_at=${wrap.created_at} tags=${wrap.tags.length}`)
        // 再購読で7日窓を再取得するため、同じwrapが繰り返し届く → idで排除
        if (!this._markWrapSeen(wrap.id)) {
          debugLogger.debug('NOSTR', `gift wrap重複 id=${wrap.id.slice(0, 12)} — スキップ`)
          return
        }
        try {
          // 1. wrap復号: wrap.pubkeyは使い捨て鍵なので中身(seal)を取り出すためだけに使う
          const sealJson = decryptNip44(wrap.content, myPrivHex, wrap.pubkey)
          const seal = JSON.parse(sealJson) as Event
          // seal自体の署名を必ず検証する。ここを飛ばすと「本物の送信者を名乗るだけの偽装」を
          // そのまま信じてしまう（wrapの署名は使い捨て鍵のものなので送信者の証明にならない）
          if (seal.kind !== 13 || !verifyEvent(seal)) {
            debugLogger.warn('NOSTR', 'seal verification failed — discarding')
            return
          }
          // 2. seal復号: seal.pubkeyが本物の送信者
          const rumorJson = decryptNip44(seal.content, myPrivHex, seal.pubkey)
          const rumor = JSON.parse(rumorJson) as UnsignedEvent
          if (rumor.kind !== 14 || rumor.pubkey !== seal.pubkey) {
            debugLogger.warn('NOSTR', 'rumor sender does not match signed seal — discarding')
            return
          }
          const plaintext = rumor.content

          try {
            const parsed = JSON.parse(plaintext)
            if (parsed.type === CONNECT_REQUEST_TYPE) {
              this.onConnectRequest?.(rumor.pubkey, parsed as ConnectRequestPayload)
              return
            }
            if (parsed.type === CONNECT_ACCEPT_TYPE || parsed.type === CONNECT_REJECT_TYPE) {
              this.onConnectResponse?.(rumor.pubkey, parsed.type === CONNECT_ACCEPT_TYPE)
              return
            }
          } catch { /* 通常DM */ }

          // 呼び出し元(App.vue等)には実送信者・実時刻を持つ論理イベントを渡す
          // (wrap自体のpubkey/created_atは使い捨て鍵・ジッター済み時刻なので会話の紐付けに使えない)
          const logicalEvent: Event = { ...wrap, pubkey: rumor.pubkey, created_at: rumor.created_at }
          debugLogger.success('NOSTR', `DM復号OK from ${rumor.pubkey.slice(0, 16)}`,
            `${plaintext.length}chars`)
          onMessage(logicalEvent, plaintext)
        } catch (e: any) {
          // 自分宛てでないgift wrap、または復号失敗
          debugLogger.warn('NOSTR', 'gift wrap decode skipped', e?.message)
        }
      },
      onauth: async eventTemplate => finalizeEvent(eventTemplate, this.privateKeyBytes),
    })
    this._dmSub = sub
    return sub
  }

  async discoverNearbyUsers(lat: number, lng: number, rangeKm: number, onFound: (profile: PeerProfile) => void) {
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
    return new Promise((resolve) => {
      const filter: Filter = { kinds: [0], authors: [publicKey], limit: 1 }
      let resolved = false
      const sub = this.pool.subscribeMany(this.relays, filter, {
        onevent: (event) => {
          if (resolved) return
          // authorsフィルタはリレーを信用した場合の条件に過ぎない。
          // 必ず署名とpubkeyを端末側でも検証してからプロフィールへ変換する。
          if (event.pubkey.toLowerCase() !== publicKey.toLowerCase() || !verifyEvent(event)) {
            debugLogger.warn('NOSTR', `fetchProfile: invalid event for ${publicKey.slice(0, 16)}`)
            return
          }
          resolved = true
          sub.close()
          try { resolve(eventToProfile(event)) } catch { resolve(null) }
        },
        oneose: () => {
          if (!resolved) { resolved = true; sub.close(); resolve(null) }
        },
      })
      setTimeout(() => { if (!resolved) { resolved = true; sub.close(); resolve(null) } }, 8000)
    })
  }

  async lookupByHandle(handle: string): Promise<PeerProfile | null> {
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

    if (/^[0-9a-f]{64}$/i.test(trimmed)) {
      const profile = await this.fetchProfile(trimmed)
      if (profile) onFound(profile)
      return () => {}
    }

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

  destroy() { this.pool.destroy() }
}

export const nostrService = new NostrService()
