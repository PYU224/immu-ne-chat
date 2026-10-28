<template>
  <ion-page>
    <ion-header>
      <ion-toolbar>
        <ion-title>{{ t('settings.title') }}</ion-title>
      </ion-toolbar>
    </ion-header>

    <ion-content>
      <!-- 表示設定 -->
      <ion-list-header><ion-label> {{ t('ui.display') }} </ion-label></ion-list-header>
      <ion-list>
        <ion-item>
          <ion-label>{{ t('settings.language') }}</ion-label>
          <ion-select v-model="settings.language" @ionChange="onLanguageChange" slot="end" :cancel-text="t('common.cancel')" :ok-text="t('common.ok')">
            <ion-select-option value="ja">日本語</ion-select-option>
            <ion-select-option value="en">English</ion-select-option>
          </ion-select>
        </ion-item>
        <ion-item>
          <ion-label>{{ t('settings.theme') }}</ion-label>
          <ion-select v-model="settings.theme" @ionChange="save" slot="end" :cancel-text="t('common.cancel')" :ok-text="t('common.ok')">
            <ion-select-option value="system">{{ t('settings.theme_system') }}</ion-select-option>
            <ion-select-option value="light">{{ t('settings.theme_light') }}</ion-select-option>
            <ion-select-option value="dark">{{ t('settings.theme_dark') }}</ion-select-option>
          </ion-select>
        </ion-item>
      </ion-list>

      <!-- 通信経路ポリシー -->
      <ion-list-header><ion-label> {{ t('ui.transports') }} </ion-label></ion-list-header>
      <ion-list>
        <ion-item>
          <ion-label class="ion-text-wrap"> {{ t('ui.transport_mode') }} <p>{{ transportModeDescription }}</p>
          </ion-label>
          <ion-select v-model="settings.transportMode" @ionChange="onTransportModeChange" slot="end" :cancel-text="t('common.cancel')" :ok-text="t('common.ok')">
            <ion-select-option value="auto"> {{ t('ui.automatic') }} </ion-select-option>
            <ion-select-option value="local-only"> {{ t('ui.local_only') }} </ion-select-option>
            <ion-select-option value="ble-only"> {{ t('ui.diagnostic_ble_only') }} </ion-select-option>
            <ion-select-option value="wifi-aware-only"> {{ t('ui.diagnostic_wi_fi_aware_only') }} </ion-select-option>
            <ion-select-option value="nostr-only"> {{ t('ui.diagnostic_nostr_only') }} </ion-select-option>
          </ion-select>
        </ion-item>
        <ion-item lines="none">
          <ion-label class="ion-text-wrap" color="medium" style="font-size: 12px"> {{ t('ui.single_transport_modes_help_diagnose_problems_changing') }} </ion-label>
        </ion-item>
      </ion-list>

      <!-- 探索設定 -->
      <ion-list-header><ion-label> {{ t('ui.discovery_nostr') }} </ion-label></ion-list-header>
      <ion-list>
        <ion-item>
          <ion-label> {{ t('ui.discovery_radius_km', { p0: settings.discoveryRangeKm ?? 10 }) }} </ion-label>
          <ion-range
            v-model="settings.discoveryRangeKm"
            :min="5" :max="40" :step="5"
            slot="end" style="max-width: 150px"
            @ionChange="save"
          />
        </ion-item>
        <ion-item button @click="editRelays" :disabled="!nostrAllowed">
          <ion-label> {{ t('ui.nostr_relays') }} <p> {{ t('ui.relays', { p0: (settings.nostrRelays?.length ?? 0) }) }} </p>
          </ion-label>
          <ion-icon :icon="chevronForwardOutline" slot="end" />
        </ion-item>
      </ion-list>

      <!-- 通知設定 -->
      <ion-list-header><ion-label> {{ t('ui.notifications') }} </ion-label></ion-list-header>
      <ion-list>
        <ion-item>
          <ion-label> {{ t('ui.message_notifications') }} <p> {{ t('ui.notify_you_of_new_messages_in_the') }} </p>
          </ion-label>
          <ion-toggle
            v-model="messageNotificationsEnabled"
            @ionChange="onMessageNotifChange"
            slot="end"
          />
        </ion-item>
        <ion-item>
          <ion-label> {{ t('ui.connection_request_notifications') }} <p> {{ t('ui.notify_you_of_connection_requests_from_nearby') }} </p>
          </ion-label>
          <ion-toggle
            v-model="connectionNotificationsEnabled"
            @ionChange="onConnectionNotifChange"
            slot="end"
          />
        </ion-item>
      </ion-list>

      <!-- メッセージ設定 -->
      <ion-list-header><ion-label> {{ t('ui.messages') }} </ion-label></ion-list-header>
      <ion-list>
        <ion-item>
          <ion-label> {{ t('ui.message_retraction_window') }} <p> {{ t('ui.sent_messages_can_be_retracted_within_this') }} </p>
          </ion-label>
          <ion-select v-model="settings.messageRetractHours" @ionChange="save" slot="end" :cancel-text="t('common.cancel')" :ok-text="t('common.ok')">
            <ion-select-option :value="1"> {{ t('ui.1_hour') }} </ion-select-option>
            <ion-select-option :value="3"> {{ t('ui.3_hours') }} </ion-select-option>
            <ion-select-option :value="6"> {{ t('ui.6_hours') }} </ion-select-option>
            <ion-select-option :value="12"> {{ t('ui.12_hours') }} </ion-select-option>
            <ion-select-option :value="24"> {{ t('ui.24_hours') }} </ion-select-option>
          </ion-select>
        </ion-item>
      </ion-list>


      <!-- デバイス間同期 -->
      <ion-list-header><ion-label> {{ t('ui.device_synchronization') }} </ion-label></ion-list-header>
      <ion-list>
        <ion-item>
          <ion-label> {{ t('ui.automatically_sync_devices_using_the_same_account') }} <p> {{ t('ui.sync_follows_blocks_and_contacts_when_another') }} </p>
          </ion-label>
          <ion-select v-model="settings.deviceSyncInterval" @ionChange="save" slot="end" :cancel-text="t('common.cancel')" :ok-text="t('common.ok')">
            <ion-select-option value="off"> {{ t('ui.off') }} </ion-select-option>
            <ion-select-option value="1h"> {{ t('ui.every_hour') }} </ion-select-option>
            <ion-select-option value="6h"> {{ t('ui.every_6_hours') }} </ion-select-option>
            <ion-select-option value="1d"> {{ t('ui.every_day') }} </ion-select-option>
          </ion-select>
        </ion-item>

        <!-- 手動プロフィール同期 -->
        <ion-item>
          <ion-label> {{ t('ui.sync_now') }} <p> {{ t('ui.send_your_profile_and_social_data_to') }} </p>
          </ion-label>
          <ion-button slot="end" @click="syncNow" :disabled="isSyncing" size="small">
            <ion-icon :icon="isSyncing ? hourglassOutline : syncOutline" slot="start" />
            {{ isSyncing ? t('ui.syncing') : t('ui.sync') }}
          </ion-button>
        </ion-item>

        <!-- Nostrプロフィール再公開 -->
        <ion-item>
          <ion-label> {{ t('ui.republish_profile_to_nostr') }} <p> {{ t('ui.use_this_if_your_updated_bio_or') }} </p>
          </ion-label>
          <ion-button slot="end" @click="republishProfile" :disabled="isPublishing || !nostrAllowed" size="small" color="secondary">
            <ion-icon :icon="cloudUploadOutline" slot="start" />
            {{ isPublishing ? t('ui.sending') : t('ui.resend') }}
          </ion-button>
        </ion-item>

        <!-- リンクプレビュー -->
        <ion-item>
          <ion-label> {{ t('ui.link_previews_ogp') }} <p> {{ t('ui.enable_link_previews_loading_a_preview_reveals') }} </p>
          </ion-label>
          <ion-toggle
            v-model="settings.ogpAutoPreview"
            @ionChange="save"
            slot="end"
          ></ion-toggle>
        </ion-item>

        <!-- 未送信メッセージ保留 -->
        <ion-item>
          <ion-label> {{ t('ui.keep_undelivered_messages') }} <p> {{ t('ui.keep_messages_until_connectivity_returns_off_disables') }} </p>
          </ion-label>
          <ion-select v-model="settings.messagePendingHours" @ionChange="save" slot="end" :cancel-text="t('common.cancel')" :ok-text="t('common.ok')">
            <ion-select-option :value="0"> {{ t('ui.off_do_not_keep') }} </ion-select-option>
            <ion-select-option :value="1"> {{ t('ui.1_hour') }} </ion-select-option>
            <ion-select-option :value="6"> {{ t('ui.6_hours') }} </ion-select-option>
            <ion-select-option :value="24"> {{ t('ui.1_day') }} </ion-select-option>
            <ion-select-option :value="72"> {{ t('ui.3_days') }} </ion-select-option>
            <ion-select-option :value="168"> {{ t('ui.1_week') }} </ion-select-option>
            <ion-select-option :value="null"> {{ t('ui.no_expiry') }} </ion-select-option>
          </ion-select>
        </ion-item>
      </ion-list>

      <!-- Torネットワーク -->
      <ion-list-header><ion-label> {{ t('ui.tor_network') }} </ion-label></ion-list-header>
      <ion-list>
      <ion-item lines="none">
        <ion-label class="ion-text-wrap" color="warning" style="font-size: 12px"> {{ t('ui.these_settings_do_not_yet_route_app') }} </ion-label>
      </ion-item>
        <ion-item>
          <ion-label> {{ t('ui.route_traffic_through_tor') }} <p> {{ t('ui.requires_orbot') }} </p>
          </ion-label>
          <ion-toggle v-model="settings.torEnabled" @ionChange="save" slot="end" />
        </ion-item>
        <ion-item v-if="settings.torEnabled">
          <ion-input v-model="settings.torSocksHost" :label="t('ui.tor_host')" label-placement="stacked" @ionBlur="save" />
        </ion-item>
        <ion-item v-if="settings.torEnabled">
          <ion-input v-model.number="settings.torSocksPort" :label="t('ui.tor_port')" label-placement="stacked" type="number" @ionBlur="save" />
        </ion-item>
      </ion-list>

      <!-- データ -->
      <ion-list-header><ion-label> {{ t('ui.data') }} </ion-label></ion-list-header>
      <ion-list>
        <ion-item>
          <ion-label class="ion-text-wrap"> {{ t('ui.log_retention_days', { p0: settings.logRetentionDays ?? 30 }) }}<p>{{ t('settings.log_retention_scope') }}</p> </ion-label>
          <ion-select v-model="settings.logRetentionDays" @ionChange="save" slot="end" :cancel-text="t('common.cancel')" :ok-text="t('common.ok')">
            <ion-select-option :value="30"> {{ t('ui.30_days') }} </ion-select-option>
            <ion-select-option :value="90"> {{ t('ui.90_days') }} </ion-select-option>
            <ion-select-option :value="180"> {{ t('ui.180_days') }} </ion-select-option>
            <ion-select-option :value="365"> {{ t('ui.1_year') }} </ion-select-option>
            <ion-select-option :value="0"> {{ t('ui.unlimited') }} </ion-select-option>
          </ion-select>
        </ion-item>
      </ion-list>


      <ion-list v-if="receivedFiles.supported()">
        <ion-item>
          <ion-label class="ion-text-wrap">
            {{ t('storage.received_files') }}
            <p>{{ storageInfo ? t('storage.usage', { count: storageInfo.count, size: storageSize(storageInfo.bytes) }) : t('storage.unavailable') }}</p>
            <p>{{ t('storage.scope') }}</p>
          </ion-label>
          <ion-button slot="end" fill="clear" :disabled="storageBusy" @click="refreshReceivedStorage">{{ t('storage.refresh') }}</ion-button>
        </ion-item>
        <ion-item>
          <ion-button color="danger" :disabled="storageBusy || !storageInfo?.count" @click="clearReceivedFiles">
            {{ t('storage.delete_all') }}
          </ion-button>
        </ion-item>
      </ion-list>

      <!-- デバッグ -->
      <ion-list-header><ion-label> {{ t('ui.development_and_debugging') }} </ion-label></ion-list-header>
      <ion-list>
        <ion-item button @click="openDebugLog">
          <ion-icon :icon="terminalOutline" slot="start" color="warning" />
          <ion-label> {{ t('ui.debug_log') }} <p> {{ t('ui.view_and_export_communication_logs') }} </p>
          </ion-label>
          <ion-badge v-if="errorCount > 0" color="danger" slot="end">{{ errorCount }}</ion-badge>
          <ion-icon :icon="chevronForwardOutline" slot="end" />
        </ion-item>
      </ion-list>

      <!-- このアプリについて -->
      <ion-list-header><ion-label> {{ t('ui.about_this_app') }} </ion-label></ion-list-header>
      <ion-list>
        <ion-item><ion-label> {{ t('settings.version', { version: appVersion }) }} </ion-label></ion-item>
        <ion-item>
          <ion-label> {{ t('ui.developer') }} </ion-label>
          <ion-note slot="end" class="about-value">PYU</ion-note>
        </ion-item>
        <ion-item>
          <ion-label> {{ t('ui.license') }} </ion-label>
          <ion-note slot="end" class="about-value">{{ t('about.license_pending') }}</ion-note>
        </ion-item>
        <ion-item lines="none">
          <ion-label class="ion-text-wrap about-background">
            <h2>{{ t('about.purpose') }}</h2>
            <p>{{ t('about.support') }}</p>
            <p>{{ t('about.offline') }}</p>
            <p>{{ t('about.status') }}</p>
          </ion-label>
        </ion-item>
      </ion-list>
    </ion-content>
  </ion-page>
