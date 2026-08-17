import assert from 'node:assert/strict'
import { normalizeTransportMode, routesForMode } from './bundle.mjs'

assert.deepEqual(routesForMode('auto'), { ble: true, aware: true, nostr: true })
assert.deepEqual(routesForMode('local-only'), { ble: true, aware: true, nostr: false })
assert.deepEqual(routesForMode('ble-only'), { ble: true, aware: false, nostr: false })
assert.deepEqual(routesForMode('wifi-aware-only'), { ble: false, aware: true, nostr: false })
assert.deepEqual(routesForMode('nostr-only'), { ble: false, aware: false, nostr: true })
assert.equal(normalizeTransportMode('future-value'), 'auto')
console.log('TransportPolicy: PASS 6 / FAIL 0')
