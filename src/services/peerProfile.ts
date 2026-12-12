import type { PeerProfile } from '@/types'

/** A fallback key is an address, not a fetched display name. Includes pre-alpha16 caches. */
export function isPlaceholderName(value: string | undefined, publicKey: string): boolean {
  const name = value?.trim() ?? ''
  return !name || (name.length >= 8 && publicKey.toLowerCase().startsWith(name.toLowerCase()))
    || /^(?:ユーザー|User)\s+[0-9a-f]{8,64}$/i.test(name)
}

export function needsPeerProfile(profile: PeerProfile | undefined | null, publicKey: string): boolean {
  return !profile || isPlaceholderName(profile.displayName, publicKey)
}

/** Contacts already named are still re-checked so later name changes arrive. */
export const PEER_PROFILE_REFRESH_MS = 15 * 60_000

export function profileRefreshDue(lastCheckedAt: number | undefined, now: number,
  intervalMs = PEER_PROFILE_REFRESH_MS): boolean {
  return lastCheckedAt === undefined || now - lastCheckedAt >= intervalMs
}

/** A signed kind 0 older than the one already cached must not roll the profile back. */
export function isStaleProfile(previous: PeerProfile | undefined, incoming: PeerProfile): boolean {
  return incoming.profileUpdatedAt !== undefined && previous?.profileUpdatedAt !== undefined &&
    incoming.profileUpdatedAt < previous.profileUpdatedAt
}

export function mergePeerProfile(previous: PeerProfile | undefined, incoming: PeerProfile): PeerProfile {
  if (previous && isStaleProfile(previous, incoming)) {
    return {
      ...previous,
      following: incoming.following ?? previous.following,
      blocked: incoming.blocked ?? previous.blocked,
      relayHints: previous.relayHints?.length ? previous.relayHints : incoming.relayHints,
    }
  }
  const saved = { ...previous, ...incoming }
  // A name without a signed time (BLE announce, NAN SSI, search results, QR) is only a
  // fallback. Once a signed profile is cached, it must not overwrite it: such names
  // can be stale caches, and a relayed BLE announce is not authenticated at all.
  if (previous?.profileUpdatedAt !== undefined && incoming.profileUpdatedAt === undefined) {
    for (const field of ['displayName', 'handle'] as const) {
      if (!isPlaceholderName(previous[field], incoming.publicKey)) saved[field] = previous[field]
    }
    saved.avatarUri = previous.avatarUri
  }
  for (const field of ['displayName', 'handle'] as const) {
    if (isPlaceholderName(incoming[field], incoming.publicKey) &&
        !isPlaceholderName(previous?.[field], incoming.publicKey)) saved[field] = previous![field]
  }
  if (!saved.relayHints?.length) saved.relayHints = previous?.relayHints
  if (incoming.avatarUri === undefined) saved.avatarUri = previous?.avatarUri
  return saved
}
