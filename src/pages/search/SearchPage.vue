<template>
  <ion-page>
    <ion-header>
      <ion-toolbar>
        <ion-title> {{ t('ui.find_users') }} </ion-title>
      </ion-toolbar>
      <ion-toolbar>
        <ion-searchbar
          v-model="query"
          :placeholder="t('ui.search_by_name_handle_or_public_key')"
          :debounce="600"
          @ionInput="onSearch"
          @ionClear="clearResults"
          show-cancel-button="never"
          animated
        />
      </ion-toolbar>
    </ion-header>

    <ion-content>
      <!-- 検索前 -->
      <div v-if="!searched && !searching" class="hint-area">
        <ion-icon :icon="searchOutline" class="hint-icon" />
        <p> {{ t('ui.search_by_name_or_handle') }} </p>
        <p class="hint-sub"> {{ t('ui.you_can_also_enter_a_full_64') }} </p>
      </div>

      <!-- 検索中 -->
      <div v-if="searching" class="hint-area">
        <ion-spinner name="crescent" />
        <p> {{ t('ui.searching') }} </p>
      </div>

      <!-- 結果 -->
      <ion-list v-if="results.length > 0">
        <ion-list-header>
          <ion-label> {{ t('ui.users', { p0: results.length }) }} </ion-label>
        </ion-list-header>
        <ion-item
          v-for="profile in results"
          :key="profile.publicKey"
          button
          @click="openProfile(profile)"
        >
          <ion-avatar slot="start">
            <img v-if="profile.avatarUri" :src="profile.avatarUri" />
            <div v-else class="avatar-ph">{{ profile.displayName.charAt(0).toUpperCase() }}</div>
          </ion-avatar>
          <ion-label>
            <h2>{{ profile.displayName }}</h2>
            <p>@{{ profile.handle }} · <span class="pubkey-short">{{ profile.publicKey.slice(0, 12) }}...</span></p>
          </ion-label>
          <ion-button
            fill="outline"
            size="small"
            slot="end"
            @click.stop="sendRequest(profile)"
            :disabled="isConnected(profile.publicKey) || isSending(profile.publicKey)"
          >
            <ion-spinner v-if="isSending(profile.publicKey)" name="crescent" slot="start" style="width:14px;height:14px" />
            {{ isConnected(profile.publicKey) ? t('ui.following_eccff1') : t('ui.connect') }}
          </ion-button>
        </ion-item>
      </ion-list>

      <!-- 結果なし -->
      <div v-if="searched && !searching && results.length === 0" class="hint-area">
        <ion-icon :icon="personOutline" class="hint-icon" />
        <p> {{ t('ui.no_users_found_matching', { p0: query }) }} </p>
        <p class="hint-sub"> {{ t('ui.try_another_keyword_or_the_full_public') }} </p>
      </div>
    </ion-content>

    <!-- プロフィールボトムシート -->
    <ion-modal
      :is-open="showProfile"
      :initial-breakpoint="0.6"
      :breakpoints="[0, 0.6, 1]"
      handle-behavior="cycle"
      @didDismiss="showProfile = false"
    >
      <ion-content class="ion-padding modal-body" v-if="selectedProfile">
        <div class="modal-info">
          <ion-avatar class="modal-avatar">
            <img v-if="selectedProfile.avatarUri" :src="selectedProfile.avatarUri" />
            <div v-else class="avatar-ph large">{{ selectedProfile.displayName.charAt(0).toUpperCase() }}</div>
          </ion-avatar>
          <h2>{{ selectedProfile.displayName }}</h2>
          <p class="modal-handle">@{{ selectedProfile.handle }}</p>
          <p class="modal-key">{{ selectedProfile.publicKey }}</p>
        </div>
        <div class="modal-actions">
          <ion-button
            expand="block"
            color="primary"
            @click="sendRequest(selectedProfile)"
            :disabled="isConnected(selectedProfile.publicKey) || isSending(selectedProfile.publicKey)"
          >
            <ion-spinner v-if="isSending(selectedProfile.publicKey)" slot="start" name="crescent" />
            <ion-icon v-else :icon="personAddOutline" slot="start" />
            {{ isConnected(selectedProfile.publicKey) ? t('ui.following_eccff1') : t('ui.send_connection_request') }}
          </ion-button>
          <ion-button expand="block" fill="outline" @click="saveLocally(selectedProfile)">
            {{ t('ui.save_contact_locally') }}
          </ion-button>
          <p class="hint-sub">{{ t('ui.local_contact_notice') }}</p>
          <ion-button expand="block" fill="outline" @click="openChat(selectedProfile)">
            <ion-icon :icon="chatbubbleOutline" slot="start" /> {{ t('ui.send_message') }} </ion-button>
        </div>
      </ion-content>
    </ion-modal>
  </ion-page>
</template>

<script setup lang="ts">
import { requestConnection } from '@/services/connectionService'
import { useI18n } from 'vue-i18n'
const { t } = useI18n()
import {
  IonPage, IonHeader, IonToolbar, IonTitle, IonContent, IonSearchbar,
  IonList, IonListHeader, IonItem, IonLabel, IonAvatar, IonButton,
  IonIcon, IonSpinner, IonModal,
  toastController, onIonViewWillLeave,
} from '@ionic/vue'
import { searchOutline, personOutline, personAddOutline, chatbubbleOutline } from 'ionicons/icons'
import { ref, onUnmounted } from 'vue'
import { useRouter } from 'vue-router'
import { nostrService } from '@/services/nostrService'
import { useConversationsStore } from '@/stores/conversations'
import type { PeerProfile } from '@/types'