</template>

<script setup lang="ts">
import {
  alertController, onIonViewWillEnter, toastController, IonPage, IonHeader, IonToolbar, IonTitle, IonContent,
  IonList, IonListHeader, IonItem, IonLabel, IonInput,
  IonToggle, IonSelect, IonSelectOption, IonRange,
  IonIcon, IonNote, IonBadge, IonButton,
} from '@ionic/vue'
import { chevronForwardOutline, terminalOutline, syncOutline, cloudUploadOutline, hourglassOutline } from 'ionicons/icons'
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSettingsStore } from '@/stores/settings'
import { useRouter } from 'vue-router'
import { debugLogger } from '@/services/debugLogger'
import { computed } from 'vue'
import { storeToRefs } from 'pinia'
import { applyLanguage } from '@/i18n'
import { version as appVersion } from '../../../package.json'
import { useAccountStore } from '@/stores/account'
import { useConversationsStore } from '@/stores/conversations'
import { nostrService } from '@/services/nostrService'
import { bleMessaging } from '@/services/bleMessaging'
import { bleService } from '@/services/bleService'
import { transportPolicy, routesForMode } from '@/services/transportPolicy'
import { receivedFiles, type ReceivedStorageInfo } from '@/services/receivedFiles'
import { WifiAware } from '@/plugins/WifiAware'

