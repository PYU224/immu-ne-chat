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
// Second model for unreadable.test.mjs: both tables, the CursorWindow limit and failing reads.
export const __sql = { enabled: false, conversations: new Map(), messages: new Map(), limit: Infinity, fail: () => false }
function sqlWrite(sql, p) {
  if (sql.startsWith('INSERT OR REPLACE INTO conversations')) __sql.conversations.set(p[0], p[2])
  else if (sql.startsWith('INSERT OR REPLACE INTO messages')) {
    if (!__sql.messages.has(p[0])) __sql.messages.set(p[0], new Map())
    __sql.messages.get(p[0]).set(p[1], p[3])
  } else if (sql.startsWith('DELETE FROM conversations WHERE id IN')) for (const id of p) __sql.conversations.delete(id)
  else if (sql.startsWith('DELETE FROM messages WHERE conv_id IN')) for (const id of p) __sql.messages.delete(id)
  else if (sql.startsWith('DELETE FROM messages WHERE conv_id = ? AND id IN')) for (const id of p.slice(1)) __sql.messages.get(p[0])?.delete(id)
  else throw new Error(`unexpected SQL in test: ${sql}`)
}
function sqlQuery(sql, p) {
  if (__sql.fail(sql, p)) throw new Error('read failed')
  const single = /WHERE (conv_id = \? AND )?id = \?/.test(sql)
  const table = sql.includes('FROM messages') ? __sql.messages.get(p[0]) ?? new Map() : __sql.conversations
  let rows = [...table].map(([id, data]) => ({ id, data }))
  if (single) rows = rows.filter(r => r.id === p[p.length - 1])
  const part = /substr\(data, (\d+), (\d+)\)/.exec(sql) // SQLite counts code points
  const out = rows.map(r => part ? { part: [...r.data].slice(part[1] - 1, part[1] - 1 + Number(part[2])).join('') }
    : sql.includes('length(data)') ? { n: [...r.data].length }
    : sql.startsWith('SELECT id') ? { id: r.id } : { data: r.data })
  for (const row of out) if (Buffer.byteLength(JSON.stringify(Object.values(row)[0])) > __sql.limit) throw new Error('Row too big to fit into CursorWindow')
  return { rows: out }
}
export const NativeDb = {
  async batch({ statements }) {
    if (__sql.enabled) { for (const s of statements) sqlWrite(s.sql, s.params ?? []); return }
    if (__db.failNextBatch) { __db.failNextBatch = false; throw new Error('disk failure') }
    for (const s of statements) apply(s.sql, s.params)
  },
  async run({ sql, params }) { if (__sql.enabled) sqlWrite(sql, params); else apply(sql, params) },
  async query({ sql, params }) {
    if (__sql.enabled) return sqlQuery(sql, params ?? [])
    __db.selects++
    const conv = params[0]
    const rows = [...__db.rows.values()].filter(r => r.conv === conv).sort((a, b) => a.ts - b.ts)
    if (sql.startsWith('SELECT id FROM messages')) return { rows: rows.map(r => ({ id: r.id })) }
    if (sql.startsWith('SELECT data FROM messages')) return { rows: rows.map(r => ({ data: r.data })) }
    if (sql.startsWith('SELECT data FROM (')) return { rows: rows.slice(-Number(/LIMIT (\d+)/.exec(sql)[1])).map(r => ({ data: r.data })) }
    throw new Error(`unexpected query in test: ${sql}`)
  },
}
