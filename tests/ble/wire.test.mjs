/**
 * tests/ble — BLEの1パケット予算に関する回帰テスト。
 *
 * 守っている不変条件:
 *   「実用的な長さの日常メッセージは、BLEの単発GATT書き込み(509B)に収まること」
 *
 * この不変条件がどこにも書かれていなかったため、2026-08-14の実機で
 * 「日本語10文字までしか送れない」状態に誰も気づけなかった。
 * チャンク経路は実測で一度も成功していないので、単発に収まらない = 送れない。
 *
 * 実行: node tests/ble/wire.test.mjs
 */
import { nip44, generateSecretKey, getPublicKey } from 'nostr-tools'

const LIMIT = 509                      // BLE_SINGLE_PACKET_LIMIT
const skA = generateSecretKey(), skB = generateSecretKey()
const pkA = getPublicKey(skA), pkB = getPublicKey(skB)
const conv = nip44.v2.utils.getConversationKey(skA, pkB)

/** 現行の送信経路と同じ手順で、GATTに載る実バイト数を組み立てる */
function wireBytes(plaintext, t, mid, { doubleBase64 = false } = {}) {
  const sealed = 'ENCv2:' + nip44.v2.encrypt(plaintext, conv)
  const payload = { v: 3, t, c: sealed, ...(mid ? { mid } : {}) }
  const json = JSON.stringify(payload)
  const field = doubleBase64 ? Buffer.from(json, 'utf8').toString('base64') : json
  return Buffer.byteLength(JSON.stringify({
    msgId: crypto.randomUUID(), ttl: 3, type: 'message',
    srcPubkey: pkA, dstPubkey: pkB, payload: field,
  }), 'utf8')
}

const MID = 'msg_' + 'x'.repeat(22)
let pass = 0, fail = 0
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✅ ${name}`) }
  else { fail++; console.log(`  ❌ ${name}${detail ? '  → ' + detail : ''}`) }
}
const fits = (n, t = 'msg', mid = MID) => wireBytes(n, t, mid)

console.log('\n[W1] 接続リクエスト(cr)は表示名の長さによらず単発に収まる')
for (const [dn, h] of [['テスト', 'test'], ['野獣先輩', 'yajuu'],
                       ['very long display name here', 'a_long_handle_name'],
                       ['絵文字入りの表示名😀🎉', 'emoji_user']]) {
  const n = wireBytes(JSON.stringify({ dn, h }), 'cr', undefined)
  check(`cr "${dn}" = ${n}B`, n <= LIMIT, `${n}B > ${LIMIT}B`)
}

console.log('\n[W2] 日常的な長さのメッセージが単発に収まる')
for (const [label, text] of [
  ['日本語10文字', 'あ'.repeat(10)],
  ['日本語20文字', 'あ'.repeat(20)],
  ['英語60文字', 'a'.repeat(60)],
  ['絵文字5個', '😀'.repeat(5)],
]) {
  const n = fits(text)
  check(`${label} = ${n}B`, n <= LIMIT, `${n}B > ${LIMIT}B — チャンク経路に落ちる`)
}

console.log('\n[W3] 制御メッセージ(ack/ca/cd)は必ず収まる')
for (const [t, plain] of [['ack', JSON.stringify({ mid: MID })], ['ca', '{}'], ['cd', '{}']]) {
  const n = wireBytes(plain, t, undefined)
  check(`${t} = ${n}B`, n <= LIMIT, `${n}B > ${LIMIT}B`)
}

console.log('\n[W4] 二重base64の除去が効いていること(回帰防止)')
{
  const before = wireBytes('あ'.repeat(20), 'msg', MID, { doubleBase64: true })
  const after = wireBytes('あ'.repeat(20), 'msg', MID)
  check(`二重base64ありは超過する (${before}B)`, before > LIMIT)
  check(`二重base64なしは収まる (${after}B)`, after <= LIMIT)
  check('削減幅が50B以上', before - after >= 50, `${before - after}B`)
}

console.log('\n[W5] 現在の上限を記録しておく(将来の劣化検知用)')
{
  let maxJa = 0
  while (fits('あ'.repeat(maxJa + 1)) <= LIMIT && maxJa < 500) maxJa++
  console.log(`     → 日本語 ${maxJa} 文字まで単発で送信可能`)
  check('日本語20文字以上が送れる', maxJa >= 20, `現在 ${maxJa} 文字`)
  // ここを下回る変更が入ったら必ず落ちる。上限を上げたらこの数値も上げること。
}

console.log(`\n──────────────\n  PASS ${pass} / FAIL ${fail}\n`)
process.exit(fail === 0 ? 0 : 1)
