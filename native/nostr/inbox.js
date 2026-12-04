import './codecs.js'
import { hexToBytes } from '@noble/hashes/utils.js'
import { getPublicKey, finalizeEvent } from 'nostr-tools/pure'
import { openGiftWrap } from '../../src/services/openGiftWrap'
import { unpackNostrMessage } from '../../src/services/messageOrder'

let account, secret
export function configure(pubkey, hex) {
  const key = hexToBytes(hex)
  if (getPublicKey(key) !== pubkey) throw new Error('account mismatch')
  account = pubkey
  secret = key
}

export function receive(json, earliest) {
  try {
    const rumor = openGiftWrap(JSON.parse(json), account, secret)
    if (!rumor) return ''
    if (rumor.pubkey === account || rumor.created_at < earliest) return 'skip'
    const text = unpackNostrMessage(rumor, rumor.content)
    // Structured control, media and attachment payloads retain their existing UI handlers.
    if (/^__(IMG|FILE)__/.test(text.content)) return 'skip'
    if (text.content.trimStart().startsWith('{')) {
      try {
        const control = JSON.parse(text.content)
        if (typeof control?.type === 'string') return 'skip'
      } catch { /* A user can start a text message with a brace. */ }
    }
    return JSON.stringify({ fromPubkey: rumor.pubkey, mid: text.id, ts: text.createdAt, content: text.content })
  } catch { return '' }
}

export function authenticate(relay, challenge, entropy) {
  // Schnorr signing requests fresh auxiliary randomness. The host supplies
  // one SecureRandom draw per signature in runtimes without Web Crypto.
  let random = hexToBytes(entropy)
  const existing = globalThis.crypto
  if (!existing?.getRandomValues) globalThis.crypto = { getRandomValues(out) {
    if (out.length > random.length) throw new Error('entropy exhausted')
    out.set(random.subarray(0, out.length))
    random = random.subarray(out.length)
    return out
  } }
  try {
    return JSON.stringify(finalizeEvent({kind: 22242, created_at: Math.floor(Date.now()/1000),
      tags: [['relay', relay], ['challenge', challenge]], content: ''}, secret))
  } finally {
    if (!existing?.getRandomValues) globalThis.crypto = existing
  }
}
