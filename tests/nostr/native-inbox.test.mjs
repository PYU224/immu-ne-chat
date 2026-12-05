import assert from 'node:assert/strict'
import vm from 'node:vm'
import { randomBytes } from 'node:crypto'
import { build } from 'esbuild'
import { options } from '../../native/nostr/options.mjs'
import { generateSecretKey, getPublicKey, verifyEvent, nip59 } from 'nostr-tools'

// Use the exact APK bundle in an isolate without DOM, TextEncoder or Web Crypto.
const { outputFiles } = await build({...options, write: false})
const ctx = vm.createContext({})
vm.runInContext(outputFiles[0].text, ctx)
const sender = generateSecretKey(), recipient = generateSecretKey()
const pubkey = getPublicKey(recipient)
ctx.Inbox.configure(pubkey, Buffer.from(recipient).toString('hex'))
const mid = 'msg_1796364000000_abc'
function wrap(content) {
  return nip59.wrapEvent({kind: 14, tags: [['p', pubkey]], content}, sender, pubkey)
}
const text = '待機中の本文 🔔'
const event = wrap(JSON.stringify({_mid: mid, c: text}))
const receive = (event, earliest = 0) => ctx.Inbox.receive(JSON.stringify(event), earliest)
assert.deepEqual(JSON.parse(receive(event)), {
  fromPubkey: getPublicKey(sender), mid, ts: 1796364000000, content: text,
})
assert.equal(receive({...event, sig: '0'.repeat(128)}), '')
assert.equal(receive({...event, tags: []}), '')
assert.equal(receive(event, Math.floor(Date.now()/1000) + 86400), 'skip')
for (const c of ['{"type":"ack","mid":"123"}', '__FILE__xyz', '__IMG__xyz']) {
  assert.equal(receive(wrap(JSON.stringify({_mid: mid, c}))), 'skip')
}
const auth = JSON.parse(ctx.Inbox.authenticate('wss://test.invalid', 'nonce', randomBytes(32).toString('hex')))
assert.equal(auth.kind, 22242)
assert.equal(auth.pubkey, pubkey)
assert.deepEqual(auth.tags, [['relay', 'wss://test.invalid'], ['challenge', 'nonce']])
assert(verifyEvent(auth))
console.log('PASS Android Nostr inbox bundle, authenticated text, codecs, filtering and relay AUTH')
