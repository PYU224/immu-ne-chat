/** Millisecond creation time, independent of transport arrival and retry time.
 * Existing Immu(ne)Chat IDs already contain the original time: recover it for
 * alpha.22 history too. Foreign Nostr IDs fall back to their logical event time. */
export function validMessageTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000
}
export function messageTime(id: string, declared?: unknown, fallback = Date.now()): number {
  const match = /^msg_([0-9]{13})_[A-Za-z0-9]+$/.exec(id)
  const original = match ? Number(match[1]) : undefined
  if (validMessageTime(original)) return original
  if (validMessageTime(declared)) return declared
  return validMessageTime(fallback) ? fallback : 0
}
export function compareMessages(a: { id: string; createdAt: number }, b: { id: string; createdAt: number }): number {
  const delta = messageTime(a.id, a.createdAt, 0) - messageTime(b.id, b.createdAt, 0)
  return delta || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}
export function orderedMessages<T extends { id: string; createdAt: number }>(messages: T[]): T[] {
  return messages.map(m => ({ ...m, createdAt: messageTime(m.id, m.createdAt, 0) })).sort(compareMessages)
}
export function packNostrMessage(id: string, content: string, createdAt?: number): string {
  return JSON.stringify({ _mid: id, c: content, _ts: messageTime(id, createdAt) })
}
export function unpackNostrMessage(event: { id: string; created_at: number }, plaintext: string) {
  let id = event.id, content = plaintext, declared: unknown
  if (plaintext.startsWith('{"_mid":')) {
    try {
      const wrapped = JSON.parse(plaintext)
      if (typeof wrapped._mid === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(wrapped._mid) && typeof wrapped.c === 'string') {
        id = wrapped._mid; content = wrapped.c; declared = wrapped._ts
      }
    } catch { /* ordinary text */ }
  }
  return { id, content, createdAt: messageTime(id, declared, event.created_at * 1000) }
}
