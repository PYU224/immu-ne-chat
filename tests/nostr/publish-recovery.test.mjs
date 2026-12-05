import assert from 'node:assert/strict'
import { DmRelayRecovery, NostrService, RelayPublishGate, __reset } from './bundle.mjs'

const A = 'wss://a.example/', B = 'wss://b.example/'
function fixture(relays = [A, B]) {
  let now = 0, serial = 0
  const timers = new Map(), opened = [], reports = []
  const clock = {
    now: () => now,
    later: (fn, ms) => { const id = ++serial; timers.set(id, { fn, at: now + ms }); return id },
    cancel: id => timers.delete(id),
  }
  const recovery = new DmRelayRecovery(relays, (relay, hooks) => {
    const item = { relay, hooks, closed: false }
    opened.push(item)
    return { close() { item.closed = true; hooks.closed('caller closed') } }
  }, (...args) => reports.push(args), clock)
  const latest = relay => opened.filter(x => x.relay === relay).at(-1)
  const advance = ms => {
    now += ms
    for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn() }
  }
  const failTo60Seconds = relay => {
    for (const delay of [2000, 4000, 8000, 16000, 32000]) {
      latest(relay).hooks.closed('connection_failed')
      advance(delay)
    }
    latest(relay).hooks.closed('timeout')
    assert([...timers.values()].some(t => t.at - now === 60000))
  }
  return { recovery, timers, opened, reports, latest, advance, failTo60Seconds }
}

// Oct 22: network_online failed, receive retry is 60s away, but a publish succeeds.
{
  const f = fixture([A, 'wss://a.example', B])
  assert.equal(f.opened.length, 2, 'canonical relay forms own only one subscription')
  const healthy = f.latest(B)
  f.failTo60Seconds(A)
  const old = f.latest(A), late = [...f.timers.values()][0]
  f.advance(29000)
  const before = f.opened.length
  f.recovery.publishAccepted('wss://a.example')
  assert.equal(f.opened.length, before + 1, 'do not wait the remaining 31 seconds')
  assert.equal(f.timers.size, 0)
  assert.equal(healthy.closed, false, 'do not refresh other healthy relays')
  assert.deepEqual(f.reports.at(-2), [A, 'publish_recovered', 'remainingBackoffMs=31000'])
  late.fn(); old.hooks.closed('timeout')
  for (let i = 0; i < 8; i++) f.recovery.publishAccepted(A)
  f.recovery.publishAccepted('wss://unsubscribed.example')
  assert.equal(f.opened.length, before + 1, 'late timer, stale close and live ACK burst cannot duplicate subscriptions')
  // Sending can work while reading still fails. Preserve backoff and bound nudges.
  f.latest(A).hooks.closed('connection_failed')
  for (let i = 0; i < 8; i++) f.recovery.publishAccepted(A)
  assert.equal(f.opened.length, before + 1)
  f.advance(14999); f.recovery.publishAccepted(A)
  assert.equal(f.opened.length, before + 1)
  f.advance(1); f.recovery.publishAccepted(A)
  assert.equal(f.opened.length, before + 2)
  f.latest(A).hooks.closed('timeout')
  const afterClose = f.opened.length
  f.recovery.close(); f.recovery.publishAccepted(A); f.advance(60000)
  assert.equal(f.opened.length, afterClose)
  assert.equal(f.timers.size, 0)
}

// A successful write does not prove authorization to subscribe, nor clear refusals.
for (const reason of ['auth failed: unknown', 'auth_required', 'rate_limited', 'banned', 'restricted', 'unknown', 'connection_failed; rate_limited']) {
  const f = fixture()
  f.latest(A).hooks.closed(reason)
  const before = f.opened.length, timer = [...f.timers.values()][0]
  f.recovery.publishAccepted(A)
  assert.equal(f.opened.length, before, reason)
  assert.equal([...f.timers.values()][0], timer, 'keep the original refusal timer')
  f.recovery.close()
}

