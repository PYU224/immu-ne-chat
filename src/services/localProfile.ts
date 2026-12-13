import { finalizeEvent, verifyEvent, type Event } from 'nostr-tools'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'

/**
 * Profile proof exchanged over BLE and Wi-Fi Aware with nearby contacts.
 *
 * A BLE message carries at most about 20 KB and a NAN control follow-up a few
 * hundred bytes, while an avatar is tens of KB. The proof therefore carries the
 * name and a fingerprint of the avatar, signed with the account key; the avatar
 * itself still comes from the signed kind 0 on Nostr.
 *
 * The bio is handled the same way: up to 1000 characters do not fit a NAN control
 * follow-up, so the proof carries only its fingerprint (`b`), and the text is fetched
 * separately and accepted only if it matches. `b` is sent only when there is a bio,
 * so a proof without one is byte-identical to the original format.
 *
 * The signed event uses an ephemeral kind (20000-29999), never kind 0: a leaked
 * kind 0 without `picture` could be republished to relays and wipe the avatar.
 * Relays do not store ephemeral events. Only the fields that cannot be derived
 * are sent; the receiver rebuilds the event from the sender's public key and
 * verifies the signature.
 */
export const LOCAL_PROFILE_KIND = 20871
export const LOCAL_PROFILE_TYPE = 'profile'
/** A proof dated further ahead than this is refused, so a wrong clock cannot pin a name. */
export const LOCAL_PROFILE_MAX_FUTURE_S = 10 * 60
const MAX_NAME_LENGTH = 100
/** Same limit as kind 0 `about` (nostrService.eventToProfile). */
export const MAX_BIO_LENGTH = 1000

export interface LocalProfileProof {
  type: typeof LOCAL_PROFILE_TYPE
  /** created_at in seconds: the time of the profile edit. */
  c: number
  /** handle */
  n: string
  /** display name */
  d: string
  /** avatar fingerprint, see pictureFingerprint */
  p: string
  /** bio fingerprint, see textFingerprint; present only when the bio is not empty */
  b?: string
  /** Schnorr signature of the rebuilt event */
  s: string
}

export interface VerifiedLocalProfile {
  handle: string
  displayName: string
  pictureFingerprint: string
  /** undefined: the sender has no bio, or runs a version that does not send it. */
  bioFingerprint?: string
  createdAt: number
}

/** First 128 bits of the SHA-256 of the picture string ('' for no avatar). */
export function pictureFingerprint(picture: string | undefined | null): string {
  return bytesToHex(sha256(utf8ToBytes(picture ?? ''))).slice(0, 32)
}

/** Fingerprint of a bio (or any text), computed like pictureFingerprint. */
export function textFingerprint(text: string | undefined | null): string {
  return pictureFingerprint(text)
}

function content(handle: string, displayName: string, picture: string, about?: string): string {
  // Fixed key order: the receiver must rebuild exactly the signed bytes.
  return JSON.stringify({
    immunechat_local_profile: 1, name: handle, display_name: displayName, picture,
    ...(about === undefined ? {} : { about }),
  })
}

export function buildLocalProfileProof(profile: {
  privateKey: string; handle: string; displayName: string; picture?: string; bio?: string; createdAt: number
}): LocalProfileProof {
  const p = pictureFingerprint(profile.picture)
  const b = profile.bio ? textFingerprint(profile.bio) : undefined
  const signed = finalizeEvent({
    kind: LOCAL_PROFILE_KIND,
    created_at: profile.createdAt,
    tags: [],
    content: content(profile.handle, profile.displayName, p, b),
  }, hexToBytes(profile.privateKey))
  return {
    type: LOCAL_PROFILE_TYPE, c: profile.createdAt, n: profile.handle, d: profile.displayName, p,
    ...(b === undefined ? {} : { b }), s: signed.sig,
  }
}

/** Returns the profile only if `fromPubkey` signed it; anything malformed is null. */
export function verifyLocalProfileProof(proof: unknown, fromPubkey: string,
  nowSeconds = Math.floor(Date.now() / 1000)): VerifiedLocalProfile | null {
  if (!proof || typeof proof !== 'object') return null
  const { type, c, n, d, p, b, s } = proof as Record<string, unknown>
  if (type !== LOCAL_PROFILE_TYPE || !Number.isSafeInteger(c) || (c as number) <= 0 ||
      (c as number) > nowSeconds + LOCAL_PROFILE_MAX_FUTURE_S ||
      typeof n !== 'string' || typeof d !== 'string' || !d.trim() ||
      n.length > MAX_NAME_LENGTH || d.length > MAX_NAME_LENGTH ||
      typeof p !== 'string' || !/^[0-9a-f]{32}$/.test(p) ||
      (b !== undefined && (typeof b !== 'string' || !/^[0-9a-f]{32}$/.test(b))) ||
      typeof s !== 'string' || !/^[0-9a-f]{128}$/.test(s) ||
      !/^[0-9a-f]{64}$/.test(fromPubkey)) return null
  const event = {
    kind: LOCAL_PROFILE_KIND,
    created_at: c as number,
    tags: [],
    content: content(n, d, p, b as string | undefined),
    pubkey: fromPubkey,
    sig: s,
  }
  // verifyEvent checks the id too, so compute it from the rebuilt event first.
  const id = bytesToHex(sha256(utf8ToBytes(JSON.stringify([0, fromPubkey, event.created_at, event.kind, event.tags, event.content]))))
  try {
    if (!verifyEvent({ ...event, id } as Event)) return null
  } catch { return null }
  return {
    handle: n, displayName: d, pictureFingerprint: p,
    ...(b === undefined ? {} : { bioFingerprint: b as string }), createdAt: c as number,
  }
}
