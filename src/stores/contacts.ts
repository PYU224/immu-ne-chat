/**
 * stores/contacts.ts
 * コンタクト（フレンド/フォロー/ブロック）管理
 */
import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import type { Contact, ContactRelation } from '@/types'
import { loadContacts, saveContacts } from '@/services/storage'

export const useContactsStore = defineStore('contacts', () => {
  const contacts = ref<Contact[]>([])

  const friends = computed(() =>
    contacts.value.filter(c => c.relation === 'friend')
  )
  const following = computed(() =>
    contacts.value.filter(c => c.relation === 'following')
  )
  const blocked = computed(() =>
    contacts.value.filter(c => c.relation === 'blocked')
  )

  function findByPubkey(pubkey: string): Contact | undefined {
    return contacts.value.find(c => c.pubkey === pubkey)
  }

  function isBlocked(pubkey: string): boolean {
    return contacts.value.some(c => c.pubkey === pubkey && c.relation === 'blocked')
  }

  async function init(): Promise<void> {
    contacts.value = await loadContacts()
  }

  async function addContact(params: {
    pubkey: string
    handle: string
    displayName: string
    avatar?: string
    bio?: string
    relation: ContactRelation
  }): Promise<void> {
    const existing = findByPubkey(params.pubkey)
    if (existing) {
      // 既存なら関係を更新
      existing.relation = params.relation
    } else {
      contacts.value.push({
        ...params,
        addedAt: Date.now(),
      })
    }
    await saveContacts(contacts.value)
  }

  async function updateRelation(pubkey: string, relation: ContactRelation): Promise<void> {
    const contact = findByPubkey(pubkey)
    if (!contact) return
    contact.relation = relation
    await saveContacts(contacts.value)
  }

  async function removeContact(pubkey: string): Promise<void> {
    contacts.value = contacts.value.filter(c => c.pubkey !== pubkey)
    await saveContacts(contacts.value)
  }

  /** RSSI更新（近傍発見時に呼ぶ） */
  async function updateRssi(pubkey: string, rssi: number): Promise<void> {
    const contact = findByPubkey(pubkey)
    if (contact) {
      contact.lastRssi = rssi
      contact.lastSeenAt = Date.now()
      await saveContacts(contacts.value)
    }
  }

  return {
    contacts,
    friends,
    following,
    blocked,
    findByPubkey,
    isBlocked,
    init,
    addContact,
    updateRelation,
    removeContact,
    updateRssi,
  }
})
