import assert from 'node:assert/strict'
import { createPinia } from 'pinia'
import { useConversationsStore, __reset, Preferences, __outboxHarness as io } from './bundle.mjs'
const peer='a'.repeat(64)
const fresh=()=>useConversationsStore(createPinia())
__reset();io.disk=true
let store=fresh()
const ids=[]
for(let i=0;i<7;i++) {
  const id=await store.sendMessage(peer,`offline ${i}`);ids.push(id)
  await store.markSendFailed(id,peer)
}
assert.equal(store.ackWaitingMap.size,7,'sixth and seventh pending messages cannot evict older ones')
store=fresh();await store.load()
assert.equal(store.ackWaitingMap.size,7,'restart preserves the full offline queue')
assert(ids.every(id=>store.ackWaitingMap.get(id).pendingRetry))
io.send=async()=> 'nostr'
await store.retryPendingNostr('periodic')
assert.equal(io.calls.length,0,'ordinary tick honors cooldown')
await Promise.all([store.retryPendingNostr('network_online',true),store.retryPendingNostr('network_online',true)])
assert.deepEqual(io.calls.map(c=>c[2]),ids,'one ordered send per message despite overlapping recovery')
assert(io.calls.every(c=>c[3].preferNostr && c[3].nostrOnlyOnPreferredFailure))
assert([...store.messages.values()].flat().every(m=>m.status==='sent'),'relay acceptance is sent, not delivered')
await store.retryPendingNostr('network_online',true)
assert.equal(io.calls.length,7,'relay accepted messages are not republished by network restoration')
for(const id of ids)await store.handleAck(id,peer)
assert.equal(store.ackWaitingMap.size,0)
assert.deepEqual(JSON.parse((await Preferences.get({key:'immunechat_ack_waiting'})).value),{})
console.log('PASS offline outbox: 7 messages, restart, ordered drain, duplicate recovery, relay vs recipient ACK')

// A retry failure retains the same ID and does not extend its original expiry.
const failed=await store.sendMessage(peer,'retry failure');await store.markSendFailed(failed,peer)
const expires=store.ackWaitingMap.get(failed).expiresAt
io.send=async()=>null;io.calls=[]
await store.retryPendingNostr('network_online',true)
await store.retryPendingNostr('periodic')
assert.equal(io.calls.length,1);assert.equal(store.ackWaitingMap.get(failed).expiresAt,expires)
assert.equal(store.ackWaitingMap.get(failed).pendingRetry,true)
store.ackWaitingMap.get(failed).sentAt-=120001
store.ackWaitingMap.get(failed).nostrRetryAt=0
io.send=async()=> 'nostr'
await store.retryPendingNostr('periodic')
assert.equal(io.calls.at(-1)[2],failed);assert.equal(store.ackWaitingMap.get(failed).pendingRetry,false)

// No auto file retry, expired retry, local-only retry or retry while disabled/offline.
const blocked=[]
for(const [text,attachments] of [['__IMG__payload',[]],['file',[{name:'image.jpg'}]],['expired',[]],['normal',[]]]) {
  const id=await store.sendMessage(peer,text,attachments);await store.markSendFailed(id,peer);blocked.push(id)
}
store.ackWaitingMap.get(blocked[2]).expiresAt=0
io.calls=[];io.allowed=false
await store.retryPendingNostr('network_online',true);assert.equal(io.calls.length,0)
io.allowed=true;io.nostrEnabled=false
await store.retryPendingNostr('network_online',true);assert.equal(io.calls.length,0)
io.nostrEnabled=true
await store.retryPendingNostr('network_online',true,()=>false);assert.equal(io.calls.length,0)
await store.retryPendingNostr('network_online',true)
assert.deepEqual(io.calls.map(c=>c[2]),[blocked[3]])
console.log('PASS retry failure/cooldown, stable expiry, file exclusion, local-only, disabled and offline guards')

// Stop a drain if account/policy/connectivity changes during an await; honor ACKs
// received for later entries instead of resurrecting a stale snapshot.
__reset();io.messages.clear();io.conversations=[];store=fresh();io.calls=[]
const queued=[]
for(let i=0;i<3;i++){const id=await store.sendMessage(peer,'next');await store.markSendFailed(id,peer);queued.push(id)}
let finish, keep=true
io.send=()=>new Promise(resolve=>{finish=resolve})
const running=store.retryPendingNostr('network_online',true,()=>keep)
await new Promise(setImmediate)
for (const id of queued.slice(1)) store.ackWaitingMap.get(id).sentAt-=120001
const local=store.retryAckWaiting(peer)
await local;assert.equal(io.calls.length,1,'local and Nostr retries share a peer lock')
await store.handleAck(queued[1],peer)
keep=false;finish('nostr');await running
assert.equal(io.calls.length,1)
assert(!store.ackWaitingMap.has(queued[1]),'late ACK entry cannot be recreated')
keep=true;io.send=async()=> 'nostr'
await store.retryPendingNostr('network_online',true,()=>keep)
assert.deepEqual(io.calls.map(c=>c[2]),[queued[0],queued[2]])
console.log('PASS shared retry ownership, stop during await, late ACK and remaining queue continuation')

// Upgrade from alpha.21 and process death while sending.
const interrupted=await store.sendMessage(peer,'interrupted')
let old=JSON.parse((await Preferences.get({key:'immunechat_ack_waiting'})).value)
for(const entry of Object.values(old))delete entry.pendingRetry
await Preferences.set({key:'immunechat_ack_waiting',value:JSON.stringify(old)})
store=fresh();await store.load();io.calls=[]
await store.retryPendingNostr('startup',true)
assert.deepEqual(io.calls.map(c=>c[2]),[interrupted])
console.log('PASS alpha.21 queue migration and interrupted sending recovery')

