import assert from 'node:assert/strict'
import { createPinia } from 'pinia'
import { useConversationsStore, __reset, Preferences, __outboxHarness as io,
  __storageHarness as files, __messageWrites, maySendMessage } from './bundle.mjs'
const peer = 'a'.repeat(64), other = 'b'.repeat(64)
const fresh = () => useConversationsStore(createPinia())
function reset() {
  __reset(); io.disk = true; io.messages.clear(); io.conversations = []; io.calls = []
  io.allowed = true; io.nostrEnabled = true; io.send = async () => 'nostr'
  files.missing = []; files.cancelled = []; files.cancel = async () => {}
  __messageWrites.fail = 0
}
reset()
let store = fresh()
const stopped = await store.sendMessage(peer, 'stop this')
await store.markSendFailed(stopped, peer)
let conv = store.getConversationByPeer(peer)
await store.cancelPendingMessage(conv.id, stopped)
assert.equal(maySendMessage(peer, stopped), false)
assert.equal(maySendMessage(peer, 'ak_control'), true)
await store.markSendFailed(stopped, peer)
await store.markSent(stopped, peer, 'nostr')
assert.equal(store.getMessages(conv.id)[0].status, 'cancelled')
assert.equal(store.ackWaitingMap.size, 0)
store = fresh(); await store.load()
await store.retryPendingNostr('startup', true)
assert.equal(io.calls.length, 0)
assert.equal(store.getMessages(conv.id)[0].status, 'cancelled')
assert(files.cancelled.some(([p,id]) => p === peer && id === stopped))
console.log('PASS durable stop survives restart and late success/failure callbacks')

// Deletion during an in-flight retry must prevent fallback and later callbacks.
reset(); store = fresh()
const id = await store.sendMessage(peer, 'delete during retry'); await store.markSendFailed(id, peer)
const kept = await store.sendMessage(other, 'keep this'); await store.markSendFailed(kept, other)
conv = store.getConversationByPeer(peer)
let resolveSend
io.send = () => new Promise(resolve => { resolveSend = resolve })
const retry = store.retryAckWaiting(peer, { force: true })
await new Promise(setImmediate)
assert.equal(io.calls.length, 1)
await store.deleteConversation(conv.id)
assert.equal(maySendMessage(peer, id), false)
resolveSend(null); await retry
await store.markSent(id, peer, 'nostr'); await store.markSendFailed(id, peer)
assert.equal(store.getConversationByPeer(peer), null, 'late callbacks cannot recreate deleted chat')
assert(!store.ackWaitingMap.has(id)); assert(store.ackWaitingMap.has(kept))
store = fresh(); await store.load()
assert.equal(store.getConversationByPeer(peer), null)
io.calls = []; io.send = async () => 'nostr'
await store.retryPendingNostr('network_online', true)
assert.deepEqual(io.calls.map(c => c[2]), [kept])
console.log('PASS deletion stops queued delivery and preserves other conversations')

// Missing-message legacy outbox entries cannot become an invisible send.
await Preferences.set({ key: 'immunechat_ack_waiting', value: JSON.stringify({
  orphan: { peerPublicKey: peer, content: 'old invisible message', expiresAt: Date.now()+10000, pendingRetry: true },
}) })
store = fresh(); await store.load()
assert.equal(store.ackWaitingMap.size, 0)

// Deadline is reflected after restart; manual retry uses the same ID and normal owner lock.
reset(); store = fresh()
const expired = await store.sendMessage(peer, 'expired'); await store.markSendFailed(expired, peer)
let data = JSON.parse((await Preferences.get({ key: 'immunechat_ack_waiting' })).value)
data[expired].expiresAt = Date.now()-1
await Preferences.set({ key: 'immunechat_ack_waiting', value: JSON.stringify(data) })
store = fresh(); await store.load(); conv = store.getConversationByPeer(peer)
assert.equal(store.getMessages(conv.id)[0].status, 'failed')
assert(!store.ackWaitingMap.has(expired))
await store.retryPendingMessage(conv.id, expired)
assert.deepEqual(io.calls.map(c => c[2]), [expired])
assert.equal(store.getMessages(conv.id).length, 1)
assert.equal(store.getMessages(conv.id)[0].status, 'sent')
console.log('PASS orphan pruning, expiry after restart and same-ID manual retry')