const { t } = useI18n()
const settingsStore = useSettingsStore()
const accountStore = useAccountStore()
const conversationsStore = useConversationsStore()
const { settings } = storeToRefs(settingsStore)

const connectionNotificationsEnabled = computed({
  get: () => settings.value.connectionNotificationsEnabled !== false,
  set: value => { settings.value.connectionNotificationsEnabled = value },
})
const messageNotificationsEnabled = computed({
  get: () => settings.value.messageNotificationsEnabled !== false,
  set: value => { settings.value.messageNotificationsEnabled = value },
})
const isSyncing = ref(false)
const isPublishing = ref(false)
const enabledRoutes = computed(() => routesForMode(settings.value.transportMode))
const nostrAllowed = computed(() => enabledRoutes.value.nostr)
const transportModeDescription = computed(() => ({
  auto: t('ui.prefer_nearby_transports_and_fall_back_to'),
  'local-only': t('ui.use_ble_and_wi_fi_aware_without'),
  'ble-only': t('ui.start_send_and_receive_using_ble_only'),
  'wifi-aware-only': t('ui.start_send_and_receive_using_wi_fi'),
  'nostr-only': t('ui.start_send_and_receive_using_nostr_only'),
}[settings.value.transportMode ?? 'auto']))

const storageInfo = ref<ReceivedStorageInfo | null>(null)
const storageBusy = ref(false)
function storageSize(bytes: number) { return `${(bytes / 1024 / 1024).toFixed(2)} MiB` }
async function refreshReceivedStorage() {
  if (!receivedFiles.supported() || storageBusy.value) return
  storageBusy.value = true
  try { storageInfo.value = await receivedFiles.inspect() }
  catch { storageInfo.value = null }
  finally { storageBusy.value = false }
}
onIonViewWillEnter(refreshReceivedStorage)
async function clearReceivedFiles() {
  if (storageBusy.value || !storageInfo.value?.count) return
  storageBusy.value = true
  const selected = storageInfo.value
  try {
    const alert = await alertController.create({
      header: t('storage.delete_all'),
      message: t('storage.confirm', { count: selected.count, size: storageSize(selected.bytes) }),
      buttons: [{ text: t('common.cancel'), role: 'cancel' }, { text: t('storage.delete'), role: 'confirm' }],
    })
    await alert.present()
    if ((await alert.onDidDismiss()).role !== 'confirm') return
    const result = await receivedFiles.delete(selected.snapshot)
    let reconciled = true
    await conversationsStore.reconcileReceivedFiles().catch(() => { reconciled = false })
    ;(await toastController.create({
      message: t('storage.result', { count: result.count, size: storageSize(result.bytes), failed: result.failed })
        + (reconciled ? '' : ` ${t('storage.history_retry')}`),
      duration: 6000, color: result.failed || !reconciled ? 'warning' : 'success',
    })).present()
  } catch (e: any) {
    const reason = String(e?.message ?? e)
    const key = reason.includes('RECEIVED_FILES_BUSY') ? 'storage.busy'
      : reason.includes('RECEIVED_FILES_CHANGED') ? 'storage.changed' : 'storage.failed'
    ;(await toastController.create({ message: t(key), duration: 5000, color: 'warning' })).present()
  } finally {
    storageBusy.value = false
    await refreshReceivedStorage()
  }
}

