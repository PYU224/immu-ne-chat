import assert from 'node:assert/strict'
import { generateSecretKey, getPublicKey, getEventHash, finalizeEvent, nip19, nip44 } from 'nostr-tools'
import { packNostrMessage, unpackNostrMessage, messageTime, NetworkRecoveryGate, relayFailureCategory, connectionLedger, openDmSubscription, DmRelayRecovery, NostrService, parseNostrContact, findNostrContact, encodeNostrContact, normalizeRelayHints, encryptNip44, Preferences, __reset } from './bundle.mjs'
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
// Deterministic relay failure/recovery without network or wall-clock sleeps.
{
  let now = 0, serial = 0
  const timers = new Map(), opened = [], diagnostics = []
  const clock = {
    now: () => now,
    later: (fn, ms) => { const id=++serial; timers.set(id,{fn,at:now+ms}); return id },
    cancel: id => timers.delete(id),
  }
  const advance = ms => {
    now += ms
    for (const [id, task] of [...timers]) if(task.at<=now){timers.delete(id);task.fn()}
  }
  const recovery = new DmRelayRecovery(['a','b'], (relay,hooks) => {
    const item={relay,hooks,closed:false}
    opened.push(item)
    return {close(){item.closed=true;hooks.closed('closed by caller')}}
  }, (...args)=>diagnostics.push(args), clock)
  const originalA=opened[0], originalB=opened[1]
  originalA.hooks.eose() // library can emit this before reporting a failed connection
  originalA.hooks.closed('network lost')
  originalA.hooks.closed('duplicate')
  assert.equal(timers.size,1)
  assert.equal(originalB.closed,false,'healthy relay survives another relay failure')
  advance(1999);assert.equal(opened.length,2)
  advance(1);assert.equal(opened.length,3)
  originalA.hooks.closed('stale callback');assert.equal(timers.size,0)
  for (const delay of [4000,8000,16000,32000,60000,60000]) {
    opened.at(-1).hooks.closed('still offline')
    assert.equal([...timers.values()][0].at-now,delay)
    recovery.refresh('app_resume')
    assert.equal([...timers.values()][0].at-now,delay,'resume cannot bypass backoff')
    advance(delay)
  }
  const before=opened.length
  advance(30001)
  recovery.refresh('app_resume');recovery.refresh('network_online')
  assert.equal(opened.length,before+2,'resume and online create at most one subscription per relay')
  const last=opened.at(-1)
  recovery.close();last.hooks.closed('late close')
  advance(60000)
  assert.equal(timers.size,0)
  assert.equal(opened.length,before+2,'disabled manager cannot resurrect')
  let syncCalls=0
  const sync=new DmRelayRecovery(['c'],(_relay,hooks)=>{
    syncCalls++;hooks.closed('synchronous connection failure');return {close(){hooks.closed('echo')}}
  },()=>{},clock)
  assert.equal(timers.size,1)
  sync.close();advance(60000);assert.equal(syncCalls,1)
  console.log('PASS DM recovery: partial failures, exponential backoff/cap, stale callbacks, resume coalescing, close and synchronous errors')
}