const cancelled=await store.sendMessage(peer,'cancel me');await store.markSendFailed(cancelled,peer)
const conv=store.getConversationByPeer(peer)
await store.unsendMessage(conv.id,cancelled)
await store.markSendFailed(cancelled,peer) // late failure cannot restore cancelled text
io.calls=[];await store.retryPendingNostr('network_online',true)
assert(!store.ackWaitingMap.has(cancelled));assert.equal(io.calls.length,0)
const blockedId=await store.sendMessage(peer,'block me');await store.markSendFailed(blockedId,peer)
await store.block(peer);io.calls=[];await store.retryPendingNostr('network_online',true)
assert.equal(io.calls.length,0)
console.log('PASS retracted/blocked messages never re-enter automatic delivery')

// Cancellation during the durable-attempt write must stop transport submission.
__reset();io.messages.clear();io.conversations=[];store=fresh();io.calls=[]
const duringSave=await store.sendMessage(peer,'cancel during write');await store.markSendFailed(duringSave,peer)
const originalSet=Preferences.set
let resumeWrite,writing=false
Preferences.set=async input=>{
  if(input.key==='immunechat_ack_waiting' && !writing){writing=true;await new Promise(r=>{resumeWrite=r})}
  return originalSet(input)
}
try {
  const pending=store.retryPendingNostr('network_online',true)
  await new Promise(setImmediate)
  const ack=store.handleAck(duringSave,peer)
  await new Promise(setImmediate)
  resumeWrite();await Promise.all([pending,ack])
  assert.equal(io.calls.length,0,'ACK received during persistence cancels physical resend')
} finally {Preferences.set=originalSet}
console.log('PASS receipt during asynchronous persistence prevents stale transport submission')

// Oct 22: recovery failed for head #1; it must not be skipped while #2..#8
// become eligible. Persist the short network retry separately from local ACK wait.
__reset();io.messages.clear();io.conversations=[];io.calls=[];store=fresh()
const realNow=Date.now;let now=1792617900000
try {
 Date.now=()=>now
 const batch=[]
 for(let n=1;n<=8;n++) {const id=await store.sendMessage(peer,String(n));batch.push(id);await store.markSendFailed(id,peer);now+=1000}
 const expiry=store.ackWaitingMap.get(batch[0]).expiresAt
 io.send=async()=>null
 await store.retryPendingNostr('network_online',true)
 assert.deepEqual(io.calls.map(c=>c[2]),[batch[0]])
 assert.equal(store.ackWaitingMap.get(batch[0]).nostrRetryAt,now+5000)
 store=fresh();await store.load();io.calls=[];io.send=async()=> 'nostr'
 now+=4999;await store.retryPendingNostr('periodic')
 assert.equal(io.calls.length,0,'later eligible items cannot bypass the cooling head')
 now+=1;await store.retryPendingNostr('periodic')
 assert.deepEqual(io.calls.map(c=>c[2]),batch)
 assert.equal(store.ackWaitingMap.get(batch[0]).expiresAt,expiry)
 for(const id of batch)await store.handleAck(id,peer)
 // Repeated network failures remain bounded; other peers remain independent.
 const bad=await store.sendMessage(peer,'unreachable');await store.markSendFailed(bad,peer)
 io.send=async()=>null
 for(const delay of [5000,10000,20000,30000,30000]) {
  await store.retryPendingNostr('network_online',true)
  assert.equal(store.ackWaitingMap.get(bad).nostrRetryAt,now+delay)
  now+=delay
 }
 const second='b'.repeat(64),good=await store.sendMessage(second,'independent');await store.markSendFailed(good,second)
 io.calls=[];io.send=async dst=>dst===second?'nostr':null
 await store.retryPendingNostr('network_online',true)
 assert(io.calls.some(c=>c[2]===good))
} finally {Date.now=realNow}
console.log('PASS Oct22 FIFO retry: short recovery, cooling head, persistence, bounded backoff, independent peers')

// A relay-accepted text without the recipient's receipt is republished with
// backoff: the accepting relay may be unreachable for the recipient.
{
  const realNow=Date.now;let now=1792700000000
  try {
    Date.now=()=>now
    __reset();io.disk=true;io.calls=[];io.send=async()=> 'nostr'
    const s=fresh()
    const unacked=await s.sendMessage(peer,'accepted but unread')
    await s.markSent(unacked,peer,'nostr')
    await s.retryPendingNostr('periodic')
    assert.equal(io.calls.length,0,'no republish before the first two-minute window')
    now+=120_000;await s.retryPendingNostr('periodic')
    assert.deepEqual(io.calls.map(c=>c[2]),[unacked],'republished once after two minutes')
    assert.equal(s.ackWaitingMap.get(unacked).unackedRetries,1)
    assert.equal(s.messages.get(`conv_${peer}`).find(m=>m.id===unacked).status,'sent')
    now+=120_000;await s.retryPendingNostr('periodic')
    assert.equal(io.calls.length,1,'second republish waits four minutes')
    now+=120_000;await s.retryPendingNostr('periodic')
    assert.equal(io.calls.length,2)
    const restarted=fresh();await restarted.load()
    assert.equal(restarted.ackWaitingMap.get(unacked).unackedRetries,2,'backoff survives restart')
    now+=8*60_000;await restarted.retryPendingNostr('startup')
    assert.equal(io.calls.length,3,'restart keeps republishing an unacknowledged text')
    await restarted.handleAck(unacked,peer)
    now+=60*60_000;await restarted.retryPendingNostr('periodic')
    assert.equal(io.calls.length,3,'the receipt ends republication')
  } finally {Date.now=realNow}
}
console.log('PASS unacknowledged relay-accepted text: backoff republish, restart and receipt')
