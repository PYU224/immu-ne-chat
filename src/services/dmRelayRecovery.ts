type Closer = { close: () => void }
type Hooks = { closed: (reason: string) => void; eose: () => void; current: () => boolean }
type Clock = {
  now: () => number
  later: (fn: (source?: string) => void, ms: number) => ReturnType<typeof setTimeout>
  cancel: (timer: ReturnType<typeof setTimeout>) => void
}
const clock: Clock = { now: () => Date.now(), later: (fn, ms) => setTimeout(fn, ms), cancel: timer => clearTimeout(timer) }
const relayKey = (relay: string): string => {
  try { return new URL(relay).href } catch { return relay }
}

/** Owns exactly one subscription/retry per relay. Reopen with the original history
 * window: advancing since to lastEmitted would lose NIP-17's backdated gift wraps. */
export class DmRelayRecovery {
  private stopped = false
  private entries = new Map<string, {
    epoch: number; failures: number; openedAt: number; sub?: Closer
    timer?: ReturnType<typeof setTimeout>; retryAt?: number; authFailures: number; authCooldown: boolean
    networkFailure: boolean; lastPublishRecoveryAt: number
  }>()
  constructor(
    relays: string[],
    private open: (relay: string, hooks: Hooks) => Closer,
    private report: (relay: string, stage: string, detail: string) => void,
    private time: Clock = clock,
  ) {
    for (const relay of new Set(relays)) {
      if ([...this.entries.keys()].some(key => relayKey(key) === relayKey(relay))) continue
      this.entries.set(relay, { epoch: 0, failures: 0, authFailures: 0, authCooldown: false, openedAt: -Infinity,
        networkFailure: false, lastPublishRecoveryAt: -Infinity })
      this.connect(relay)
    }
  }
  private connect(relay: string) {
    const entry = this.entries.get(relay)!
    if (this.stopped) return
    const timer = entry.timer
    entry.timer = undefined
    entry.retryAt = undefined
    if (timer !== undefined) this.time.cancel(timer)
    const epoch = ++entry.epoch
    const old = entry.sub
    entry.sub = undefined
    try { old?.close() } catch (error) { this.report(relay, 'close_error', String(error)) }
    entry.openedAt = this.time.now()
    const current = () => !this.stopped && entry.epoch === epoch
    const failed = (reason: string) => {
      if (!current()) return
      // Invalidate callbacks before closing; close can synchronously call us again.
      entry.epoch++
      const old = entry.sub
      entry.sub = undefined
      try { old?.close() } catch (error) { this.report(relay, 'close_error', String(error)) }
      if (this.time.now() - entry.openedAt >= 30_000) entry.failures = 0
      entry.failures = Math.min(entry.failures + 1, 6)
      // Repeated AUTH rejection is not a connectivity outage. Avoid signing the
      // same rejected session every minute; never penalize other healthy relays.
      entry.authCooldown = /^auth failed:/.test(reason)
      // A publish ACK proves connectivity, not permission to read. Only allow
      // that evidence to bypass an explicitly classified network failure.
      entry.networkFailure = reason.split(';').every(category =>
        ['connection_failed', 'timeout'].includes(category.trim()))
      if (entry.authCooldown) entry.authFailures = Math.min(entry.authFailures + 1, 6)
      const delay = entry.authCooldown
        ? Math.min(30_000 * 2 ** (entry.authFailures - 1), 15 * 60_000)
        : Math.min(2_000 * 2 ** (entry.failures - 1), 60_000)
      this.report(relay, 'closed', reason.slice(0, 200))
      this.report(relay, 'retry_scheduled', `attempt=${entry.failures} delayMs=${delay}`)
      entry.retryAt = this.time.now() + delay
      const deadline = entry.retryAt
      entry.timer = this.time.later(source => {
        if (this.stopped || entry.epoch !== epoch + 1) return
        // The timer has already fired. Clear its ownership before reopening.
        entry.timer = undefined
        entry.retryAt = undefined
        this.report(relay, 'retry_fired', `source=${source ?? 'webview'} lateMs=${Math.max(0, this.time.now() - deadline)}`)
        this.connect(relay)
      }, delay)
    }
    this.report(relay, 'subscribe_requested', `attempt=${entry.failures + 1}`)
    try {
      const sub = this.open(relay, {
        current,
        closed: failed,
        // nostr-tools also calls oneose on timeout/close. This is NOT proof of health.
        eose: () => { if (current()) this.report(relay, 'eose_or_timeout', '') },
      })
      if (current()) entry.sub = sub
      else sub.close()
    } catch (error) { failed(String(error)) }
  }
  /** A successful publish can precede the receive retry by up to 60 seconds.
   * Recover only this relay's failed subscription; leave live subscriptions,
   * AUTH/policy refusals and the existing retry counters alone. */
  publishAccepted(relay: string): void {
    const key = [...this.entries.keys()].find(key => relayKey(key) === relayKey(relay))
    if (key === undefined) return
    const entry = this.entries.get(key)
    if (this.stopped || !entry || entry.timer === undefined || !entry.networkFailure || entry.authCooldown) return
    const now = this.time.now()
    // Several text/receipt/profile ACKs may arrive together. A persistently
    // failing reader must not turn that burst into an unbounded reconnect loop.
    if (now - entry.lastPublishRecoveryAt < 15_000) return
    entry.lastPublishRecoveryAt = now
    this.report(key, 'publish_recovered', `remainingBackoffMs=${Math.max(0, (entry.retryAt ?? now) - now)}`)
    this.connect(key)
  }
  refresh(reason: string) {
    if (this.stopped) return
    for (const [relay, entry] of this.entries) {
      // This generic refresh bypasses network backoff only on a real online
      // edge. publishAccepted separately uses evidence from one specific relay.
      if (entry.timer !== undefined) {
        // A suspended WebView may resume after the timer was due. Recover without
        // letting a late callback create a second subscription.
        if ((entry.authCooldown || reason !== 'network_online') && this.time.now() < (entry.retryAt ?? Infinity)) continue
      } else if (this.time.now() - entry.openedAt < 15_000) continue
      this.report(relay, 'refresh', reason)
      this.connect(relay)
    }
  }
  /** The pool's sockets were discarded (resume after suspension, network change,
   * a relay that stopped answering). Reopen now instead of waiting for backoff;
   * relays cooling down after an AUTH refusal keep their schedule. */
  reconnect(reason: string, relays?: string[]) {
    if (this.stopped) return
    const wanted = relays?.map(relayKey)
    for (const [relay, entry] of this.entries) {
      if (wanted && !wanted.includes(relayKey(relay))) continue
      if (entry.authCooldown && entry.timer !== undefined) continue
      this.report(relay, 'reconnect', reason)
      this.connect(relay)
    }
  }
  close() {
    this.stopped = true
    for (const entry of this.entries.values()) {
      entry.epoch++
      const timer = entry.timer
      entry.timer = undefined
      entry.retryAt = undefined
      if (timer !== undefined) this.time.cancel(timer)
      try { entry.sub?.close() } catch { /* continue closing other relays */ }
      entry.sub = undefined
    }
  }
}