// A genuine offline/online edge bypasses a 60s retry; repeated connected events do not.
{
  let now=0, serial=0
  const timers=new Map(), opens=[]
  const recovery=new DmRelayRecovery(['relay'],(_r,h)=>{opens.push(h);return{close(){}}},()=>{},
    {now:()=>now,later:(fn,ms)=>{const id=++serial;timers.set(id,{fn,ms});return id},cancel:id=>timers.delete(id)})
  for (let i=0;i<5;i++) {
    opens.at(-1).closed('offline')
    const [id,t]=[...timers][0];timers.delete(id);now+=t.ms;t.fn()
  }
  opens.at(-1).closed('offline')
  const late=[...timers.values()][0];assert.equal(late.ms,60000)
  const gate=new NetworkRecoveryGate()
  const observe=c=>{if(gate.observe(c))recovery.refresh('network_online')}
  observe(true);observe(false);now+=100
  recovery.refresh('app_resume');const before=opens.length
  observe(true);assert.equal(opens.length,before+1,'real restoration bypasses backoff immediately')
  assert.equal(timers.size,0)
  late.fn();observe(true);observe(true);recovery.refresh('app_resume')
  assert.equal(opens.length,before+1,'late timer and duplicate callbacks cannot reopen')
  opens.at(-1).closed('auth failed')
  observe(true);assert.equal(timers.size,1,'duplicate online cannot bypass auth backoff')
  const revision=gate.revision;observe(false)
  assert.notEqual(revision,gate.revision,'stale getStatus result must be discarded')
  recovery.close()
}
console.log('PASS network restoration: immediate retry, duplicate online suppression and stale timers')

// Diagnostic categories must never echo private/relay-controlled text.
{
  const secret='nsec1secret-token-message-body'
  for (const [value,want] of [
    ["can't perform auth, no challenge was received",'no_challenge'],
    ['auth timed out','timeout'],['restricted: '+secret,'restricted'],
    ['rate-limited: '+secret,'rate_limited'],['ERROR: auth-required: '+secret,'auth_required'],
    [secret,'unknown'],['websocket offline '+secret,'connection_failed'],
  ]) assert.equal(relayFailureCategory(new Error(value)),want)
  for (const [signFails,ensureFails,authError,phase,category] of [
    [false,true,null,'ensure_relay','connection_failed'],
    [true,false,null,'sign','unknown'],
    [false,false,"can't perform auth, no challenge was received",'relay_auth','no_challenge'],
    [false,false,'restricted: '+secret,'relay_ack','restricted'],
  ]) {
    const subs=[],logs=[],closed=[]
    const pool={subscribeMany(_r,_f,h){subs.push(h);return{close(){}}},async ensureRelay(){
      if(ensureFails)throw Error('network '+secret)
      return{async auth(sign){
        if(category==='no_challenge')throw Error(authError)
        await sign({kind:22242,created_at:1,tags:[],content:''})
        if(authError)throw Error(authError)
      }}
    }}
    const sub=openDmSubscription(pool,'wss://relay.example',{kinds:[1059]},e=>{
      if(signFails)throw Error(secret);return finalizeEvent(e,bytes(b))
    },{current:()=>true,closed:r=>closed.push(r),eose(){}},()=>{},(...parts)=>logs.push(parts.join(' ')))
    subs[0].onclose(['auth-required: '+secret]);await new Promise(setImmediate)
    assert(logs.some(x=>x.includes(`phase=${phase} category=${category}`)),logs.join('\n'))
    assert(!logs.join(' ').includes(secret));assert(!closed.join(' ').includes(secret))
    sub.close()
  }
}
console.log('PASS AUTH diagnostics: connection/sign/challenge/ACK phases and private data exclusion')