async function save(): Promise<boolean> {
  try {
    await settingsStore.save()
    return true
  } catch (error) {
    debugLogger.error('APP', 'settings_save_failed', String(error))
    ;(await toastController.create({ message: t('settings.save_failed'), duration: 4000, color: 'danger' })).present()
    return false
  }
}

async function onTransportModeChange() {
  if (!await save()) return
  const snapshot = transportPolicy.configure(settings.value.transportMode, 'settings')
  debugLogger.info('POLICY', '通信モード変更を適用', JSON.stringify(snapshot))

  // WebView reloadだけではCapacitorのネイティブBLE/Awareセッションは終了しない。
  // 全経路を明示停止してから、新しいポリシーでApp.vueに再初期化させる。
  nostrService.setEnabled(false, `mode-switch:${snapshot.mode}`)
  await bleService.stop().catch(e =>
    debugLogger.warn('POLICY', 'BLE停止に失敗', String(e)))
  await bleService.stopForeground().catch(() => {})
  await WifiAware.stopSession().catch(e =>
    debugLogger.warn('POLICY', 'WiFi Aware停止に失敗', String(e)))
  debugLogger.info('POLICY', '通信経路停止完了 — 再読み込みします', `next=${snapshot.mode}`)
  await debugLogger.flush()
  window.location.reload()
}

