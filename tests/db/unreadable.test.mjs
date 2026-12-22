/** A failed or partial read must never delete stored history. */
import assert from 'node:assert/strict'
import { dbLoadConversations, dbSaveConversations, dbLoadMessages, dbSaveMessages, dbHistoryIncomplete } from './bundle.mjs'
import { __sql } from './stubs/nativeDb.mjs'

const conv = id => ({ id, updatedAt: 1 })
const msg = (id, content = 'x') => ({ id, content })
const LIMIT = 2 * 1024 * 1024
function seed() {
  __sql.conversations = new Map(['a', 'b'].map(id => [id, JSON.stringify(conv(id))]))
  __sql.messages = new Map(['a', 'b'].map(id => [id, new Map([['1', JSON.stringify(msg('1'))], ['2', JSON.stringify(msg('2'))]])]))
  __sql.limit = LIMIT; __sql.fail = () => false
}
const ids = () => [...__sql.conversations.keys()].sort().join()
const count = id => __sql.messages.get(id)?.size ?? 0
__sql.enabled = true

// One transient failure: the row-by-row retry reads everything.
seed(); let failures = 1
__sql.fail = () => failures-- > 0
assert.equal((await dbLoadConversations()).length, 2)
assert.equal(dbHistoryIncomplete(), false)

// The database cannot be read at all, and the app saves what it has: nothing is lost.
seed(); __sql.fail = () => true
assert.deepEqual(await dbLoadConversations(), [])
assert.equal(dbHistoryIncomplete(), true)
__sql.fail = () => false
await dbSaveConversations([])
await dbSaveConversations([conv('a')]) // the peer writes again: a new entry for the same chat
await dbSaveMessages('a', [msg('3')])
assert.equal(ids(), 'a,b')
assert.equal(count('a'), 3, 'the new message joins the stored ones')
assert.equal(count('b'), 2)

// A row over the CursorWindow limit is read in parts, unchanged.
seed()
const big = 'あ😀"\n'.repeat(300_000)
__sql.messages.get('a').set('big', JSON.stringify(msg('big', big)))
__sql.conversations.set('a', JSON.stringify({ ...conv('a'), lastMessage: msg('big', big) }))
const loaded = await dbLoadConversations()
assert.equal(loaded.find(c => c.id === 'a').lastMessage.content, big)
const messages = await dbLoadMessages('a')
assert.equal(messages.find(m => m.id === 'big').content, big)
assert.equal(dbHistoryIncomplete(), false)
await dbSaveMessages('a', messages.filter(m => m.id !== '1'))
assert.equal(count('a'), 2, 'after a complete read, deletion works')

// One row stays unreadable: the others are shown and it is kept.
seed(); __sql.fail = (sql, params) => sql.includes('messages') && (!sql.includes('AND id') ? sql.includes('SELECT data') : params[1] === '1')
await dbLoadConversations()
const partial = await dbLoadMessages('a')
assert.deepEqual(partial.map(m => m.id), ['2'])
await dbSaveMessages('a', [...partial, msg('3')])
await dbSaveMessages('a', [...partial, msg('3'), msg('4')])
assert.deepEqual([...__sql.messages.get('a').keys()].sort(), ['1', '2', '3', '4'])

// Deleting a chat on purpose still removes it, unreadable rows included.
await dbSaveConversations([conv('b')])
assert.equal(ids(), 'b')
assert.equal(count('a'), 0)
console.log('PASS db unreadable history: failed, oversized and partial reads delete nothing; deliberate deletion still works')