// Both standard and ERROR-prefixed AUTH challenges must reopen an owned subscription.
for (const reason of ['auth-required: authenticate', 'ERROR: auth-required: requested filter requires authentication']) {
  const subs=[], stages=[], closed=[]
  let auths=0, deliveries=0, finishAuth
  const pool={
    subscribeMany(_relays,_filter,handlers) { const s={handlers,closed:false,close(){this.closed=true}};subs.push(s);return s },
    async ensureRelay() { return {async auth(sign) {auths++;await sign({kind:22242,created_at:1,tags:[],content:''})}} },
  }
  const open=()=>openDmSubscription(pool,'wss://auth.example',{kinds:[1059]},e=>finalizeEvent(e,bytes(b)),
    {current:()=>true,closed:r=>closed.push(r),eose(){}},async()=>{deliveries++},s=>stages.push(s))
  const owned=open()
  subs[0].handlers.onclose([reason])
  await new Promise(setImmediate)
  assert.equal(auths,1);assert.equal(subs.length,2)
  assert.equal(subs[0].handlers.onauth,undefined,'library auto-auth must remain disabled')
  await subs[0].handlers.onevent({});await subs[1].handlers.onevent({})
  assert.equal(deliveries,1,'only current authenticated subscription delivers')
  owned.close();assert(subs[1].closed,'closer owns the post-AUTH subscription')
  pool.ensureRelay=async()=>({auth:()=>new Promise(resolve=>{finishAuth=resolve})})
  const abandoned=open();subs.at(-1).handlers.onclose([reason]);await new Promise(setImmediate)
  const count=subs.length;abandoned.close();finishAuth();await new Promise(setImmediate)
  assert.equal(subs.length,count,'late AUTH completion cannot resurrect disabled session')
  pool.ensureRelay=async()=>({auth:async()=>{throw Error('denied')}})
  const denied=open();subs.at(-1).handlers.onclose([reason]);await new Promise(setImmediate)
  assert.match(closed.at(-1),/auth failed/);denied.close()
  assert(stages.includes('auth_completed'))
}
console.log('PASS DM AUTH: both reason formats, post-auth ownership, late completion and auth failure')

// Timers throttled while asleep must not block resume or create a duplicate later.
{
  let now=0, callback, cancellations=0
  const opens=[]
  const recovery=new DmRelayRecovery(['a'],(_r,h)=>{opens.push(h);return{close(){}}},()=>{},
    {now:()=>now,later:fn=>{callback=fn;return 1},cancel:()=>{cancellations++}})
  opens[0].closed('offline');now=30000
  recovery.refresh('app_resume');assert.equal(opens.length,2);assert.equal(cancellations,1)
  callback();assert.equal(opens.length,2,'late browser timer cannot duplicate resume recovery')
  recovery.close()
}

