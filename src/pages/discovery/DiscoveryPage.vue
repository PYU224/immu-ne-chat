<template>
  <ion-page>
    <ion-header>
      <ion-toolbar>
        <ion-title>{{ t('discovery.title') }}</ion-title>
        <ion-buttons slot="end">
          <ion-button @click="scan(true)" :disabled="scanning">
            <ion-icon :icon="refreshOutline" />
          </ion-button>
        </ion-buttons>
      </ion-toolbar>
      <!-- 検索レイヤー状態バー -->
      <ion-toolbar class="layer-bar">
        <div class="layer-chips">
          <ion-chip v-if="enabledRoutes.aware" :color="layerStatus.wifi === 'active' ? 'success' : layerStatus.wifi === 'scanning' ? 'warning' : 'medium'" class="layer-chip">
            <ion-icon :icon="wifiOutline" />
            <ion-label>WiFi Aware</ion-label>
            <ion-spinner v-if="layerStatus.wifi === 'scanning'" name="dots" class="chip-spinner" />
          </ion-chip>
          <ion-chip v-if="enabledRoutes.ble" :color="layerStatus.ble === 'active' ? 'success' : layerStatus.ble === 'scanning' ? 'primary' : 'medium'" class="layer-chip">
            <ion-icon :icon="bluetoothOutline" />
            <ion-label>BLE</ion-label>
            <ion-spinner v-if="layerStatus.ble === 'scanning'" name="dots" class="chip-spinner" />
          </ion-chip>
          <ion-chip v-if="enabledRoutes.nostr" :color="layerStatus.nostr === 'active' ? 'success' : layerStatus.nostr === 'scanning' ? 'tertiary' : 'medium'" class="layer-chip">
            <ion-icon :icon="globeOutline" />
            <ion-label>Nostr</ion-label>
            <ion-spinner v-if="layerStatus.nostr === 'scanning'" name="dots" class="chip-spinner" />
          </ion-chip>
        </div>
      </ion-toolbar>
    </ion-header>

    <ion-content :fullscreen="true">
      <ion-refresher slot="fixed" @ionRefresh="refresh($event)">
        <ion-refresher-content />
      </ion-refresher>

      <!-- Nostr範囲スライダー -->
      <div v-if="enabledRoutes.nostr" class="range-control ion-padding-horizontal">
        <ion-range
          v-model="discoveryRange" :min="5" :max="40" :step="5"
          :pin="true" :snaps="true" color="primary" @ionChange="onRangeChange"
        >
          <ion-label slot="start">5km</ion-label>
          <ion-label slot="end">40km</ion-label>
        </ion-range>
        <p class="range-hint"> {{ t('ui.nostr_discovery_radius_km', { p0: discoveryRange }) }} </p>
      </div>

      <!-- ピアリスト（レイヤー別グループ表示） -->
      <template v-if="sortedPeers.length > 0">
        <!-- WiFi Aware -->
        <template v-if="wifiPeers.length > 0">
          <div class="layer-section-header">
            <ion-icon :icon="wifiOutline" color="success" />
            <span> {{ t('ui.wi_fi_aware_nearby') }} </span>
          </div>
          <ion-list>
            <ion-item v-for="peer in wifiPeers" :key="peerKey(peer)" button @click="onPeerTap(peer)">
              <ion-avatar slot="start">
                <img v-if="peerAvatar(peer)" :src="peerAvatar(peer)" />
                <div v-else class="avatar-placeholder">{{ peerInitial(peer) }}</div>
              </ion-avatar>
              <ion-label>
                <h2>{{ peerDisplayName(peer) }}</h2>
                <p v-if="hasNostrKey(peer)" class="handle-line">@{{ peerHandle(peer) }}</p>
              </ion-label>
              <div slot="end" class="distance-badge">
                <ion-icon :icon="wifiOutline" class="transport-icon success" />
                <span class="distance-text">{{ formatDistance(peer.estimatedDistanceMeters ?? null) }}</span>
              </div>
            </ion-item>
          </ion-list>
        </template>

        <!-- BLE -->
        <template v-if="blePeers.length > 0">
          <div class="layer-section-header">
            <ion-icon :icon="bluetoothOutline" color="primary" />
            <span> {{ t('ui.ble_nearby') }} </span>
          </div>
          <ion-list>
            <ion-item v-for="peer in blePeers" :key="peerKey(peer)" button @click="onPeerTap(peer)">
              <ion-avatar slot="start">
                <img v-if="peerAvatar(peer)" :src="peerAvatar(peer)" />
                <div v-else class="avatar-placeholder">{{ peerInitial(peer) }}</div>
              </ion-avatar>
              <ion-label>
                <h2>{{ peerDisplayName(peer) }}</h2>
                <p v-if="hasNostrKey(peer)" class="handle-line">@{{ peerHandle(peer) }}</p>
                <p v-else class="resolving-line">
                  <ion-spinner name="dots" style="width:12px;height:12px;margin-right:4px" /> {{ t('ui.retrieving_public_key') }} </p>
              </ion-label>
              <div slot="end" class="distance-badge">
                <ion-icon :icon="bluetoothOutline" class="transport-icon primary" />
                <span class="distance-text">{{ formatDistance(peer.estimatedDistanceMeters ?? null) }}</span>
              </div>
            </ion-item>
          </ion-list>
        </template>

        <!-- Nostr -->
        <template v-if="nostrPeers.length > 0">
          <div class="layer-section-header">
            <ion-icon :icon="globeOutline" color="tertiary" />
            <span> {{ t('ui.nostr_within_km', { p0: discoveryRange }) }} </span>
          </div>
          <ion-list>
            <ion-item v-for="peer in nostrPeers" :key="peerKey(peer)" button @click="onPeerTap(peer)">
              <ion-avatar slot="start">
                <img v-if="peerAvatar(peer)" :src="peerAvatar(peer)" />
                <div v-else class="avatar-placeholder">{{ peerInitial(peer) }}</div>
              </ion-avatar>
              <ion-label>
                <h2>{{ peerDisplayName(peer) }}</h2>
                <p class="handle-line">@{{ peerHandle(peer) }}</p>
              </ion-label>
              <div slot="end" class="distance-badge">
                <ion-icon :icon="globeOutline" class="transport-icon tertiary" />
                <span class="distance-text nostr-dist">{{ formatDistance(peer.estimatedDistanceMeters ?? null) }}</span>
              </div>
            </ion-item>
          </ion-list>
        </template>
      </template>

      <div v-else class="empty-state">
        <ion-icon :icon="peopleOutline" class="empty-icon" />
        <p>{{ scanning ? t('ui.searching') : t('discovery.no_peers') }}</p>
        <ion-button v-if="!scanning" fill="outline" @click="scan(true)">
          <ion-icon :icon="refreshOutline" slot="start" /> {{ t('ui.rescan') }} </ion-button>
      </div>
    </ion-content>

    <!-- ピア操作ボトムシート -->
    <ion-modal
      :is-open="showRequestModal"
      :initial-breakpoint="0.6"
      :breakpoints="[0, 0.6, 1]"
      handle-behavior="cycle"
      @didDismiss="showRequestModal = false"
    >
      <ion-content class="ion-padding modal-content" v-if="selectedPeer">
        <div class="modal-peer-info">
          <ion-avatar class="modal-avatar">
            <img v-if="peerAvatar(selectedPeer)" :src="peerAvatar(selectedPeer)" />
            <div v-else class="avatar-placeholder large">{{ peerInitial(selectedPeer) }}</div>
          </ion-avatar>
          <h2>{{ peerDisplayName(selectedPeer) }}</h2>
          <p class="modal-handle" v-if="hasNostrKey(selectedPeer)">@{{ peerHandle(selectedPeer) }}</p>
          <div v-if="hasNostrKey(selectedPeer)" class="modal-badges">
            <ion-chip v-if="isContact(selectedPeer)" color="success" outline>{{ t('ui.saved_contact') }}</ion-chip>
            <ion-chip v-if="conversationsStore.followList.has(peerKey(selectedPeer))" color="primary" outline>{{ t('ui.following_eccff1') }}</ion-chip>
          </div>
          <key-identity v-if="hasNostrKey(selectedPeer)" :public-key="peerKey(selectedPeer)" :size="32" />
          <p v-if="peerBio(selectedPeer)" class="modal-bio">{{ peerBio(selectedPeer) }}</p>
          <lookalike-warning v-if="hasNostrKey(selectedPeer)"
            :profile="{ publicKey: peerKey(selectedPeer), displayName: peerDisplayName(selectedPeer), avatarUri: peerAvatar(selectedPeer) }" />

          <!-- トランスポート表示 -->
          <div class="modal-transport">
            <ion-chip :color="selectedPeer.transport === 'wifi-direct' ? 'success' : selectedPeer.transport === 'ble' ? 'primary' : 'tertiary'" size="small">
              <ion-icon :icon="selectedPeer.transport === 'wifiaware' ? wifiOutline : selectedPeer.transport === 'ble' ? bluetoothOutline : globeOutline" />
              <ion-label>{{ selectedPeer.transport === 'wifiaware' ? 'WiFi Aware' : selectedPeer.transport === 'ble' ? 'BLE' : 'Nostr' }}</ion-label>
            </ion-chip>
            <span class="modal-dist" v-if="selectedPeer.estimatedDistanceMeters != null">
              {{ formatDistance(selectedPeer.estimatedDistanceMeters) }}
            </span>
          </div>

          <div v-if="!hasNostrKey(selectedPeer)" class="resolving-block">
            <ion-spinner name="crescent" />
            <p> {{ t('ui.retrieving_public_key') }} </p>
          </div>
        </div>

        <div class="modal-actions">
          <p v-if="connectionStatus">{{ connectionStatus }}</p>
          <ion-button expand="block" @click="sendRequest" :disabled="requestSending || !hasNostrKey(selectedPeer)">
            <ion-spinner v-if="requestSending" slot="start" name="crescent" />
            {{ t('ui.connection_send_or_retry') }}
          </ion-button>
          <ion-button expand="block" fill="outline" @click="openChat" :disabled="!hasNostrKey(selectedPeer)">
            <ion-icon :icon="chatbubbleOutline" slot="start" />{{ t('ui.send_message') }}
          </ion-button>
          <ion-button expand="block" fill="outline" @click="openPeerProfile" :disabled="!hasNostrKey(selectedPeer)">
            <ion-icon :icon="personOutline" slot="start" />{{ t('ui.view_profile') }}
          </ion-button>
          <ion-button expand="block" fill="outline" color="danger" @click="blockPeer"> {{ t('ui.block') }} </ion-button>
        </div>
      </ion-content>
    </ion-modal>
  </ion-page>
