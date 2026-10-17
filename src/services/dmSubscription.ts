import type { Event, EventTemplate, Filter, SimplePool, VerifiedEvent } from 'nostr-tools'

/** Own the post-AUTH subscription too; nostr-tools 2.23.5 only recognizes an
 * unprefixed auth-required reason and its automatic replacement is not in the
 * original closer. Do not enable that path for this subscription. */
export function openDmSubscription(
  pool: SimplePool, relay: string, filter: Filter,
  sign: (event: EventTemplate) => VerifiedEvent,
  hooks: { current: () => boolean; closed: (reason: string) => void; eose: () => void },
  onEvent: (event: Event) => unknown,
  report: (stage: string) => void,
): { close: () => void } {
  let stopped = false
  let epoch = 0
  let authenticated = false
  let authTimer: ReturnType<typeof setTimeout> | undefined
  const clearAuthTimer = () => { if (authTimer !== undefined) clearTimeout(authTimer); authTimer = undefined }
  let sub: { close: () => void } | undefined
  const active = () => !stopped && hooks.current()
  const open = () => {
    if (!active()) return
    const generation = ++epoch
    const current = () => active() && epoch === generation
    const opened = pool.subscribeMany([relay], filter, {
      onevent: event => { if (current()) return onEvent(event) },
      oneose: () => { if (current()) hooks.eose() },
      onclose: reasons => {
        if (!current()) return
        epoch++
        const authGeneration = epoch
        if (!authenticated && reasons.some(reason => /^(?:ERROR:\s*)?auth-required:/i.test(reason.trim()))) {
          authenticated = true // At most one AUTH attempt per recovery cycle.
          report('auth_requested')
          authTimer = setTimeout(() => {
            authTimer = undefined
            if (active() && epoch === authGeneration) {
              epoch++
              hooks.closed('auth timeout')
            }
          }, 15_000)
          void Promise.resolve().then(() => pool.ensureRelay(relay)).then(connection => {
            if (!active() || epoch !== authGeneration) return
            return connection.auth(async template => {
              if (!active() || epoch !== authGeneration) throw new Error('subscription replaced')
              return sign(template)
            })
          }).then(() => {
            if (!active() || epoch !== authGeneration) return
            clearAuthTimer()
            report('auth_completed')
            open()
          }).catch(error => {
            if (active() && epoch === authGeneration) {
              clearAuthTimer()
              hooks.closed(`auth failed: ${error instanceof Error ? error.name : 'unknown'}`)
            }
          })
        } else hooks.closed(reasons.join('; '))
      },
    })
    sub = opened
    if (!active()) void opened.close()
  }
  open()
  return { close() { stopped = true; epoch++; clearAuthTimer(); void sub?.close() } }
}
