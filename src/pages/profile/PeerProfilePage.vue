<template>
  <ion-page>
    <ion-header>
      <ion-toolbar>
        <ion-buttons slot="start">
          <ion-back-button :text="t('common.back')" />
        </ion-buttons>
        <ion-title>{{ peerProfile?.displayName ?? shortKey }}</ion-title>
      </ion-toolbar>
    </ion-header>

    <ion-content v-if="peerProfile">
      <!-- アバター -->
      <div class="avatar-area">
        <div class="avatar-wrapper">
          <img v-if="peerProfile.avatarUri" :src="peerProfile.avatarUri" class="avatar-img" />
          <div v-else class="avatar-placeholder large">
            {{ peerProfile.displayName.charAt(0).toUpperCase() }}
          </div>
        </div>
        <h2 class="display-name">{{ peerProfile.displayName }}</h2>
        <p class="handle">@{{ peerProfile.handle }}</p>

        <!-- 距離バッジ -->
        <ion-chip v-if="peerProfile.rssi" color="warning" size="small">
          <ion-icon :icon="bluetoothOutline" />
          <ion-label>{{ formatDistance(rssiToDistance(peerProfile.rssi)) }}</ion-label>
        </ion-chip>
      </div>

      <!-- アクションボタン -->
      <div class="action-buttons ion-padding">
        <ion-button v-if="!isBlocked" expand="block" :disabled="requestBusy" @click="connectPeer">{{ t('ui.connection_send_or_retry') }}</ion-button>
        <ion-button expand="block" @click="sendMessage">
          <ion-icon :icon="chatbubbleOutline" slot="start" />
          {{ t('discovery.message') }}
        </ion-button>

        <ion-button
          expand="block"
          :fill="isFollowing ? 'outline' : 'solid'"
          :color="isFollowing ? 'medium' : 'secondary'"
          @click="toggleFollow"
        >
          {{ isFollowing ? t('discovery.unfollow') : t('discovery.follow') }}
        </ion-button>

        <ion-button
          expand="block"
          fill="outline"
          color="danger"
          @click="toggleBlock"
        >
          {{ isBlocked ? t('ui.unblock') : t('discovery.block') }}
        </ion-button>
      </div>

      <!-- 公開鍵 -->
      <ion-list>
        <ion-item>
          <ion-label class="key-text">{{ props.publicKey }}</ion-label>
          <ion-button fill="clear" slot="end" @click="copyKey">
            <ion-icon :icon="copyOutline" />
          </ion-button>
        </ion-item>
      </ion-list>
    </ion-content>

    <ion-content v-else class="ion-padding">
      <ion-spinner />
    </ion-content>
  </ion-page>
</template>

<script setup lang="ts">
import { requestConnection } from '@/services/connectionService'
import {
  IonPage, IonHeader, IonToolbar, IonTitle, IonContent, IonButtons,
  IonBackButton, IonButton, IonChip, IonIcon, IonLabel, IonList, IonItem,
  IonSpinner,
} from '@ionic/vue'
import { chatbubbleOutline, bluetoothOutline, copyOutline } from 'ionicons/icons'
import { ref, computed, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { useConversationsStore } from '@/stores/conversations'
import { nostrService } from '@/services/nostrService'
import type { PeerProfile } from '@/types'
import { Clipboard } from '@capacitor/clipboard'
import { toastController } from '@ionic/vue'

const props = defineProps<{ publicKey: string }>()
const { t } = useI18n()
const router = useRouter()
const conversationsStore = useConversationsStore()

const peerProfile = ref<PeerProfile | null>(null)
const shortKey = computed(() => props.publicKey.slice(0, 12) + '...')
const isFollowing = computed(() => conversationsStore.followList.has(props.publicKey))
const isBlocked = computed(() => conversationsStore.blockList.has(props.publicKey))

function rssiToDistance(rssi: number): number {
  const txPower = -59
  const ratio = rssi * 1.0 / txPower
  if (ratio < 1.0) return Math.pow(ratio, 10)
  return 0.89976 * Math.pow(ratio, 7.7095) + 0.111
}

function formatDistance(m: number): string {
  if (m < 1000) return `${Math.round(m)}m`
  return `${(m / 1000).toFixed(1)}km`
}

const requestBusy = ref(false)
async function connectPeer() {
  const self = nostrService.account
  if (!self || isBlocked.value || requestBusy.value) return
  requestBusy.value = true
  try {
    const route = await requestConnection(self, props.publicKey)
    ;(await toastController.create({ message: t('ui.connection_waiting_via', { p0: route === 'ble' ? 'BLE' : 'Nostr' }), duration: 3500 })).present()
  } catch {
    ;(await toastController.create({ message: t('ui.connection_send_failed'), duration: 4500, color: 'warning' })).present()
  } finally { requestBusy.value = false }
}

function sendMessage() {
  router.push(`/chat/${props.publicKey}`)
}

async function toggleFollow() {
  if (isFollowing.value) {
    await conversationsStore.unfollow(props.publicKey)
  } else {
    await conversationsStore.follow(props.publicKey)
  }
}

async function toggleBlock() {
  if (isBlocked.value) {
    await conversationsStore.unblock(props.publicKey)
  } else {
    await conversationsStore.block(props.publicKey)
  }
}

async function copyKey() {
  try {
    await Clipboard.write({ string: props.publicKey })
    ;(await toastController.create({
      message: t('ui.public_key_copied'), duration: 1500, position: 'top',
    })).present()
  } catch {
    ;(await toastController.create({
      message: t('ui.could_not_copy'), duration: 2000, color: 'warning', position: 'top',
    })).present()
  }
}

onMounted(async () => {
  peerProfile.value = conversationsStore.contacts.get(props.publicKey) ?? null
  // 保存済みのプロフィールを先に出し、裏で最新のkind 0を取り直す。
  const key = props.publicKey
  const fetched = await nostrService.fetchProfile(key)
  if (!fetched) return
  if (conversationsStore.blockList.has(key)) {
    if (!peerProfile.value) peerProfile.value = fetched
    return
  }
  const current = conversationsStore.contacts.get(key)
  await conversationsStore.saveContact({
    ...fetched,
    publicKey: key,
    avatarUri: fetched.avatarUri ?? current?.avatarUri,
    following: current?.following ?? fetched.following,
    blocked: current?.blocked ?? fetched.blocked,
  })
  if (key === props.publicKey) peerProfile.value = conversationsStore.contacts.get(key) ?? fetched
})
</script>

<style scoped>
.avatar-area {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 2rem 0 1rem;
  gap: 0.5rem;
}
.avatar-wrapper {
  width: 96px;
  height: 96px;
}
.avatar-img {
  width: 100%;
  height: 100%;
  border-radius: 50%;
  object-fit: cover;
}
.avatar-placeholder.large {
  width: 96px;
  height: 96px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--ion-color-secondary);
  color: white;
  font-size: 2.5rem;
  font-weight: 700;
  border-radius: 50%;
}
.display-name {
  margin: 0;
  font-size: 1.4rem;
  font-weight: 700;
}
.handle {
  margin: 0;
  color: var(--ion-color-medium);
}
.action-buttons {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.key-text {
  font-size: 0.7rem;
  font-family: monospace;
  word-break: break-all;
  color: var(--ion-color-medium);
}
</style>

