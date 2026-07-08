<template>
  <ion-page>
    <ion-header>
      <ion-toolbar>
        <ion-buttons slot="start">
          <ion-back-button default-href="/tabs/settings" />
        </ion-buttons>
        <ion-title>Nostrリレー</ion-title>
      </ion-toolbar>
    </ion-header>

    <ion-content class="ion-padding">
      <p class="hint">
        メッセージの送受信に使うNostrリレーです。変更はすぐ反映されます(アプリの再起動は不要)。
        空にするとデフォルトのリレーが自動的に使われます。
      </p>

      <ion-list v-if="relays.length > 0">
        <ion-item v-for="(url, idx) in relays" :key="`${idx}-${url}`">
          <ion-label class="relay-url">{{ url }}</ion-label>
          <ion-button fill="clear" color="danger" slot="end" @click="removeRelay(idx)">
            <ion-icon :icon="trashOutline" slot="icon-only" />
          </ion-button>
        </ion-item>
      </ion-list>
      <ion-list v-else>
        <ion-item>
          <ion-label color="medium">
            未設定のためデフォルトの{{ DEFAULT_RELAYS.length }}個のリレーを使用中
          </ion-label>
        </ion-item>
      </ion-list>

      <ion-item class="add-row">
        <ion-input
          v-model="newRelayUrl"
          placeholder="wss://relay.example.com"
          @keyup.enter="addRelay"
        />
        <ion-button slot="end" fill="clear" @click="addRelay">
          <ion-icon :icon="addOutline" slot="icon-only" />
        </ion-button>
      </ion-item>

      <ion-button expand="block" fill="outline" class="ion-margin-top" @click="resetToDefault">
        デフォルトのリレーに戻す
      </ion-button>
    </ion-content>
  </ion-page>
</template>

<script setup lang="ts">
import {
  IonPage, IonHeader, IonToolbar, IonTitle, IonContent, IonButtons, IonBackButton,
  IonList, IonItem, IonLabel, IonInput, IonButton, IonIcon,
  toastController,
} from '@ionic/vue'
import { trashOutline, addOutline } from 'ionicons/icons'
import { ref } from 'vue'
import { useSettingsStore } from '@/stores/settings'
import { nostrService, DEFAULT_RELAYS } from '@/services/nostrService'

const settingsStore = useSettingsStore()
const relays = ref<string[]>([...(settingsStore.settings.nostrRelays ?? [])])
const newRelayUrl = ref('')

function isValidRelayUrl(url: string): boolean {
  return /^wss?:\/\/.+/i.test(url.trim())
}

/** 設定を保存し、再起動なしで即座に反映されるよう実行中のNostrServiceにも渡す */
async function persist() {
  await settingsStore.update({ nostrRelays: [...relays.value] })
  nostrService.setRelays(relays.value)
}

async function addRelay() {
  const url = newRelayUrl.value.trim().replace(/\/+$/, '')
  if (!url) return
  if (!isValidRelayUrl(url)) {
    ;(await toastController.create({
      message: 'wss:// または ws:// で始まるURLを入力してください',
      duration: 2500, color: 'warning', position: 'top',
    })).present()
    return
  }
  if (relays.value.includes(url)) {
    newRelayUrl.value = ''
    return
  }
  relays.value = [...relays.value, url]
  newRelayUrl.value = ''
  await persist()
}

async function removeRelay(idx: number) {
  relays.value = relays.value.filter((_, i) => i !== idx)
  await persist()
}

async function resetToDefault() {
  relays.value = [...DEFAULT_RELAYS]
  await persist()
  ;(await toastController.create({
    message: 'デフォルトのリレーに戻しました', duration: 1500, color: 'success', position: 'top',
  })).present()
}
</script>

<style scoped>
.hint {
  font-size: 0.82rem; color: var(--ion-color-medium);
  margin: 0 0 12px; line-height: 1.5;
}
.relay-url { font-family: monospace; font-size: 0.85rem; word-break: break-all; }
.add-row { margin-top: 12px; }
</style>
