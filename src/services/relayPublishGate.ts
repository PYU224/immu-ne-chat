import { relayFailureCategory } from './nostrDiagnostics'

type Entry = { until: number; failures: number }
type Storage = { load: () => Promise<string | null>; save: (value: string) => Promise<void> }
type Clock = { now: () => number; wait: (ms: number) => Promise<void> }
const clock: Clock = { now: () => Date.now(), wait: ms => new Promise(resolve => setTimeout(resolve, ms)) }
const MAX_COOLDOWN = 60 * 60_000
const key = (relay: string) => { const u = new URL(relay); return u.href }

/** One publication lane per relay, shared by text, receipts, profile and inbox.
 * Cooldown survives socket replacement and process restart. Never change identity
 * or publish to an unadvertised inbox to work around a relay's refusal. */
export class RelayPublishGate {
  private entries = new Map<string, Entry>()
  private tails = new Map<string, Promise<unknown>>()
  private lastAttempt = new Map<string, number>()
  private ready?: Promise<void>
  private saving: Promise<void> = Promise.resolve()
  constructor(private storage: Storage, private report: (relay: string, stage: string, detail: string) => void,
              private time: Clock = clock) {}

  private load() {
    return this.ready ??= (async () => {
      try {
        const data = JSON.parse(await this.storage.load() ?? '{}')
        for (const [relay, e] of Object.entries(data).slice(0, 128)) {
          const v = e as Entry
          if (typeof v?.until !== 'number' || !Number.isFinite(v.until) || v.until <= this.time.now()) continue
          if (!Number.isInteger(v.failures) || v.failures < 1 || v.failures > 6) continue
          try { this.entries.set(key(relay), { until: Math.min(v.until, this.time.now() + MAX_COOLDOWN), failures: v.failures }) } catch { /* invalid persisted URL */ }
        }
      } catch { this.report('', 'state_load_failed', '') }
    })()
  }
  private save() {
    const snapshot = JSON.stringify(Object.fromEntries(this.entries))
    this.saving = this.saving.catch(() => {}).then(() => this.storage.save(snapshot))
    return this.saving.catch(() => this.report('', 'state_save_failed', ''))
  }
  run<T>(relay: string, current: () => boolean, publish: () => Promise<T>): Promise<T> {
    const id = key(relay), deadline = this.time.now() + 8_000
    const previous = this.tails.get(id) ?? Promise.resolve()
    const task = previous.catch(() => {}).then(async () => {
      await this.load()
      const check = () => {
        if (!current() || this.time.now() >= deadline) throw new Error('RELAY_PUBLISH_CANCELLED')
        const until = this.entries.get(id)?.until ?? 0
        if (until > this.time.now()) throw new Error('RELAY_PUBLISH_COOLDOWN')
      }
      check()
      const wait = 1_000 - (this.time.now() - (this.lastAttempt.get(id) ?? -Infinity))
      if (wait > 0) await this.time.wait(wait)
      check()
      this.lastAttempt.set(id, this.time.now())
      try {
        // A silent relay must not hold this lane forever. Its late result is
        // observed by the race, while the logical outbox retains the same ID.
        let timeout: ReturnType<typeof setTimeout> | undefined
        let value: T
        try {
          value = await Promise.race([publish(), new Promise<T>((_resolve, reject) => {
            timeout = setTimeout(() => reject(new Error('RELAY_PUBLISH_TIMEOUT')), Math.max(1, deadline - this.time.now()))
          })])
        } finally { if (timeout !== undefined) clearTimeout(timeout) }
        if (this.entries.delete(id)) await this.save()
        return value
      } catch (error) {
        const category = relayFailureCategory(error)
        if (category === 'rate_limited' || category === 'banned') {
          const failures = Math.min((this.entries.get(id)?.failures ?? 0) + 1, 6)
          const base = category === 'banned' ? 15 * 60_000 : 60_000
          const delay = Math.min(base * 2 ** (failures - 1), MAX_COOLDOWN)
          if (this.entries.size >= 128 && !this.entries.has(id)) this.entries.delete(this.entries.keys().next().value!)
          this.entries.set(id, { failures, until: this.time.now() + delay })
          this.report(id, 'cooldown', `category=${category} delayMs=${delay}`)
          await this.save()
        }
        throw error
      }
    })
    this.tails.set(id, task)
    // Observe rejection without leaving an unhandled promise from finally().
    const cleanup = () => { if (this.tails.get(id) === task) this.tails.delete(id) }
    void task.then(cleanup, cleanup)
    return task
  }
}
