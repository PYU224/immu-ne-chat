import { relayFailureCategory } from './nostrDiagnostics'
import type { Event, EventTemplate, Filter, SimplePool, VerifiedEvent } from 'nostr-tools'

/** Own the post-AUTH subscription too; nostr-tools 2.23.5 only recognizes an
 * unprefixed auth-required reason and its automatic replacement is not in the
 * original closer. Do not enable that path for this subscription. */
export function openDmSubscription(
  pool: SimplePool, relay: string, filter: Filter,
  sign: (event: EventTemplate) => VerifiedEvent,
  hooks: { current: () => boolean; closed: (reason: string) => void; eose: () => void },
  onEvent: (event: Event) => unknown,
  report: (stage: string, detail?: string) => void,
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
          let phase = 'ensure_relay'
          report('auth_requested', `phase=${phase}`)
          authTimer = setTimeout(() => {
            authTimer = undefined
            if (active() && epoch === authGeneration) {
              epoch++
              report('auth_failed', `phase=${phase} category=timeout`)
              hooks.closed('auth timeout')
            }
          }, 15_000)
          void Promise.resolve().then(() => pool.ensureRelay(relay)).then(connection => {
            if (!active() || epoch !== authGeneration) return
            phase = 'relay_auth'
            report('auth_relay_ready')
            return connection.auth(async template => {
              if (!active() || epoch !== authGeneration) throw new Error('subscription replaced')
              phase = 'sign'
              try {
                const signed = sign(template)
                phase = 'relay_ack'
                report('auth_signed')
                return signed
              } catch (error) {
                // nostr-tools can swallow a signer failure; finish our cycle explicitly.
                clearAuthTimer()
                report('auth_failed', `phase=sign category=${relayFailureCategory(error)}`)
                epoch++
                hooks.closed('auth failed: sign')
                throw new Error('auth signing failed')
              }
            })
          }).then(() => {
            if (!active() || epoch !== authGeneration) return
            clearAuthTimer()
            report('auth_completed')
            open()
          }).catch(error => {
            if (active() && epoch === authGeneration) {
              clearAuthTimer()
              const category = relayFailureCategory(error)
              report('auth_failed', `phase=${phase} category=${category}`)
              hooks.closed(`auth failed: ${category}`)
            }
          })
        } else hooks.closed(reasons.map(relayFailureCategory).join('; '))
      },
    })
    sub = opened
    if (!active()) void opened.close()
  }
  open()
  return { close() { stopped = true; epoch++; clearAuthTimer(); void sub?.close() } }
}
