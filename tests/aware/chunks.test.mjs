/**
 * tests/aware — WiFi Aware follow-up のチャンク数に関する回帰テスト。
 *
 * 守っている不変条件:
 *   「日常的な長さのメッセージと配達ACKは、1チャンクで送れること」
 *
 * 実測(2026-08-17)では、NANのfollow-upは1メッセージあたり
 * ネイティブのコールバックが返るまで 2.6〜5.8秒かかる。
 * discovery window に同期する仕様なのでアプリ側からは短縮できない。
 * したがって所要時間はほぼチャンク数に比例する:
 *   1チャンク = 約3〜6秒 / 2チャンク = 約14〜17秒
 *
 * 修正前は、チャンク0に送信元pubkey(64hex)を必ず載せていたため
 * チャンク0の容量が122Bしかなく、NIP-44のsealed最小サイズ138Bを
 * 下回っていた。つまり「あ」1文字でも必ず2チャンクだった。
 *
 * 実行: node tests/aware/chunks.test.mjs
 */
import { nip44, generateSecretKey, getPublicKey } from 'nostr-tools'

// ── useWifiAware.ts の定数と同期させること ──
const NAN_BUDGET_BYTES = 248
const MAX_CHUNKS = 160
const NAN_HARD_LIMIT = 255

const enc = new TextEncoder()
const skA = generateSecretKey(), pkB = getPublicKey(generateSecretKey())
const conv = nip44.v2.utils.getConversationKey(skA, pkB)
const SRC = getPublicKey(skA)

const seal = (plain) => 'ENCv2:' + nip44.v2.encrypt(plain, conv)

const SRC_HINT_HEX = 8

/** sendChunkedAwareMessage と同じ手順でチャンク列を組む */
function buildChunks(data, mid, src) {
  const bytes = enc.encode(data)
  const hint = src.slice(0, SRC_HINT_HEX)
  const build = (single) => {
    const out = []
    let offset = 0, idx = 0
    while (offset < bytes.length) {
      const env = single
        ? { m: mid, s: hint, c: '' }
        : (idx === 0
            ? { m: mid, i: idx, t: MAX_CHUNKS, s: hint, c: '' }
            : { m: mid, i: idx, t: MAX_CHUNKS, c: '' })
      const capacity = NAN_BUDGET_BYTES - (enc.encode(JSON.stringify(env)).length + 2)
      if (capacity <= 0) throw new Error('overhead too large')
      const end = Math.min(offset + capacity, bytes.length)
      out.push(new TextDecoder().decode(bytes.subarray(offset, end)))
      offset = end
      if (++idx > MAX_CHUNKS) throw new Error('too many chunks')
    }
    return out
  }
  let pieces = build(true)
  const single = pieces.length === 1
  if (!single) pieces = build(false)
  const total = pieces.length
  const packets = pieces.map((c, i) => JSON.stringify(
    single ? { m: mid, s: hint, c }
           : (i === 0 ? { m: mid, i, t: total, s: hint, c } : { m: mid, i, t: total, c })
  ))
  return { total, packets, single }
}

/** conversations.ts の messageId 生成と同じ形。長さは可変(短い乱数もありうる) */
const longestMid = () => `msg_${Date.now()}_${'z'.repeat(13)}`
const ackMid = () => `ak_${'z'.repeat(8)}`

