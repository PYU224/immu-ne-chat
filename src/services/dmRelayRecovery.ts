type Closer = { close: () => void }
type Hooks = { closed: (reason: string) => void; eose: () => void; current: () => boolean }
type Clock = {
  now: () => number
  later: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  cancel: (timer: ReturnType<typeof setTimeout>) => void
}
const clock: Clock = { now: () => Date.now(), later: (fn, ms) => setTimeout(fn, ms), cancel: timer => clearTimeout(timer) }

/** Owns exactly one subscription/retry per relay. Reopen with the original history
 * window: advancing since to lastEmitted would lose NIP-17's backdated gift wraps. */
export class DmRelayRecovery {
  private stopped = false
  private entries = new Map<string, {
    epoch: number; failures: number; openedAt: number; sub?: Closer
    timer?: ReturnType<typeof setTimeout>; retryAt?: number; authFailures: number; authCooldown: boolean
  }>()
  constructor(
    relays: string[],
    private open: (relay: string, hooks: Hooks) => Closer,
    private report: (relay: string, stage: string, detail: string) => void,
    private time: Clock = clock,
  ) {
    for (const relay of new Set(relays)) {
      this.entries.set(relay, { epoch: 0, failures: 0, authFailures: 0, authCooldown: false, openedAt: -Infinity })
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
      if (entry.authCooldown) entry.authFailures = Math.min(entry.authFailures + 1, 6)
      const delay = entry.authCooldown
        ? Math.min(30_000 * 2 ** (entry.authFailures - 1), 15 * 60_000)
        : Math.min(2_000 * 2 ** (entry.failures - 1), 60_000)
      this.report(relay, 'closed', reason.slice(0, 200))
      this.report(relay, 'retry_scheduled', `attempt=${entry.failures} delayMs=${delay}`)
      entry.retryAt = this.time.now() + delay
      entry.timer = this.time.later(() => {
        if (this.stopped || entry.epoch !== epoch + 1) return
        // The timer has already fired. Clear its ownership before reopening.
        entry.timer = undefined
        entry.retryAt = undefined
        this.report(relay, 'retry_fired', '')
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
  refresh(reason: string) {
    if (this.stopped) return
    for (const [relay, entry] of this.entries) {
      // Only a real offline -> online edge may bypass backoff. The caller
      // filters duplicate connected notifications; resume keeps normal backoff.
      if (entry.timer !== undefined) {
        // A suspended WebView may resume after the timer was due. Recover without
        // letting a late callback create a second subscription.
        if ((entry.authCooldown || reason !== 'network_online') && this.time.now() < (entry.retryAt ?? Infinity)) continue
      } else if (this.time.now() - entry.openedAt < 15_000) continue
      this.report(relay, 'refresh', reason)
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
