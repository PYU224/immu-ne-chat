type Closer = { close: () => void }
type Hooks = { closed: (reason: string) => void; eose: () => void; current: () => boolean }
type Clock = {
  now: () => number
  later: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  cancel: (timer: ReturnType<typeof setTimeout>) => void
}
const clock: Clock = { now: () => Date.now(), later: (fn, ms) => setTimeout(fn, ms), cancel: clearTimeout }

/** Owns exactly one subscription/retry per relay. Reopen with the original history
 * window: advancing since to lastEmitted would lose NIP-17's backdated gift wraps. */
export class DmRelayRecovery {
  private stopped = false
  private entries = new Map<string, {
    epoch: number; failures: number; openedAt: number; sub?: Closer
    timer?: ReturnType<typeof setTimeout>
  }>()
  constructor(
    relays: string[],
    private open: (relay: string, hooks: Hooks) => Closer,
    private report: (relay: string, stage: string, detail: string) => void,
    private time: Clock = clock,
  ) {
    for (const relay of new Set(relays)) {
      this.entries.set(relay, { epoch: 0, failures: 0, openedAt: -Infinity })
      this.connect(relay)
    }
  }
  private connect(relay: string) {
    const entry = this.entries.get(relay)!
    if (this.stopped) return
    if (entry.timer !== undefined) this.time.cancel(entry.timer)
    entry.timer = undefined
    const epoch = ++entry.epoch
    const old = entry.sub
    entry.sub = undefined
    old?.close()
    entry.openedAt = this.time.now()
    const current = () => !this.stopped && entry.epoch === epoch
    const failed = (reason: string) => {
      if (!current()) return
      // Invalidate callbacks before closing; close can synchronously call us again.
      entry.epoch++
      const old = entry.sub
      entry.sub = undefined
      old?.close()
      if (this.time.now() - entry.openedAt >= 30_000) entry.failures = 0
      entry.failures = Math.min(entry.failures + 1, 6)
      const delay = Math.min(2_000 * 2 ** (entry.failures - 1), 60_000)
      this.report(relay, 'closed', reason.slice(0, 200))
      this.report(relay, 'retry_scheduled', `attempt=${entry.failures} delayMs=${delay}`)
      entry.timer = this.time.later(() => this.connect(relay), delay)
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
      // Resume/online can arrive together. Never bypass a failed relay's backoff.
      if (entry.timer !== undefined || this.time.now() - entry.openedAt < 15_000) continue
      this.report(relay, 'refresh', reason)
      this.connect(relay)
    }
  }
  close() {
    this.stopped = true
    for (const entry of this.entries.values()) {
      entry.epoch++
      if (entry.timer !== undefined) this.time.cancel(entry.timer)
      entry.timer = undefined
      entry.sub?.close()
      entry.sub = undefined
    }
  }
}