// AUTH rejection backs off independently of network failure and cannot be bypassed by resume/online.
{
 let now=0, serial=0
 const timers=new Map(),opened=[]
 const recovery=new DmRelayRecovery(['bad','good'],(relay,h)=>{opened.push({relay,h});return{close(){}}},()=>{},
  {now:()=>now,later:(fn,ms)=>{const id=++serial;timers.set(id,{fn,ms});return id},cancel:id=>timers.delete(id)})
 for(const delay of [30000,60000,120000,240000,480000,900000,900000]) {
  opened.filter(x=>x.relay==='bad').at(-1).h.closed('auth failed: unknown')
  assert.equal([...timers.values()][0].ms,delay)
  const before=opened.length
  recovery.refresh('app_resume');recovery.refresh('network_online')
  assert.equal(opened.filter(x=>x.relay==='bad').length,opened.slice(0,before).filter(x=>x.relay==='bad').length)
  const [id,t]=[...timers][0];timers.delete(id);now+=t.ms;t.fn()
 }
 recovery.close();assert.equal(timers.size,0)
}
// Failed auth cache must be discarded through the public close API before another cycle.
{
 const subs=[],resets=[],logs=[];let cached,attempts=0,fail=true
 const connection={auth:sign=>cached??=(async()=>{attempts++;await sign({kind:22242,created_at:1,tags:[],content:''});if(fail)throw Error('restricted: private reason')})()}
 const pool={subscribeMany(_r,_f,h){subs.push(h);return{close(){}}},ensureRelay:async()=>connection,
  close(relays){resets.push(relays);cached=undefined}}
 const open=()=>openDmSubscription(pool,'wss://bad.example',{kinds:[1059]},e=>finalizeEvent(e,bytes(b)),
  {current:()=>true,closed(){},eose(){}},()=>{},(...s)=>logs.push(s.join(' ')))
 const old=open();subs.at(-1).onclose(['auth-required: needed']);await new Promise(setImmediate)
 assert.deepEqual(resets,[['wss://bad.example']]);old.close();fail=false
 const next=open();subs.at(-1).onclose(['auth-required: needed']);await new Promise(setImmediate)
 assert.equal(attempts,2);assert(logs.some(s=>s.includes('auth_completed')));next.close()
 assert(!logs.join(' ').includes('private reason'))
}
console.log('PASS auth cache reset, per-relay rejection cooldown and online/resume guards')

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

  // A share-sheet message wraps the identifier in a sentence and a line break.
  const message = `My Immu(ne)Chat contact. Paste this message:\n${shared}`
  assert.deepEqual(findNostrContact(message), { publicKey: a.publicKey, relayHints: ['wss://inbox.example'] })
  assert.equal(findNostrContact(`連絡先です ${nip19.npubEncode(b.publicKey)} よろしく`).publicKey, b.publicKey)
  assert.equal(findNostrContact(`key: ${nip19.nsecEncode(bytes(a))}`), null, 'a secret key inside text is never a contact')
  assert.equal(findNostrContact('hello nostr:nprofile1broken'), null)
  const shareFinder = setup(a)
  const sharedFound = []
  await shareFinder.service.searchUsers(`Add me:\n${encodeNostrContact(b.publicKey, [])}`, p => sharedFound.push(p))
  assert.equal(sharedFound[0]?.publicKey, b.publicKey, 'search accepts the shared message as pasted')
  const beforeEmbeddedSecret = shareFinder.subscriptions.length
  await shareFinder.service.searchUsers(`my key ${nip19.nsecEncode(bytes(b))}`, () => assert.fail('secret result'))
  assert.equal(shareFinder.subscriptions.length, beforeEmbeddedSecret, 'text holding a secret key is never sent to search relays')
  console.log('PASS shared contact messages: identifier found in text, secrets never matched or searched')

  {
    const { buildLocalProfileProof, verifyLocalProfileProof, pictureFingerprint, textFingerprint, LOCAL_PROFILE_KIND } = await import('./bundle.mjs')
    const avatar = 'data:image/jpeg;base64,' + 'A'.repeat(40000)
    const now = 1797071000
    const proof = buildLocalProfileProof({ privateKey: a.privateKey, handle: 'yajuu', displayName: '野獣先輩9315', picture: avatar, createdAt: now })
    const ok = verifyLocalProfileProof(JSON.parse(JSON.stringify(proof)), a.publicKey, now)
    assert.deepEqual(ok, { handle: 'yajuu', displayName: '野獣先輩9315', pictureFingerprint: pictureFingerprint(avatar), createdAt: now })
    assert.equal(verifyLocalProfileProof(proof, b.publicKey, now), null, 'a proof relayed under another key is refused')
    assert.equal(verifyLocalProfileProof({ ...proof, d: '偽物' }, a.publicKey, now), null, 'a changed name breaks the signature')
    assert.equal(verifyLocalProfileProof({ ...proof, p: pictureFingerprint('other') }, a.publicKey, now), null, 'a changed avatar fingerprint breaks the signature')
    assert.equal(verifyLocalProfileProof({ ...proof, c: now + 1 }, a.publicKey, now), null, 'a changed time breaks the signature')
    const future = buildLocalProfileProof({ privateKey: a.privateKey, handle: 'x', displayName: 'Future', createdAt: now + 3600 })
    assert.equal(verifyLocalProfileProof(future, a.publicKey, now), null, 'a proof dated an hour ahead is refused')
    assert.equal(verifyLocalProfileProof({ ...proof, d: '' }, a.publicKey, now), null)
    assert.equal(verifyLocalProfileProof('not an object', a.publicKey, now), null)
    assert.ok(LOCAL_PROFILE_KIND >= 20000 && LOCAL_PROFILE_KIND < 30000, 'never a storable kind 0')
    assert.notEqual(pictureFingerprint(''), pictureFingerprint(avatar))
    assert.equal(pictureFingerprint(undefined), pictureFingerprint(''))
    // Size: the sealed proof must fit BLE comfortably and NAN control follow-ups (4 x ~190 B).
    const sealedLength = (p) => ('ENCv2:' + encryptNip44(JSON.stringify(p), a.privateKey, b.publicKey)).length
    const typical = sealedLength(proof)
    const longJa = sealedLength(buildLocalProfileProof({ privateKey: a.privateKey, handle: 'a'.repeat(20), displayName: 'あ'.repeat(20), picture: avatar, createdAt: now }))
    assert.ok(typical <= 700, `typical sealed proof ${typical} B fits NAN control follow-ups`)
    assert.ok(longJa <= 760, `20-character Japanese name sealed proof ${longJa} B fits NAN control follow-ups`)
    // Bio: only its fingerprint travels, and it is signed. Without a bio the proof keeps
    // the original format, so versions that do not know `b` still verify it.
    assert.equal('b' in proof, false, 'no bio, no b field')
    const bio = 'あいうえお'.repeat(200)
    const withBio = buildLocalProfileProof({ privateKey: a.privateKey, handle: 'yajuu', displayName: '野獣先輩9315', picture: avatar, bio, createdAt: now })
    assert.equal(withBio.b, textFingerprint(bio))
    assert.equal(verifyLocalProfileProof(JSON.parse(JSON.stringify(withBio)), a.publicKey, now).bioFingerprint, textFingerprint(bio))
    assert.equal(verifyLocalProfileProof({ ...withBio, b: textFingerprint('other') }, a.publicKey, now), null, 'a changed bio fingerprint breaks the signature')
    const { b: _dropped, ...stripped } = withBio
    assert.equal(verifyLocalProfileProof(stripped, a.publicKey, now), null, 'dropping the bio fingerprint breaks the signature')
    assert.equal(verifyLocalProfileProof({ ...withBio, b: 'zz' }, a.publicKey, now), null)
    const longJaBio = sealedLength(buildLocalProfileProof({ privateKey: a.privateKey, handle: 'a'.repeat(20), displayName: 'あ'.repeat(20), picture: avatar, bio, createdAt: now }))
    assert.ok(longJaBio <= 760, `proof with a bio fingerprint ${longJaBio} B fits NAN control follow-ups`)
    console.log(`PASS local profile proof: signature binds name, avatar and bio fingerprints, time and sender; ephemeral kind; sealed ${typical}/${longJa}/${longJaBio} B`)
    const { keyFingerprint, identicon, normalizeName, findLookalikes } = await import('./bundle.mjs')
    assert.equal(keyFingerprint(a.publicKey), `${a.publicKey.slice(0, 8)} … ${a.publicKey.slice(-8)}`)
    const ia = identicon(a.publicKey), ib = identicon(b.publicKey)
    assert.deepEqual(identicon(a.publicKey.toUpperCase()), ia, 'the pattern depends only on the key')
    assert.ok(ia.cells.length === 8 && ia.cells.every(row => row.length === 8 && row.join() === [...row].reverse().join()), '8x8 mirrored grid')
    assert.ok(JSON.stringify(ia) !== JSON.stringify(ib), 'different keys give different patterns')
    assert.equal(normalizeName(' Ｓａｋｕｒａ　Ｈ '), 'sakurah', 'width, case and spaces are folded')
    const contacts = [
      { publicKey: b.publicKey, displayName: 'さくら', handle: 'sakura', avatarUri: avatar },
      { publicKey: 'c'.repeat(64), displayName: 'Blocked', handle: 'x', blocked: true },
    ]
    assert.deepEqual(findLookalikes({ publicKey: a.publicKey, displayName: 'さくら ', avatarUri: undefined }, contacts).map(l => l.reason), ['name'])
    assert.deepEqual(findLookalikes({ publicKey: a.publicKey, displayName: 'Other', avatarUri: avatar }, contacts).map(l => l.reason), ['avatar'])
    assert.equal(findLookalikes({ publicKey: b.publicKey, displayName: 'さくら', avatarUri: avatar }, contacts).length, 0, 'the contact itself is not a look-alike')
    assert.equal(findLookalikes({ publicKey: a.publicKey, displayName: 'blocked' }, contacts).length, 0, 'blocked contacts are not compared')
    assert.equal(findLookalikes({ publicKey: a.publicKey, displayName: a.publicKey.slice(0, 12) }, [{ publicKey: b.publicKey, displayName: a.publicKey.slice(0, 12) }]).length, 0, 'placeholder names never match')
    console.log('PASS key identity: fingerprint, mirrored key-derived pattern, folded names, look-alike contacts')
  }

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
  const originalTime=1792489072842
  const logicalId=`msg_${originalTime}_original`
  const sendText=packNostrMessage(logicalId,'queued')
  const wrapping=await sender.service.sendEncryptedDM(b.publicKey,sendText)
  const seal=JSON.parse(nip44.v2.decrypt(wrapping.content,nip44.v2.utils.getConversationKey(bytes(b),wrapping.pubkey)))
  const rumor=JSON.parse(nip44.v2.decrypt(seal.content,nip44.v2.utils.getConversationKey(bytes(b),seal.pubkey)))
  assert.equal(rumor.created_at,Math.floor(originalTime/1000))
  assert.equal(unpackNostrMessage(rumor,rumor.content).createdAt,originalTime)
  assert.equal(unpackNostrMessage({id:'foreign',created_at:123},'hello').createdAt,123000)
  assert.equal(unpackNostrMessage({id:'foreign',created_at:123},'{"_mid":"custom","c":"x","_ts":"bad"}').createdAt,123000)
  assert.equal(messageTime(logicalId,Date.now()),originalTime,'old queued ID recovers original time')
  const lookups=sender.subscriptions.filter(s=>s.filter.kinds[0]===10050).length
  sender.service.setContactRelayHints(b.publicKey,['wss://hint.example'])
  await sender.service.sendEncryptedDM(b.publicKey,'cache retained')
  assert.equal(sender.subscriptions.filter(s=>s.filter.kinds[0]===10050).length,lookups,'unchanged profile refresh must not evict signed inbox cache')
  const missing=setup(c)
  const cancelledLookup = setup(a)
  let lookupHandler
  cancelledLookup.service.pool.subscribeMany = (_relays, _filter, handlers) => {
    lookupHandler = handlers
    return { close() {} }
  }
  let allowed = true
  const stoppedSend = cancelledLookup.service.sendEncryptedDM(b.publicKey, 'cancel during lookup', () => allowed)
  await new Promise(setImmediate)
  allowed = false
  lookupHandler.onevent(list)
  lookupHandler.oneose()
  await assert.rejects(stoppedSend, /MESSAGE_CANCELLED/)
  assert.equal(cancelledLookup.published.length, 0, 'cancelled inbox lookup must not publish the DM')
  await assert.rejects(missing.service.sendEncryptedDM(a.publicKey,'offline'),/information is unavailable/)
  assert.equal(missing.published.length,0,'no unsafe publish to unverified QR relay hints')
  console.log('PASS encrypted creation-time preservation, legacy IDs, malformed time and inbox lookup diagnostics/cache')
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

  const recovered=setup(b)
  recovered.service.setRelays(['wss://one.example','wss://two.example'])
  let deliveries=0
  recovered.service._openDmSub(async()=>{deliveries++})
  const dmSubs=recovered.subscriptions.filter(s=>s.filter.kinds[0]===1059)
  assert.equal(dmSubs.length,2)
  assert.ok(dmSubs.every(s=>s.filter.since < Math.floor(Date.now()/1000)-6*86400), 'each relay keeps the NIP-17 backdated history window')
  const duplicateWrap=wrap(a,b,'one logical delivery')
  await Promise.all(dmSubs.map(s=>s.handlers.onevent(duplicateWrap)))
  assert.equal(deliveries,1,'per-relay recovery retains cross-relay duplicate suppression')
  dmSubs[0].handlers.onclose(['connection lost'])
  recovered.service.setEnabled(false,'test')
  await dmSubs[1].handlers.onevent(wrap(a,b,'late event'))
  recovered.service.recoverDMs('app_resume')
  assert.equal(deliveries,1,'local-only mode drops old Nostr callbacks')
  console.log('PASS DM recovery integration: per-relay history, duplicates and disabled mode')

  const edited=setup(b)
  edited.service.subscribeDMs(0,async()=>{})
  await new Promise(setImmediate)
  const oldSubs=edited.subscriptions.filter(s=>s.filter.kinds[0]===1059)
  edited.service.setRelays(['wss://new-inbox.example'])
  await new Promise(setImmediate)
  assert(oldSubs.every(s=>s.closed),'changing relays closes previous receiver subscriptions')
  assert(edited.subscriptions.some(s=>s.filter.kinds[0]===1059 && s.relays.includes('wss://new-inbox.example') && !s.closed))
  assert(edited.published.some(p=>p.event.kind===10050 && p.event.tags.some(t=>t[1]==='wss://new-inbox.example')))
  const subCount=edited.subscriptions.length
  edited.service.setRelays(['wss://new-inbox.example'])
  await new Promise(setImmediate)
  assert.equal(edited.subscriptions.length,subCount,'duplicate watchers do not reopen subscriptions')
  console.log('PASS relay settings: live receiver replacement, inbox-list publication, no-op repeated update')


} finally {
  for (const service of services) { service.destroy(); clearTimeout(service._seenWrapSaveTimer) }
}


