import assert from 'node:assert/strict'
import { WifiAwareLifecycleController } from './bundle.mjs'

const flush = () => new Promise(resolve => setImmediate(resolve))

function fixture(initialAvailable = true) {
  let available = initialAvailable
  let starts = 0
  let ready = 0
  let unavailable = 0
  let nextTimer = 1
  const timers = new Map()

  const controller = new WifiAwareLifecycleController({
    isAllowed: () => true,
    isAvailable: async () => available,
    startSessions: async () => { starts++ },
    onReady: () => { ready++ },
    onUnavailable: () => { unavailable++ },
    setTimer: (callback, delayMs) => {
      const id = nextTimer++
      timers.set(id, { callback, delayMs })
      return id
    },
    clearTimer: id => { timers.delete(id) },
  })

  return {
    controller,
    setAvailable: value => { available = value },
    stats: () => ({ starts, ready, unavailable, timers: [...timers.values()] }),
    runNextTimer: async () => {
      const entry = timers.entries().next().value
      assert.ok(entry, 'scheduled retry is required')
      timers.delete(entry[0])
      entry[1].callback()
      await flush()
    },
  }
}

{
  const f = fixture(true)
  assert.equal(await f.controller.start(), true)
  assert.equal(f.controller.currentState, 'ready')
  assert.deepEqual(f.stats(), { starts: 1, ready: 1, unavailable: 0, timers: [] })

  // 画面遷移などで start が重複しても、セッションを張り直さない。
  assert.equal(await f.controller.start(), true)
  assert.equal(f.stats().starts, 1)
}

{
  const f = fixture(false)
  assert.equal(await f.controller.start(), false)
  assert.equal(f.controller.currentState, 'unavailable')
  assert.equal(f.stats().timers[0].delayMs, 2_000)

  f.setAvailable(true)
  f.controller.availabilityChanged(true)
  assert.equal(f.stats().timers[0].delayMs, 0)
  await f.runNextTimer()
  assert.equal(f.controller.currentState, 'ready')
  assert.equal(f.stats().starts, 1)
}

{
  const f = fixture(true)
  await f.controller.start()
  f.controller.sessionTerminated()
  assert.equal(f.controller.currentState, 'unavailable')
  assert.equal(f.stats().timers[0].delayMs, 1_500)
  await f.runNextTimer()
  assert.equal(f.controller.currentState, 'ready')
  assert.equal(f.stats().starts, 2)
}

console.log('WiFi Aware lifecycle: PASS')
