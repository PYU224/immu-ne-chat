import { setOutgoingMessageGuard } from '@/services/sendLifecycle'
import { cancelNativeText } from '@/services/nativeLocal'
import { receivedFiles } from '@/services/receivedFiles'
import { compareMessages, messageTime, orderedMessages } from '@/services/messageOrder'
import { acceptsAttachmentUpdate } from '@/services/attachmentCancellation'
/**
 * stores/conversations.ts
 * 会話・メッセージ管理ストア
 * - メッセージのローカル保存（Preferences + 将来的にSQLite）
 * - Markdown/HTMLエクスポート
 * - フォロー/ブロックリスト
 */

import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { Preferences } from '@capacitor/preferences'
import { Filesystem, Directory, Encoding } from '@capacitor/filesystem'
import { marked } from 'marked'
import type { Attachment, Conversation, Message, PeerProfile, ExportFormat } from '@/types'
import { transportPolicy } from '@/services/transportPolicy'
import { nostrService } from '@/services/nostrService'
import { connectionLedger } from '@/services/connectionLedger'
import { mergePeerProfile } from '@/services/peerProfile'
import { bleService } from '@/services/bleService'
import { isAttachmentContent } from '@/services/localPayloadPolicy'
import { transportSend } from '@/composables/useTransport'
import { useSettingsStore } from '@/stores/settings'
import {
  loadConversations as storageLoadConversations,
  saveConversations as storageSaveConversations,
  loadMessages as storageLoadMessages,
  saveMessages as storageSaveMessages,
  historyIncomplete as storageHistoryIncomplete,
} from '@/services/storage'
import { debugLogger } from '@/services/debugLogger'

const CONVERSATIONS_KEY = 'immunechat_conversations'
const CONTACTS_KEY = 'immunechat_contacts'
const PENDING_QUEUE_KEY = 'immunechat_pending_queue'
const PENDING_TTL_MS = 24 * 60 * 60 * 1000  // デフォルト24時間
// App.vue等から設定値を注入できるようにする
let _pendingRetentionMs = PENDING_TTL_MS
const ACK_WAITING_KEY = 'immunechat_ack_waiting'
const ACK_TTL_MS = 3 * 60 * 60 * 1000  // 3時間（BLE配達確認待ち）

/**
 * 旧形式(`following`/`blocked` の配列)からタイムスタンプ形式へ移行するときに
 * 使う固定時刻。
 *
 * ここを `Date.now()` にしてはいけない。移行は各端末で別々の時刻に走るため、
 * 「同じ相手を同じようにフォローしている2台」が違うタイムスタンプを持つ
 * ことになり、importSocialData() のLWW(絶対値が大きい方が勝つ)で
 * **後に起動した端末が常に勝つ**。同期のたびに勝者が入れ替わる。
 *
 * 全端末が同じ固定値を入れれば移行直後は完全に同点になり、以降の実際の
 * 操作(follow/unfollow)だけが差を作る。値が小さいのは「移行データより
 * 明示的な操作を常に優先する」ため。
 */
const LEGACY_SOCIAL_TS = 1

