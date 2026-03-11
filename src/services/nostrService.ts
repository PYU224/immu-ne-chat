/**
 * nostrService.ts
 */
import {
  generateSecretKey, getPublicKey, finalizeEvent, verifyEvent,
  nip04, SimplePool,
  type Filter, type Event, type UnsignedEvent,
} from 'nostr-tools'
import ngeohash from 'ngeohash'
import type { Account, PeerProfile } from '@/types'
import { debugLogger } from './debugLogger'

export const CONNECT_REQUEST_TYPE = 'immunechat_connect_request'
export const CONNECT_ACCEPT_TYPE  = 'immunechat_connect_accept'
export const CONNECT_REJECT_TYPE  = 'immunechat_connect_reject'

export interface ConnectRequestPayload {
  type: typeof CONNECT_REQUEST_TYPE
  displayName: string
  handle: string
  avatarUri?: string
}

// NIP-50検索対応リレー（優先）
const NIP50_RELAYS = [
  'wss://relay.nostr.band',
  'wss://nostr.mom',
  'wss://search.nos.today',
  'wss://nos.lol',
  'wss://nostr.wine',
]

export const DEFAULT_RELAYS = [
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://relay.nostr.band',
  'wss://nostr.mom',
  'wss://relay.snort.social',
]

const GEOHASH_PRECISION_MAP = [
  { precision: 7, rangeKm: 0.15 },
  { precision: 6, rangeKm: 1.2 },
  { precision: 5, rangeKm: 5 },
  { precision: 4, rangeKm: 40 },
  { precision: 3, rangeKm: 300 },
  { precision: 2, rangeKm: 2500 },
]