const router = useRouter()
const conversationsStore = useConversationsStore()

const query = ref('')
const results = ref<PeerProfile[]>([])
const searched = ref(false)
const searching = ref(false)
const showProfile = ref(false)
const selectedProfile = ref<PeerProfile | null>(null)
const sendingSet = ref<Set<string>>(new Set())

let cancelPrev: (() => void) | null = null

// 重複除去用
const seenKeys = new Set<string>()

function isConnected(pubkey: string): boolean {
  return conversationsStore.followList.has(pubkey)
}
function isSending(pubkey: string): boolean {
  return sendingSet.value.has(pubkey)
}

let searchGeneration = 0
let searchTimeout: ReturnType<typeof setTimeout> | undefined

async function onSearch() {
  const q = query.value.trim()
  clearResults()
  if (!q) return
  const generation = searchGeneration
  searching.value = true
  searchTimeout = setTimeout(() => {
    if (generation !== searchGeneration) return
    searching.value = false
    searched.value = true
    cancelPrev?.()
    cancelPrev = null
  }, 8500)
  try {
    const cancel = await nostrService.searchUsers(q, (profile) => {
      if (generation !== searchGeneration || seenKeys.has(profile.publicKey)) return
      seenKeys.add(profile.publicKey)
      results.value.push(profile)
      searching.value = false
      searched.value = true
    })
    if (generation !== searchGeneration) cancel()
    else cancelPrev = cancel
  } finally {
    if (generation === searchGeneration && !nostrService.isEnabled()) {
      searching.value = false
      searched.value = true
    }
  }
}

function clearResults() {
  searchGeneration++
  clearTimeout(searchTimeout)
  cancelPrev?.()
  cancelPrev = null
  results.value = []
  searched.value = false
  searching.value = false
  seenKeys.clear()
}
onUnmounted(clearResults)
onIonViewWillLeave(clearResults)

async function saveLocally(profile: PeerProfile) {
  await conversationsStore.saveContact(profile)
  await conversationsStore.follow(profile.publicKey)
  showProfile.value = false
  const toast = await toastController.create({
    message: t('ui.contact_saved_locally'), duration: 2000, position: 'top',
  })
  await toast.present()
}

function openProfile(profile: PeerProfile) {
  selectedProfile.value = profile
  showProfile.value = true
}

async function sendRequest(profile: PeerProfile) {
  if (!profile) return
  if (sendingSet.value.has(profile.publicKey)) return

  sendingSet.value = new Set([...sendingSet.value, profile.publicKey])
  showProfile.value = false

  try {
    const self = nostrService.account
    if (!self || conversationsStore.blockList.has(profile.publicKey)) throw new Error('Unavailable contact')
    const route = await requestConnection(self, profile.publicKey)
    await conversationsStore.saveContact(profile)
    const toast = await toastController.create({
      message: t('ui.connection_waiting_via', { p0: route === 'ble' ? 'BLE' : 'Nostr' }),
      duration: 2500, color: 'success', position: 'top',
    })
    await toast.present()
  } catch {
    const toast = await toastController.create({
      message: t('ui.connection_send_failed'),
      duration: 3000, color: 'danger', position: 'top',
    })
    await toast.present()
  } finally {
    const next = new Set(sendingSet.value)
    next.delete(profile.publicKey)
    sendingSet.value = next
  }
}

async function openChat(profile: PeerProfile) {
  await conversationsStore.saveContact(profile)
  showProfile.value = false
  router.push(`/chat/${profile.publicKey}`)
}
</script>

<style scoped>
.hint-area {
  display: flex; flex-direction: column; align-items: center;
  justify-content: center; padding: 4rem 2rem; gap: 1rem;
  color: var(--ion-color-medium); text-align: center;
}
.hint-icon { font-size: 3.5rem; opacity: 0.35; }
.hint-sub { font-size: 0.8rem; opacity: 0.7; margin: 0; }
.avatar-ph {
  width: 100%; height: 100%;
  display: flex; align-items: center; justify-content: center;
  background: var(--ion-color-primary); color: black;
  font-weight: 700; font-size: 1.1rem; border-radius: 50%;
}
.avatar-ph.large { font-size: 2rem; background: var(--ion-color-secondary); color: white; }
.pubkey-short { font-family: monospace; font-size: 0.75em; opacity: 0.7; }
.modal-body { --padding-bottom: calc(var(--ion-safe-area-bottom, 0px) + 16px); }
.modal-info {
  display: flex; flex-direction: column; align-items: center;
  padding: 1.2rem 0 1rem; gap: 0.3rem; text-align: center;
}
.modal-avatar { width: 80px; height: 80px; margin-bottom: 0.5rem; }
.modal-info h2 { margin: 0; font-size: 1.3rem; font-weight: 700; }
.modal-handle { margin: 0; color: var(--ion-color-medium); }
.modal-key {
  margin: 0; font-size: 0.6rem; font-family: monospace;
  color: var(--ion-color-medium); word-break: break-all; opacity: 0.6;
  padding: 0 1rem;
}
.modal-actions { display: flex; flex-direction: column; gap: 8px; padding-bottom: 16px; }
</style>

