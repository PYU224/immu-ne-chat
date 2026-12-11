import { nip19 } from 'nostr-tools'

export interface NostrContactReference {
  publicKey: string
  relayHints: string[]
  handle?: string
  displayName?: string
}

/** Hints locate signed metadata; they never authorize a DM destination. */
export function normalizeRelayHints(input: unknown, limit = 3): string[] {
  if (!Array.isArray(input)) return []
  const result = new Set<string>()
  for (const value of input.slice(0, 16)) {
    if (typeof value !== 'string' || value.length > 512) continue
    try {
      const url = new URL(value)
      if (url.protocol !== 'wss:' || !url.hostname || url.username || url.password || url.hash) continue
      result.add(url.pathname === '/' && !url.search ? url.origin : url.href)
    } catch { /* malformed hint */ }
    if (result.size === limit) break
  }
  return [...result]
}

/** Public contact input only. Never interpret nsec or account exports as a contact. */
export function parseNostrContact(input: string): NostrContactReference | null {
  if (input.length > 16_384) return null
  const value = input.trim().replace(/^nostr:/i, '')
  if (/^[0-9a-f]{64}$/i.test(value)) return { publicKey: value.toLowerCase(), relayHints: [] }
  try {
    if (value.startsWith('{')) {
      const data = JSON.parse(value)
      if (data.type !== 'immunechat_contact' || 'privateKey' in data || !/^[0-9a-f]{64}$/i.test(data.pubkey)) return null
      return {
        publicKey: data.pubkey.toLowerCase(), relayHints: normalizeRelayHints(data.relays),
        handle: typeof data.handle === 'string' ? data.handle.slice(0, 80) : undefined,
        displayName: typeof data.displayName === 'string' ? data.displayName.slice(0, 120) : undefined,
      }
    }
    const decoded = nip19.decode(value)
    if (decoded.type === 'npub') return { publicKey: decoded.data, relayHints: [] }
    if (decoded.type === 'nprofile') return {
      publicKey: decoded.data.pubkey, relayHints: normalizeRelayHints(decoded.data.relays),
    }
  } catch { /* not a public contact identifier */ }
  return null
}

const SHARED_CONTACT = /(?:nostr:)?(?:npub1|nprofile1)[023456789acdefghjklmnpqrstuvwxyz]{6,}/gi

/**
 * Finds a public contact identifier inside pasted or shared text, such as a share-sheet
 * message that wraps the identifier in a sentence. Only npub/nprofile are matched.
 */
export function findNostrContact(input: string): NostrContactReference | null {
  const direct = parseNostrContact(input)
  if (direct || input.length > 16_384) return direct
  for (const match of input.matchAll(SHARED_CONTACT)) {
    const reference = parseNostrContact(match[0].toLowerCase())
    if (reference) return reference
  }
  return null
}

export function encodeNostrContact(publicKey: string, relays: string[]): string {
  return 'nostr:' + nip19.nprofileEncode({ pubkey: publicKey, relays: normalizeRelayHints(relays) })
}