// Exercise the installed pool: a local EOSE callback alone cannot prove a relay reply.
{
  const { AbstractSimplePool } = await import('nostr-tools/abstract-pool')
  const { tracedRelaySocket } = await import('./bundle.mjs')
  const stages = []
  class Socket extends EventTarget {
    constructor(url) {
      super(); this.url = url
      queueMicrotask(() => { this.dispatchEvent(new Event('open')); this.onopen() })
    }
    send(frame) {
      const [verb, id] = JSON.parse(frame)
      if (verb === 'REQ') queueMicrotask(() => {
        const reply = new MessageEvent('message', { data: JSON.stringify(['EOSE', id]) })
        this.dispatchEvent(reply); this.onmessage(reply)
      })
    }
    close() {}
  }
  const report = (stage, detail) => stages.push([stage, detail])
  const pool = new AbstractSimplePool({ websocketImplementation: tracedRelaySocket(Socket, report),
    verifyEvent: () => true, maxWaitForConnection: 3000 })
  const sub = openDmSubscription(pool, 'wss://example.org/private-token', { kinds: [1059] },
    () => {}, { current: () => true, closed() {}, eose() {} }, () => {}, report)
  await new Promise(setImmediate)
  assert.deepEqual(stages.map(([stage]) => stage), ['request_started','socket_connecting','socket_open','req_sent','relay_frame'])
  assert.match(stages.at(-1)[1], /type=EOSE/)
  assert(!JSON.stringify(stages).includes('private-token'))
  sub.close(); pool.destroy()
  console.log('PASS DM socket diagnostics through nostr-tools')
}

{
  const { createAndroidRetryClock } = await import('./bundle.mjs')
  const native = new Map(), fired = []
  const clock = createAndroidRetryClock({
    waitForRetry: ({ token }) => new Promise(resolve => native.set(token, resolve)),
    cancel: async ({ token }) => native.get(token)?.(),
  })
  clock.later(source => fired.push(source), 10)
  native.values().next().value()
  const cancelled = clock.later(source => fired.push(source), 10)
  clock.cancel(cancelled)
  clock.later(source => fired.push(source), 10)
  await new Promise(resolve => setTimeout(resolve, 35))
  assert.deepEqual(fired, ['android', 'webview'])
  console.log('PASS Android retry clock: native first, cancellation, WebView first, late native completion')
}
