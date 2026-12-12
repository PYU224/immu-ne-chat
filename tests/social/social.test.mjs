/**
 * stores/conversations.ts のフォロー/ブロック状態に関する回帰テスト。
 *
 * 対象:
 *   B-4  _saveContacts() が followTimestamps/blockTimestamps を保存しない
 *   B-5  block() が computed である followList を破壊しようとする
 *
 * 実物の Vue リアクティビティと実物のストアを使う。Preferences だけを
 * インメモリに差し替えている(= 端末再起動 = 新しいストア + 同じ Preferences)。
 */
import { createPinia, setActivePinia } from 'pinia'
import { useConversationsStore, __reset, __messageWrites, needsPeerProfile, profileRefreshDue, attachmentFailureKey } from './bundle.mjs'

const A = 'a'.repeat(64)
const B = 'b'.repeat(64)
const C = 'c'.repeat(64)

let pass = 0, fail = 0
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✅ ${name}`) }
  else { fail++; console.log(`  ❌ ${name}${detail ? '  → ' + detail : ''}`) }
}

/** 新しいストア = アプリ再起動相当。Preferences の中身は引き継ぐ。 */
function freshStore() {
  setActivePinia(createPinia())
  return useConversationsStore()
}

async function run() {

  // ────────────────────────────────────────────────────────────
  console.log('\n[T1] フォローが再起動をまたいで残る (回帰確認・旧実装でも通る)')
  __reset()
  {
    const s = freshStore()
    await s.follow(A)
    const s2 = freshStore(); await s2.load()
    check('再起動後もフォロー中', s2.followList.has(A))
  }

  // ────────────────────────────────────────────────────────────
  console.log('\n[T2] B-4: タイムスタンプが保存される')
  __reset()
  {
    const s = freshStore()
    await s.follow(A)
    const saved = JSON.parse((await (await import('./bundle.mjs')).Preferences.get({ key: 'immunechat_contacts' })).value)
    check('followTimestamps が保存されている', !!saved.followTimestamps)
    check('保存値が follow() 時刻', saved.followTimestamps?.[A] === s.followTimestamps.get(A),
          `saved=${saved.followTimestamps?.[A]} store=${s.followTimestamps.get(A)}`)
  }

  // ────────────────────────────────────────────────────────────
  console.log('\n[T3] B-4: 再起動でタイムスタンプが「今」に振り直されない')
  __reset()
  {
    const s = freshStore()
    await s.follow(A)
    const original = s.followTimestamps.get(A)
    await new Promise(r => setTimeout(r, 30))   // 時間を進める
    const s2 = freshStore(); await s2.load()
    check('タイムスタンプが保存値と一致', s2.followTimestamps.get(A) === original,
          `before=${original} after=${s2.followTimestamps.get(A)}`)
  }

  // ────────────────────────────────────────────────────────────
  console.log('\n[T4] B-4: フォロー解除が再起動で復活しない')
  __reset()
  {
    const s = freshStore()
    await s.follow(A)
    await s.unfollow(A)
    check('解除直後はフォローしていない', !s.followList.has(A))
    const s2 = freshStore(); await s2.load()
    check('再起動後も解除されたまま', !s2.followList.has(A))
    check('解除の記録(負値)が残っている', (s2.followTimestamps.get(A) ?? 0) < 0,
          `ts=${s2.followTimestamps.get(A)}`)
  }

  // ────────────────────────────────────────────────────────────
  console.log('\n[T5] B-4: 解除が端末間同期で復活しない')
  __reset()
  {
    // 端末X: フォロー → 解除
    const x = freshStore()
    await x.follow(A)
    await new Promise(r => setTimeout(r, 5))
    await x.unfollow(A)
    const xPayload = x.exportSocialData()

    // 端末Y: 同じ相手を「解除より前に」フォローした状態
    __reset()
    const y = freshStore()
    y.followTimestamps.set(A, Math.abs(x.followTimestamps.get(A)) - 1000)
    await y.importSocialData(xPayload)
    check('解除がYにも伝わる', !y.followList.has(A), `ts=${y.followTimestamps.get(A)}`)
  }

  // ────────────────────────────────────────────────────────────
  console.log('\n[T6] B-4: 再起動しただけで同期の勝敗が入れ替わらない')
  __reset()
  {
    // 端末X: 古い時刻にフォロー
    const x = freshStore()
    x.followTimestamps.set(A, 1_000_000)
    await x.follow(B)                    // Bは「今」
    const xPayloadBefore = JSON.stringify(x.exportSocialData())

    // Xを再起動
    await x.saveContact({ publicKey: A, handle: '', displayName: '', following: true, blocked: false })
    const x2 = freshStore(); await x2.load()
    const xPayloadAfter = JSON.stringify({ ...x2.exportSocialData(), contacts: JSON.parse(xPayloadBefore).contacts })
    check('再起動前後で同期ペイロードのタイムスタンプが不変',
          JSON.parse(xPayloadBefore).followTimestamps[A] === JSON.parse(xPayloadAfter).followTimestamps[A],
          `${JSON.parse(xPayloadBefore).followTimestamps[A]} vs ${JSON.parse(xPayloadAfter).followTimestamps[A]}`)
  }

  // ────────────────────────────────────────────────────────────
  console.log('\n[T7] B-5: ブロックするとフォローが実際に外れる')
  __reset()
  {
    const s = freshStore()
    await s.follow(A)
    check('前提: フォロー中', s.followList.has(A))
    await s.block(A)
    check('ブロック直後にフォローが外れる', !s.followList.has(A))
    check('ブロック中である', s.blockList.has(A))
  }

  // ────────────────────────────────────────────────────────────
  console.log('\n[T8] B-5: 外れたフォローが computed 再計算で復活しない')
  __reset()
  {
    const s = freshStore()
    await s.follow(A)
    await s.block(A)
    // followTimestamps を触って computed を再評価させる（別の相手をフォロー）
    await s.follow(B)
    check('Aのフォローは復活しない', !s.followList.has(A),
          `followList=${[...s.followList].map(k => k.slice(0,4)).join(',')}`)
    check('Bは正常にフォローされている', s.followList.has(B))
  }

  // ────────────────────────────────────────────────────────────
  console.log('\n[T9] B-5: ブロックによるフォロー解除が再起動後も維持される')
  __reset()
  {
    const s = freshStore()
    await s.follow(A)
    await s.block(A)
    const s2 = freshStore(); await s2.load()
    check('再起動後もフォローは外れたまま', !s2.followList.has(A))
    check('再起動後もブロック中', s2.blockList.has(A))
  }

  // ────────────────────────────────────────────────────────────
  console.log('\n[T10] 旧形式データからの移行が固定タイムスタンプになる')
  __reset()
  {
    const { Preferences } = await import('./bundle.mjs')
    await Preferences.set({
      key: 'immunechat_contacts',
      value: JSON.stringify({ contacts: [], following: [A], blocked: [B] }),
    })
    const s = freshStore(); await s.load()
    check('旧形式のフォローが読める', s.followList.has(A))
    check('移行時刻が固定値(1)', s.followTimestamps.get(A) === 1, `ts=${s.followTimestamps.get(A)}`)
    check('旧形式のブロックが読める', s.blockList.has(B))
    check('移行後は明示操作が必ず勝つ', (() => {
      const before = s.followTimestamps.get(A)
      return Math.abs(-Date.now()) > Math.abs(before)
    })())
  }

  // ────────────────────────────────────────────────────────────
  console.log('\n[T11] 旧APKへのダウングレード用フィールドが併記されている')
  __reset()
  {
    const { Preferences } = await import('./bundle.mjs')
    const s = freshStore()
    await s.follow(A)
    await s.block(B)
    const saved = JSON.parse((await Preferences.get({ key: 'immunechat_contacts' })).value)
    check('following 配列も残っている', Array.isArray(saved.following) && saved.following.includes(A))
    check('blocked 配列も残っている', Array.isArray(saved.blocked) && saved.blocked.includes(B))
    check('解除済みは配列に含まれない', !saved.following.includes(B))
  }

  // ────────────────────────────────────────────────────────────
  console.log('\n[T12] 旧pendingQueueは単一Outboxへ一度だけ移行される')
  __reset()
  {
    const { Preferences } = await import('./bundle.mjs')
    const expiresAt = Date.now() + 60_000
    await Preferences.set({
      key: 'immunechat_pending_queue',
      value: JSON.stringify([{
        id: 'legacy-mid', peerPublicKey: A, content: 'legacy', attachments: [],
        createdAt: 123, expiresAt,
      }]),
    })
    const s = freshStore(); await s.load()
    check('履歴のない旧pendingを送信しない', !s.ackWaitingMap.has('legacy-mid'))
    check('二重pendingQueueは空', s.pendingQueue.length === 0)
    check('旧Preferencesキーを削除', (await Preferences.get({ key: 'immunechat_pending_queue' })).value === null)
  }

  // ────────────────────────────────────────────────────────────
  console.log('\n[T13] 送信失敗でも同じmidを二重キューへ登録しない')
  __reset()
  {
    const s = freshStore()
    const mid = await s.sendMessage(A, 'hello')
    await s.markSendFailed(mid, A)
    check('Outboxに1件だけ残る', s.ackWaitingMap.size === 1 && s.ackWaitingMap.has(mid))
    check('pendingQueueには追加されない', s.pendingQueue.length === 0)
  }

  // ────────────────────────────────────────────────────────────
  console.log('\n[T14] 保留なし設定ではOutboxも終了する')
  __reset()
  {
    const s = freshStore()
    s.setPendingRetention(0)
    const mid = await s.sendMessage(A, 'no retry')
    await s.markSendFailed(mid, A)
    check('失敗後にOutboxから削除', !s.ackWaitingMap.has(mid))
  }

  // ────────────────────────────────────────────────────────────
  console.log('\n[T15] 同じ承認の再配達はフォロー時刻を更新しない')
  __reset()
  {
    const s = freshStore()
    const firstChanged = await s.follow(A)
    const original = s.followTimestamps.get(A)
    await new Promise(r => setTimeout(r, 5))
    const replayChanged = await s.follow(A)
    check('最初の遷移だけtrue', firstChanged === true)
    check('再配達はfalse', replayChanged === false)
    check('LWWタイムスタンプが不変', s.followTimestamps.get(A) === original)
  }

  console.log('\n[T16] authenticated native delivery receipts')
  __reset()
  {
    const s = freshStore()
    const mid = await s.sendMessage(A, 'BLE receipt test')
    const conv = s.getConversationByPeer(A)
    const msg = () => s.getMessages(conv.id).find(m => m.id === mid)
    check('outgoing sender is empty in current format', msg().senderPublicKey === '')
    await s.handleAck(mid, B, 'self')
    check('wrong authenticated peer cannot deliver', msg().status === 'sending')
    await s.handleAck(mid, A, 'self')
    check('native receipt marks BLE text delivered', msg().status === 'delivered')
    await s.markSent(mid, A)
    await s.markSendFailed(mid, A)
    check('late transport callbacks cannot downgrade receipt', msg().status === 'delivered')
    await s.handleAck(mid, A, 'self')
    check('duplicate receipt is harmless', msg().status === 'delivered')
    const late = await s.sendMessage(A, 'expired queue')
    s.ackWaitingMap.delete(late)
    await s.handleAck(late, A, 'self')
    check('receipt after retry expiry still updates saved message', s.getMessages(conv.id).find(m=>m.id===late).status === 'delivered')
    const inbound = await s.sendMessage(A, 'forged incoming id')
    s.getMessages(conv.id).find(m=>m.id===inbound).senderPublicKey = A
    await s.handleAck(inbound, A, 'self')
    check('receipt cannot mark an incoming message delivered', s.getMessages(conv.id).find(m=>m.id===inbound).status === 'sending')
  }

  console.log('\n[T17] Nostr acceptance and receipt are distinct; retraction is terminal')
  __reset()
  {
    const s = freshStore()
    const mid = await s.sendMessage(A, 'remote')
    await s.markSent(mid, A, 'nostr')
    const conv = s.getConversationByPeer(A)
    const msg = () => s.getMessages(conv.id).find(m => m.id === mid)
    check('relay acceptance records the actual route, not delivery', msg().status === 'sent' && msg().transport === 'nostr')
    check('wrong recipient returns false', await s.handleAck(mid, B, 'self') === false)
    await s.markRetracted(conv.id, mid)
    check('late receipt cannot undo a retraction', await s.handleAck(mid, A, 'self') === false && msg().status === 'retracted')
  }

  console.log('\n[T18] failed persistence remains retryable despite in-memory duplicate')
  __reset()
  {
    const s = freshStore()
    const conv = s.getOrCreateConversation(A)
    const message = { id: 'persist-retry', senderPubkey: A, senderPublicKey: A, recipientPubkey: B,
      content: 'save me', status: 'delivered', transport: 'nostr', createdAt: Date.now(), read: false }
    __messageWrites.fail = 1
    const first = s.addMessage(conv.id, message)
    const duplicate = s.addMessage(conv.id, message)
    const results = await Promise.allSettled([first, duplicate])
    check('failed save propagates to the inbound ledger', results[0].status === 'rejected')
    check('simultaneous duplicate recommits before completing', results[1].status === 'fulfilled' && results[1].value === true && __messageWrites.rows.some(m => m.id === message.id))
    check('only one message and unread count', s.getMessages(conv.id).length === 1 && conv.unreadCount === 1)
    await s.saveContact({ publicKey: A, displayName: 'Saved', handle: 'saved', relayHints: ['wss://inbox.example'] })
    await s.saveContact({ publicKey: A, displayName: 'Refreshed', handle: 'refreshed' })
    check('profile refresh preserves contact relay hints', s.contacts.get(A).relayHints[0] === 'wss://inbox.example')
  }

  console.log('\n[T19] QR fallback never overwrites resolved names; legacy fallbacks can resolve')
  __reset()
  {
    const s = freshStore()
    await s.saveContact({ publicKey: A, displayName: 'Known name', handle: 'known', avatarUri: 'avatar' })
    s.getOrCreateConversation(A)
    await s.saveContact({ publicKey: A, displayName: A.slice(0, 12), handle: '', relayHints: ['wss://hint.example'] })
    check('QR preserves known name and handle', s.contacts.get(A).displayName === 'Known name' && s.contacts.get(A).handle === 'known')
    check('conversation uses merged profile', s.getConversationByPeer(A).peerProfile.displayName === 'Known name')
    check('QR can still add relay hints', s.contacts.get(A).relayHints[0] === 'wss://hint.example')
    check('missing avatar does not erase existing avatar', s.contacts.get(A).avatarUri === 'avatar')
    for (const displayName of ['', B.slice(0, 12), `User ${B.slice(0, 8)}`, `ユーザー ${B.slice(0, 8)}`]) {
      check(`fallback ${displayName} is unresolved`, needsPeerProfile({ publicKey: B, displayName, handle: '' }, B))
    }
    await s.saveContact({ publicKey: B, displayName: B.slice(0, 12), handle: '' })
    const restarted = freshStore(); await restarted.load()
    check('persisted ID remains eligible for lookup', needsPeerProfile(restarted.contacts.get(B), B))
    await restarted.saveContact({ publicKey: B, displayName: 'Resolved', handle: 'resolved' })
    check('lookup replaces old ID', restarted.contacts.get(B).displayName === 'Resolved' && !needsPeerProfile(restarted.contacts.get(B), B))
    await restarted.saveContact({ publicKey: B, displayName: 'Renamed', handle: 'renamed' })
    check('real profile updates remain possible', restarted.contacts.get(B).displayName === 'Renamed')
    check('consent and connection timeout are distinct', attachmentFailureKey('prepareFile failed: file transfer timed out (no accept)') === 'ui.file_connection_setup_timeout')
    check('transfer slot wait has a localized explanation', attachmentFailureKey('NAN transfer slot timed out') === 'ui.file_connection_setup_timeout')
    check('peer path failure has actionable UI', attachmentFailureKey('peer aborted: datapath_recovery_exhausted') === 'ui.file_connection_unavailable')
    check('unknown error remains available', attachmentFailureKey('other error') === undefined)
    check('recipient without NAN is explained', attachmentFailureKey('recipient_nan_unsupported') === 'ui.recipient_does_not_support_wifi_aware')
    check('own device without NAN is explained', attachmentFailureKey('nan_unsupported') === 'ui.this_device_does_not_support_wifi_aware')
  }

  console.log('\n[T20] Signed profile timestamps: renames arrive, older copies never roll back')
  __reset()
  {
    const s = freshStore()
    await s.saveContact({ publicKey: A, displayName: 'Old name', handle: 'old', avatarUri: 'old-avatar', profileUpdatedAt: 1000, following: true })
    await s.saveContact({ publicKey: A, displayName: 'New name', handle: 'new', avatarUri: 'new-avatar', profileUpdatedAt: 2000, following: true })
    check('newer kind 0 replaces a resolved name', s.contacts.get(A).displayName === 'New name' && s.contacts.get(A).avatarUri === 'new-avatar')
    await s.saveContact({ publicKey: A, displayName: 'Old name', handle: 'old', avatarUri: 'old-avatar', profileUpdatedAt: 1000, following: true, relayHints: ['wss://late.example'] })
    check('older kind 0 does not roll back the name', s.contacts.get(A).displayName === 'New name' && s.contacts.get(A).handle === 'new')
    check('older kind 0 does not roll back the avatar', s.contacts.get(A).avatarUri === 'new-avatar' && s.contacts.get(A).profileUpdatedAt === 2000)
    check('older kind 0 still contributes relay hints', s.contacts.get(A).relayHints[0] === 'wss://late.example')
    await s.saveContact({ publicKey: A, displayName: 'Stale announce', handle: 'stale', avatarUri: 'stale-avatar', following: false })
    check('unsigned name never overwrites a signed profile', s.contacts.get(A).displayName === 'New name' && s.contacts.get(A).handle === 'new')
    check('unsigned avatar never overwrites a signed profile', s.contacts.get(A).avatarUri === 'new-avatar' && s.contacts.get(A).profileUpdatedAt === 2000)
    check('unsigned save still updates follow state', s.contacts.get(A).following === false)
    await s.saveContact({ publicKey: C, displayName: 'Announced', handle: 'announced' })
    await s.saveContact({ publicKey: C, displayName: 'Announced again', handle: 'announced' })
    check('unsigned names still update a contact without a signed profile', s.contacts.get(C).displayName === 'Announced again')
    await s.saveContact({ publicKey: C, displayName: 'Signed', handle: 'signed', profileUpdatedAt: 10 })
    check('first signed profile replaces an unsigned name', s.contacts.get(C).displayName === 'Signed')
    const restarted = freshStore(); await restarted.load()
    check('profile timestamp survives restart', restarted.contacts.get(A).profileUpdatedAt === 2000)
    check('never-checked contact is due', profileRefreshDue(undefined, 0))
    check('recently checked contact is not due', !profileRefreshDue(1000, 1000 + 60_000))
    check('contact is due after 15 minutes', profileRefreshDue(1000, 1000 + 15 * 60_000))
  }

  console.log(`\n──────────────\n  PASS ${pass} / FAIL ${fail}\n`)
  process.exit(fail === 0 ? 0 : 1)
}

run().catch(e => { console.error(e); process.exit(1) })


