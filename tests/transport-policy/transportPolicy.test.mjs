import assert from 'node:assert/strict'
import { normalizeTransportMode, routesForMode } from './bundle.mjs'

assert.deepEqual(routesForMode('auto'), { ble: true, aware: true, nostr: true })
assert.deepEqual(routesForMode('local-only'), { ble: true, aware: true, nostr: false })
assert.deepEqual(routesForMode('ble-only'), { ble: true, aware: false, nostr: false })
assert.deepEqual(routesForMode('wifi-aware-only'), { ble: false, aware: true, nostr: false })
assert.deepEqual(routesForMode('nostr-only'), { ble: false, aware: false, nostr: true })
assert.equal(normalizeTransportMode('future-value'), 'auto')
console.log('TransportPolicy: PASS 6 / FAIL 0')

const { canSendTextOverBle, isAttachmentContent, BLE_MAX_SEALED_TEXT_BYTES } = await import('./bundle.mjs')
assert.equal(canSendTextOverBle('hello', BLE_MAX_SEALED_TEXT_BYTES), true)
assert.equal(canSendTextOverBle('hello', BLE_MAX_SEALED_TEXT_BYTES + 1), false)
assert.equal(canSendTextOverBle('あ', 0), false)
assert.equal(canSendTextOverBle('hello', NaN), false)
assert.equal(canSendTextOverBle('hello', Infinity), false)
assert.equal(canSendTextOverBle('__IMG__{}', 20), false)
assert.equal(canSendTextOverBle('__FILE__{}', 20), false)
assert.equal(isAttachmentContent('__FILE__{}'), true)
assert.equal(isAttachmentContent('normal text __FILE__'), false)
console.log('Local payload policy: PASS 9 / FAIL 0')
