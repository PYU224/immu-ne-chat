import assert from 'node:assert/strict'
import { deriveAwareFileKey, getPublicKey } from './bundle.mjs'

const alicePrivate = '11'.repeat(32)
const bobPrivate = '22'.repeat(32)
const toBytes = hex => Uint8Array.from(hex.match(/../g).map(x => Number.parseInt(x, 16)))
const alicePublic = getPublicKey(toBytes(alicePrivate))
const bobPublic = getPublicKey(toBytes(bobPrivate))

const aliceKey = await deriveAwareFileKey(alicePrivate, bobPublic, 'msg_attachment_1')
const bobKey = await deriveAwareFileKey(bobPrivate, alicePublic, 'msg_attachment_1')
assert.equal(aliceKey, bobKey, 'both peers must derive the same transfer key')
assert.equal(Buffer.from(aliceKey, 'base64').length, 32, 'AES-256 key must be 32 bytes')

const otherTransferKey = await deriveAwareFileKey(alicePrivate, bobPublic, 'msg_attachment_2')
assert.notEqual(aliceKey, otherTransferKey, 'each transfer gid must have a distinct key')

await assert.rejects(
  () => deriveAwareFileKey(alicePrivate, bobPublic, '../invalid'),
  /invalid attachment gid/,
)

console.log('Attachment crypto: PASS 4')
