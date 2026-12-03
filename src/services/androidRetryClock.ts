import { Capacitor, registerPlugin } from '@capacitor/core'

type RetryBridge = {
  waitForRetry(options: { token: string; delayMs: number }): Promise<void>
  cancel(options: { token: string }): Promise<void>
}
const native = registerPlugin<RetryBridge>('NostrRetry')
type Timer = ReturnType<typeof setTimeout>

export function createAndroidRetryClock(bridge: RetryBridge) {
  const pending = new Map<Timer, string>()
  function cancel(timer: Timer) {
    clearTimeout(timer)
    const token = pending.get(timer)
    if (token === undefined) return
    pending.delete(timer)
    void bridge.cancel({ token }).catch(() => {})
  }
  return {
    now: () => Date.now(),
    later(fn: (source?: string) => void, delayMs: number) {
      const token = crypto.randomUUID()
      const fire = (source: string) => {
        if (pending.get(timer) !== token) return
        if (source === 'android') {
          pending.delete(timer)
          clearTimeout(timer)
        } else cancel(timer)
        fn(source)
      }
      const timer = setTimeout(() => fire('webview'), delayMs)
      pending.set(timer, token)
      void bridge.waitForRetry({ token, delayMs }).then(() => fire('android'), () => {})
      return timer
    },
    cancel,
  }
}

export const androidRetryClock = Capacitor.getPlatform() === 'android' ? createAndroidRetryClock(native) : undefined
