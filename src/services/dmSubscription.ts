import { traceDmRequest } from './dmWireDiagnostics'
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
  let trace: ReturnType<typeof traceDmRequest> | undefined
  const active = () => !stopped && hooks.current()
  const failAuth = (phase: string, category: string) => {
    if (!active()) return
    epoch++
    clearAuthTimer()
    report('auth_failed', `phase=${phase} category=${category}`)
    // nostr-tools caches a rejected authPromise until the socket reconnects.
    // Close only this relay, using its public API, before the delayed retry.
    // Other operations on this same socket may fail and retain their outbox.
    try { pool.close([relay]); report('auth_connection_reset') } catch { /* already closed */ }
    hooks.closed(`auth failed: ${category}`)
  }
  const open = () => {
    if (!active()) return
    const generation = ++epoch
    const current = () => active() && epoch === generation
    trace = traceDmRequest(report)
    try {
      const opened = pool.subscribeMany([relay], filter, {
        id: trace.id,
        onevent: event => { if (current()) return onEvent(event) },
        oneose: () => { if (current()) hooks.eose() },
        onclose: reasons => {
          if (!current()) return
          report('request_closed', `request=${trace?.id} category=${reasons.map(relayFailureCategory).join(',')}`)
          trace?.close()
          epoch++
          const authGeneration = epoch
          if (!authenticated && reasons.some(reason => /^(?:ERROR:\s*)?auth-required:/i.test(reason.trim()))) {
            authenticated = true // At most one AUTH attempt per recovery cycle.
            let phase = 'ensure_relay'
            report('auth_requested', `phase=${phase}`)
            authTimer = setTimeout(() => {
              authTimer = undefined
              if (active() && epoch === authGeneration) {
                failAuth(phase, 'timeout')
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
                  failAuth('sign', relayFailureCategory(error))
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
                failAuth(phase, relayFailureCategory(error))
              }
            })
          } else hooks.closed(reasons.map(relayFailureCategory).join('; '))
        },
      })
      sub = opened
      if (!active()) void opened.close()
    } catch (error) { trace.close(); throw error }
  }
  open()
  return { close() { stopped = true; trace?.close(); epoch++; clearAuthTimer(); void sub?.close() } }
}

