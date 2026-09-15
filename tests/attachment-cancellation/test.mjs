import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { build } from 'esbuild'
const result = await build({
  entryPoints: ['src/services/attachmentCancellation.ts'],
  bundle: true, write: false, format: 'esm', platform: 'node',
})
const { AttachmentOffers, acceptsAttachmentUpdate, verifyAttachmentCancel } =
  await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'))

let now = 0
const offers = new AttachmentOffers(() => now)
assert.equal(offers.begin('sender', 'one'), true)
assert.equal(offers.begin('sender', 'one'), false, 'duplicate offer must not open another dialog')
await offers.cancel('sender', 'one')
let dismissed = 0
await offers.bind('sender', 'one', async () => { dismissed++ })
assert.equal(dismissed, 1, 'cancel during async dialog creation/presentation must close once bound')
assert.equal(offers.cancelled('sender', 'one'), true, 'late confirm must be ignored')
assert.equal(offers.cancelled('other', 'one'), false)
assert.equal(offers.begin('other', 'one'), true, 'peer-scoped IDs')
offers.unbind('sender', 'one')
await offers.cancel('sender', 'before-offer')
assert.equal(offers.begin('sender', 'before-offer'), false, 'out-of-order cancel suppresses offer')
assert.equal(offers.begin('sender', 'shown'), true)
await offers.bind('sender', 'shown', async () => { dismissed++ })
await offers.cancel('sender', 'shown')
assert.equal(dismissed, 2, 'cancel closes displayed dialog')
offers.unbind('sender', 'shown')
now = 600_001
assert.equal(offers.begin('sender', 'one'), true, 'expired records are pruned')

for (const terminal of ['cancelled', 'complete']) {
  for (const late of ['offered', 'accepted', 'transferring', 'failed']) {
    assert.equal(acceptsAttachmentUpdate(terminal, late), false, terminal + ' must survive ' + late)
  }
}
assert.equal(acceptsAttachmentUpdate('complete', 'cancelled'), false)
assert.equal(acceptsAttachmentUpdate('cancelled', 'complete'), false)
assert.equal(acceptsAttachmentUpdate('accepted', 'complete'), true)
assert.equal(acceptsAttachmentUpdate('accepted', 'cancelled'), true)
assert.equal(acceptsAttachmentUpdate('complete', 'complete'), true)

const key = Buffer.alloc(32, 7), sender = 'a'.repeat(64), gid = 'msg_test'
const auth = createHmac('sha256', key)
  .update('immunechat-file-cancel-v1:' + gid + ':' + sender).digest('base64')
assert.equal(await verifyAttachmentCancel(key.toString('base64'), gid, sender, auth), true)
assert.equal(await verifyAttachmentCancel(key.toString('base64'), 'other', sender, auth), false)
assert.equal(await verifyAttachmentCancel(key.toString('base64'), gid, 'b'.repeat(64), auth), false)
assert.equal(await verifyAttachmentCancel(Buffer.alloc(32, 8).toString('base64'), gid, sender, auth), false)
assert.equal(await verifyAttachmentCancel(key.toString('base64'), gid, sender, 'garbage'), false)
const packet = JSON.stringify({ _type: 'fc', g: 'x'.repeat(48), s: sender, a: auth })
assert.ok(Buffer.byteLength(packet) <= 255, 'maximum cancellation packet fits one NAN follow-up')
console.log('PASS attachment cancellation: dialog races, terminal updates, peer isolation, authentication, packet budget')
