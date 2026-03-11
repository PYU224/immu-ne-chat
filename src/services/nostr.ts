/**
 * nostr.ts
 * Nostrプロトコルサービス
 * - NIP-17 暗号化DM送受信
 * - geohashベースの近傍ユーザー発見
 * - フレンド/フォロー情報のリレー同期
 */
import {
  SimplePool,
  type Filter,
  type Event,
  finalizeEvent,
  type UnsignedEvent,
} from 'nostr-tools'
import * as nip19 from 'nostr-tools/nip19'
import * as geohash from 'ngeohash'
function hexToBytes(hex: string): Uint8Array {
  const arr = new Uint8Array(hex.length / 2)
  for (let i = 0; i < hex.length; i += 2) arr[i / 2] = parseInt(hex.slice(i, i + 2), 16)
  return arr
}
import { encryptNip44, decryptNip44 } from './crypto'
import type { Message, NearbyPeer, AppSettings } from '@/types'

// デフォルトリレー
const DEFAULT_RELAYS = [
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://relay.nostr.band',
  'wss://nostr.wine',
  'wss://relay.snort.social',
]

export class NostrService {
  private pool: SimplePool
  private relays: string[]
  private subs: ReturnType<SimplePool['subscribeMany']>[] = []

  constructor(relays: string[] = DEFAULT_RELAYS) {
    this.pool = new SimplePool()
    this.relays = relays
  }

  // ============================================================
  // DM送信（NIP-17 Gift Wrap）
  // ============================================================

  async sendDM(
    content: string,
    senderPrivkey: string,
    senderPubkey: string,
    recipientPubkey: string
  ): Promise<string> {
    const encrypted = encryptNip44(content, senderPrivkey, recipientPubkey)

    const rumor: UnsignedEvent = {
      kind: 14,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['p', recipientPubkey]],
      content: encrypted,
      pubkey: senderPubkey,
    }

    // NIP-17: seal (kind:13)
    const sealContent = encryptNip44(
      JSON.stringify(rumor),
      senderPrivkey,
      recipientPubkey
    )
    const seal = finalizeEvent(
      {
        kind: 13,
        created_at: Math.floor(Date.now() / 1000 - Math.random() * 172800),
        tags: [],
        content: sealContent,
      },
      hexToBytes(senderPrivkey)
    )

    // NIP-17: gift wrap (kind:1059)
    const { generateKeyPair } = await import('./crypto')
    const wrapKey = generateKeyPair()
    const wrapContent = encryptNip44(
      JSON.stringify(seal),
      wrapKey.privateKey,
      recipientPubkey
    )
    const wrap = finalizeEvent(
      {
        kind: 1059,
        created_at: Math.floor(Date.now() / 1000 - Math.random() * 172800),
        tags: [['p', recipientPubkey]],
        content: wrapContent,
      },
      hexToBytes(wrapKey.privateKey)
    )

    await Promise.any(this.pool.publish(this.relays, wrap))
    return wrap.id
  }

  // ============================================================
  // DM受信購読
  // ============================================================

  subscribeDMs(
    myPubkey: string,
    myPrivkey: string,
    onMessage: (msg: Message) => void
  ): void {
    const filter: Filter = {
      kinds: [1059],
      '#p': [myPubkey],
      since: Math.floor(Date.now() / 1000) - 86400 * 7,
    }

    const sub = this.pool.subscribeMany(this.relays, [filter] as any, {
      onevent: (event: Event) => {
        try {
          // gift wrap → seal → rumor の順に復号
          const sealJson = decryptNip44(event.content, myPrivkey, event.pubkey)
          const seal = JSON.parse(sealJson) as Event
          const rumorJson = decryptNip44(seal.content, myPrivkey, seal.pubkey)
          const rumor = JSON.parse(rumorJson) as UnsignedEvent

          if (rumor.kind !== 14) return

          const content = decryptNip44(rumor.content, myPrivkey, rumor.pubkey)
          const msg: Message = {
            id: event.id,
            senderPubkey: rumor.pubkey,
            recipientPubkey: myPubkey,
            content,
            transport: 'nostr',
            status: 'delivered',
            createdAt: rumor.created_at * 1000,
          }
          onMessage(msg)
        } catch (e) {
          console.warn('DM decryption failed:', e)
        }
      },
    })

    this.subs.push(sub)
  }

  // ============================================================
  // 近傍ユーザー発見（geohash + kind:0 プロフィール）
  // ============================================================

  async discoverNearby(
    lat: number,
    lon: number,
    radiusKm: number,
    onFound: (peer: NearbyPeer) => void
  ): Promise<void> {
    // geohashの精度を距離に応じて調整
    // 40km→3文字, 20km→3文字, 10km→4文字, 5km→4文字
    const precision = radiusKm >= 20 ? 3 : 4
    const center = geohash.encode(lat, lon, precision)
    const neighbors = geohash.neighbors(center)
    const hashes = [center, ...Object.values(neighbors)]

    const filter: Filter = {
      kinds: [0], // プロフィール
      '#g': hashes,
      limit: 50,
    }

    const sub = this.pool.subscribeMany(this.relays, [filter] as any, {
      onevent: (event: Event) => {
        try {
          const profile = JSON.parse(event.content)
          const peer: NearbyPeer = {
            peerId: event.pubkey,
            pubkey: event.pubkey,
            handle: profile.name ?? profile.handle,
            displayName: profile.display_name ?? profile.name,
            avatar: profile.picture,
            transport: 'nostr',
            discoveredAt: Date.now(),
          }
          onFound(peer)
        } catch {
          // ignore
        }
      },
    })

    this.subs.push(sub)
  }

  /**
   * 自分のプロフィールにgeohashタグを付けて公開
   * （近傍発見のために必要）
   */
  async publishPresence(
    privkey: string,
    pubkey: string,
    profile: { name: string; display_name: string; picture?: string; about?: string },
    lat: number,
    lon: number
  ): Promise<void> {
    const hash4 = geohash.encode(lat, lon, 4)
    const hash3 = geohash.encode(lat, lon, 3)
    const hash2 = geohash.encode(lat, lon, 2)

    const event = finalizeEvent(
      {
        kind: 0,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ['g', hash4],
          ['g', hash3],
          ['g', hash2],
        ],
        content: JSON.stringify(profile),
      },
      hexToBytes(privkey)
    )

    await Promise.any(this.pool.publish(this.relays, event))
  }

  // ============================================================
  // 後片付け
  // ============================================================

  close(): void {
    for (const sub of this.subs) {
      sub.close()
    }
    this.subs = []
    this.pool.close(this.relays)
  }
}

// シングルトン
let _instance: NostrService | null = null

export function getNostrService(settings?: AppSettings): NostrService {
  if (!_instance) {
    _instance = new NostrService()
  }
  return _instance
}

export function resetNostrService(): void {
  _instance?.close()
  _instance = null
}

// nip19ユーティリティの再エクスポート
export { nip19 }
