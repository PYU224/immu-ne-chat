export type WifiAwareLifecycleState =
  | 'idle'
  | 'checking'
  | 'starting'
  | 'ready'
  | 'unavailable'
  | 'stopped'

export const AWARE_RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 20_000, 30_000] as const

type TimerHandle = ReturnType<typeof setTimeout>

export interface WifiAwareLifecycleDependencies {
  isAllowed: () => boolean
  isAvailable: () => Promise<boolean>
  startSessions: () => Promise<void>
  onReady: () => void
  onUnavailable: (reason: string) => void
  log?: (message: string) => void
  setTimer?: (callback: () => void, delayMs: number) => TimerHandle
  clearTimer?: (handle: TimerHandle) => void
}

/**
 * App.vue が単独で所有する Wi-Fi Aware セッション状態機械。
 *
 * 画面遷移からは触らず、OS の availabilityChanged と
 * DiscoverySession の終了通知だけを再起動契機にする。
 */
export class WifiAwareLifecycleController {
  private state: WifiAwareLifecycleState = 'idle'
  private generation = 0
  private retryIndex = 0
  private retryTimer: TimerHandle | null = null
  private startInFlight: Promise<boolean> | null = null

  constructor(private readonly deps: WifiAwareLifecycleDependencies) {}

  get currentState(): WifiAwareLifecycleState {
    return this.state
  }

  start(): Promise<boolean> {
    return this.ensureStarted('startup')
  }

  availabilityChanged(available: boolean): void {
    this.invalidate()
    if (!available) {
      this.markUnavailable('availability_off')
      this.scheduleRetry('availability_poll')
      return
    }
    this.retryIndex = 0
    this.scheduleRetry('availability_on', 0)
  }

  sessionTerminated(): void {
    this.invalidate()
    this.markUnavailable('session_terminated')
    this.scheduleRetry('session_recovery', 1_500)
  }

  stop(): void {
    this.invalidate()
    this.state = 'stopped'
  }

  private invalidate(): void {
    this.generation++
    if (this.retryTimer !== null) {
      ;(this.deps.clearTimer ?? clearTimeout)(this.retryTimer)
      this.retryTimer = null
    }
  }

  private markUnavailable(reason: string): void {
    this.state = 'unavailable'
    this.deps.onUnavailable(reason)
  }

  private scheduleRetry(reason: string, explicitDelayMs?: number): void {
    if (this.state === 'stopped' || !this.deps.isAllowed() || this.retryTimer !== null) return
    const delayMs = explicitDelayMs ?? AWARE_RETRY_DELAYS_MS[
      Math.min(this.retryIndex++, AWARE_RETRY_DELAYS_MS.length - 1)
    ]
    this.deps.log?.(`retry scheduled: ${reason} in ${delayMs}ms`)
    const setTimer = this.deps.setTimer ?? setTimeout
    this.retryTimer = setTimer(() => {
      this.retryTimer = null
      void this.ensureStarted(reason)
    }, delayMs)
  }

  private ensureStarted(reason: string): Promise<boolean> {
    if (!this.deps.isAllowed() || this.state === 'stopped') return Promise.resolve(false)
    if (this.state === 'ready') return Promise.resolve(true)
    if (this.startInFlight) return this.startInFlight

    const generation = this.generation
    let operation!: Promise<boolean>
    operation = (async (): Promise<boolean> => {
      this.state = 'checking'
      try {
        if (!(await this.deps.isAvailable())) {
          if (generation === this.generation) {
            this.markUnavailable('not_available')
            this.scheduleRetry(reason)
          }
          return false
        }

        if (generation !== this.generation) {
          this.scheduleRetry('state_changed', 0)
          return false
        }

        this.state = 'starting'
        await this.deps.startSessions()
        if (generation !== this.generation) {
          this.scheduleRetry('state_changed', 0)
          return false
        }

        this.state = 'ready'
        this.retryIndex = 0
        this.deps.onReady()
        return true
      } catch (error) {
        if (generation === this.generation) {
          const detail = error instanceof Error ? error.message : String(error)
          this.markUnavailable(`start_failed:${detail}`)
          this.scheduleRetry(reason)
        }
        return false
      } finally {
        if (this.startInFlight === operation) this.startInFlight = null
      }
    })()
    this.startInFlight = operation
    return operation
  }
}
