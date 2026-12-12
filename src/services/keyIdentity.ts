import { sha256 } from '@noble/hashes/sha2.js'
import { utf8ToBytes } from '@noble/hashes/utils.js'
import type { PeerProfile } from '@/types'
import { isPlaceholderName } from './peerProfile'
import { pictureFingerprint } from './localProfile'

/**
 * Marks that come from the public key itself. A name and an avatar are chosen by
 * their owner and can be copied exactly; these cannot be copied without the key.
 *
 * They are derived from SHA-256 of the key, so a vanity prefix ground into the key
 * does not shape them. They are a visual aid, not proof: an attacker who grinds
 * enough keys can match a short pattern, which is why the fingerprint text is shown
 * beside it (64 bits).
 */

/** First and last 8 hex digits of the public key, e.g. "f92437a2 … 194ce610". */
export function keyFingerprint(publicKey: string): string {
  const key = publicKey.toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(key)) return key.slice(0, 16)
  return `${key.slice(0, 8)} … ${key.slice(-8)}`
}

export interface Identicon {
  /** 8 rows of 8 cells, mirrored left to right. */
  cells: boolean[][]
  foreground: string
  background: string
}

export function identicon(publicKey: string): Identicon {
  const digest = sha256(utf8ToBytes(`immunechat-identicon:${publicKey.toLowerCase()}`))
  const bits = (index: number) => (digest[index >> 3] >> (index & 7)) & 1
  const cells: boolean[][] = []
  for (let row = 0; row < 8; row++) {
    const half: boolean[] = []
    for (let col = 0; col < 4; col++) half.push(bits(row * 4 + col) === 1)
    cells.push([...half, ...[...half].reverse()])
  }
  // Two independent hues (24 steps each) so colour adds to what must be matched.
  const hue = Math.round((digest[4] / 256) * 24) * 15
  const backgroundHue = (hue + 90 + Math.round((digest[5] / 256) * 12) * 15) % 360
  return {
    cells,
    foreground: `hsl(${hue} 62% 42%)`,
    background: `hsl(${backgroundHue} 55% 90%)`,
  }
}

/** Width-folded, case-folded name without spaces, for look-alike comparison. */
export function normalizeName(name: string | undefined): string {
  return (name ?? '').normalize('NFKC').toLowerCase().replace(/[\s​-‏⁠﻿]+/g, '')
}

export interface Lookalike {
  contact: PeerProfile
  reason: 'name' | 'avatar'
}

/**
 * Contacts that share this profile's display name or exact avatar while holding a
 * different key. Such a profile may be impersonating that contact.
 */
export function findLookalikes(profile: Pick<PeerProfile, 'publicKey' | 'displayName' | 'avatarUri'>,
  contacts: Iterable<PeerProfile>): Lookalike[] {
  const key = profile.publicKey.toLowerCase()
  const name = isPlaceholderName(profile.displayName, profile.publicKey) ? '' : normalizeName(profile.displayName)
  const avatar = profile.avatarUri ? pictureFingerprint(profile.avatarUri) : ''
  const found: Lookalike[] = []
  for (const contact of contacts) {
    if (contact.publicKey.toLowerCase() === key || contact.blocked) continue
    if (name && !isPlaceholderName(contact.displayName, contact.publicKey) && normalizeName(contact.displayName) === name) {
      found.push({ contact, reason: 'name' })
    } else if (avatar && contact.avatarUri && pictureFingerprint(contact.avatarUri) === avatar) {
      found.push({ contact, reason: 'avatar' })
    }
  }
  return found
}

