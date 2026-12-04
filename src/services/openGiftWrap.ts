import { getEventHash, verifyEvent, type Event, type UnsignedEvent } from 'nostr-tools/pure'
import { decrypt, getConversationKey } from 'nostr-tools/nip44'

/** Both receivers authenticate exactly the same layers before routing a rumor. */
export function openGiftWrap(wrap: Event, account: string, secret: Uint8Array) {
  const addressed = (e: UnsignedEvent) => e.tags.some(t => t[0] === 'p' && t[1] === account)
  const open = (e: Event) => JSON.parse(decrypt(e.content, getConversationKey(secret, e.pubkey)))
  if (wrap.kind !== 1059 || !verifyEvent(wrap) || !addressed(wrap)) return
  const seal: Event = open(wrap)
  if (seal.kind !== 13 || !verifyEvent(seal)) return
  const rumor: UnsignedEvent & {id: string} = open(seal)
  if (rumor.kind !== 14 || rumor.pubkey !== seal.pubkey || rumor.id !== getEventHash(rumor) || !addressed(rumor)) return
  return rumor
}