// Exercise the actual service publication path, including late replies after teardown.
async function serviceFixture() {
  __reset()
  const f = fixture()
  const service = new NostrService([A, B])
  let publishNow = 0
  service.publishGate = new RelayPublishGate({ load: async () => null, save: async () => {} }, () => {},
    { now: () => publishNow, wait: async ms => { publishNow += ms } })
  service._dmSub = f.recovery
  service.pool = { publish() { return [Promise.resolve('')] }, destroy() {} }
  return { ...f, service }
}
{
  const f = await serviceFixture()
  f.failTo60Seconds(A)
  let before = f.opened.length
  await f.service.publishAtLeastOne(['wss://a.example'], { kind: 1059 }, 'text')
  assert.equal(f.opened.length, before + 1, 'service relay acceptance restores the reader')
  for (const kind of [0, 10050, 1059]) {
    before = f.opened.length
    await f.service.publishAtLeastOne([A], { kind }, 'profile/inbox/receipt')
    assert.equal(f.opened.length, before, 'other successful publications keep the live reader')
  }
  f.service.destroy()
}
for (const outcome of ['connection failure: connection timed out', 'reject', 'ban']) {
  const f = await serviceFixture()
  f.failTo60Seconds(A)
  let writes = 0
  f.service.pool.publish = () => {
    writes++
    return [outcome === 'reject' ? Promise.reject(Error('connection failed'))
      : outcome === 'ban' ? Promise.reject(Error('banned: later')) : Promise.resolve(outcome)]
  }
  const before = f.opened.length
  await assert.rejects(f.service.publishAtLeastOne([A], { kind: 1059 }, 'failure'))
  assert.equal(f.opened.length, before, 'failure is not evidence of connectivity')
  if (outcome === 'ban') {
    await assert.rejects(f.service.publishAtLeastOne([A], { kind: 1059 }, 'cooldown'))
    assert.equal(writes, 1, 'publication cooldown still prevents another wire write')
  }
  f.service.destroy()
}
for (const change of ['disable', 'account', 'subscription']) {
  const f = await serviceFixture()
  f.failTo60Seconds(A)
  let resolve
  f.service.pool.publish = () => [new Promise(done => { resolve = done })]
  const publishing = f.service.publishAtLeastOne([A], { kind: 1059 }, 'late')
  await new Promise(setImmediate)
  const before = f.opened.length
  let newSignals = 0
  if (change === 'disable') f.service.setEnabled(false)
  if (change === 'account') f.service.setAccount({ publicKey: 'b'.repeat(64), privateKey: '1'.repeat(64) })
  if (change === 'subscription') f.recovery.close()
  f.service._dmSub = { publishAccepted() { newSignals++ }, close() {} }
  resolve(''); await publishing
  assert.equal(f.opened.length, before)
  assert.equal(newSignals, 0, 'late acceptance cannot wake a replacement session: ' + change)
  f.service.destroy()
}
// A socket left half-open by suspension answers nothing: a publish timeout must
// replace that relay's connection and reopen its reader now, not after backoff.
{
  const f = await serviceFixture()
  const closed = []
  f.service.pool.close = relays => closed.push(...relays)
  f.service.pool.listConnectionStatus = () => new Map([[A, true], [B, true]])
  f.service.pool.publish = () => [Promise.reject(Error('publish timed out'))]
  const readerA = f.latest(A), readerB = f.latest(B)
  await assert.rejects(f.service.publishAtLeastOne([A], { kind: 1059 }, 'dead socket'))
  assert.deepEqual(closed, [A], 'only the silent relay is discarded')
  assert.notEqual(f.latest(A), readerA, 'its reader reopened at once')
  assert.equal(f.latest(B), readerB, 'healthy relays keep their reader')
  assert(![...f.timers.values()].length, 'no backoff wait for a deliberate replacement')
  await assert.rejects(f.service.publishAtLeastOne([A], { kind: 1059 }, 'same burst'))
  assert.deepEqual(closed, [A], 'a burst of timeouts replaces the socket once')
  f.service.pool.publish = () => [Promise.reject(Error('blocked: policy'))]
  await assert.rejects(f.service.publishAtLeastOne([B], { kind: 1059 }, 'refusal'))
  assert.deepEqual(closed, [A], 'a relay refusal proves the socket works')
  // Resume after suspension or a network change replaces every pooled socket.
  f.service.resetRelays(undefined, 'app_resume_after_600s')
  assert.deepEqual(closed, [A, B], 'A is still inside its 10 s window; B is replaced')
  assert.notEqual(f.latest(B), readerB)
  f.service.setEnabled(false)
  const before = closed.length
  f.service.resetRelays(undefined, 'disabled')
  assert.equal(closed.length, before, 'disabled Nostr touches no socket')
  f.service.destroy()
}
// reconnect() keeps AUTH cooldown and skips relays not named.
{
  const f = fixture()
  f.latest(A).hooks.closed('auth failed: restricted')
  const before = f.opened.length
  f.recovery.reconnect('network_online')
  assert.equal(f.opened.length, before + 1, 'only B reopened; A keeps its AUTH cooldown')
  f.recovery.reconnect('publish_timeout', ['wss://b.example'])
  assert.equal(f.opened.length, before + 2, 'canonical URL selects B')
  f.recovery.close()
  f.recovery.reconnect('closed')
  assert.equal(f.opened.length, before + 2, 'a closed recovery stays closed')
}
console.log('PASS publish-assisted receive recovery: 60s backlog, canonical relay, ownership, refusal preservation, coalescing, service success/failure and stale sessions')
