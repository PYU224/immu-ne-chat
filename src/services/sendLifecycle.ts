/** Control packets remain independent of the durable user-message outbox. */
let guard: (peer: string, mid: string) => boolean = () => true
export function setOutgoingMessageGuard(check: typeof guard) { guard = check }
export function maySendMessage(peer: string, mid: string): boolean {
  return !mid.startsWith('msg_') || guard(peer, mid)
}
