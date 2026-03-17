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
import type { Conversation, Message, PeerProfile, ExportFormat } from '@/types'
import { nostrService } from '@/services/nostrService'
import { bleMessaging } from '@/services/bleMessaging'
import { WifiAware } from '@/plugins/WifiAware'
import { bleService } from '@/services/bleService'
import { useSettingsStore } from '@/stores/settings'
import { debugLogger } from '@/services/debugLogger'

const CONVERSATIONS_KEY = 'immunechat_conversations'
const CONTACTS_KEY = 'immunechat_contacts'
const PENDING_QUEUE_KEY = 'immunechat_pending_queue'
const PENDING_TTL_MS = 24 * 60 * 60 * 1000  // デフォルト24時間
// App.vue等から設定値を注入できるようにする
let _pendingRetentionMs = PENDING_TTL_MS
const ACK_WAITING_KEY = 'immunechat_ack_waiting'
const ACK_TTL_MS = 3 * 60 * 60 * 1000  // 3時間（BLE配達確認待ち）

export const useConversationsStore = defineStore('conversations', () => {
  const conversations = ref<Map<string, Conversation>>(new Map())
  // 未送信メッセージキュー（オフライン時保留、BLE/Nostr接続時自動送信）
  // BLE配達確認待ちマップ（msgId → {peerPublicKey, content, attachments, sentAt, expiresAt}）
  const ackWaitingMap = ref<Map<string, {
    peerPublicKey: string; content: string; attachments: any[];
    sentAt: number; expiresAt: number;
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

  // ---------- 初期化 ----------

  async function load() {
    // 会話リストを復元
    const { value: convValue } = await Preferences.get({ key: CONVERSATIONS_KEY })
    if (convValue) {
      const arr: Conversation[] = JSON.parse(convValue)
      arr.forEach((c) => conversations.value.set(c.id, c))
    }

    // 連絡先・フォロー・ブロックを復元
    const { value: contactValue } = await Preferences.get({ key: CONTACTS_KEY })
    if (contactValue) {
      const data = JSON.parse(contactValue)
      data.contacts?.forEach((p: PeerProfile) => contacts.value.set(p.publicKey, p))
      // タイムスタンプ形式（新形式）
      if (data.followTimestamps) {
        Object.entries(data.followTimestamps).forEach(([k, ts]) => followTimestamps.value.set(k, ts as number))
      } else {
        // 旧形式からの移行: 現在時刻をタイムスタンプとして設定
        data.following?.forEach((k: string) => followTimestamps.value.set(k, Date.now()))
      }
      if (data.blockTimestamps) {
        Object.entries(data.blockTimestamps).forEach(([k, ts]) => blockTimestamps.value.set(k, ts as number))
      } else {
        data.blocked?.forEach((k: string) => blockTimestamps.value.set(k, Date.now()))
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
      await Preferences.remove({ key: `msgs_${id}` })
    }
    if (invalidIds.length > 0) await _saveConversations()

    debugLogger.info('APP', `load() followList restored`, `count=${followList.value.size} keys=[${Array.from(followList.value).map((k: string)=>k.slice(0,8)).join(',')}]`)
    // 保留キューを復元
    await _loadAckWaiting()
    const { value: queueValue } = await Preferences.get({ key: PENDING_QUEUE_KEY })
    if (queueValue) {
      const now = Date.now()
      const allQueued = JSON.parse(queueValue)
      // 有効期限切れを除外して復元
      pendingQueue.value = allQueued.filter((m: any) => m.expiresAt > now)
      debugLogger.info('APP', `pendingQueue restored: ${pendingQueue.value.length} msgs`)
    }
    // 各会話のメッセージを復元
    for (const conv of conversations.value.values()) {
      const { value: msgValue } = await Preferences.get({ key: `msgs_${conv.id}` })
      if (msgValue) {
        messages.value.set(conv.id, JSON.parse(msgValue))
      }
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

  async function addMessage(conversationId: string, message: Message): Promise<boolean> {
    const list = messages.value.get(conversationId) ?? []
    // 重複チェック（Nostr event.idまたはローカルmsg_id）
    if (list.some(m => m.id === message.id)) {
      return false // 既存メッセージはスキップ
    }
    list.push(message)
    messages.value.set(conversationId, list)

    // 会話のlastMessageとupdatedAtを更新
    const conv = conversations.value.get(conversationId)
    if (conv) {
      conv.lastMessage = message
      conv.updatedAt = message.createdAt
      if (!message.read && message.senderPublicKey !== conv.peerPublicKey) {
        // 自分が送ったメッセージは既読扱い
      } else if (!message.read) {
        conv.unreadCount++
      }
    }

    await _saveMessages(conversationId, list)
    await _saveConversations()
    return true // 新規追加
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
  ): Promise<void> {
    if (!peerPublicKey || peerPublicKey.length < 16) {
      debugLogger.error('APP', 'sendMessage: invalid peerPublicKey', `value="${peerPublicKey}"`)
      return
    }
    const conv = getOrCreateConversation(peerPublicKey)
    const messageId = `msg_${Date.now()}_${Math.random().toString(36).slice(2)}`

    // ── トランスポート優先度: BLE > Nostr ──
    const bleAddress = bleService.getDeviceAddressByPubkey(peerPublicKey)
    debugLogger.info('APP', `sendMessage start`, `to=${peerPublicKey.slice(0,16)} bleAddr=${bleAddress ?? 'none'}`)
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
      createdAt: Date.now(),
    }

    await addMessage(conv.id, message)

    // ─────────────────────────────────
    const isLargeContent = content.startsWith('__IMG__') || content.startsWith('__FILE__')

    // ─────────────────────────────────
    // Transport 1: WiFi Aware（対応機種・近距離・高速・BLEリソース非競合）
    // ─────────────────────────────────
    // WiFi Aware: NAN上限255バイトのため画像・ファイルはスキップ
    // テキストのみWiFi Awareで送信（高速・BLEリソース非競合）
    if (!isLargeContent) {
      try {
        await WifiAware.sendMessage({ peerId: peerPublicKey, data: content, mid: messageId })
        message.status = 'sent'
        message.transport = 'wifiaware' as any
        debugLogger.success('APP', `WiFi Aware sent to ${peerPublicKey.slice(0,16)}`)
        await _saveMessages(conv.id, messages.value.get(conv.id) ?? [])
        return
      } catch {
        // WiFi Aware未接続・未対応は無視してBLE/Nostrにフォールバック
      }
    }

    // ─────────────────────────────────
    // Transport 1b: WiFi Aware TCP Data Path（画像・ファイル、高速）
    // NAN Messageと異なりTCPソケット経由で255バイト制限なし
    // ─────────────────────────────────
    if (isLargeContent) {
      try {
        // ファイル名とmimeTypeをcontentから抽出
        const attJson = JSON.parse(content.replace(/^__IMG__|^__FILE__/, ''))
        const { name: fileName, mimeType, uri: dataUrl } = attJson
        await WifiAware.sendFile({
          peerId: peerPublicKey,
          fileName: fileName ?? 'file',
          data: dataUrl ?? '',
          mimeType: mimeType ?? 'application/octet-stream',
        })
        message.status = 'sent'
        message.transport = 'wifiaware' as any
        debugLogger.success('APP', `WiFi Aware sendFile OK: ${fileName} to ${peerPublicKey.slice(0,16)}`)
        await _saveMessages(conv.id, messages.value.get(conv.id) ?? [])
        return
      } catch {
        // WiFi Aware未接続・未対応はNostrにフォールバック
        debugLogger.info('APP', 'WiFi Aware sendFile skipped → Nostr fallback')
      }
    }

    // ─────────────────────────────────
    // Transport 2: BLE（近距離・オフライン対応、テキストのみ）
    // 同一pubkeyの複数端末（スマホ+タブレット等）全てに送信
    // ─────────────────────────────────
    if (bleAddress && !isLargeContent) {
      try {
        // 同一pubkeyの全BLEアドレスに送信
        const allBleAddresses = bleService.getAllDeviceAddressesByPubkey(peerPublicKey)
        const sendTargets = allBleAddresses.length > 0 ? allBleAddresses : [bleAddress]
        let anyOk = false
        for (const addr of sendTargets) {
          debugLogger.info('APP', `sendMessage via BLE to ${peerPublicKey.slice(0,16)}`, `addr=${addr}`)
          const ok = await bleMessaging.sendMessage(addr, peerPublicKey, content, messageId)
          if (ok) anyOk = true
        }
        if (anyOk) {
          message.status = 'sent'
          debugLogger.success('APP', `BLE send OK to ${peerPublicKey.slice(0,16)} (${sendTargets.length}台)`)
          // ACK待ちキューに追加（受信側からACKが届いたらdeliveredにマーク）
          const now = Date.now()
          // 上限5件: 超えたら最古エントリを削除（同一ピア対象のみ）
          const ACK_QUEUE_MAX = 5
          const peerEntries = [...ackWaitingMap.value.entries()]
            .filter(([, v]) => v.peerPublicKey === peerPublicKey)
            .sort(([, a], [, b]) => a.sentAt - b.sentAt)
          if (peerEntries.length >= ACK_QUEUE_MAX) {
            const [oldestId] = peerEntries[0]
            ackWaitingMap.value.delete(oldestId)
            debugLogger.debug('APP', `ACK queue full — dropped oldest: ${oldestId.slice(0,16)}`)
          }
          ackWaitingMap.value.set(messageId, {
            peerPublicKey, content, attachments,
            sentAt: now, expiresAt: now + ACK_TTL_MS,
          })
          await _saveAckWaiting()
          await _saveMessages(conv.id, messages.value.get(conv.id) ?? [])
          return
        }
        debugLogger.warn('APP', 'BLE send failed for all addresses, falling back to Nostr')
      } catch (e: any) {
        debugLogger.warn('APP', 'BLE send threw error, falling back to Nostr', e?.message)
      }
    } else if (isLargeContent) {
      debugLogger.info('APP', 'Large content: skipping BLE, using Nostr')
    }

    // ─────────────────────────────────
    // Transport 3: Nostr（インターネット経由）
    // ─────────────────────────────────
    try {
      debugLogger.info('APP', `sendMessage via Nostr to ${peerPublicKey.slice(0,16)}`)
      // _mid を埋め込むことで BLE受信済みメッセージと重複排除できる
      const nostrPayload = isLargeContent ? content : JSON.stringify({ _mid: messageId, c: content })
      await nostrService.sendEncryptedDM(peerPublicKey, nostrPayload)
      message.status = 'sent'
      message.transport = 'nostr'
      debugLogger.success('APP', `Nostr DM sent to ${peerPublicKey.slice(0,16)}`)
    } catch (e: any) {
      debugLogger.warn('APP', 'sendMessage: all transports failed, queuing', e?.message)
      message.status = 'pending'
      await _saveMessages(conv.id, messages.value.get(conv.id) ?? [])
      pendingQueue.value.push({
        id: messageId, peerPublicKey, content, attachments,
        createdAt: message.createdAt,
        expiresAt: _pendingRetentionMs === 0 ? Number.MAX_SAFE_INTEGER : message.createdAt + _pendingRetentionMs,
      })
      await Preferences.set({ key: PENDING_QUEUE_KEY, value: JSON.stringify(pendingQueue.value) })
      message.status = 'pending' as any
      debugLogger.info('APP', `queued for ${peerPublicKey.slice(0,16)}`, `queueLen=${pendingQueue.value.length}`)
    }

    await _saveMessages(conv.id, messages.value.get(conv.id) ?? [])
  }

  // ── ACK待ちキューの永続化 ──
  async function _saveAckWaiting() {
    const obj: Record<string, any> = {}
    ackWaitingMap.value.forEach((v, k) => { obj[k] = v })
    await Preferences.set({ key: ACK_WAITING_KEY, value: JSON.stringify(obj) })
  }

  async function _loadAckWaiting() {
    try {
      const { value } = await Preferences.get({ key: ACK_WAITING_KEY })
      if (!value) return
      const now = Date.now()
      const obj = JSON.parse(value)
      const map = new Map<string, any>()
      for (const [k, v] of Object.entries(obj)) {
        const entry = v as any
        if (entry.expiresAt > now) map.set(k, entry)
      }
      // 起動時にも上限チェック: ピアごとに最新5件のみ残す
      const ACK_QUEUE_MAX = 5
      const byPeer = new Map<string, Array<[string, any]>>()
      for (const [k, v] of map.entries()) {
        const pk = v.peerPublicKey
        if (!byPeer.has(pk)) byPeer.set(pk, [])
        byPeer.get(pk)!.push([k, v])
      }
      const trimmed = new Map<string, any>()
      for (const entries of byPeer.values()) {
        entries.sort(([, a], [, b]) => b.sentAt - a.sentAt) // 新しい順
        entries.slice(0, ACK_QUEUE_MAX).forEach(([k, v]) => trimmed.set(k, v))
      }
      ackWaitingMap.value = trimmed
    } catch { /* 無視 */ }
  }

  /**
   * ACK受信処理（BleMeshPlugin から MSG_ACK を受け取ったときに呼ぶ）
   * @param ackedMsgId 元メッセージのID（MeshMessage.payload に入っている）
   */
  async function handleAck(ackedMsgId: string) {
    if (!ackWaitingMap.value.has(ackedMsgId)) return
    const entry = ackWaitingMap.value.get(ackedMsgId)!
    ackWaitingMap.value.delete(ackedMsgId)
    await _saveAckWaiting()

    // メッセージステータスを delivered に更新
    const conv = getOrCreateConversation(entry.peerPublicKey)
    const msgs = messages.value.get(conv.id) ?? []
    const msg = msgs.find(m => m.id === ackedMsgId)
    if (msg) {
      msg.status = 'delivered' as any
      await _saveMessages(conv.id, msgs)
      debugLogger.success('APP', `ACK received: msg delivered to ${entry.peerPublicKey.slice(0,16)}`)
    }
  }

  /**
   * ACK待ちメッセージを再送（peerFound時に呼ぶ）
   * pendingQueue の flush と合わせて使う
   */
  // 再送クールダウン（同じメッセージを1分以内に再送しない）
  const RETRY_COOLDOWN_MS = 60 * 1000
  // 1回のpeerFoundで再送する最大件数（GATT輻輳防止）
  const RETRY_MAX_PER_PEER = 3
  // 多重実行防止フラグ（同一ピアへの並行実行をブロック）
  const retryInFlight = new Set<string>()

  async function retryAckWaiting(targetPubkey: string) {
    const now = Date.now()
    const toRetry = [...ackWaitingMap.value.entries()]
      .filter(([, v]) => {
        if (v.peerPublicKey !== targetPubkey) return false
        if (v.expiresAt <= now) return false
        // クールダウン: 最後の送信から5分未満は再送しない
        if (now - v.sentAt < RETRY_COOLDOWN_MS) return false
        return true
      })
    if (toRetry.length === 0) return
    // 多重実行防止: 同一ピアへの retryAckWaiting が並行実行されないようにする
    if (retryInFlight.has(targetPubkey)) return
    retryInFlight.add(targetPubkey)
    // 1回のpeerFoundで送る上限（GATT輻輳防止）
    const limited = toRetry.slice(0, RETRY_MAX_PER_PEER)
    debugLogger.info('APP', `retryAckWaiting: ${limited.length}/${toRetry.length} msgs for ${targetPubkey.slice(0,16)}`)
    for (const [msgId, entry] of limited) {
      try {
        const { bleMessaging } = await import('@/services/bleMessaging')
        const { bleService } = await import('@/services/bleService')
        const bleAddr = bleService.getDeviceAddressByPubkey(targetPubkey)
        if (!bleAddr) break
        const ok = await bleMessaging.sendMessage(bleAddr, targetPubkey, entry.content, msgId)
        if (ok) {
          debugLogger.success('APP', `ACK-retry sent: ${msgId.slice(0,16)} to ${targetPubkey.slice(0,16)}`)
          // sentAtを更新してクールダウンをリセット
          ackWaitingMap.value.set(msgId, { ...entry, sentAt: now })
        }
        // GATTの書き込みキューが詰まらないよう500msインターバル
        await new Promise(r => setTimeout(r, 500))
      } catch { break }
    }
    retryInFlight.delete(targetPubkey)
    await _saveAckWaiting()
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

  async function flushPendingQueue(targetPubkey?: string) {
    const now = Date.now()
    const toSend = pendingQueue.value.filter(m =>
      m.expiresAt > now && (!targetPubkey || m.peerPublicKey === targetPubkey)
    )
    if (toSend.length === 0) return
    debugLogger.info('APP', `flushPendingQueue: ${toSend.length} msgs`, targetPubkey?.slice(0,16) ?? 'all')
    const sentIds: string[] = []
    for (const item of toSend) {
      let ok = false
      // Transport 1: WiFi Aware（peerHandleが既に登録済みなら最速）
      const isItemLarge = item.content.startsWith('__IMG__') || item.content.startsWith('__FILE__')
      if (!isItemLarge) {
        try {
          await WifiAware.sendMessage({ peerId: item.peerPublicKey, data: item.content, mid: item.id })
          ok = true
          debugLogger.success('APP', `pending → WiFi Aware OK: ${item.id.slice(0,16)}`)
        } catch {
          // WiFi Aware未接続はフォールバック
        }
      }
      // Transport 2: BLE
      if (!ok) {
        const bleAddr = bleService.getDeviceAddressByPubkey(item.peerPublicKey)
        if (bleAddr) ok = await bleMessaging.sendMessage(bleAddr, item.peerPublicKey, item.content, item.id).catch(() => false)
      }
      // Transport 3: Nostr（BLE失敗時）
      if (!ok) {
        try {
          const nostrPayload = JSON.stringify({ _mid: item.id, c: item.content })
          await nostrService.sendEncryptedDM(item.peerPublicKey, nostrPayload)
          ok = true
        } catch { }
      }
      if (ok) {
        sentIds.push(item.id)
        const conv = getOrCreateConversation(item.peerPublicKey)
        const msgs = messages.value.get(conv.id) ?? []
        const m = msgs.find(x => x.id === item.id)
        if (m) { m.status = 'sent'; await _saveMessages(conv.id, msgs) }
        debugLogger.success('APP', `pending msg sent to ${item.peerPublicKey.slice(0,16)}`)
      }
    }
    pendingQueue.value = pendingQueue.value.filter(m => !sentIds.includes(m.id))
    await Preferences.set({ key: PENDING_QUEUE_KEY, value: JSON.stringify(pendingQueue.value) })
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
    await _saveMessages(conversationId, msgs)
    // 相手への取り消し通知を送信
    if (peerPubkey) {
      const retractPayload = JSON.stringify({ type: 'immunechat_retract', msgId: messageId })
      const bleAddr = bleService.getDeviceAddressByPubkey(peerPubkey)
      let notified = false
      if (bleAddr) {
        notified = await bleMessaging.sendMessage(bleAddr, peerPubkey, retractPayload).catch(() => false)
      }
      if (!notified) {
        nostrService.sendEncryptedDM(peerPubkey, retractPayload).catch(() => {})
      }
    }
    debugLogger.success('APP', `unsendMessage: retracted ${messageId}`)
    return true
  }

  // ---------- フォロー/ブロック ----------

  async function follow(publicKey: string) {
    followTimestamps.value.set(publicKey, Date.now())
    debugLogger.success('APP', `follow() added: ${publicKey.slice(0,16)}`, `total=${followList.value.size}`)
    const profile = contacts.value.get(publicKey)
    if (profile) profile.following = true
    await _saveContacts()
  }

  async function unfollow(publicKey: string) {
    followTimestamps.value.set(publicKey, -Date.now())  // 負値=解除済み
    debugLogger.info('APP', `unfollow() removed: ${publicKey.slice(0,16)}`, `total=${followList.value.size}`)
    const profile = contacts.value.get(publicKey)
    if (profile) profile.following = false
    await _saveContacts()
  }

  async function block(publicKey: string) {
    blockTimestamps.value.set(publicKey, Date.now())
    // ブロック時はフォローも強制解除
    if (followList.value.has(publicKey)) {
      followList.value.delete(publicKey)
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
    contacts.value.set(profile.publicKey, profile)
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

  // 会話を削除（永続化まで行う）
  async function deleteConversation(conversationId: string) {
    conversations.value.delete(conversationId)
    messages.value.delete(conversationId)
    // Preferencesからメッセージも削除
    await Preferences.remove({ key: `msgs_${conversationId}` })
    await _saveConversations()
  }

  async function _saveConversations() {
    const arr = Array.from(conversations.value.values())
    await Preferences.set({ key: CONVERSATIONS_KEY, value: JSON.stringify(arr) })
  }

  async function _saveMessages(conversationId: string, msgs: Message[]) {
    await Preferences.set({
      key: `msgs_${conversationId}`,
      value: JSON.stringify(msgs),
    })
  }

  async function _saveContacts() {
    await Preferences.set({
      key: CONTACTS_KEY,
      value: JSON.stringify({
        contacts: Array.from(contacts.value.values()),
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
    getConversationsSorted,
    addMessage,
    markAsRead,
    getMessages,
    sendMessage,
    flushPendingQueue,
    setPendingRetention,
    handleAck,
    retryAckWaiting,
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
