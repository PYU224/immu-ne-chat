import assert from 'node:assert/strict'
import { generateSecretKey, getPublicKey, getEventHash, finalizeEvent, nip19 } from 'nostr-tools'
import { connectionLedger, NostrService, parseNostrContact, encodeNostrContact, normalizeRelayHints, encryptNip44, Preferences, __reset } from './bundle.mjs'
const key = () => { const sk = generateSecretKey(); return { privateKey: Buffer.from(sk).toString('hex'), publicKey: getPublicKey(sk), handle: 'test', displayName: 'Test', createdAt: Date.now() } }
const a = key(), b = key(), c = key()
const bytes = account => Buffer.from(account.privateKey, 'hex')
const profiles = new Map()
const lists = new Map()
const services = []
function setup(account) {
  const service = new NostrService(['wss://index.example'])
  service.setAccount(account)
  const subscriptions = [], published = []
  const pool = {
    subscribeMany(relays, filter, handlers) {
      const sub = { relays, filter, handlers, closed: false, close() { this.closed = true } }
      subscriptions.push(sub)
      if (filter.kinds[0] !== 1059) queueMicrotask(() => {
        const events = filter.kinds[0] === 10050 ? lists.get(filter.authors[0]) : profiles.get(filter.authors?.[0])
        for (const event of events ?? []) handlers.onevent(event)
        handlers.oneose?.()
      })
      return sub
    },
    publish(relays, event) { published.push({ relays, event }); return relays.map(() => Promise.resolve('')) },
    destroy() {},
  }
  service.pool = pool
  services.push(service)
  return { service, subscriptions, published }
}
function wrap(sender, receiver, text, mutate = () => {}) {
  const rumor = { kind: 14, pubkey: sender.publicKey, created_at: Math.floor(Date.now() / 1000), tags: [['p', receiver.publicKey]], content: text }
  rumor.id = getEventHash(rumor)
  mutate(rumor)
  const seal = finalizeEvent({ kind: 13, created_at: rumor.created_at, tags: [], content: encryptNip44(JSON.stringify(rumor), sender.privateKey, receiver.publicKey) }, bytes(sender))
  const ephemeral = key()
  return finalizeEvent({ kind: 1059, created_at: rumor.created_at, tags: [['p', receiver.publicKey]], content: encryptNip44(JSON.stringify(seal), ephemeral.privateKey, receiver.publicKey) }, bytes(ephemeral))
}
try {
  __reset()
  const shared = encodeNostrContact(a.publicKey, ['wss://inbox.example/', 'https://bad.example', 'wss://inbox.example'])
  assert.deepEqual(parseNostrContact(shared), { publicKey: a.publicKey, relayHints: ['wss://inbox.example'] })
  assert.equal(parseNostrContact(nip19.npubEncode(a.publicKey)).publicKey, a.publicKey)
  assert.equal(parseNostrContact(a.publicKey.toUpperCase()).publicKey, a.publicKey)
  assert.equal(parseNostrContact(nip19.nsecEncode(bytes(a))), null)
  assert.equal(parseNostrContact(JSON.stringify({ type: 'immunechat_contact', pubkey: a.publicKey, privateKey: a.privateKey })), null)
  assert.equal(parseNostrContact('nostr:nprofile1broken'), null)
  assert.deepEqual(normalizeRelayHints(['wss://user:pass@example.com', 'wss://example.com/#secret', 'ws://example.com', 'wss://good.example']), ['wss://good.example'])
  assert.deepEqual(normalizeRelayHints(['wss://example.com/ws/', 'wss://example.com/?token=/']), ['wss://example.com/ws/', 'wss://example.com/?token=/'])
  const legacy = parseNostrContact(JSON.stringify({ type: 'immunechat_contact', pubkey: a.publicKey, handle: 'old', displayName: 'Old QR' }))
  assert.equal(legacy.publicKey, a.publicKey)
  console.log('PASS contact ID round trip, legacy QR, secret rejection and bounded relay hints')

  const sender = setup(a)
  const found = []
  await sender.service.searchUsers(encodeNostrContact(b.publicKey, ['wss://hint.example']), p => found.push(p))
  assert.equal(found[0].publicKey, b.publicKey, 'missing profile still gives exact public-key contact')
  assert.deepEqual(found[0].relayHints, ['wss://hint.example'])
  const beforeSecret = sender.subscriptions.length
  await sender.service.searchUsers(nip19.nsecEncode(bytes(b)), () => assert.fail('secret result'))
  assert.equal(sender.subscriptions.length, beforeSecret, 'secret never forwarded to search relay')
  const list = finalizeEvent({ kind: 10050, tags: [['relay', 'wss://actual-inbox.example']], content: '', created_at: 100 }, bytes(b))
  const impostor = finalizeEvent({ kind: 10050, tags: [['relay', 'wss://wrong.example']], content: '', created_at: 200 }, bytes(c))
  lists.set(b.publicKey, [impostor, list])
  await sender.service.sendEncryptedDM(b.publicKey, 'remote text')
  assert(sender.subscriptions.find(s => s.filter.kinds[0] === 10050).relays.includes('wss://hint.example'))
  assert.deepEqual(sender.published[0].relays, ['wss://actual-inbox.example'], 'hint is not a DM destination without signed inbox list')
  sender.service.setEnabled(false)
  const beforeOff = sender.subscriptions.length
  const local = []
  await sender.service.searchUsers(shared, p => local.push(p)) // self should be ignored
  await sender.service.searchUsers(nip19.npubEncode(b.publicKey), p => local.push(p))
  assert.equal(local.length, 1)
  assert.equal(sender.subscriptions.length, beforeOff)
  await assert.rejects(sender.service.sendEncryptedDM(b.publicKey, 'blocked'), /DISABLED/)
  console.log('PASS profile-independent registration, signed relay selection and local-only isolation')

  const receiver = setup(b)
  await receiver.service._ensureInboundLedgerLoaded()
  let calls = 0, failSave = true, release
  const held = new Promise(resolve => { release = resolve })
  receiver.service._openDmSub(async () => { calls++; await held; if (failSave) throw new Error('simulated disk failure') })
  const deliver = receiver.subscriptions.at(-1).handlers.onevent
  const event = wrap(a, b, 'hello')
  const first = deliver(event)
  await deliver(event)
  await Promise.resolve()
  assert.equal(calls, 1, 'concurrent relay copy must not run handler twice')
  assert(!receiver.service._seenWraps.has(event.id), 'not seen before save')
  release(); await first
  assert(!receiver.service._seenWraps.has(event.id), 'failed save remains replayable')
  failSave = false
  await deliver(event)
  assert.equal(calls, 2)
  assert(receiver.service._seenWraps.has(event.id))
  await deliver(event)
  assert.equal(calls, 2)
  await new Promise(resolve => setTimeout(resolve, 300))
  const restarted = setup(b)
  await restarted.service._ensureInboundLedgerLoaded()
  assert(restarted.service._seenWraps.has(event.id), 'committed ledger survives restart')
  await deliver(wrap(a, b, 'bad hash', rumor => { rumor.id = '0'.repeat(64) }))
  await deliver(wrap(a, b, 'wrong recipient', rumor => { rumor.tags = [['p', c.publicKey]]; rumor.id = getEventHash(rumor) }))
  assert.equal(calls, 2, 'invalid logical ID/recipient rejected')
  const queued = deliver(wrap(a, b, 'old session'))
  receiver.service.setEnabled(false)
  await queued
  assert.equal(calls, 2, 'disabled session must not process queued messages')
  console.log('PASS concurrent relay copies, save failure replay, committed restart, rumor validation and session cancellation')

  const legacyLedger = setup(c)
  const old = wrap(a, c, 'previously lost')
  await Preferences.set({ key: 'immunechat_nostr_seen_wraps_v1:' + c.publicKey, value: JSON.stringify([old.id]) })
  await legacyLedger.service._ensureInboundLedgerLoaded()
  assert(!legacyLedger.service._seenWraps.has(old.id), 'unsafe old ledger does not suppress recovery')
  console.log('PASS one-time replay of v1 ledger')

  const control = setup(b)
  const pending = await connectionLedger.begin(b.publicKey,a.publicKey) // created by the shared BLE/QR entry point
  let approvals=0
  control.service.onConnectResponse=async(peer,accepted,payload)=>{
    approvals++
    await connectionLedger.finish(b.publicKey,peer,payload.requestId,accepted)
  }
  control.service._openDmSub(async()=>assert.fail('connection response became a chat message'))
  const deliverControl=control.subscriptions.at(-1).handlers.onevent
  const response={type:'immunechat_connect_accept',requestId:pending.requestId,createdAt:Date.now(),expiresAt:Date.now()+60000}
  await deliverControl(wrap(c,b,JSON.stringify(response)))
  await deliverControl(wrap(a,b,JSON.stringify({...response,requestId:'wrong'})))
  assert.equal(approvals,0)
  await deliverControl(wrap(a,b,JSON.stringify(response)))
  assert.equal(approvals,1,'Nostr response can complete a shared pending BLE request')
  await deliverControl(wrap(a,b,JSON.stringify(response)))
  assert.equal(approvals,1,'new gift-wrap of old approval cannot replay the UI')
  lists.set(a.publicKey,[finalizeEvent({kind:10050,tags:[['relay','wss://a-inbox.example']],content:'',created_at:100},bytes(a))])
  const sent1=await control.service.sendConnectionRequest(a.publicKey)
  const sent2=await control.service.sendConnectionRequest(a.publicKey)
  assert.equal(sent1,sent2,'Nostr resend reuses durable request id')
  console.log('PASS Nostr connection controls: shared pending state, peer/ID checks, duplicate responses, stable retry ID')

} finally {
  for (const service of services) { service.destroy(); clearTimeout(service._seenWrapSaveTimer) }
}