// Death after writing cancelled message but before dropping the old outbox row.
reset(); store = fresh()
const partial = await store.sendMessage(peer, 'interrupted cancellation')
const oldQueue = (await Preferences.get({ key: 'immunechat_ack_waiting' })).value
conv = store.getConversationByPeer(peer)
await store.cancelPendingMessage(conv.id, partial)
await Preferences.set({ key: 'immunechat_ack_waiting', value: oldQueue })
store = fresh(); await store.load()
assert(!store.ackWaitingMap.has(partial))

// Deleted bodies reconcile from actual missing paths, including after failed DB writes.
reset(); store = fresh(); conv = store.getOrCreateConversation(peer)
const body = '/data/user/0/chat.immunechat.app/files/received/example.jpg'
const att = { id:'att_file', transferId:'received-id', type:'image', fileName:'example.jpg', mimeType:'image/jpeg',
  size:42, localPath:body, contentUri:'content://received', transferState:'complete' }
await store.addMessage(conv.id, { id:'received-id', content:'attachment', senderPubkey:peer, recipientPubkey:other,
  status:'delivered', transport:'wifiaware', createdAt:Date.now(), attachments:[att] })
files.missing = [body]
__messageWrites.fail = 1
await assert.rejects(store.reconcileReceivedFiles(), /disk failure/)
store = fresh(); await store.load()
let saved = store.getMessages(conv.id)[0].attachments[0]
assert(saved.localDeleted); assert.equal(saved.localPath, ''); assert.equal(saved.contentUri, undefined)
await store.updateAttachmentTransfer('received-id', { localPath:body, contentUri:'content://received', transferState:'complete' }, 'delivered')
saved = store.getMessages(conv.id)[0].attachments[0]
assert(saved.localDeleted); assert.equal(saved.localPath, '', 'late native event cannot restore removed body')
assert.equal(store.getMessages(conv.id)[0].content, 'attachment')
console.log('PASS missing-file recovery after failed persistence and no stale attachment resurrection')

const live = await store.createAttachmentMessage(peer, { ...att, transferId:'live', transferState:'transferring', sourceUri:'content://source' })
await assert.rejects(store.deleteConversation(conv.id), /CONVERSATION_TRANSFER_BUSY/)
assert(store.getMessages(conv.id).some(m => m.id === live))
console.log('PASS live attachments prevent unsafe conversation deletion')

// A send still awaiting its first history write cannot sneak in after delete confirmation.
reset(); store = fresh()
const initialSend = store.sendMessage(peer, 'not yet committed')
const pendingConv = store.getConversationByPeer(peer)
const deleting = store.deleteConversation(pendingConv.id)
const initialId = await initialSend
await deleting
assert.equal(store.getConversationByPeer(peer), null)
assert(!store.ackWaitingMap.has(initialId))
assert.equal(maySendMessage(peer, initialId), false)
console.log('PASS conversation deletion races with initial message persistence')

// An incoming message queued after deletion survives as new history.
reset(); store = fresh()
const oldMessage = await store.sendMessage(peer, 'old'); await store.markSendFailed(oldMessage, peer)
conv = store.getConversationByPeer(peer)
let releaseStop
files.cancel = () => new Promise(resolve => { releaseStop = resolve })
const removal = store.deleteConversation(conv.id)
await new Promise(setImmediate)
releaseStop(); await removal
const newConv = store.getOrCreateConversation(peer)
await store.addMessage(newConv.id, { id:'new-incoming', senderPubkey:peer, senderPublicKey:peer,
  recipientPubkey:other, content:'new after delete', status:'delivered', transport:'nostr', createdAt:Date.now() })
assert.deepEqual(store.getMessages(newConv.id).map(m => m.id), ['new-incoming'])
store = fresh(); await store.load()
assert.deepEqual(store.getMessages(newConv.id).map(m => m.id), ['new-incoming'])
console.log('PASS new inbound history after deletion remains durable')
