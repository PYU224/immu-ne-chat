/**
 * stores/chats.ts
 * チャット・メッセージ管理
 */
import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { Message, Conversation } from '@/types'
import {
  loadConversations, saveConversations,
  loadMessages, appendMessage,
} from '@/services/storage'
import { encryptNip44, decryptNip44 } from '@/services/crypto'
import { getNostrService } from '@/services/nostr'
import { useAccountStore } from './account'
import { useContactsStore } from './contacts'
// nanoid を nostr-tools/utils から取得できないため crypto.randomUUID() を使用
const nanoid = () => crypto.randomUUID()

export const useChatsStore = defineStore('chats', () => {
  const conversations = ref<Conversation[]>([])
  const messages = ref<Record<string, Message[]>>({}) // key: conversationId

  const accountStore = useAccountStore()
  const contactsStore = useContactsStore()

  async function init(): Promise<void> {
    conversations.value = await loadConversations()
  }

  function getConversationId(peerPubkey: string): string {
    const keys = [accountStore.publicKey, peerPubkey].sort()
    return keys.join(':')
  }

  async function loadConversationMessages(peerPubkey: string): Promise<Message[]> {
    const id = getConversationId(peerPubkey)
    const msgs = await loadMessages(id)
    messages.value[id] = msgs
    return msgs
  }

  /**
   * メッセージ送信
   * - インターネットあり → Nostr NIP-17
   * - オフライン → BLE経由（呼び出し元でトランスポートを判断する想定）
   */
  async function sendMessage(params: {
    recipientPubkey: string
    content: string
    transport?: 'nostr' | 'ble'
  }): Promise<Message> {
    const { recipientPubkey, content, transport = 'nostr' } = params

    // ブロックチェック
    if (contactsStore.isBlocked(recipientPubkey)) {
      throw new Error('Blocked user')
    }

    const id = nanoid()
    const now = Date.now()

    const msg: Message = {
      id,
      senderPubkey: accountStore.publicKey,
      recipientPubkey,
      content,
      transport,
      status: 'sending',
      createdAt: now,
    }

    // ローカル保存
    const convId = getConversationId(recipientPubkey)
    await appendMessage(convId, msg)
    if (!messages.value[convId]) messages.value[convId] = []
    messages.value[convId].push(msg)

    // 会話リスト更新
    await _updateConversation(recipientPubkey, msg)

    if (transport === 'nostr') {
      try {
        const nostr = getNostrService()
        await nostr.sendDM(
          content,
          accountStore.privateKey,
          accountStore.publicKey,
          recipientPubkey
        )
        msg.status = 'sent'
      } catch (e) {
        msg.status = 'failed'
        console.error('Send failed:', e)
      }
    }
    // BLE送信はcomposable層でBleServiceを呼ぶ

    return msg
  }

  /** 受信メッセージを処理してストアに追加 */
  async function receiveMessage(msg: Message): Promise<void> {
    if (contactsStore.isBlocked(msg.senderPubkey)) return

    const convId = getConversationId(msg.senderPubkey)

    // NIP-44で暗号化されている場合は復号
    let content = msg.content
    try {
      content = decryptNip44(msg.content, accountStore.privateKey, msg.senderPubkey)
    } catch {
      // 復号できない場合はそのまま
    }

    const decryptedMsg = { ...msg, content }
    await appendMessage(convId, decryptedMsg)
    if (!messages.value[convId]) messages.value[convId] = []
    messages.value[convId].push(decryptedMsg)
    await _updateConversation(msg.senderPubkey, decryptedMsg)
  }

  async function _updateConversation(peerPubkey: string, lastMsg: Message): Promise<void> {
    const id = getConversationId(peerPubkey)
    const existing = conversations.value.find(c => c.id === id)
    if (existing) {
      existing.lastMessage = lastMsg
      existing.updatedAt = Date.now()
      if (lastMsg.senderPubkey !== accountStore.publicKey) {
        existing.unreadCount++
      }
    } else {
      conversations.value.push({
        id,
        peerPubkey,
        lastMessage: lastMsg,
        unreadCount: lastMsg.senderPubkey !== accountStore.publicKey ? 1 : 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
    }
    await saveConversations(conversations.value)
  }

  async function markAsRead(peerPubkey: string): Promise<void> {
    const id = getConversationId(peerPubkey)
    const conv = conversations.value.find(c => c.id === id)
    if (conv) {
      conv.unreadCount = 0
      await saveConversations(conversations.value)
    }
  }

  return {
    conversations,
    messages,
    init,
    getConversationId,
    loadConversationMessages,
    sendMessage,
    receiveMessage,
    markAsRead,
  }
})