let pass = 0, fail = 0
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✅ ${name}`) }
  else { fail++; console.log(`  ❌ ${name}${detail ? '  → ' + detail : ''}`) }
}

console.log('\n[A1] 配達ACKが1チャンクに収まる')
{
  // App.vue の ackPayload() と同じ形
  const payload = JSON.stringify({ type: 'ack', mid: longestMid() })
  const sealed = seal(payload)
  const r = buildChunks(sealed, ackMid(), SRC)
  check(`ACK (平文${Buffer.byteLength(payload)}B → sealed ${sealed.length}B) = ${r.total}チャンク`,
        r.total === 1, `${r.total}チャンク — 1本あたり5秒余計にかかる`)
}

console.log('\n[A2] 修正前のチャンク外装では1チャンクに収まらない（回帰防止）')
{
  // 旧実装: チャンク0に常に s(64hex) を載せ、i/tも常に載せ、予算は240B
  const oldBuild = (data, mid) => {
    const bytes = enc.encode(data)
    let offset = 0, idx = 0, n = 0
    while (offset < bytes.length) {
      const env = idx === 0
        ? { m: mid, i: idx, t: MAX_CHUNKS, s: SRC, c: '' }
        : { m: mid, i: idx, t: MAX_CHUNKS, c: '' }
      const capacity = 240 - (enc.encode(JSON.stringify(env)).length + 2)
      offset = Math.min(offset + capacity, bytes.length)
      idx++; n++
    }
    return n
  }
  // 「あ」1文字でも sealed は 138B。旧容量122Bでは収まらなかった。
  check('旧実装は「あ」1文字でも2チャンク', oldBuild(seal('あ'), longestMid()) >= 2,
        '外装の修正が失われている')
  check('旧実装はACK(sealed 182B)も2チャンク',
        oldBuild(seal(JSON.stringify({ type: 'ack', mid: longestMid() })), ackMid()) >= 2)
}

console.log('\n[A3] 日常的な長さの本文が1チャンクに収まる')
for (const [label, text] of [
  ['日本語1文字', 'あ'],
  ['日本語10文字', 'あ'.repeat(10)],
  ['日本語21文字', 'あ'.repeat(21)],
  ['英語64文字', 'a'.repeat(64)],
]) {
  const sealed = seal(text)
  const r = buildChunks(sealed, longestMid(), SRC)
  check(`${label} (sealed ${sealed.length}B) = ${r.total}チャンク`, r.total === 1,
        `${r.total}チャンク`)
}

console.log('\n[A4] 送信元ヒント(s)は必ず載せる — 2026-08-17のリグレッション防止')
{
  // 一度「1チャンクなら s を省く」実装にしたところ、実機で
  //   unresolved peerId: peer_1786937696316 — dropping message
  // が多発して受信が壊れた。ネイティブは peer_xxx の一時IDを先に返し、
  // pubkey解決は数ミリ秒あとに成立するため、sが無いと解決できない。
  for (const [label, text] of [['単一チャンク', 'あ'], ['複数チャンク', 'あ'.repeat(60)]]) {
    const r = buildChunks(seal(text), longestMid(), SRC)
    const first = JSON.parse(r.packets[0])
    check(`${label}でも s が載っている`, typeof first.s === 'string' && first.s.length > 0)
    check(`${label}の s は ${SRC_HINT_HEX}hex`, first.s?.length === SRC_HINT_HEX, `len=${first.s?.length}`)
    check(`${label}の s は実際のpubkeyの前方一致`, SRC.startsWith(first.s ?? 'x'))
  }
  // 単一チャンクでは i / t を省く(約12B稼ぐ)
  const one = JSON.parse(buildChunks(seal('あ'), longestMid(), SRC).packets[0])
  check('単一チャンクでは i / t を省略', one.i === undefined && one.t === undefined)
  const many = JSON.parse(buildChunks(seal('あ'.repeat(60)), longestMid(), SRC).packets[0])
  check('複数チャンクでは i / t を載せる', many.i === 0 && typeof many.t === 'number')
}

console.log('\n[A5] どのパケットもNANの255B上限を超えない')
{
  let worst = 0, over = 0
  for (const n of [1, 5, 10, 21, 22, 40, 80, 160]) {
    const r = buildChunks(seal('あ'.repeat(n)), longestMid(), SRC)
    for (const p of r.packets) {
      const size = enc.encode(p).length
      worst = Math.max(worst, size)
      if (size > NAN_HARD_LIMIT) over++
    }
  }
  check(`最大パケット ${worst}B ≤ ${NAN_HARD_LIMIT}B`, over === 0, `${over}件が超過`)
  check(`安全余裕が3B以上ある`, NAN_HARD_LIMIT - worst >= 3, `余裕${NAN_HARD_LIMIT - worst}B`)
}

console.log('\n[A6] 現在の1チャンク上限を記録する（将来の劣化検知用）')
{
  let maxJa = 0
  while (maxJa < 200 && buildChunks(seal('あ'.repeat(maxJa + 1)), longestMid(), SRC).total === 1) maxJa++
  console.log(`     → 日本語 ${maxJa} 文字までが1チャンク（約5秒）`)
  check('日本語20文字以上が1チャンクで送れる', maxJa >= 20, `現在 ${maxJa} 文字`)
}

console.log(`\n──────────────\n  PASS ${pass} / FAIL ${fail}\n`)
process.exit(fail === 0 ? 0 : 1)