export function rangeToGeohashPrecision(rangeKm: number): number {
  for (const entry of GEOHASH_PRECISION_MAP) {
    if (rangeKm <= entry.rangeKm) return entry.precision
  }
  return 2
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

export class NostrService {
  private pool: SimplePool
  private relays: string[]
  account: Account | null = null  // conversations.ts から参照するためpublic

  onConnectRequest?: (fromPubkey: string, payload: ConnectRequestPayload) => void
  onConnectResponse?: (fromPubkey: string, accepted: boolean) => void

  constructor(relays: string[] = DEFAULT_RELAYS) {
    this.pool = new SimplePool()
    this.relays = relays
  }

  setAccount(account: Account) { this.account = account }
  setRelays(relays: string[]) { this.relays = relays.length > 0 ? relays : DEFAULT_RELAYS }

  private get privateKeyBytes(): Uint8Array {
    if (!this.account) throw new Error('No account set')
    return Uint8Array.from(Buffer.from(this.account.privateKey, 'hex'))
  }

  /**
   * プロフィールをNostrリレーに公開
   * ★ 全リレーに並列発行し、geohashタグも付与して検索・発見しやすくする
   */
  async publishProfile(lat?: number, lng?: number): Promise<void> {
    if (!this.account) return
    const tags: string[][] = []
    if (lat !== undefined && lng !== undefined) {
      tags.push(['g', ngeohash.encode(lat, lng, 6)])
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
    // 全リレー（NIP-50含む）に発行して検索インデックスに載せる
    const allRelays = [...new Set([...this.relays, ...NIP50_RELAYS])]
    debugLogger.info('NOSTR', 'publishProfile()', `handle=${this.account.handle} lat=${lat?.toFixed(4)} to ${allRelays.length} relays`)
    try {
      await this.pool.publish(allRelays, signed)
      debugLogger.success('NOSTR', 'publishProfile OK')
    } catch(e: any) { debugLogger.error('NOSTR', 'publishProfile failed', e?.message) }
  }

  async sendEncryptedDM(recipientPublicKey: string, plaintext: string): Promise<Event> {
    if (!this.account) throw new Error('No account set')
    if (!recipientPublicKey || recipientPublicKey.length !== 64)
      throw new Error(`invalid recipientPublicKey: "${recipientPublicKey?.slice(0,20)}"`)
    const privBytes = this.privateKeyBytes
    debugLogger.info('NOSTR', `sendEncryptedDM → ${recipientPublicKey.slice(0,16)}`,
      `privLen=${privBytes.length} relays=${this.relays.length}`)
    const ciphertext = await nip04.encrypt(privBytes, recipientPublicKey, plaintext)
    const event: UnsignedEvent = {
      kind: 4, created_at: Math.floor(Date.now() / 1000),
      tags: [['p', recipientPublicKey]], content: ciphertext, pubkey: this.account.publicKey,
    }
    const signed = finalizeEvent(event, this.privateKeyBytes)
    // ACK確認: 少なくとも1リレーがOKを返すまで待つ（最大5秒）
    // すべてのリレー(設定 + フォールバック)に送信
    const allSendRelays = [...new Set([...this.relays, ...DEFAULT_RELAYS])]
    const pubResults = this.pool.publish(allSendRelays, signed)
    // ACK確認: エラーメッセージを弾いて正常URLのみ成功とみなす（最大8秒）
    let ackOk = false
    const ackPromise = Promise.any(
      pubResults.map((p: Promise<string>) =>
        p.then((result: string) => {
          const isError = !result || result.includes('failure') || result.includes('error') || result.includes('timeout')
          debugLogger.success('NOSTR', `relay response: ${result || '(empty)'}`)
          if (isError) throw new Error(result)
          return result
        })
      )
    ).then(url => { ackOk = true; debugLogger.success('NOSTR', `relay ACK OK: ${url}`); return url })
     .catch(() => { debugLogger.warn('NOSTR', 'all relays failed or timed out'); return null })
    await Promise.race([ackPromise, new Promise(res => setTimeout(res, 8000))])
    if (!ackOk) debugLogger.warn('NOSTR', 'no valid relay ACK — message may not be delivered')
    return signed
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

  subscribeDMs(since: number, onMessage: (event: Event, plaintext: string) => void) {
    if (!this.account) return
    const allSubRelays = [...new Set([...this.relays, ...DEFAULT_RELAYS])]
    debugLogger.info('NOSTR', `subscribeDMs: listening on ${allSubRelays.length} relays`, `pubkey=${this.account.publicKey.slice(0,16)}`)
    const filter: Filter = { kinds: [4], '#p': [this.account.publicKey], since }
    const sub = this.pool.subscribeMany(allSubRelays, [filter] as any, {
      onevent: async (event) => {
        if (!verifyEvent(event)) return
        try {
          const plaintext = await nip04.decrypt(this.privateKeyBytes, event.pubkey, event.content)
          try {
            const parsed = JSON.parse(plaintext)
            if (parsed.type === CONNECT_REQUEST_TYPE) {
              this.onConnectRequest?.(event.pubkey, parsed as ConnectRequestPayload)
              return
            }
            if (parsed.type === CONNECT_ACCEPT_TYPE || parsed.type === CONNECT_REJECT_TYPE) {
              this.onConnectResponse?.(event.pubkey, parsed.type === CONNECT_ACCEPT_TYPE)
              return
            }
          } catch { /* 通常DM */ }
          onMessage(event, plaintext)
        } catch { /* 復号失敗 */ }
      },
    })
    return sub
  }

  async discoverNearbyUsers(lat: number, lng: number, rangeKm: number, onFound: (profile: PeerProfile) => void) {
    debugLogger.info('NOSTR', 'discoverNearbyUsers()', `lat=${lat.toFixed(4)} lng=${lng.toFixed(4)} range=${rangeKm}km`)
    const precision = rangeToGeohashPrecision(rangeKm)
    const geohash = ngeohash.encode(lat, lng, precision)
    const filter: Filter = { kinds: [0], '#g': [geohash], since: Math.floor(Date.now() / 1000) - 86400 }
    this.pool.subscribeMany(this.relays, [filter] as any, {
      onevent: (event) => {
        if (!verifyEvent(event)) return
        if (event.pubkey === this.account?.publicKey) return
        try { const p = eventToProfile(event); debugLogger.success('NOSTR', `found: ${p.displayName}`, `@${p.handle}`); onFound(p) } catch { }
      },
    })
  }

  async broadcastLocation(lat: number, lng: number): Promise<void> {
    // broadcastLocationはpublishProfileに統合
    await this.publishProfile(lat, lng)
  }

  async fetchProfile(publicKey: string): Promise<PeerProfile | null> {
    return new Promise((resolve) => {
      const filter: Filter = { kinds: [0], authors: [publicKey], limit: 1 }
      let resolved = false
      const sub = this.pool.subscribeMany(this.relays, [filter] as any, {
        onevent: (event) => {
          if (resolved) return
          resolved = true
          sub.close()
          try { resolve(eventToProfile(event)) } catch { resolve(null) }
        },
        oneose: () => { if (!resolved) { resolved = true; resolve(null) } },
      })
      setTimeout(() => { if (!resolved) { resolved = true; sub.close(); resolve(null) } }, 8000)
    })
  }

  async lookupByHandle(handle: string): Promise<PeerProfile | null> {
    // 全検索リレー（NIP50 + 通常リレー）に問い合わせ
    const allRelays = [...new Set([...NIP50_RELAYS, ...this.relays])]
    return new Promise((resolve) => {
      let resolved = false
      const sub = this.pool.subscribeMany(
        allRelays,
        [{ kinds: [0], search: handle, limit: 10 }] as any,
        {
          onevent: (event) => {
            if (resolved) return
            try {
              const metadata = JSON.parse(event.content)
              // name または display_name がハンドルと一致すれば採用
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
   * ★ 修正: NIP-50検索 + 公開鍵直接検索のみに絞る
   *    (全kind:0取得のフォールバックは廃止 — リレーが返してくれないため無意味)
   */
  async searchUsers(query: string, onFound: (profile: PeerProfile) => void): Promise<() => void> {
    const trimmed = query.trim().replace(/^@/, '')
    if (!trimmed) return () => {}

    const subs: { close: () => void }[] = []

    // ① 公開鍵直接検索（64文字hex）
    if (/^[0-9a-f]{64}$/i.test(trimmed)) {
      const profile = await this.fetchProfile(trimmed)
      if (profile) onFound(profile)
      return () => {}
    }

    // ② @ハンドル指定の場合は直接ルックアップも実行
    if (/^[a-zA-Z0-9_]{1,30}$/.test(trimmed)) {
      this.lookupByHandle(trimmed).then(profile => {
        if (profile) { debugLogger.success('NOSTR', `handle lookup found: ${profile.displayName}`); onFound(profile) }
      }).catch(() => {})
    }

    // ③ NIP-50全文検索（relay.nostr.band等 — 実用的な唯一の手段）
    const nip50Sub = this.pool.subscribeMany(
      NIP50_RELAYS,
      [{ kinds: [0], search: trimmed, limit: 30 }] as any,
      {
        onevent: (event) => {
          if (!verifyEvent(event)) return
          if (event.pubkey === this.account?.publicKey) return
          try { const p = eventToProfile(event); debugLogger.success('NOSTR', `found: ${p.displayName}`, `@${p.handle}`); onFound(p) } catch { }
        },
      }
    )
    subs.push(nip50Sub)

    // ③ 自分のリレーにも同じ検索（NIP-50対応していれば返ってくる）
    const localSub = this.pool.subscribeMany(
      this.relays,
      [{ kinds: [0], search: trimmed, limit: 20 }] as any,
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
