/**
 * dbSaveMessages keeps its "complete list" contract but writes only changed rows.
 * Before, every message, receipt and read mark rewrote the whole conversation.
 */
import assert from 'node:assert/strict'
import { dbSaveMessages, dbLoadMessages, dbAppendMessage } from './bundle.mjs'
import { __db } from './stubs/nativeDb.mjs'

const msg = (i, extra = {}) => ({ id: `m${i}`, ts: i, content: `text ${i}`, status: 'sent', ...extra })
const list = Array.from({ length: 300 }, (_, i) => msg(i))

// First save of an unknown conversation writes everything.
await dbSaveMessages('c1', list)
assert.equal(__db.rows.size, 300)
assert.equal(__db.writes, 300)

// One new message: one write, no SELECT.
__db.writes = 0; __db.selects = 0
await dbSaveMessages('c1', [...list, msg(300)])
assert.equal(__db.writes, 1, 'only the added row is written')
assert.equal(__db.selects, 0, 'known rows need no SELECT')

// A receipt changes one row.
__db.writes = 0
const withReceipt = [...list, msg(300)]
withReceipt[10] = { ...withReceipt[10], status: 'delivered' }
await dbSaveMessages('c1', withReceipt)
assert.equal(__db.writes, 1, 'only the changed row is written')
assert.equal(JSON.parse(__db.rows.get('c1\u0000m10').data).status, 'delivered')

// Removed from the list: deleted.
__db.writes = 0
const removed = withReceipt.filter(m => m.id !== 'm5')
await dbSaveMessages('c1', removed)
assert.equal(__db.writes, 1)
assert.equal(__db.rows.has('c1\u0000m5'), false, 'a row missing from the list is deleted')

// Unchanged: nothing is written.
__db.writes = 0
await dbSaveMessages('c1', removed)
assert.equal(__db.writes, 0)

// A failed write is redone in full on the next save, not skipped as unchanged.
__db.failNextBatch = true
const failed = removed.map(m => m.id === 'm20' ? { ...m, status: 'read' } : m)
await assert.rejects(dbSaveMessages('c1', failed))
__db.writes = 0
await dbSaveMessages('c1', failed)
assert.equal(JSON.parse(__db.rows.get('c1\u0000m20').data).status, 'read')
assert.equal(__db.writes, failed.length, 'after a failure the cache is dropped and every row is rewritten')

// Rows written by another path are not trusted from the cache.
await dbAppendMessage('c1', msg(999)).catch(() => {})  // its trim SQL is not modelled here
__db.rows.set('c1\u0000m999', { conv: 'c1', id: 'm999', ts: 999, data: JSON.stringify(msg(999)) })
__db.writes = 0; __db.selects = 0
await dbSaveMessages('c1', failed)
assert.equal(__db.selects, 1, 'after another writer, stored ids are read again')
assert.equal(__db.rows.has('c1\u0000m999'), false, 'and rows outside the list are still deleted')

// A full read seeds the cache; a partial read does not.
const loaded = await dbLoadMessages('c1')
__db.writes = 0; __db.selects = 0
await dbSaveMessages('c1', loaded)
assert.equal(__db.writes, 0, 'a loaded list saved back unchanged writes nothing')
assert.equal(__db.selects, 0, 'the full read already told which rows exist')
await dbLoadMessages('c1', 10)
__db.selects = 0
await dbSaveMessages('c1', loaded)
assert.equal(__db.selects, 1, 'after a partial read, stored ids are read again before deleting')
assert.equal(__db.rows.size, loaded.length)

console.log('PASS db message saves: only changed rows are written; deletions, failures and other writers stay correct')
