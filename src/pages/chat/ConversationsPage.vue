<template>
  <ion-page>
    <ion-header>
      <ion-toolbar>
        <ion-title>{{ t('conversations.title') }}</ion-title>
      </ion-toolbar>
      <ion-toolbar>
        <ion-searchbar
          v-model="searchQuery"
          :placeholder="t('conversations.search')"
          animated
        />
      </ion-toolbar>
    </ion-header>

    <ion-content :fullscreen="true">
      <ion-list v-if="filteredConversations.length > 0">
        <ion-item-sliding
          v-for="conv in filteredConversations"
          :key="conv.id"
        >
          <ion-item button @click="openChat(conv.peerPublicKey ?? conv.peerPubkey)">
            <ion-avatar slot="start">
              <img
                v-if="avatarOf(conv)"
                :src="avatarOf(conv)"
              />
              <div v-else class="avatar-placeholder">
                {{ (conv.peerProfile?.displayName ?? '?').charAt(0).toUpperCase() }}
              </div>
            </ion-avatar>

            <ion-label>
              <h2>{{ conv.peerProfile?.displayName ?? (conv.peerPublicKey ?? conv.peerPubkey).slice(0, 12) + '...' }}</h2>
              <p class="last-message">{{ previewMessage(conv.lastMessage?.content) }}</p>
            </ion-label>

            <div slot="end" class="meta-col">
              <span class="time-text">{{ formatTime(conv.updatedAt) }}</span>
              <ion-badge v-if="conv.unreadCount > 0" color="primary">
                {{ conv.unreadCount }}
              </ion-badge>
            </div>
          </ion-item>

          <!-- スワイプ削除 -->
          <ion-item-options side="end">
            <ion-item-option color="danger" @click="deleteConversation(conv.id)">
              <ion-icon :icon="trashOutline" slot="icon-only" />
            </ion-item-option>
          </ion-item-options>
        </ion-item-sliding>
      </ion-list>

      <div v-else class="empty-state">
        <ion-icon :icon="chatbubblesOutline" class="empty-icon" />
        <p>{{ t('conversations.empty') }}</p>
      </div>
    </ion-content>
  </ion-page>
</template>

<script setup lang="ts">
import {
  alertController, toastController, IonPage, IonHeader, IonToolbar, IonTitle, IonContent, IonList,
  IonItem, IonItemSliding, IonItemOptions, IonItemOption,
  IonLabel, IonAvatar, IonBadge, IonSearchbar, IonIcon,
} from '@ionic/vue'
import { chatbubblesOutline, trashOutline } from 'ionicons/icons'
import { ref, computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { useConversationsStore } from '@/stores/conversations'
import { avatarSource } from '@/services/messageHtml'

const { t, locale } = useI18n()
const router = useRouter()
const conversationsStore = useConversationsStore()

const searchQuery = ref('')

function avatarOf(conv: any): string | undefined {
  return avatarSource(conv.peerProfile?.avatarUri,
    conversationsStore.followList.has(conv.peerPublicKey ?? conv.peerPubkey))
}

const filteredConversations = computed(() => {
  const all = conversationsStore.getConversationsSorted()
  if (!searchQuery.value) return all
  const q = searchQuery.value.toLowerCase()
  return all.filter((c: any) =>
    c.peerProfile?.displayName.toLowerCase().includes(q) ||
    c.peerProfile?.handle.toLowerCase().includes(q) ||
    (c.peerPublicKey ?? c.peerPubkey ?? '').includes(q)
  )
})

function openChat(publicKey: string | undefined) {
  if (!publicKey || publicKey === 'undefined' || publicKey.length < 8) return
  router.push(`/chat/${publicKey}`)
}

function formatTime(ts: number): string {
  const d = new Date(ts)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString(locale.value, { hour: '2-digit', minute: '2-digit' })
  }
  return d.toLocaleDateString(locale.value, { month: 'short', day: 'numeric' })
}

function previewMessage(content: string | undefined): string {
  return content === '(このメッセージは取り消されました)'
    ? t('chat.retracted')
    : (content ?? '')
}

const deletingChats = new Set<string>()
async function deleteConversation(id: string) {
  if (deletingChats.has(id)) return
  deletingChats.add(id)
  try {
    const alert = await alertController.create({
      header: t('outbox.delete_chat'), message: t('outbox.delete_chat_confirm'),
      buttons: [{ text: t('common.cancel'), role: 'cancel' }, { text: t('storage.delete'), role: 'confirm' }],
    })
    await alert.present()
    if ((await alert.onDidDismiss()).role !== 'confirm') return
    await conversationsStore.deleteConversation(id)
  } catch (e: any) {
    const key = String(e?.message ?? e).includes('CONVERSATION_TRANSFER_BUSY') ? 'outbox.transfer_busy' : 'outbox.action_failed'
    ;(await toastController.create({ message: t(key), duration: 5000, color: 'warning' })).present()
  } finally { deletingChats.delete(id) }
}
</script>

<style scoped>
.avatar-placeholder {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--ion-color-secondary);
  color: white;
  font-weight: 700;
  border-radius: 50%;
}
.last-message {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 200px;
  color: var(--ion-color-medium);
}
.meta-col {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 4px;
}
.time-text {
  font-size: 11px;
  color: var(--ion-color-medium);
}
.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 4rem 2rem;
  gap: 1rem;
  color: var(--ion-color-medium);
}
.empty-icon { font-size: 4rem; opacity: 0.4; }
</style>

