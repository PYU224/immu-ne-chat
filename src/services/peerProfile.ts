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

export function mergePeerProfile(previous: PeerProfile | undefined, incoming: PeerProfile): PeerProfile {
  const saved = { ...previous, ...incoming }
  for (const field of ['displayName', 'handle'] as const) {
    if (isPlaceholderName(incoming[field], incoming.publicKey) &&
        !isPlaceholderName(previous?.[field], incoming.publicKey)) saved[field] = previous![field]
  }
  if (!saved.relayHints?.length) saved.relayHints = previous?.relayHints
  if (incoming.avatarUri === undefined) saved.avatarUri = previous?.avatarUri
  return saved
}