export const useConversationsStore = defineStore('conversations', () => {
  let lastCreatedAt = 0
  const conversations = ref<Map<string, Conversation>>(new Map())
  // 配送Outbox（msgId → 送信内容・最終試行時刻・期限）。
  // 旧pendingQueueとACK待ちを別々に持つと同じmidが二重送信されるため、
  // ACK_WAITING_KEYを唯一の正本として扱う。
  const ackWaitingMap = ref<Map<string, {
    peerPublicKey: string; content: string; attachments: any[];
    sentAt: number; expiresAt: number; pendingRetry?: boolean; nostrRetryAt?: number; nostrFailures?: number;
    /** Nostr re-publications of a relay-accepted text still awaiting the peer's receipt. */
    unackedRetries?: number;
  }>>(new Map())

  const pendingQueue = ref<Array<{
    id: string; peerPublicKey: string; content: string; attachments: any[];
    createdAt: number; expiresAt: number;
  }>>([])
  const messages = ref<Map<string, Message[]>>(new Map())
  const contacts = ref<Map<string, PeerProfile>>(new Map())
  // フォロー・ブロックはタイムスタンプMap（LWW: Last Write Wins同期用）
  // value = updatedAt（ms）。値が正=フォロー中/ブロック中、負=解除済み
  const followTimestamps = ref<Map<string, number>>(new Map())
  const blockTimestamps = ref<Map<string, number>>(new Map())
  // 後方互換: SetビューはComputedで提供
  const followList = computed<Set<string>>(() => new Set([...followTimestamps.value.entries()].filter(([, ts]) => ts > 0).map(([k]) => k)))
  const blockList = computed(() => new Set([...blockTimestamps.value.entries()].filter(([, ts]) => ts > 0).map(([k]) => k)))

  const deletingPeers = new Set<string>()
  // Read the current store at every asynchronous transport boundary.
  setOutgoingMessageGuard((peer, mid) => {
    if (deletingPeers.has(peer)) return false
    const conv = getConversationByPeer(peer)
    const msg = conv && messages.value.get(conv.id)?.find(m => m.id === mid)
    return !!msg && (msg.recipientPublicKey ?? msg.recipientPubkey) === peer
      && ['pending', 'sending', 'sent'].includes(msg.status)
  })

  // ---------- 初期化 ----------

  async function load() {
    // 会話リストを復元(SQLite。旧Preferencesキーからの移行も内部で処理)
    const convArr = await storageLoadConversations()
    convArr.forEach((c) => conversations.value.set(c.id, c))
    // 旧・店独自キー(immunechat_conversations)からの一回限りの取り込み
    await _migrateLegacyStoreKeys()

    // 連絡先・フォロー・ブロックを復元
    const { value: contactValue } = await Preferences.get({ key: CONTACTS_KEY })
    if (contactValue) {
      const data = JSON.parse(contactValue)
      data.contacts?.forEach((p: PeerProfile) => contacts.value.set(p.publicKey, p))
      // タイムスタンプ形式（新形式）
      if (data.followTimestamps) {
        Object.entries(data.followTimestamps).forEach(([k, ts]) => followTimestamps.value.set(k, ts as number))
      } else {
        // 旧形式からの移行 — 時刻は LEGACY_SOCIAL_TS 固定(理由は定数の定義箇所)
        data.following?.forEach((k: string) => followTimestamps.value.set(k, LEGACY_SOCIAL_TS))
      }
      if (data.blockTimestamps) {
        Object.entries(data.blockTimestamps).forEach(([k, ts]) => blockTimestamps.value.set(k, ts as number))
      } else {
        data.blocked?.forEach((k: string) => blockTimestamps.value.set(k, LEGACY_SOCIAL_TS))
      }
    }

    // 無効な会話（pubkeyが空・未定義・peer_xxx形式）を除去
    const invalidIds: string[] = []
    for (const [id, conv] of conversations.value.entries()) {
      const pubkey = conv.peerPublicKey ?? conv.peerPubkey
      const isInvalid = !pubkey
        || pubkey === 'undefined'
        || pubkey.length < 8
        || pubkey.startsWith('peer_')  // WiFi Aware未解決ピアID
        || !/^[0-9a-f]+$/.test(pubkey) // 16進文字以外
      if (isInvalid) {
        invalidIds.push(id)
      }
    }
    for (const id of invalidIds) {
      conversations.value.delete(id)
      await storageSaveMessages(id, [])  // 空保存でSQLite側の当該行も掃除
      await Preferences.remove({ key: `msgs_${id}` })  // 旧キーの掃除
    }
    if (invalidIds.length > 0) await _saveConversations()

    debugLogger.info('APP', `load() followList restored`, `count=${followList.value.size} keys=[${Array.from(followList.value).map((k: string)=>k.slice(0,8)).join(',')}]`)
    // 配送Outboxを復元
    await _loadAckWaiting()
    // 旧pendingQueueを一度だけOutboxへ移行する。以後は二重キューを作らない。
    const { value: queueValue } = await Preferences.get({ key: PENDING_QUEUE_KEY })
    if (queueValue) {
      const now = Date.now()
      const allQueued = JSON.parse(queueValue) as Array<any>
      let migrated = 0
      for (const item of allQueued) {
        if (!item?.id || !item?.peerPublicKey || item.expiresAt <= now) continue
        if (!ackWaitingMap.value.has(item.id)) {
          ackWaitingMap.value.set(item.id, {
            peerPublicKey: item.peerPublicKey,
            content: item.content ?? '',
            attachments: item.attachments ?? [],
            sentAt: item.createdAt ?? 0,
            expiresAt: item.expiresAt,
          })
          migrated++
        }
      }
      pendingQueue.value = []
      await _saveAckWaiting()
      await Preferences.remove({ key: PENDING_QUEUE_KEY })
      debugLogger.info('APP', `legacy pendingQueue migrated to outbox: ${migrated} msgs`)
    }
    // 各会話のメッセージを復元(SQLite)
    for (const conv of conversations.value.values()) {
      const msgs = await storageLoadMessages(conv.id)
      if (msgs.length > 0) {
        const ordered = orderedMessages(msgs)
        messages.value.set(conv.id, ordered)
        conv.lastMessage = ordered[ordered.length - 1]
        conv.updatedAt = conv.lastMessage.createdAt
        // Repair existing out-of-order history without changing receipts/read state.
        if (JSON.stringify(ordered) !== JSON.stringify(msgs)) await _saveMessages(conv.id, ordered)
      }
    }
    await expirePendingMessages()
    // A persisted 'sending' entry has no live sender after process restart.
    // Legacy alpha.21 entries gain pendingRetry from the durable message state.
    for (const [id, entry] of ackWaitingMap.value) {
      const conv = getConversationByPeer(entry.peerPublicKey)
      const msg = conv && messages.value.get(conv.id)?.find(m => m.id === id)
      if (msg?.status === 'pending' || msg?.status === 'sending') {
        entry.pendingRetry = true
        if (msg.status === 'sending') {
          msg.status = 'pending'
          await _saveMessages(conv!.id, messages.value.get(conv!.id)!)
        }
      } else if (!msg ? !storageHistoryIncomplete() : ['delivered', 'retracted', 'cancelled', 'failed'].includes(msg.status)) {
        ackWaitingMap.value.delete(id)
      }
    }
    await _saveAckWaiting()
    await _saveConversations()
    await reconcileReceivedFiles().catch(e => debugLogger.warn('APP', 'received_files_reconcile_failed', String(e)))
  }

  /** 店独自の旧Preferencesキー(immunechat_conversations / msgs_<id>)を
   * storage(SQLite)へ一回だけ取り込む。取り込み後は旧キーを削除。
   * storage.ts側の移行(conversations / messages: プレフィックス)とは別系統。 */
  async function _migrateLegacyStoreKeys() {
    try {
      const { value: convValue } = await Preferences.get({ key: CONVERSATIONS_KEY })
      if (!convValue) return
      const arr: Conversation[] = JSON.parse(convValue)
      for (const c of arr) {
        if (!conversations.value.has(c.id)) conversations.value.set(c.id, c)
        const { value: msgValue } = await Preferences.get({ key: `msgs_${c.id}` })
        if (msgValue) {
          const msgs: Message[] = JSON.parse(msgValue)
          await storageSaveMessages(c.id, msgs)
          messages.value.set(c.id, msgs)
        }
      }
      await storageSaveConversations(Array.from(conversations.value.values()))
      // 取り込み完了 → 旧キー削除
      for (const c of arr) await Preferences.remove({ key: `msgs_${c.id}` })
      await Preferences.remove({ key: CONVERSATIONS_KEY })
      debugLogger.success('DB', `店独自キー移行完了: 会話${arr.length}件`)
    } catch (e) {
      debugLogger.warn('DB', `店独自キー移行スキップ: ${e}`)
    }
  }

  // ---------- 会話 ----------

  /** 会話を取得（存在しない場合はnullを返す） */
  function getConversationByPeer(peerPublicKey: string): Conversation | null {
    return Array.from(conversations.value.values()).find((c: Conversation) => c.peerPublicKey === peerPublicKey) ?? null
  }

  function getOrCreateConversation(peerPublicKey: string): Conversation {
    // 既存の会話を探す
    for (const conv of conversations.value.values()) {
      if (conv.peerPublicKey === peerPublicKey) return conv
    }

    const conv: Conversation = {
      id: `conv_${peerPublicKey}`,
      peerPubkey: peerPublicKey,
      peerPublicKey,
      peerProfile: contacts.value.get(peerPublicKey) ?? null,
      lastMessage: undefined,
      unreadCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    conversations.value.set(conv.id, conv)
    _saveConversations()
    return conv
  }

  function getConversationsSorted(): Conversation[] {
    return Array.from(conversations.value.values())
      .filter((c) => {
        const key = c.peerPublicKey ?? c.peerPubkey ?? ''
        // 不正な会話（pubkeyが64文字hexでない、またはブロック済み）を除外
        return /^[0-9a-f]{64}$/.test(key) && (blockTimestamps.value.get(key) ?? 0) <= 0
      })
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  // ---------- メッセージ ----------

  const messageWrites = new Map<string, Promise<unknown>>()
  const messageSaveTails = new Map<string, Promise<void>>()
  let conversationSaveTail: Promise<void> = Promise.resolve()
  const uncommittedMessages = new Set<string>()
  async function addMessage(conversationId: string, message: Message): Promise<boolean> {
    const previous = messageWrites.get(conversationId) ?? Promise.resolve()
    const write = previous.catch(() => {}).then(() => addMessageCommitted(conversationId, message))
    messageWrites.set(conversationId, write)
    try { return await write }
    finally { if (messageWrites.get(conversationId) === write) messageWrites.delete(conversationId) }
  }

  async function addMessageCommitted(conversationId: string, message: Message): Promise<boolean> {
    if (!conversations.value.has(conversationId)) {
      const peer = message.senderPublicKey || message.senderPubkey || message.recipientPublicKey || message.recipientPubkey
      if (!peer || conversationId !== `conv_${peer}`) throw new Error('conversation no longer exists')
      getOrCreateConversation(peer)
    }
    const list = messages.value.get(conversationId) ?? []
    // 重複チェック（Nostr event.idまたはローカルmsg_id）
    if (list.some(m => m.id === message.id)) {
      debugLogger.info('DIAG', 'message_duplicate_in_memory', JSON.stringify({ messageId: debugLogger.diagnosticId(message.id) }))
      // A previous write may have failed after updating memory. Recommit before ACK.
      await _saveMessages(conversationId, list)
      await _saveConversations()
      // A failed first save has not emitted its notification yet.
      return uncommittedMessages.delete(`${conversationId}:${message.id}`)
    }
    // 既存配列をmutateするのではなく新しい配列を作ってsetする。
    // Vueのreactive Mapは.set()で確実にトリガーされるが、配列を使い回すと
    // 「配列の中身は変わったがMapのキー自体は同じオブジェクト参照のまま」になり、
    // 実装や環境によっては変更検知が遅延・欠落する余地がある。
    // 新規配列への差し替えにしておけば、これに依存するcomputed/watch
    // （チャット画面の新着メッセージ自動スクロールなど）が確実に再評価される。
    message = { ...message, createdAt: messageTime(message.id, message.createdAt, 0) }
    const nextList = [...list, message].sort(compareMessages)
    messages.value.set(conversationId, nextList)

    // 会話のlastMessageとupdatedAtを更新
    const conv = conversations.value.get(conversationId)
    if (conv) {
      conv.lastMessage = nextList[nextList.length - 1]
      conv.updatedAt = conv.lastMessage.createdAt
      if (!message.read && message.senderPublicKey !== conv.peerPublicKey) {
        // 自分が送ったメッセージは既読扱い
      } else if (!message.read) {
        conv.unreadCount++
      }
    }

    const commitKey = `${conversationId}:${message.id}`
    uncommittedMessages.add(commitKey)
    debugLogger.info('DIAG', 'message_save_started', JSON.stringify({ messageId: debugLogger.diagnosticId(message.id) }))
    try {
      await _saveMessages(conversationId, nextList)
      await _saveConversations()
      uncommittedMessages.delete(commitKey)
      debugLogger.info('DIAG', 'message_save_completed', JSON.stringify({ messageId: debugLogger.diagnosticId(message.id) }))
    } catch (e) {
      debugLogger.error('DIAG', 'message_save_failed', JSON.stringify({ messageId: debugLogger.diagnosticId(message.id) }))
      throw e
    }
    return true // 新規追加
  }

  /** Reconcile on startup and after imports/deletion, including a crash after unlink. */
  async function reconcileReceivedFiles() {
    const paths = [...messages.value.values()].flatMap(list => list.flatMap(m =>
      (m.attachments ?? []).filter(a => !a.sourceUri && !a.localDeleted && a.localPath).map(a => a.localPath)))
    const missing = new Set(await receivedFiles.missing(paths))
    if (!missing.size) return
    for (const [id, list] of messages.value) {
      let changed = false
      for (const message of list) for (const att of message.attachments ?? []) {
        if (!att.sourceUri && missing.has(att.localPath)) {
          att.localDeleted = true
          att.localPath = ''
          att.contentUri = undefined
          att.uri = undefined
          changed = true
        }
      }
      if (changed) await _saveMessages(id, list)
    }
    await _saveConversations()
  }

  function parseFileContent(content: string): { name: string; mimeType: string; data: string } | null {
    try {
      const prefix = content.startsWith('__IMG__') ? '__IMG__' : content.startsWith('__FILE__') ? '__FILE__' : null
      if (!prefix) return null
      const obj = JSON.parse(content.slice(prefix.length))
      // uri は "data:mime;base64,XXXX" 形式
      const uri: string = obj.uri ?? ''
      const base64 = uri.includes(',') ? uri.split(',')[1] : uri
      return { name: obj.name ?? 'file', mimeType: obj.mimeType ?? 'application/octet-stream', data: base64 }
    } catch { return null }
  }

  async function markRetracted(conversationId: string, messageId: string) {
    const list = messages.value.get(conversationId) ?? []
    const target = list.find(m => m.id === messageId)
    if (target) {
      target.content = '(このメッセージは取り消されました)'
      target.status = 'retracted' as any
      await _saveMessages(conversationId, list)
      debugLogger.success('APP', `markRetracted: ${messageId.slice(0, 16)}`)
    }
  }

  async function markAsRead(conversationId: string) {
    const list = messages.value.get(conversationId) ?? []
    list.forEach((m) => (m.read = true))
    const conv = conversations.value.get(conversationId)
    if (conv) conv.unreadCount = 0
    await _saveMessages(conversationId, list)
    await _saveConversations()
  }

  function getMessages(conversationId: string): Message[] {
    return messages.value.get(conversationId) ?? []
  }

  // ---------- 送信 ----------

  async function sendMessage(
    peerPublicKey: string,
    content: string,
    attachments = [],
  ): Promise<string> {
    if (!peerPublicKey || peerPublicKey.length < 16) {
      debugLogger.error('APP', 'sendMessage: invalid peerPublicKey', `value="${peerPublicKey}"`)
      return ''
    }
    const conv = getOrCreateConversation(peerPublicKey)
    const createdAt = Math.max(Date.now(), lastCreatedAt + 1)
    lastCreatedAt = createdAt
    const messageId = `msg_${createdAt}_${Math.random().toString(36).slice(2)}`

    // ── 保存のみ（実際の送信は useTransport.sendMessage が担当） ──
    // transport: 初期値は 'ble' だが、送信完了後に呼び出し元が更新する
    const bleAddress = bleService.getDeviceAddressByPubkey(peerPublicKey)
    const initialTransport: 'ble' | 'nostr' = bleAddress ? 'ble' : 'nostr'

    const message: Message = {
      id: messageId,
      senderPubkey: '',
      senderPublicKey: '',
      recipientPubkey: peerPublicKey,
      recipientPublicKey: peerPublicKey,
      conversationId: conv.id,
      content,
      attachments,
      read: true,
      status: 'sending',
      transport: initialTransport,
      createdAt,
    }

    await addMessage(conv.id, message)
    await _saveMessages(conv.id, messages.value.get(conv.id) ?? [])

    if (deletingPeers.has(peerPublicKey) || !conversations.value.has(conv.id) || messages.value.get(conv.id)?.find(m => m.id === messageId)?.status === 'cancelled') return messageId

    // Preserve every unexpired entry: a sixth offline message must not evict the first.
    const now = Date.now()
    ackWaitingMap.value.set(messageId, {
      peerPublicKey, content, attachments,
      sentAt: now, expiresAt: now + ACK_TTL_MS,
    })
    await _saveAckWaiting()

    return messageId
  }

  /**
   * Phase 2添付のローカル表示を作る。本文は表示用の短いメタデータだけで、
   * ファイル本体はcontent:// URIに残すためPreferences/SQLiteへBase64を保存しない。
   */
  async function createAttachmentMessage(
    peerPublicKey: string,
    attachment: Attachment,
  ): Promise<string> {
    if (!peerPublicKey || peerPublicKey.length < 16) return ''
    const conv = getOrCreateConversation(peerPublicKey)
    const messageId = attachment.transferId || `msg_${Date.now()}_${Math.random().toString(36).slice(2)}`
    attachment.transferId = messageId
    const message: Message = {
      id: messageId,
      senderPubkey: '',
      senderPublicKey: '',
      recipientPubkey: peerPublicKey,
      recipientPublicKey: peerPublicKey,
      conversationId: conv.id,
      content: `📎 ${attachment.fileName}`,
      attachments: [attachment],
      read: true,
      status: 'sending',
      transport: 'wifiaware',
      createdAt: Date.now(),
    }
    await addMessage(conv.id, message)
    return messageId
  }

  /** gidで送受信メッセージを探し、進捗・確定パス・失敗理由を永続化する。 */
  async function updateAttachmentTransfer(
    transferId: string,
    patch: Partial<Attachment>,
    messageStatus?: Message['status'],
  ): Promise<boolean> {
    for (const [conversationId, list] of messages.value.entries()) {
      const index = list.findIndex(msg =>
        msg.id === transferId || msg.attachments?.some(att => att.transferId === transferId))
      if (index < 0) continue
      const current = list[index]
      const target = current.attachments?.find(att => att.transferId === transferId || current.id === transferId)
      if (target?.localDeleted) return true
      if (target && !acceptsAttachmentUpdate(target.transferState, patch.transferState)) return true
      const nextAttachments = (current.attachments ?? []).map(att =>
        att.transferId === transferId || current.id === transferId ? { ...att, ...patch } : att)
      const updated = {
        ...current,
        attachments: nextAttachments,
        status: messageStatus ?? current.status,
      }
      const nextList = [...list]
      nextList[index] = updated
      messages.value.set(conversationId, nextList)
      const conv = conversations.value.get(conversationId)
      if (conv?.lastMessage?.id === current.id) conv.lastMessage = updated
      await _saveMessages(conversationId, nextList)
      await _saveConversations()
      return true
    }
    return false
  }


  let ackSaveTail: Promise<void> = Promise.resolve()
  async function _saveAckWaiting() {
    const obj: Record<string, any> = {}
    ackWaitingMap.value.forEach((v, k) => { obj[k] = v })
    const value = JSON.stringify(obj)
    const saving = ackSaveTail.catch(() => {}).then(() => Preferences.set({ key: ACK_WAITING_KEY, value }))
    ackSaveTail = saving
    await saving
  }

  async function _loadAckWaiting() {
    const { value } = await Preferences.get({ key: ACK_WAITING_KEY })
    if (!value) return
    try { ackWaitingMap.value = new Map(Object.entries(JSON.parse(value))) }
    catch { debugLogger.warn('APP', 'invalid outbox state') }
  }

  async function expirePendingMessages() {
    const now = Date.now()
    let changed = false
    for (const [id, entry] of ackWaitingMap.value) {
      if (entry.expiresAt > now) continue
      const conv = getConversationByPeer(entry.peerPublicKey)
      const list = conv && messages.value.get(conv.id)
      const msg = list?.find(m => m.id === id)
      if (conv && msg && ['pending', 'sending', 'sent'].includes(msg.status)) {
        msg.status = 'failed'
        await _saveMessages(conv.id, list!)
      }
      // Do not delete a new manual retry installed while persistence yielded.
      if (ackWaitingMap.value.get(id) === entry) ackWaitingMap.value.delete(id)
      changed = true
    }
    if (changed) await _saveAckWaiting()
  }

  /**
   * ACK受信処理（BleMeshPlugin から MSG_ACK を受け取ったときに呼ぶ）
   * @param ackedMsgId 元メッセージのID（MeshMessage.payload に入っている）
   */
  async function handleAck(ackedMsgId: string, authenticatedPeer?: string, selfPubkey?: string) {
    const messageId = debugLogger.diagnosticId(ackedMsgId)
    function rejected(reason: string) {
      debugLogger.info('DIAG', 'delivery_ack_ignored', JSON.stringify({ messageId, reason }))
      return false
    }
    const entry = ackWaitingMap.value.get(ackedMsgId)
    if (authenticatedPeer && entry && entry.peerPublicKey !== authenticatedPeer) return rejected('peer_mismatch')
    const peer = authenticatedPeer ?? entry?.peerPublicKey
    if (!peer) return rejected('unknown_peer')
    const conv = getConversationByPeer(peer)
    if (!conv) return rejected('conversation_missing')
    const msgs = messages.value.get(conv.id) ?? []
    const msg = msgs.find(m => m.id === ackedMsgId)
    if (!msg) return rejected('message_missing')
    // Locally created outgoing messages use an empty sender until account export.
    // Bind a native authenticated receipt to both the conversation and its recipient.
    if (authenticatedPeer) {
      const sender = msg.senderPublicKey ?? msg.senderPubkey
      const recipient = msg.recipientPublicKey ?? msg.recipientPubkey
      if (recipient !== peer || (sender !== '' && sender !== selfPubkey)) return rejected('sender_or_recipient_mismatch')
    }
    if (msg.status === 'retracted') return rejected('retracted')
    const previous = msg.status
    msg.status = 'delivered'
    debugLogger.info('DIAG', 'delivery_ack_applied', JSON.stringify({ messageId, previous, status: msg.status }))
    // Persist delivery before removing retry state, including late receipts after expiry.
    await _saveMessages(conv.id, msgs)
    debugLogger.info('DIAG', 'delivery_ack_saved', JSON.stringify({ messageId }))
    ackWaitingMap.value.delete(ackedMsgId)
    await _saveAckWaiting()
    debugLogger.success('APP', `ACK received: msg delivered to ${peer.slice(0,16)}`)
    return true
  }

  /**
   * Outboxメッセージを再送（peerFound時に呼ぶ）。
   * 同じmidの再送所有者はこの関数だけにする。
   */
  // 再送クールダウン（同じメッセージを2分以内に再送しない）
  const RETRY_COOLDOWN_MS = 2 * 60 * 1000
  const UNACKED_RETRY_MAX_MS = 30 * 60 * 1000
  /** A relay accepting a text does not mean the peer can read that relay: it may
   * be unreachable from the peer's network or the peer's socket may be dead.
   * In Nostr-only mode nothing else re-sends such a text (peerFound is BLE), so
   * the Nostr outbox republishes it with backoff until the receipt arrives. */
  function nostrRetryDue(v: { pendingRetry?: boolean; sentAt: number; unackedRetries?: number }, now: number) {
    if (v.pendingRetry) return true
    const delay = Math.min(RETRY_COOLDOWN_MS * 2 ** (v.unackedRetries ?? 0), UNACKED_RETRY_MAX_MS)
    return now - v.sentAt >= delay
  }
  // 1回のpeerFoundで再送する最大件数（GATT輻輳防止）
  const RETRY_MAX_PER_PEER = 1
  // 多重実行防止フラグ（同一ピアへの並行実行をブロック）
  const retryInFlight = new Set<string>()

  async function retryAckWaiting(targetPubkey: string, options: {
    nostrPendingOnly?: boolean; force?: boolean; canContinue?: () => boolean; messageId?: string
  } = {}) {
    if (blockList.value.has(targetPubkey)) return
    await expirePendingMessages()
    const now = Date.now()
    const toRetry = [...ackWaitingMap.value.entries()]
      .filter(([id, v]) => {
        if (options.messageId && id !== options.messageId) return false
        if (v.peerPublicKey !== targetPubkey) return false
        if (isAttachmentContent(v.content) || v.attachments?.length) return false
        if (options.nostrPendingOnly && !nostrRetryDue(v, now)) return false
        if (v.expiresAt <= now) return false
        // クールダウン: 最後の送信から2分未満は再送しない
        if (!options.force && !options.nostrPendingOnly && now - v.sentAt < RETRY_COOLDOWN_MS) return false
        return true
      })
    if (toRetry.length === 0) return
    // 多重実行防止: 同一ピアへの retryAckWaiting が並行実行されないようにする
    if (retryInFlight.has(targetPubkey)) return
    retryInFlight.add(targetPubkey)
    // 1回のpeerFoundで送る上限（GATT輻輳防止）
    toRetry.sort(([a], [b]) => compareMessages({ id: a, createdAt: 0 }, { id: b, createdAt: 0 }))
    // Pending Nostr uses the oldest item as a gate. Never filter out a cooling
    // head and accidentally let its younger siblings overtake it.
    if (options.nostrPendingOnly && !options.force && toRetry.length &&
        now < (toRetry[0][1].nostrRetryAt ?? toRetry[0][1].sentAt + 5_000)) {
      retryInFlight.delete(targetPubkey)
      return
    }
    const limited = toRetry.slice(0, options.nostrPendingOnly ? 20 : RETRY_MAX_PER_PEER)
    debugLogger.info('DIAG', 'ack_retry_selected', JSON.stringify({ messageIds: limited.map(([id]) => debugLogger.diagnosticId(id)) }))
    debugLogger.info('APP', `retryAckWaiting: ${limited.length}/${toRetry.length} msgs for ${targetPubkey.slice(0,16)}`)
    try {
      for (const [msgId] of limited) {
        if (blockList.value.has(targetPubkey)) break
        if (options.canContinue && !options.canContinue()) break
        if (options.nostrPendingOnly && (!transportPolicy.isAllowed('nostr') || !nostrService.isEnabled())) break
        // ACK/retraction may have removed an entry while the previous send awaited.
        const entry = ackWaitingMap.value.get(msgId)
        if (!entry || entry.expiresAt <= Date.now()) continue
        const conv = getConversationByPeer(targetPubkey)
        const message = conv && messages.value.get(conv.id)?.find(m => m.id === msgId)
        if (!message || ['delivered', 'retracted', 'cancelled', 'failed'].includes(message.status)) {
          ackWaitingMap.value.delete(msgId)
          continue
        }
        const unacked = !!options.nostrPendingOnly && !entry.pendingRetry
        if (options.nostrPendingOnly && !nostrRetryDue(entry, Date.now())) continue
        try {
        // 成否にかかわらず試行時刻を先に保存する。失敗時にsentAtが古いままだと、
        // peerFoundのたびに同じ画像を即再投入して新規メッセージを塞いでしまう。
        ackWaitingMap.value.set(msgId, {
          ...entry, sentAt: Date.now(),
          ...(unacked ? { unackedRetries: Math.min((entry.unackedRetries ?? 0) + 1, 8) } : {}),
        })
        await _saveAckWaiting()
        // Persistence yields: cancellation, ACK or a network/account change may
        // have happened meanwhile. Recheck before handing plaintext to transport.
        const live = ackWaitingMap.value.get(msgId)
        if (!live || live.expiresAt <= Date.now() || (options.nostrPendingOnly && !unacked && !live.pendingRetry)) continue
        if (unacked) debugLogger.info('NOSTR', 'outbox_unacked_republish', `messageId=${debugLogger.diagnosticId(msgId)} attempt=${live.unackedRetries ?? 1}`)
        if (blockList.value.has(targetPubkey) || (options.canContinue && !options.canContinue())) break
        // 2026-07-18: 統一送信経路(transportSend)に一本化。
        // 以前はbleMessaging直呼びでBLEアドレス未登録だと即break、
        // WiFi Aware経路も使われなかった。
        const via = await transportSend(targetPubkey, entry.content, msgId, {
          allowNostr: true,
          preferNostr: !!options.nostrPendingOnly,
          nostrOnlyOnPreferredFailure: !!options.nostrPendingOnly,
        })
        if (via) {
          debugLogger.success('APP', `ACK-retry sent via ${via}: ${msgId.slice(0,16)} to ${targetPubkey.slice(0,16)}`)
          await markSent(msgId, targetPubkey, via)
        } else if (options.messageId) {
          await markSendFailed(msgId, targetPubkey)
        } else if (options.nostrPendingOnly) {
          deferNostrRetry(msgId)
          break // Preserve FIFO and original expiry; retry on the next due tick.
        }
        // 書き込みキューが詰まらないよう500msインターバル
        if (!options.nostrPendingOnly) await new Promise(r => setTimeout(r, 500))
        } catch (e) {
          if (options.nostrPendingOnly) deferNostrRetry(msgId)
          debugLogger.warn('APP', `ACK-retry failed: ${msgId.slice(0,16)} ${e}`)
          break
        }
      }
    } finally {
      retryInFlight.delete(targetPubkey)
      await _saveAckWaiting()
    }
  }


  function deferNostrRetry(id: string) {
    const entry = ackWaitingMap.value.get(id)
    if (!entry?.pendingRetry) return // ACK/cancel may arrive during transport await.
    const failures = Math.min((entry.nostrFailures ?? 0) + 1, 4)
    const delay = Math.min(5_000 * 2 ** (failures - 1), 30_000)
    entry.nostrFailures = failures
    entry.nostrRetryAt = Date.now() + delay
    debugLogger.info('NOSTR', 'outbox_retry_deferred', `messageId=${debugLogger.diagnosticId(id)} delayMs=${delay}`)
  }

  async function retryPendingNostr(reason: string, force = false, canContinue: () => boolean = () => true) {
    await expirePendingMessages()
    if (!transportPolicy.isAllowed('nostr') || !nostrService.isEnabled() || !canContinue()) return
    const now = Date.now()
    const peers = new Set([...ackWaitingMap.value.values()]
      .filter(v => nostrRetryDue(v, now) && v.expiresAt > now && !v.attachments?.length && !isAttachmentContent(v.content)
        && !blockList.value.has(v.peerPublicKey))
      .map(v => v.peerPublicKey))
    if (!peers.size) return
    debugLogger.info('NOSTR', 'outbox_recovery_requested', `reason=${reason} peers=${peers.size}`)
    for (const peer of peers) {
      if (!canContinue()) break
      await retryAckWaiting(peer, { nostrPendingOnly: true, force, canContinue })
    }
  }

  // ── ソーシャルデータのエクスポート（BLE同期・QR移行用） ──
  function exportSocialData(): object {
    const contactsArr: any[] = []
    contacts.value.forEach((v) => {
      const { avatarUri, ...rest } = v as any  // アバターはBLE同期では別途
      contactsArr.push(rest)
    })
    const followTs: Record<string, number> = {}
    followTimestamps.value.forEach((ts, k) => { followTs[k] = ts })
    const blockTs: Record<string, number> = {}
    blockTimestamps.value.forEach((ts, k) => { blockTs[k] = ts })
    return {
      version: 2,
      followTimestamps: followTs,
      blockTimestamps: blockTs,
      contacts: contactsArr,
    }
  }

  // ── ソーシャルデータのマージ（LWW: Last Write Wins） ──
  async function importSocialData(data: any) {
    if (!data) return
    const now = Date.now()
    // フォロータイムスタンプ（新形式）
    if (data.followTimestamps && typeof data.followTimestamps === 'object') {
      Object.entries(data.followTimestamps).forEach(([k, remoteTs]) => {
        if (!/^[0-9a-f]{64}$/.test(k)) return
        const localTs = followTimestamps.value.get(k) ?? 0
        // LWW: 絶対値が大きい（より新しい）方が勝つ
        if (Math.abs(remoteTs as number) > Math.abs(localTs)) {
          followTimestamps.value.set(k, remoteTs as number)
        }
      })
    } else if (Array.isArray(data.following)) {
      // 旧形式フォールバック
      data.following.forEach((k: string) => {
        if (/^[0-9a-f]{64}$/.test(k) && !followTimestamps.value.has(k)) {
          followTimestamps.value.set(k, now)
        }
      })
    }
    // ブロックタイムスタンプ
    if (data.blockTimestamps && typeof data.blockTimestamps === 'object') {
      Object.entries(data.blockTimestamps).forEach(([k, remoteTs]) => {
        if (!/^[0-9a-f]{64}$/.test(k)) return
        const localTs = blockTimestamps.value.get(k) ?? 0
        if (Math.abs(remoteTs as number) > Math.abs(localTs)) {
          blockTimestamps.value.set(k, remoteTs as number)
        }
      })
    }
    // コンタクト（publicKey + updatedAt でLWW）
    if (Array.isArray(data.contacts)) {
      data.contacts.forEach((p: any) => {
        if (!p.publicKey) return
        const existing = contacts.value.get(p.publicKey)
        const remoteTs = p.updatedAt ?? 0
        const localTs = (existing as any)?.updatedAt ?? existing?.lastSeen ?? 0
        if (remoteTs >= localTs) contacts.value.set(p.publicKey, p)
      })
    }
    await _saveContacts()
    debugLogger.success('APP', `importSocialData: ${followList.value.size} follows, ${contacts.value.size} contacts`)
  }

  // ── デバイス間同期ペイロード生成・適用 ──
  // BLE/WiFi Aware経由で送受信するソーシャル同期メッセージ
  function buildSyncPayload(myPubkey: string): string {
    const social = exportSocialData() as any
    return JSON.stringify({ type: 'immunechat_social_sync', from: myPubkey, ...social })
  }

  async function applySyncPayload(payload: string): Promise<boolean> {
    try {
      const data = JSON.parse(payload)
      if (data.type !== 'immunechat_social_sync') return false
      await importSocialData(data)
      debugLogger.success('APP', `social sync applied from ${(data.from ?? '').slice(0, 16)}`)
      return true
    } catch { return false }
  }

  // ── 保留キュー送信（BLEピア発見・Nostr接続確立時に呼ぶ） ──
  function setPendingRetention(ms: number) {
    _pendingRetentionMs = ms
  }

  /**
   * 送信に失敗したメッセージを「保留」として記録する。
   *
   * 重要: 以前はこの関数自体が存在せず、pendingQueueは読み出し(flushPendingQueue)と
   * トリム処理はあるのに、追加する処理がどこにも無かった。そのため「未送信メッセージの
   * 保留時間」設定を何に設定しても、保留すべきメッセージが一件もqueueに入らず、
   * 再接続時のflushPendingQueueは常に空振りしていた。
   */
  /**
   * 送信がトランスポート層に正常に受理されたことを記録する。
   * 「sending(送信中...)」→「sent(送信済み)」への遷移。
   * 以前はこの遷移がどこにも実装されておらず、通常送信したメッセージは
   * ACKが届いて直接delivered化されない限りずっと「送信中...」の表示のままだった。
   * ACKが届けばhandleAck()がさらに「delivered(受信済み)」へ進める。
   */
  async function markSent(messageId: string, peerPublicKey: string, via?: 'aware' | 'ble' | 'nostr') {
    if (deletingPeers.has(peerPublicKey)) return
    const conv = getConversationByPeer(peerPublicKey)
    if (!conv) return
    const msgs = messages.value.get(conv.id) ?? []
    const msg = msgs.find(m => m.id === messageId)
    if (!msg || (msg.status !== 'sending' && msg.status !== 'pending')) return
    msg.status = 'sent'
    const entry = ackWaitingMap.value.get(messageId)
    if (entry) entry.pendingRetry = false
    await _saveAckWaiting()
    if (via) msg.transport = via === 'aware' ? 'wifiaware' : via
    await _saveMessages(conv.id, msgs)
  }

  async function markSendFailed(messageId: string, peerPublicKey: string) {
    if (deletingPeers.has(peerPublicKey)) return
    const conv = getConversationByPeer(peerPublicKey)
    if (!conv) return
    const msgs = messages.value.get(conv.id) ?? []
    const msg = msgs.find(m => m.id === messageId)
    if (!msg || msg.status === 'delivered' || msg.status === 'retracted' || msg.status === 'cancelled') return

    if (_pendingRetentionMs <= 0) {
      // 「なし（保留しない)」設定: 保留せず失敗のまま
      msg.status = 'failed' as any
      await _saveMessages(conv.id, msgs)
      ackWaitingMap.value.delete(messageId)
      await _saveAckWaiting()
      debugLogger.warn('APP', `markSendFailed: retention=0, giving up on ${messageId.slice(0,16)}`)
      return
    }

    msg.status = 'pending'
    await _saveMessages(conv.id, msgs)

    if (messages.value.get(conv.id)?.find(m => m.id === messageId) !== msg || ['cancelled', 'delivered', 'retracted'].includes(msg.status)) return
    const now = Date.now()
    const existing = ackWaitingMap.value.get(messageId)
    ackWaitingMap.value.set(messageId, {
      peerPublicKey,
      pendingRetry: true,
      content: existing?.content ?? msg.content,
      attachments: existing?.attachments ?? msg.attachments ?? [],
      sentAt: existing?.sentAt ?? now,
      expiresAt: Math.max(existing?.expiresAt ?? 0, Math.min(Number.MAX_SAFE_INTEGER, now + _pendingRetentionMs)),
    })
    await _saveAckWaiting()
    debugLogger.warn('APP', `markSendFailed: kept ${messageId.slice(0,16)} in outbox`, `retentionMs=${_pendingRetentionMs}`)
  }

  /** 旧API互換。配送正本はACK_WAITING_KEYだけなので同じ再送関数へ委譲する。 */
  async function flushPendingQueue(targetPubkey?: string) {
    if (targetPubkey) {
      await retryAckWaiting(targetPubkey)
      return
    }
    const peers = new Set([...ackWaitingMap.value.values()].map(v => v.peerPublicKey))
    for (const peer of peers) await retryAckWaiting(peer)
  }

  // ---------- メッセージ取り消し ----------

  async function unsendMessage(conversationId: string, messageId: string): Promise<boolean> {
    const settingsStore = useSettingsStore()
    const retractHours = settingsStore.settings.messageRetractHours ?? 1
    const retractMs = retractHours * 60 * 60 * 1000
    const msgs = messages.value.get(conversationId)
    if (!msgs) return false
    const msg = msgs.find(m => m.id === messageId)
    if (!msg) return false
    const age = Date.now() - msg.createdAt
    if (age > retractMs) {
      debugLogger.warn('APP', `unsendMessage: too old (${Math.floor(age/60000)}min > ${retractHours*60}min)`)
      return false
    }
    // ローカルを取り消し済みに変更
    const idx = msgs.indexOf(msg)
    const conv2 = conversations.value.get(conversationId)
    const peerPubkey = conv2?.peerPublicKey ?? ''
    msgs.splice(idx, 1, { ...msg, content: '(このメッセージは取り消されました)', status: 'retracted' as any })
    ackWaitingMap.value.delete(messageId)
    await _saveMessages(conversationId, msgs)
    await _saveAckWaiting()
    // 相手への取り消し通知を送信
    if (peerPubkey) {
      const retractPayload = JSON.stringify({ type: 'immunechat_retract', msgId: messageId })
      const retractMid = `rt_${Math.random().toString(36).slice(2, 10)}`
      await transportSend(peerPubkey, retractPayload, retractMid).catch(() => null)
    }
    debugLogger.success('APP', `unsendMessage: retracted ${messageId}`)
    return true
  }

  // ---------- フォロー/ブロック ----------

  async function follow(publicKey: string): Promise<boolean> {
    if ((followTimestamps.value.get(publicKey) ?? 0) > 0) {
      debugLogger.debug('APP', `follow() ignored (already following): ${publicKey.slice(0,16)}`)
      return false
    }
    followTimestamps.value.set(publicKey, Date.now())
    debugLogger.success('APP', `follow() added: ${publicKey.slice(0,16)}`, `total=${followList.value.size}`)
    const profile = contacts.value.get(publicKey)
    if (profile) profile.following = true
    await _saveContacts()
    return true
  }

  async function unfollow(publicKey: string): Promise<boolean> {
    if (nostrService.account) await connectionLedger.cancelPeer(nostrService.account.publicKey, publicKey)
    if ((followTimestamps.value.get(publicKey) ?? 0) <= 0) return false
    followTimestamps.value.set(publicKey, -Date.now())  // 負値=解除済み
    debugLogger.info('APP', `unfollow() removed: ${publicKey.slice(0,16)}`, `total=${followList.value.size}`)
    const profile = contacts.value.get(publicKey)
    if (profile) profile.following = false
    await _saveContacts()
    return true
  }

  async function block(publicKey: string) {
    if (nostrService.account) await connectionLedger.cancelPeer(nostrService.account.publicKey, publicKey)
    blockTimestamps.value.set(publicKey, Date.now())
    // ── ブロック時はフォローも強制解除 ────────────────────────────
    // 旧実装は `followList.value.delete(publicKey)` としていたが、
    // followList は computed(() => new Set(...)) の**派生ビュー**である。
    // 削除できるのはVueがキャッシュしている一時的なSetだけで、正本の
    // followTimestamps は変わらない。そのため followTimestamps が次に
    // 変化した瞬間に computed が再計算され、**フォローが復活していた**。
    // (エラーも警告も出ないため気づきにくい)
    // 正本に、unfollowと同じ「負値=解除済み」を書き込む。
    if (followList.value.has(publicKey)) {
      followTimestamps.value.set(publicKey, -Date.now())
      debugLogger.info('APP', `block() also unfollowed: ${publicKey.slice(0,16)}`)
    }
    const profile = contacts.value.get(publicKey)
    if (profile) { profile.blocked = true; profile.following = false }
    await _saveContacts()
  }

  async function unblock(publicKey: string) {
    blockTimestamps.value.set(publicKey, -Date.now())
    const profile = contacts.value.get(publicKey)
    if (profile) profile.blocked = false
    await _saveContacts()
  }

  async function saveContact(profile: PeerProfile) {
    const previous = contacts.value.get(profile.publicKey)
    const saved = mergePeerProfile(previous, profile)
    // BLE reports a peer again and again. Saving rewrites every contact with its
    // avatar, so skip it when this profile is already stored.
    if (previous && JSON.stringify(previous) === JSON.stringify(saved)) {
      nostrService.setContactRelayHints(profile.publicKey, saved.relayHints)
      const known = getConversationByPeer(profile.publicKey)
      if (known) known.peerProfile = previous
      return
    }
    contacts.value.set(profile.publicKey, saved)
    nostrService.setContactRelayHints(profile.publicKey, saved.relayHints)
    const conversation = getConversationByPeer(profile.publicKey)
    if (conversation) conversation.peerProfile = saved
    await _saveContacts()
  }

  // ---------- エクスポート ----------

  async function exportConversation(
    conversationId: string,
    format: ExportFormat,
  ): Promise<string> {
    const conv = conversations.value.get(conversationId)
    if (!conv) throw new Error('Conversation not found')

    const msgs = getMessages(conversationId)
    const peerName = conv.peerProfile?.displayName ?? (conv.peerPublicKey ?? conv.peerPubkey).slice(0, 8)

    if (format === 'markdown') {
      let md = `# Chat with ${peerName}\n\n`
      md += `*Exported from Immu(ne)Chat on ${new Date().toLocaleString()}*\n\n---\n\n`
      for (const msg of msgs) {
        const sender = msg.senderPublicKey === conv.peerPublicKey ? peerName : 'Me'
        const time = new Date(msg.createdAt).toLocaleString()
        md += `**${sender}** · ${time}\n\n${msg.content}\n\n`
        if ((msg.attachments?.length ?? 0) > 0) {
          msg.attachments?.forEach((a) => { md += `📎 ${a.fileName ?? (a as any).name}\n` })
          md += '\n'
        }
        md += '---\n\n'
      }
      return md
    } else {
      // HTML形式
      let html = `<!DOCTYPE html><html><head>
<meta charset="UTF-8">
<title>Chat with ${peerName}</title>
<style>
  body { font-family: sans-serif; max-width: 700px; margin: 2rem auto; background: #1a1a1a; color: #eee; }
  .message { margin: 1rem 0; padding: 0.75rem; border-radius: 8px; }
  .me { background: #1d3d4a; text-align: right; }
  .peer { background: #2a2a2a; }
  .meta { font-size: 0.75rem; color: #888; margin-bottom: 0.3rem; }
</style></head><body>
<h1>Chat with ${peerName}</h1>
<p><em>Exported from Immu(ne)Chat on ${new Date().toLocaleString()}</em></p>\n`

      for (const msg of msgs) {
        const isMe = msg.senderPublicKey !== conv.peerPublicKey
        const sender = isMe ? 'Me' : peerName
        const time = new Date(msg.createdAt).toLocaleString()
        const contentHtml = await marked(msg.content)
        html += `<div class="message ${isMe ? 'me' : 'peer'}">
  <div class="meta">${sender} · ${time}</div>
  ${contentHtml}
</div>\n`
      }
      html += '</body></html>'
      return html
    }
  }

  async function saveExportToFile(
    conversationId: string,
    format: ExportFormat,
  ): Promise<string> {
    const content = await exportConversation(conversationId, format)
    const ext = format === 'markdown' ? 'md' : 'html'
    const filename = `immunechat_${conversationId}_${Date.now()}.${ext}`

    await Filesystem.writeFile({
      path: filename,
      data: content,
      directory: Directory.Documents,
      encoding: Encoding.UTF8,
    })

    return filename
  }

  // ---------- 内部保存 ----------

  async function retryPendingMessage(conversationId: string, messageId: string) {
    const conv = conversations.value.get(conversationId)
    const list = messages.value.get(conversationId)
    const msg = list?.find(m => m.id === messageId)
    if (!conv || !msg || !['pending', 'failed'].includes(msg.status) || msg.attachments?.length || isAttachmentContent(msg.content)) return
    const peer = conv.peerPublicKey ?? conv.peerPubkey
    if (deletingPeers.has(peer) || blockList.value.has(peer) || retryInFlight.has(peer)) return
    msg.status = 'pending'
    const old = ackWaitingMap.value.get(messageId)
    ackWaitingMap.value.set(messageId, {
      peerPublicKey: peer, content: msg.content, attachments: [], pendingRetry: true,
      sentAt: 0, expiresAt: old && old.expiresAt > Date.now() ? old.expiresAt : Date.now() + Math.max(_pendingRetentionMs, ACK_TTL_MS),
    })
    await _saveMessages(conversationId, list!)
    await _saveAckWaiting()
    await retryAckWaiting(peer, { force: true, messageId })
  }

  /** Stop future delivery; already transmitted data cannot be recalled. */
  async function cancelPendingMessage(conversationId: string, messageId: string) {
    const conv = conversations.value.get(conversationId)
    const list = messages.value.get(conversationId)
    const msg = list?.find(m => m.id === messageId)
    if (!conv || !msg || msg.attachments?.length || !['pending', 'sending', 'sent', 'failed', 'cancelled'].includes(msg.status)) return
    const peer = conv.peerPublicKey ?? conv.peerPubkey
    if ((msg.recipientPublicKey ?? msg.recipientPubkey) !== peer) return
    msg.status = 'cancelled' // Synchronous barrier for late callbacks and lookup completion.
    ackWaitingMap.value.delete(messageId)
    // Start native cancellation immediately, but always commit the durable stop even if it fails.
    const stopped = cancelNativeText(peer, messageId).then(() => null, e => e)
    await _saveMessages(conversationId, list!)
    await _saveAckWaiting()
    const error = await stopped
    if (error) throw error
  }

  // 会話を削除（永続化まで行う）
  async function deleteConversation(conversationId: string) {
    const conv = conversations.value.get(conversationId)
    if (!conv) return
    const list = messages.value.get(conversationId) ?? []
    // Do not hide a live attachment transfer without stopping its native owner.
    if (list.some(m => m.attachments?.some(a => ['offered', 'accepted', 'transferring'].includes(a.transferState ?? '')))) {
      throw new Error('CONVERSATION_TRANSFER_BUSY')
    }
    const peer = conv.peerPublicKey ?? conv.peerPubkey
    if (deletingPeers.has(peer)) return
    deletingPeers.add(peer)
    try {
      const pendingIds = new Set([
        ...list.filter(m => !m.attachments?.length && ['pending', 'sending', 'sent', 'failed', 'cancelled'].includes(m.status))
          .filter(m => (m.recipientPublicKey ?? m.recipientPubkey) === peer).map(m => m.id),
        ...[...ackWaitingMap.value].filter(([, e]) => e.peerPublicKey === peer).map(([id]) => id),
      ])
      for (const msg of list) if (pendingIds.has(msg.id)) msg.status = 'cancelled'
      for (const id of pendingIds) ackWaitingMap.value.delete(id)
      const nativeStops = Promise.all([...pendingIds].map(id => cancelNativeText(peer, id).then(() => null, e => e)))
      await _saveMessages(conversationId, list)
      await _saveAckWaiting()
      const stopError = (await nativeStops).find(Boolean)
      if (stopError) throw stopError
      // Serialize deletion with inbound imports. Later incoming messages create a new chat.
      const previous = messageWrites.get(conversationId) ?? Promise.resolve()
      const deletion = previous.catch(() => {}).then(async () => {
        await messageSaveTails.get(conversationId)?.catch(() => {})
        for (const [id, entry] of ackWaitingMap.value) if (entry.peerPublicKey === peer) ackWaitingMap.value.delete(id)
        await _saveAckWaiting()
        conversations.value.delete(conversationId)
        messages.value.delete(conversationId)
        await storageSaveMessages(conversationId, [])
        await Preferences.remove({ key: `msgs_${conversationId}` })
        await _saveConversations()
      })
      messageWrites.set(conversationId, deletion)
      try { await deletion }
      finally { if (messageWrites.get(conversationId) === deletion) messageWrites.delete(conversationId) }
    } finally { deletingPeers.delete(peer) }
  }

  async function _saveConversations() {
    const saving = conversationSaveTail.catch(() => {}).then(() =>
      storageSaveConversations(Array.from(conversations.value.values())))
    conversationSaveTail = saving
    await saving
  }

  async function _saveMessages(conversationId: string, _msgs: Message[]) {
    // Full-list replacement must not race a stop/delete with an earlier disk write.
    const previous = messageSaveTails.get(conversationId) ?? Promise.resolve()
    const saving = previous.catch(() => {}).then(() =>
      storageSaveMessages(conversationId, messages.value.get(conversationId) ?? []))
    messageSaveTails.set(conversationId, saving)
    try { await saving }
    finally { if (messageSaveTails.get(conversationId) === saving) messageSaveTails.delete(conversationId) }
  }

  /**
   * 連絡先とフォロー/ブロック状態を保存する。
   *
   * ── followTimestamps/blockTimestamps を保存する (2026-08-15) ─────────
   * 【これまで何が起きていたか】
   * 旧実装は派生ビューである `followList`/`blockList`(正値のみのSet)を
   * `following`/`blocked` 配列として書き出すだけで、**正本である
   * followTimestamps/blockTimestamps を一切保存していなかった**。
   * load() は data.followTimestamps を先に見るが、それが保存されて
   * いないので必ず旧形式フォールバックへ落ち、全フォローに Date.now() を
   * 振り直していた。結果として:
   *
   *   1. 起動のたびに全フォローのタイムスタンプが「今」にリセットされる
   *   2. importSocialData() のLWW(絶対値の大きい方が勝つ)で
   *      **後から起動した端末が常に勝つ** → 端末間同期が破壊的になる
   *   3. 解除は負値で表現されるが、followList(正値のみ)から書き出すため
   *      **負値が保存されない** → フォロー解除・ブロック解除が
   *      再起動や同期で復活する
   *
   * 正本(タイムスタンプMap)をそのまま保存すればいずれも解消する。
   *
   * `following`/`blocked` 配列も併記しているのは、この版より古いAPKへ
   * ダウングレードした場合に旧形式フォールバックで読めるようにするため。
   * 読む側(load)は followTimestamps があればそちらを優先するので、
   * 併記しても新形式の情報が失われることはない。
   */
  async function _saveContacts() {
    const followTs: Record<string, number> = {}
    followTimestamps.value.forEach((ts, k) => { followTs[k] = ts })
    const blockTs: Record<string, number> = {}
    blockTimestamps.value.forEach((ts, k) => { blockTs[k] = ts })
    await Preferences.set({
      key: CONTACTS_KEY,
      value: JSON.stringify({
        contacts: Array.from(contacts.value.values()),
        followTimestamps: followTs,
        blockTimestamps: blockTs,
        // 旧APKへのダウングレード用(読み込み時はタイムスタンプを優先)
        following: Array.from(followList.value),
        blocked: Array.from(blockList.value),
      }),
    })
  }

  return {
    conversations,
    messages,
    contacts,
    followList,
    blockList,
    followTimestamps,
    blockTimestamps,
    load,
    getOrCreateConversation,
    getConversationByPeer,
    deleteConversation,
    cancelPendingMessage,
    retryPendingMessage,
    expirePendingMessages,
    reconcileReceivedFiles,
    getConversationsSorted,
    addMessage,
    markAsRead,
    getMessages,
    sendMessage,
    createAttachmentMessage,
    updateAttachmentTransfer,
    markSent,
    markSendFailed,
    flushPendingQueue,
    setPendingRetention,
    handleAck,
    retryAckWaiting,
    retryPendingNostr,
    ackWaitingMap,
    exportSocialData,
    importSocialData,
    buildSyncPayload,
    applySyncPayload,
    markRetracted,
    pendingQueue,
    unsendMessage,
    follow,
    unfollow,
    block,
    unblock,
    saveContact,
    exportConversation,
    saveExportToFile,
  }
})