</template>

<script setup lang="ts">
import { requestConnection } from '@/services/connectionService'
import { connectionLedger } from '@/services/connectionLedger'
import {
  IonPage, IonHeader, IonToolbar, IonTitle, IonContent, IonList, IonItem,
  IonLabel, IonAvatar, IonChip, IonIcon, IonButton, IonButtons,
  IonRefresher, IonRefresherContent, IonRange, IonModal, IonSpinner,
  alertController, toastController,
} from '@ionic/vue'
import {
  peopleOutline, globeOutline, bluetoothOutline, wifiOutline,
  refreshOutline, personAddOutline, chatbubbleOutline, personOutline,
} from 'ionicons/icons'
import KeyIdentity from '@/components/KeyIdentity.vue'
import LookalikeWarning from '@/components/LookalikeWarning.vue'
import { isPlaceholderName } from '@/services/peerProfile'
import { ref, computed, onMounted, onUnmounted, reactive, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { useSettingsStore } from '@/stores/settings'
import { useConversationsStore } from '@/stores/conversations'
import { nostrService } from '@/services/nostrService'
import { bleService } from '@/services/bleService'
import { useAccountStore } from '@/stores/account'
import { getPeerCapabilities } from '@/composables/useTransport'
import { debugLogger } from '@/services/debugLogger'
import { bleMessaging } from '@/services/bleMessaging'
import type { NearbyPeer, PeerProfile } from '@/types'
import { transportPolicy } from '@/services/transportPolicy'

const { t } = useI18n()
const router = useRouter()
const settingsStore = useSettingsStore()
const accountStore = useAccountStore()
const conversationsStore = useConversationsStore()
const enabledRoutes = computed(() => transportPolicy.snapshot().enabled)

const peers = ref<Map<string, NearbyPeer>>(new Map())
const discoveryRange = computed({
  get: () => settingsStore.settings.discoveryRangeKm ?? 10,
  set: value => { settingsStore.settings.discoveryRangeKm = value },
})
const showRequestModal = ref(false)
const selectedPeer = ref<NearbyPeer | null>(null)
const requestSending = ref(false)
const scanning = ref(false)
const lastGeoSuccess = ref(false)
let bleStarted = false  // BLEは一度だけ起動

// 各レイヤーの状態: 'idle' | 'scanning' | 'active'
const layerStatus = reactive({ wifi: 'idle', ble: 'idle', nostr: 'idle' })

// _peerCapabilities（App.vueが更新するシングルトン）を監視して
// WiFi Aware で発見済みのピアを peers.value に追加/削除する。
// これにより DiscoveryPage の WiFi Aware セクションと layerStatus.wifi が正しく動作する。
const _peerCaps = getPeerCapabilities()
watch(
  () => [..._peerCaps.entries()].filter(([, cap]) => cap.wifiAware).map(([pk]) => pk).join(','),
  (pks) => {
    const activePks = new Set(pks ? pks.split(',') : [])
    // 消えたWiFi Awareピアをpeers.valueから削除
    for (const [key, peer] of peers.value) {
      if (peer.transport === 'wifiaware' && !activePks.has(key)) {
        peers.value.delete(key)
      }
    }
    // 新しく発見されたWiFi Awareピアをpeers.valueに追加
    for (const pk of activePks) {
      if (!peers.value.has(pk)) {
        const contact = conversationsStore.contacts.get(pk)
        peers.value.set(pk, {
          peerId: pk, pubkey: pk, publicKey: pk,
          profile: contact ? {
            publicKey: pk,
            displayName: contact.displayName,
            handle: contact.handle,
            avatarUri: contact.avatarUri,
          } : undefined,
          estimatedDistanceMeters: undefined,
          transport: 'wifiaware',
          discoveredAt: Date.now(),
        })
      }
    }
    layerStatus.wifi = activePks.size > 0 ? 'active' : 'idle'
  },
  { immediate: true }
)

// ── ヘルパー ──
function isValidNostrKey(key: string): boolean { return /^[0-9a-f]{64}$/.test(key) }
function hasNostrKey(peer: NearbyPeer): boolean {
  return isValidNostrKey(peer.profile?.publicKey ?? peer.pubkey ?? peer.publicKey ?? '')
}
function peerKey(peer: NearbyPeer): string {
  return peer.profile?.publicKey ?? peer.pubkey ?? peer.publicKey ?? peer.peerId
}
/**
 * 表示するプロフィール。署名付きで更新される連絡先の保存分と、Nostrで取得した分の
 * うち新しい方を使う。BLE/NANの名乗り(署名なし)は、どちらも無い時だけ使う。
 */
function bestProfile(peer: NearbyPeer): PeerProfile | undefined {
  const key = peerKey(peer)
  const contact = isValidNostrKey(key) ? conversationsStore.contacts.get(key) : undefined
  const usableContact = contact && !isPlaceholderName(contact.displayName, key) ? contact : undefined
  const fetched = peer.profile
  if (usableContact && (!fetched || (usableContact.profileUpdatedAt ?? -1) >= (fetched.profileUpdatedAt ?? -1))) return usableContact
  return fetched ?? usableContact
}
function isContact(peer: NearbyPeer): boolean {
  const key = peerKey(peer)
  return conversationsStore.contacts.has(key) && !conversationsStore.blockList.has(key)
}
function peerBio(peer: NearbyPeer): string | undefined {
  return bestProfile(peer)?.bio
}
function openPeerProfile() {
  if (!selectedPeer.value) return
  const key = peerKey(selectedPeer.value)
  if (!isValidNostrKey(key)) return
  showRequestModal.value = false
  router.push(`/profile/${key}`)
}
function peerDisplayName(peer: NearbyPeer): string {
  const name = bestProfile(peer)?.displayName ?? peer.displayName
  if (name && name !== '?') return name
  if (peer.handle && !peer.handle.includes(':')) return peer.handle
  return t('ui.unknown_user')
}
function peerHandle(peer: NearbyPeer): string {
  const h = bestProfile(peer)?.handle ?? peer.handle ?? ''
  return h.includes(':') ? '...' : h
}
function peerAvatar(peer: NearbyPeer): string | undefined {
  return bestProfile(peer)?.avatarUri || peer.avatar
}
function peerInitial(peer: NearbyPeer): string {
  return peerDisplayName(peer).charAt(0).toUpperCase() || '?'
}
function formatDistance(meters: number | null): string {
  if (meters == null) return '?'
  if (meters < 1000) return `${Math.round(meters)}m`
  return `${(meters / 1000).toFixed(1)}km`
}

// ── レイヤー別ソート ──
const allPeers = computed(() =>
  Array.from(peers.value.values())
    .filter(p => !conversationsStore.blockList.has(peerKey(p)))
)
const wifiPeers = computed(() =>
  allPeers.value
    .filter(p => enabledRoutes.value.aware && p.transport === 'wifiaware')
    .sort((a, b) => (a.estimatedDistanceMeters ?? 999) - (b.estimatedDistanceMeters ?? 999))
)
const blePeers = computed(() =>
  allPeers.value
    .filter(p => enabledRoutes.value.ble && p.transport === 'ble')
    .sort((a, b) => (a.estimatedDistanceMeters ?? 999) - (b.estimatedDistanceMeters ?? 999))
)
const nostrPeers = computed(() =>
  allPeers.value
    .filter(p => enabledRoutes.value.nostr && p.transport === 'nostr')
    .sort((a, b) => (a.estimatedDistanceMeters ?? 999) - (b.estimatedDistanceMeters ?? 999))
)
// 全ピア（表示用）
const sortedPeers = computed(() => [
  ...wifiPeers.value,
  ...blePeers.value,
  ...nostrPeers.value,
])

// ── BLEピアのNostr公開鍵逆引き ──
async function resolveBleNostrKey(peer: NearbyPeer) {
  if (!transportPolicy.isAllowed('nostr')) return
  const key = peerKey(peer)
  if (isValidNostrKey(key)) return
  const handle = peer.handle ?? peer.displayName
  if (!handle || handle.includes(':')) return
  try {
    const profile = await nostrService.lookupByHandle(handle)
    if (profile) {
      const existing = peers.value.get(key) ?? peer
      const updated: NearbyPeer = { ...existing, pubkey: profile.publicKey, publicKey: profile.publicKey, profile }
      peers.value.delete(key)
      peers.value.set(profile.publicKey, updated)
      if (selectedPeer.value && peerKey(selectedPeer.value) === key) selectedPeer.value = updated
    }
  } catch { }
}

// ── ピアタップ ──
const connectionStatus = ref('')
async function onPeerTap(peer: NearbyPeer) {
  connectionStatus.value = ''
  selectedPeer.value = peer
  showRequestModal.value = true
  const key = peerKey(peer)
  if (accountStore.account) {
    const state = await connectionLedger.status(accountStore.account.publicKey, key)
    connectionStatus.value = t(`ui.connection_status_${state}`)
  }
  // 表示は保存分で即座に出し、最新のkind 0を裏で取り直す(古い名前のままにしない)。
  if (transportPolicy.isAllowed('nostr') && isValidNostrKey(key)) {
    nostrService.fetchProfile(key).then(profile => {
      if (profile) {
        const existing = peers.value.get(key)
        if (existing) {
          const updated = { ...existing, profile }
          peers.value.set(key, updated)
          if (selectedPeer.value && peerKey(selectedPeer.value) === key) selectedPeer.value = updated
        }
      }
    })
  } else if (!isValidNostrKey(key)) {
    resolveBleNostrKey(peer)
  }
}

// ── 接続リクエスト送信 ──
async function sendRequest() {
  if (!selectedPeer.value) return
  const peer = selectedPeer.value
  const targetPubkey = peerKey(peer)

  if (!isValidNostrKey(targetPubkey)) {
    ;(await toastController.create({
      message: t('ui.the_public_key_is_not_available_yet'),
      duration: 3000, color: 'warning', position: 'top',
    })).present()
    return
  }

  requestSending.value = true
  let sent = false

  try {
    const self = accountStore.account
    if (!self || conversationsStore.blockList.has(targetPubkey)) throw new Error('Unavailable contact')
    const route = await requestConnection(self, targetPubkey)
    sent = true

    if (sent) {
      // 送信元プロフィールをコンタクトに仮登録
      const profile = peer.profile ?? (isValidNostrKey(targetPubkey) ? {
        publicKey: targetPubkey,
        handle: peer.handle ?? '',
        displayName: peer.displayName ?? peer.handle ?? t('ui.unknown'),
        avatarUri: undefined, following: false, blocked: false,
      } : null)
      if (profile) await conversationsStore.saveContact(profile)

      showRequestModal.value = false
      const label = route === 'ble' ? 'BLE' : 'Nostr'
      ;(await toastController.create({
        message: t('ui.connection_waiting_via', { p0: label }),
        duration: 2000, color: 'success', position: 'top',
      })).present()
    }
  } catch (e: any) {
    debugLogger.error('APP', 'sendRequest failed', e?.message)
    ;(await toastController.create({
      message: t('ui.connection_send_failed'),
      duration: 3000, color: 'danger', position: 'top',
    })).present()
  } finally {
    requestSending.value = false
  }
}

// フォロー済み判定
function isFollowed(peer: NearbyPeer | null): boolean {
  if (!peer) return false
  const key = peerKey(peer)
  const result = conversationsStore.followList.has(key)
  debugLogger.debug('APP', `isFollowed(${key.slice(0,12)})=${result}`, `followList=${Array.from(conversationsStore.followList as Set<string>).map((k:string)=>k.slice(0,8)).join(',')}`)
  return result
}

async function openChat() {
  if (!selectedPeer.value) return
  const peer = selectedPeer.value
  const targetPubkey = peerKey(peer)

  if (!isValidNostrKey(targetPubkey)) {
    ;(await toastController.create({
      message: t('ui.the_public_key_is_not_available_yet_67e43c'), duration: 2000, color: 'warning', position: 'top',
    })).present()
    return
  }

  // BLEデータ + Nostrプロフィール + contactsキャッシュを統合して確実に保存
  const cached = conversationsStore.contacts.get(targetPubkey)
  const merged: PeerProfile = {
    publicKey: targetPubkey,
    handle: peer.profile?.handle ?? peer.handle ?? cached?.handle ?? '',
    displayName: peer.profile?.displayName ?? peer.displayName ?? cached?.displayName ?? targetPubkey.slice(0, 12),
    avatarUri: peer.profile?.avatarUri ?? peer.avatar ?? cached?.avatarUri,
    following: conversationsStore.followList.has(targetPubkey),
    blocked: cached?.blocked ?? false,
    bio: peer.profile?.bio ?? cached?.bio,
  }
  debugLogger.info('APP', `openChat saveContact: ${merged.displayName}`, `avatar=${!!merged.avatarUri}`)
  await conversationsStore.saveContact(merged)

  showRequestModal.value = false
  router.push(`/chat/${targetPubkey}`)
}

async function blockPeer() {
  if (!selectedPeer.value) return
  const alert = await alertController.create({
    header: t('ui.confirm_block'), message: t('ui.block_6acbae', { p0: peerDisplayName(selectedPeer.value) }),
    buttons: [
      { text: t('ui.cancel'), role: 'cancel' },
      { text: t('ui.block'), role: 'destructive', handler: async () => {
        await conversationsStore.block(peerKey(selectedPeer.value!))
        showRequestModal.value = false
      }},
    ],
  })
  await alert.present()
}

// ════════════════════════════════════════════════
//  メインスキャン関数
//  WiFi Aware → BLE → Nostr の順に並列起動し、
//  近い範囲から順に結果を表示
// ════════════════════════════════════════════════
async function scan(manual = false) {
  // 子コンポーネントのonMountedはApp.vueのsettings読み込み完了前に走り得る。
  // policy確定前は既定値autoでNostrへ出ず、ここで必ず起動設定を待つ。
  if (!transportPolicy.isConfigured()) {
    debugLogger.info('POLICY', 'Discovery scan waiting for startup policy')
    await transportPolicy.whenConfigured()
  }
  if (scanning.value) return
  scanning.value = true
  // BLEとWiFi Awareのピアは継続、Nostrピアのみクリア
  for (const [key, peer] of peers.value) {
    if (peer.transport !== 'ble' && peer.transport !== 'wifiaware') peers.value.delete(key)
  }
  debugLogger.info('APP', '=== scan() START ===')
  // layerStatus.wifi は _peerCapabilities watch が管理するためここではリセットしない
  layerStatus.ble = 'idle'
  layerStatus.nostr = 'idle'

  // 位置情報取得（Nostr用 + broadcastLocation用）
  let lat: number | undefined, lng: number | undefined
  if (transportPolicy.isAllowed('nostr')) await new Promise<void>(resolve => {
    navigator.geolocation.getCurrentPosition(
      pos => {
        lat = pos.coords.latitude
        lng = pos.coords.longitude
        lastGeoSuccess.value = true
        debugLogger.success('APP', 'Geolocation OK', `lat=${lat.toFixed(4)} lng=${lng.toFixed(4)}`)
        resolve()
      },
      err => {
        lastGeoSuccess.value = false
        debugLogger.warn('APP', 'Geolocation failed', err?.message)
        resolve()
      },
      { timeout: 5000, enableHighAccuracy: false }
    )
  })

  // ── Layer 1: BLE ──
  // BLEはApp.vueのonMountedで一度だけinitialize+start済み。
  // ここではコールバック設定のみ行う（start()を再呼び出しするとAndroidがスキャンを無効化する）
  if (transportPolicy.isAllowed('ble') && accountStore.account && !bleStarted) {
    bleStarted = true
    bleService.onPeersChanged = (blePeers) => {
      layerStatus.ble = blePeers.length > 0 ? 'active' : 'scanning'
      for (const blePeer of blePeers) {
        if (blePeer.pubkey === accountStore.account?.publicKey) continue
        const key = (blePeer.pubkey && isValidNostrKey(blePeer.pubkey))
          ? blePeer.pubkey : blePeer.deviceAddress
        const existing = peers.value.get(key)
        // contactsキャッシュから既知アバターを即座に反映
        const cachedContact = conversationsStore.contacts.get(key)
        const cachedProfile = cachedContact ? {
          publicKey: cachedContact.publicKey,
          handle: cachedContact.handle,
          displayName: cachedContact.displayName,
          avatarUri: cachedContact.avatarUri,
          following: cachedContact.following,
          blocked: cachedContact.blocked,
        } : existing?.profile

        const newPeer: NearbyPeer = {
          peerId: blePeer.deviceAddress || blePeer.pubkey || '', pubkey: blePeer.pubkey, publicKey: blePeer.pubkey,
          handle: blePeer.handle ?? cachedContact?.handle, 
          displayName: blePeer.displayName ?? cachedContact?.displayName,
          estimatedDistanceMeters: blePeer.distanceMeters,
          transport: (blePeer.transport ?? 'ble') as any, discoveredAt: blePeer.discoveredAt,
          profile: cachedProfile,
          avatar: cachedContact?.avatarUri,  // キャッシュから即座に表示
        }
        peers.value.set(key, newPeer)

        // Nostrからアバターを取得（キャッシュにない場合）
        if (transportPolicy.isAllowed('nostr') && blePeer.pubkey && isValidNostrKey(blePeer.pubkey) && !cachedContact?.avatarUri) {
          nostrService.fetchProfile(blePeer.pubkey).then(profile => {
            if (!profile) return
            const p = peers.value.get(key)
            if (p) {
              peers.value.set(key, {
                ...p, profile,
                displayName: profile.displayName ?? p.displayName,
                handle: profile.handle ?? p.handle,
                avatar: profile.avatarUri,
              })
              // contactsにも保存（次回BLE発見時に即反映）
              if (profile.avatarUri) {
                conversationsStore.saveContact({
                  ...profile,
                  following: conversationsStore.followList.has(blePeer.pubkey!),
                  blocked: false,
                })
              }
            }
          })
        } else if (!blePeer.pubkey && blePeer.handle && !blePeer.handle.includes(':')) {
          resolveBleNostrKey(newPeer)
        }
      }
    }
    bleService.onPeerLost = (pubkey, address) => {
      const key = (pubkey && isValidNostrKey(pubkey)) ? pubkey : (address ?? '')
      if (key) { const p = peers.value.get(key); if (p?.transport === 'ble') peers.value.delete(key) }
    }
    layerStatus.ble = 'scanning'
    debugLogger.info('BLE', 'Callbacks registered (BLE already running via App.vue)')
    await bleService.refreshConnectedPeers()
  }

    // ── Layer 2: WiFi Aware（App.vue が管理するセッションからピアが流れてくる） ──
  // layerStatus.wifi は wifiPeers の変化を watch して自動更新する（下記のwatch参照）

  // ── Layer 3: Nostr geohash (最長距離) ──
  if (transportPolicy.isAllowed('nostr') && lat !== undefined && lng !== undefined) {
    layerStatus.nostr = 'scanning'
    try {
      // 自分の位置情報をリレーに発行
      await nostrService.publishProfile(lat, lng)

      // 近傍ユーザー検索
      await nostrService.discoverNearbyUsers(lat, lng, discoveryRange.value, (profile) => {
        const key = profile.publicKey
        if (key === accountStore.account?.publicKey) return
        layerStatus.nostr = 'active'
        // BLEで既に発見済みの場合はNostrの情報でプロフィールを補完するだけ
        const existing = peers.value.get(key)
        if (existing && existing.transport === 'ble') {
          peers.value.set(key, { ...existing, profile })
          return
        }
        peers.value.set(key, {
          peerId: key, pubkey: key, publicKey: key, profile,
          estimatedDistanceMeters: undefined, transport: 'nostr', discoveredAt: Date.now(),
        })
      })
    } catch(e: any) { layerStatus.nostr = 'idle'; debugLogger.error('APP', 'Nostr scan error', e?.message) }
  }

  if (manual) await bleService.requestDiscovery()
  debugLogger.info('APP', '=== scan() END ===')
  scanning.value = false
}

async function refresh(event: { target: { complete: () => void } }) {
  await scan(true)
  event.target.complete()
}

async function onRangeChange() {
  try { await settingsStore.save() }
  catch (error) {
    debugLogger.error('APP', 'settings_save_failed', String(error))
    ;(await toastController.create({ message: t('settings.save_failed'), duration: 4000, color: 'danger' })).present()
  }
}

// ── 自動更新 ──
// Nostr/BLEは30秒ごとに再スキャン（ユーザーの移動に追従）
// Geolocation失敗時は5秒後にリトライ
let autoScanTimer: ReturnType<typeof setInterval> | null = null
let geoRetryTimer: ReturnType<typeof setTimeout> | null = null

async function scanWithGeoRetry() {
  const prevPeerCount = peers.value.size
  await scan()
  // Geolocation失敗した場合（位置情報なしでBLEのみになった場合）は5秒後にリトライ
  if (!lastGeoSuccess.value && prevPeerCount === peers.value.size) {
    geoRetryTimer = setTimeout(scanWithGeoRetry, 5000)
  }
}

onMounted(async () => {
  await transportPolicy.whenConfigured()
  await scan()
  // 30秒ごとの定期スキャン（BLEピアの出入り・Nostr位置更新）
  autoScanTimer = setInterval(() => {
    if (!scanning.value) scan()
  }, 30_000)
})

onUnmounted(() => {
  if (autoScanTimer) clearInterval(autoScanTimer)
  if (geoRetryTimer) clearTimeout(geoRetryTimer)
  // 画面を離れたらNostr近傍探索の購読も閉じる。
  // これが無いと、離脱後もリレーへのWebSocketが保持され続ける。
  nostrService.closeDiscovery()
})
</script>

<style scoped>
/* レイヤーバー */
.layer-bar { --min-height: 44px; }
.layer-chips { display: flex; gap: 6px; padding: 6px 12px; overflow-x: auto; }
.layer-chip { --padding-start: 8px; --padding-end: 8px; height: 28px; margin: 0; }
.chip-spinner { width: 12px; height: 12px; margin-left: 4px; }

/* 範囲コントロール */
.range-control { padding-top: 4px; }
.range-hint { font-size: 0.75rem; color: var(--ion-color-medium); margin: -8px 0 4px; text-align: center; }

/* レイヤーセクション見出し */
.layer-section-header {
  display: flex; align-items: center; gap: 6px;
  padding: 12px 16px 4px;
  font-size: 0.75rem; font-weight: 600; color: var(--ion-color-medium);
  letter-spacing: 0.04em;
}

/* アバター */
.avatar-placeholder {
  width: 100%; height: 100%;
  display: flex; align-items: center; justify-content: center;
  background: var(--ion-color-primary); color: black;
  font-weight: 700; font-size: 1.2rem; border-radius: 50%;
}
.avatar-placeholder.large {
  width: 80px; height: 80px; font-size: 2rem;
  background: var(--ion-color-secondary); color: white;
}

/* 距離バッジ */
.distance-badge {
  display: flex; flex-direction: column; align-items: center; gap: 2px;
  color: var(--ion-color-medium);
}
.transport-icon { font-size: 14px; }
.transport-icon.success { color: var(--ion-color-success); }
.transport-icon.primary { color: var(--ion-color-primary); }
.transport-icon.tertiary { color: var(--ion-color-tertiary); }
.distance-text { font-size: 12px; font-weight: 600; color: var(--ion-color-primary); }
.distance-text.nostr-dist { color: var(--ion-color-tertiary); }

.handle-line { color: var(--ion-color-medium); font-size: 0.8rem; }
.resolving-line {
  display: flex; align-items: center;
  color: var(--ion-color-medium); font-style: italic; font-size: 0.8rem;
}

/* 空ステート */
.empty-state {
  display: flex; flex-direction: column; align-items: center;
  justify-content: center; padding: 4rem 2rem; gap: 1rem; color: var(--ion-color-medium);
}
.empty-icon { font-size: 4rem; opacity: 0.4; }

/* モーダル */
.modal-content { --padding-bottom: calc(var(--ion-safe-area-bottom, 0px) + 16px); }
.modal-peer-info {
  display: flex; flex-direction: column; align-items: center;
  padding: 1.2rem 0 1rem; gap: 0.3rem; text-align: center;
}
.modal-avatar { width: 80px; height: 80px; margin-bottom: 0.5rem; }
.modal-peer-info h2 { margin: 0; font-size: 1.3rem; font-weight: 700; }
.modal-handle { margin: 0; color: var(--ion-color-medium); font-size: 0.9rem; }
.modal-badges { display: flex; gap: 6px; justify-content: center; flex-wrap: wrap; }
.modal-bio { white-space: pre-wrap; font-size: 0.9rem; line-height: 1.5; margin: 6px 0 0; }
.modal-transport {
  display: flex; align-items: center; gap: 8px;
  margin-top: 4px;
}
.modal-dist { font-size: 0.85rem; color: var(--ion-color-medium); }
.resolving-block {
  display: flex; flex-direction: column; align-items: center;
  gap: 0.5rem; padding: 0.5rem; color: var(--ion-color-medium); font-size: 0.85rem;
}
.modal-actions { display: flex; flex-direction: column; gap: 8px; padding-bottom: 16px; }
</style>

