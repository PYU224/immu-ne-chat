import assert from 'node:assert/strict'
import { createPinia } from 'pinia'
import { useConversationsStore, __reset, __outboxHarness as io } from './bundle.mjs'
const peer='a'.repeat(64), base=1792489072842
__reset();io.disk=true;io.messages.clear();io.conversations=[]
const fresh=()=>useConversationsStore(createPinia())
let store=fresh(),conv=store.getOrCreateConversation(peer)
const ids=Array.from({length:8},(_,i)=>`msg_${base+i*1000}_test${i}`)
const make=i=>({id:ids[i],senderPubkey:peer,senderPublicKey:peer,recipientPubkey:'b'.repeat(64),conversationId:conv.id,content:`${i+1}`,attachments:[],read:false,status:'delivered',transport:'nostr',createdAt:base+999000})
// The exact received order in the Oct 20 Pixel log, with alpha.22 retry timestamps.
for(const i of [1,0,3,6,4,7,2,5]) await store.addMessage(conv.id,make(i))
assert.deepEqual(store.getMessages(conv.id).map(m=>m.content),['1','2','3','4','5','6','7','8'])
assert.deepEqual(store.getMessages(conv.id).map(m=>m.createdAt),ids.map((_,i)=>base+i*1000))
assert.equal(conv.lastMessage.id,ids[7]);assert.equal(conv.updatedAt,base+7000)
await store.addMessage(conv.id,{...make(0),transport:'ble'})
assert.equal(conv.unreadCount,8);assert.equal(store.getMessages(conv.id).length,8)
// A later local message and an older Nostr backlog share the same ordering rule.
const newest={...make(0),id:`msg_${base+20000}_local`,content:'local',createdAt:base+20000,transport:'ble',read:true}
await store.addMessage(conv.id,newest)
assert.equal(conv.lastMessage.id,newest.id)
store=fresh();await store.load();conv=store.getConversationByPeer(peer)
assert.equal(conv.lastMessage.id,newest.id);assert.equal(conv.unreadCount,8)
assert.equal(store.getMessages(conv.id).at(-1).content,'local')
// Simulate upgrading an existing unsorted database and a stale conversation preview.
io.messages.set(conv.id,[make(7),make(0),make(4)])
io.conversations[0].lastMessage=make(4);io.conversations[0].updatedAt=base+999000
store=fresh();await store.load();conv=store.getConversationByPeer(peer)
assert.deepEqual(store.getMessages(conv.id).map(m=>m.content),['1','5','8'])
assert.equal(conv.lastMessage.id,ids[7]);assert.equal(conv.updatedAt,base+7000)
assert.deepEqual(io.messages.get(conv.id).map(m=>m.content),['1','5','8'],'repair persists across restarts')
// Stable tie-breaks for other Nostr clients which only provide whole seconds.
for(const id of ['z','a'])await store.addMessage(conv.id,{...make(0),id,createdAt:base+30000})
assert.deepEqual(store.getMessages(conv.id).slice(-2).map(m=>m.id),['a','z'])
// UI burst inside a millisecond: allocate monotonic local timestamps, without ties.
const realNow=Date.now
try {
 Date.now=()=>base+40000
 const first=await store.sendMessage(peer,'first')
 const second=await store.sendMessage(peer,'second')
 assert(Number(second.split('_')[1])>Number(first.split('_')[1]))
} finally {Date.now=realNow}
console.log('PASS message order: logged 8-event permutation, original time, preview, duplicate, restart, upgrade, mixed routes and same-ms sends')
