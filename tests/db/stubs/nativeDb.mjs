// In-memory stand-in for the messages table, recording every write.
export const __db = { rows: new Map(), writes: 0, selects: 0, failNextBatch: false }
function key(conv, id) { return `${conv}\u0000${id}` }
function apply(sql, params = []) {
  if (sql.startsWith('INSERT OR REPLACE INTO messages')) {
    const [conv, id, ts, data] = params
    __db.rows.set(key(conv, id), { conv, id, ts, data }); __db.writes++
  } else if (sql.startsWith('DELETE FROM messages WHERE conv_id = ? AND id IN')) {
    const [conv, ...ids] = params
    for (const id of ids) if (__db.rows.delete(key(conv, id))) __db.writes++
  } else throw new Error(`unexpected SQL in test: ${sql}`)
}
export const NativeDb = {
  async batch({ statements }) {
    if (__db.failNextBatch) { __db.failNextBatch = false; throw new Error('disk failure') }
    for (const s of statements) apply(s.sql, s.params)
  },
  async run({ sql, params }) { apply(sql, params) },
  async query({ sql, params }) {
    __db.selects++
    const conv = params[0]
    const rows = [...__db.rows.values()].filter(r => r.conv === conv).sort((a, b) => a.ts - b.ts)
    if (sql.startsWith('SELECT id FROM messages')) return { rows: rows.map(r => ({ id: r.id })) }
    if (sql.startsWith('SELECT data FROM messages')) return { rows: rows.map(r => ({ data: r.data })) }
    if (sql.startsWith('SELECT data FROM (')) return { rows: rows.slice(-Number(/LIMIT (\d+)/.exec(sql)[1])).map(r => ({ data: r.data })) }
    throw new Error(`unexpected query in test: ${sql}`)
  },
}