async function onLanguageChange() {
  if (!await save()) return
  await applyLanguage(settings.value.language)
}

async function onConnectionNotifChange() {
  await save()
}

async function onMessageNotifChange() {
  await save()
}

function editRelays() {
  router.push('/settings/relays')
}

/** 近くの同一アカウント端末に今すぐ同期 */
async function syncNow() {
  const myPubkey = accountStore.account?.publicKey
  if (!myPubkey || isSyncing.value) return
  isSyncing.value = true
  let sent = 0
  try {
    const payload = conversationsStore.buildSyncPayload(myPubkey)

    // 方法1: WiFi Aware経由（同一pubkeyの端末が近くにいれば peerHandles に登録済み）
    // BLEと異なりWiFi Awareは自己pubkeyフィルターがないのでこちらを優先
    if (enabledRoutes.value.aware) try {
      const { WifiAware } = await import('@/plugins/WifiAware')
      await WifiAware.sendMessage({ peerId: myPubkey, data: payload })
      sent++
      debugLogger.success('APP', '手動同期: WiFi Aware経由で送信')
    } catch {
      // WiFi Aware未接続・同一アカウント端末未発見は無視
    }

    // 方法2: BLE経由（getAllDeviceAddressesByPubkey で同一pubkeyアドレスを取得）
    // BleMeshService.kt の修正後は同一pubkey端末もpeerTableに登録されるようになる
    if (enabledRoutes.value.ble) {
      const allAddresses = bleService.getAllDeviceAddressesByPubkey(myPubkey)
      for (const addr of allAddresses) {
        const ok = await bleMessaging.sendRawMessage(addr, myPubkey, payload).catch(() => false)
        if (ok) sent++
      }
    }

    debugLogger.success('APP', `手動同期: ${sent}台に送信`)
  } finally {
    isSyncing.value = false
  }
}

/** プロフィールをNostrに再公開 */
async function republishProfile() {
  if (!nostrAllowed.value) {
    debugLogger.info('POLICY', 'Nostrプロフィール再公開をスキップ', `mode=${settings.value.transportMode}`)
    return
  }
  if (isPublishing.value) return
  isPublishing.value = true
  try {
    await nostrService.publishProfile()
    debugLogger.success('APP', 'プロフィールをNostrに再送信しました')
  } catch (e: any) {
    debugLogger.warn('APP', 'プロフィール再送信失敗', e?.message)
  } finally {
    isPublishing.value = false
  }
}

const router = useRouter()
const errorCount = computed(() =>
  debugLogger.getEntries(undefined, 'ERROR').length
)
function openDebugLog() {
  router.push('/debug/log')
}
</script>

<style scoped>
.about-background p { margin-top: 0.75rem; line-height: 1.5; }
/* 「このアプリについて」の値(開発者・ライセンス)は ion-note の既定色が
   薄すぎて読みにくかった。本文と同じ明るさ・サイズに揃える。
   色はテーマ変数を使うので、ライト/ダークどちらでも自動で追従する。 */
.about-value {
  color: var(--ion-text-color);
  font-size: 1rem;
  font-weight: 500;
  opacity: 1;
}
</style>


