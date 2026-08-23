<template>
  <ion-page>
    <ion-header>
      <ion-toolbar>
        <ion-title>{{ t('settings.title') }}</ion-title>
      </ion-toolbar>
    </ion-header>

    <ion-content>
      <!-- 表示設定 -->
      <ion-list-header><ion-label>表示</ion-label></ion-list-header>
      <ion-list>
        <ion-item>
          <ion-label>{{ t('settings.language') }}</ion-label>
          <ion-select v-model="settings.language" @ionChange="onLanguageChange" slot="end">
            <ion-select-option value="ja">日本語</ion-select-option>
            <ion-select-option value="en">English</ion-select-option>
          </ion-select>
        </ion-item>
        <ion-item>
          <ion-label>{{ t('settings.dark_mode') }}</ion-label>
          <ion-toggle v-model="settings.darkMode" @ionChange="onDarkModeChange" slot="end" />
        </ion-item>
      </ion-list>

      <!-- 通信経路ポリシー -->
      <ion-list-header><ion-label>通信経路</ion-label></ion-list-header>
      <ion-list>
        <ion-item>
          <ion-label class="ion-text-wrap">
            通信モード
            <p>{{ transportModeDescription }}</p>
          </ion-label>
          <ion-select v-model="settings.transportMode" @ionChange="onTransportModeChange" slot="end">
            <ion-select-option value="auto">自動</ion-select-option>
            <ion-select-option value="local-only">ローカルのみ</ion-select-option>
            <ion-select-option value="ble-only">診断: BLEのみ</ion-select-option>
            <ion-select-option value="wifi-aware-only">診断: Wi‑Fi Awareのみ</ion-select-option>
            <ion-select-option value="nostr-only">診断: Nostrのみ</ion-select-option>
          </ion-select>
        </ion-item>
        <ion-item lines="none">
          <ion-label class="ion-text-wrap" color="medium" style="font-size: 12px">
            単一経路モードは問題の切り分け用です。変更後は全経路を一度安全に停止してアプリを再読み込みします。デバッグログは再読み込み後も保持されます。
          </ion-label>
        </ion-item>
      </ion-list>

      <!-- 探索設定 -->
      <ion-list-header><ion-label>探索 (Nostr)</ion-label></ion-list-header>
      <ion-list>
        <ion-item>
          <ion-label>探索距離 ({{ settings.discoveryRangeKm ?? 10 }}km)</ion-label>
          <ion-range
            v-model="settings.discoveryRangeKm"
            :min="5" :max="40" :step="5"
            slot="end" style="max-width: 150px"
            @ionChange="save"
          />
        </ion-item>
        <ion-item button @click="editRelays" :disabled="!nostrAllowed">
          <ion-label>
            Nostrリレー
            <p>{{ (settings.nostrRelays?.length ?? 0) }}個のリレー</p>
          </ion-label>
          <ion-icon :icon="chevronForwardOutline" slot="end" />
        </ion-item>
      </ion-list>

      <!-- 通知設定 -->
      <ion-list-header><ion-label>通知</ion-label></ion-list-header>
      <ion-list>
        <ion-item>
          <ion-label>
            メッセージ通知
            <p>新着メッセージをバックグラウンドで通知します</p>
          </ion-label>
          <ion-toggle
            v-model="messageNotificationsEnabled"
            @ionChange="onMessageNotifChange"
            slot="end"
          />
        </ion-item>
        <ion-item>
          <ion-label>
            接続リクエスト通知
            <p>近くのユーザーからの接続リクエストを通知します</p>
          </ion-label>
          <ion-toggle
            v-model="connectionNotificationsEnabled"
            @ionChange="onConnectionNotifChange"
            slot="end"
          />
        </ion-item>
      </ion-list>

      <!-- メッセージ設定 -->
      <ion-list-header><ion-label>メッセージ</ion-label></ion-list-header>
      <ion-list>
        <ion-item>
          <ion-label>
            メッセージ取り消し可能時間
            <p>この時間以内なら送信済みメッセージを取り消せます</p>
          </ion-label>
          <ion-select v-model="settings.messageRetractHours" @ionChange="save" slot="end">
            <ion-select-option :value="1">1時間</ion-select-option>
            <ion-select-option :value="3">3時間</ion-select-option>
            <ion-select-option :value="6">6時間</ion-select-option>
            <ion-select-option :value="12">12時間</ion-select-option>
            <ion-select-option :value="24">24時間</ion-select-option>
          </ion-select>
        </ion-item>
      </ion-list>


      <!-- デバイス間同期 -->
      <ion-list-header><ion-label>デバイス間同期</ion-label></ion-list-header>
      <ion-list>
        <ion-item>
          <ion-label>
            同一アカウント端末間の自動同期
            <p>同じアカウントが入った別端末が近くにいるとき、フォロー・ブロック・コンタクトを自動で同期します</p>
          </ion-label>
          <ion-select v-model="settings.deviceSyncInterval" @ionChange="save" slot="end">
            <ion-select-option value="off">なし</ion-select-option>
            <ion-select-option value="1h">1時間ごと</ion-select-option>
            <ion-select-option value="6h">6時間ごと</ion-select-option>
            <ion-select-option value="1d">1日ごと</ion-select-option>
          </ion-select>
        </ion-item>

        <!-- 手動プロフィール同期 -->
        <ion-item>
          <ion-label>
            今すぐ同期
            <p>近くの同一アカウント端末にプロフィール・フォロー情報を今すぐ送信します</p>
          </ion-label>
          <ion-button slot="end" @click="syncNow" :disabled="isSyncing" size="small">
            <ion-icon :icon="isSyncing ? hourglassOutline : syncOutline" slot="start" />
            {{ isSyncing ? '同期中...' : '同期' }}
          </ion-button>
        </ion-item>

        <!-- Nostrプロフィール再公開 -->
        <ion-item>
          <ion-label>
            プロフィールをNostrに再送信
            <p>bio・ハンドル名の変更がWiFi Awareや相手の画面に反映されない場合に使用してください</p>
          </ion-label>
          <ion-button slot="end" @click="republishProfile" :disabled="isPublishing || !nostrAllowed" size="small" color="secondary">
            <ion-icon :icon="cloudUploadOutline" slot="start" />
            {{ isPublishing ? '送信中...' : '再送信' }}
          </ion-button>
        </ion-item>

        <!-- リンクプレビュー -->
        <ion-item>
          <ion-label>
            リンクプレビュー（OGP）
            <p>受信メッセージのURLを自動でプレビュー表示します。あなたのIPがリンク先サーバーに送信されます。</p>
          </ion-label>
          <ion-toggle
            v-model="settings.ogpAutoPreview"
            @ionChange="save"
            slot="end"
          ></ion-toggle>
        </ion-item>

        <!-- 未送信メッセージ保留 -->
        <ion-item>
          <ion-label>
            未送信メッセージの保留時間
            <p>通信が確立できなかったとき、接続が復活するまでメッセージを保持します。「なし」は保留しません。</p>
          </ion-label>
          <ion-select v-model="settings.messagePendingHours" @ionChange="save" slot="end">
            <ion-select-option :value="0">なし（保留しない）</ion-select-option>
            <ion-select-option :value="1">1時間</ion-select-option>
            <ion-select-option :value="6">6時間</ion-select-option>
            <ion-select-option :value="24">1日</ion-select-option>
            <ion-select-option :value="72">3日</ion-select-option>
            <ion-select-option :value="168">1週間</ion-select-option>
            <ion-select-option :value="null">無期限</ion-select-option>
          </ion-select>
        </ion-item>
      </ion-list>

      <!-- Torネットワーク -->
      <ion-list-header><ion-label>Torネットワーク</ion-label></ion-list-header>
      <ion-list>
      <ion-item lines="none">
        <ion-label class="ion-text-wrap" color="warning" style="font-size: 12px">
          ⚠️ 現在のバージョンでは、この設定はアプリの通信に適用されません（実装準備中）。
          Tor経由で通信するには、Orbotアプリの「VPNモード」を有効にして
          端末全体の通信をTorに通してください。
        </ion-label>
      </ion-item>
        <ion-item>
          <ion-label>
            Tor経由で通信
            <p>Orbotが必要です</p>
          </ion-label>
          <ion-toggle v-model="settings.torEnabled" @ionChange="save" slot="end" />
        </ion-item>
        <ion-item v-if="settings.torEnabled">
          <ion-input v-model="settings.torSocksHost" label="Torホスト" label-placement="stacked" @ionBlur="save" />
        </ion-item>
        <ion-item v-if="settings.torEnabled">
          <ion-input v-model.number="settings.torSocksPort" label="Torポート" label-placement="stacked" type="number" @ionBlur="save" />
        </ion-item>
      </ion-list>

      <!-- データ -->
      <ion-list-header><ion-label>データ</ion-label></ion-list-header>
      <ion-list>
        <ion-item>
          <ion-label>ログ保持期間 ({{ settings.logRetentionDays ?? 30 }}日)</ion-label>
          <ion-select v-model="settings.logRetentionDays" @ionChange="save" slot="end">
            <ion-select-option :value="30">30日</ion-select-option>
            <ion-select-option :value="90">90日</ion-select-option>
            <ion-select-option :value="180">180日</ion-select-option>
            <ion-select-option :value="365">1年</ion-select-option>
            <ion-select-option :value="0">無制限</ion-select-option>
          </ion-select>
        </ion-item>
      </ion-list>


      <!-- デバッグ -->
      <ion-list-header><ion-label>開発・デバッグ</ion-label></ion-list-header>
      <ion-list>
        <ion-item button @click="openDebugLog">
          <ion-icon :icon="terminalOutline" slot="start" color="warning" />
          <ion-label>
            デバッグログ
            <p>BLE/Nostr通信ログを表示・エクスポート</p>
          </ion-label>
          <ion-badge v-if="errorCount > 0" color="danger" slot="end">{{ errorCount }}</ion-badge>
          <ion-icon :icon="chevronForwardOutline" slot="end" />
        </ion-item>
      </ion-list>

      <!-- このアプリについて -->
      <ion-list-header><ion-label>このアプリについて</ion-label></ion-list-header>
      <ion-list>
        <ion-item><ion-label>バージョン 1.0.0</ion-label></ion-item>
        <ion-item>
          <ion-label>開発者</ion-label>
          <ion-note slot="end" class="about-value">PYU224</ion-note>
        </ion-item>
        <ion-item>
          <ion-label>ライセンス</ion-label>
          <ion-note slot="end" class="about-value">MIT</ion-note>
        </ion-item>
      </ion-list>
    </ion-content>
  </ion-page>
</template>

<script setup lang="ts">
import {
  IonPage, IonHeader, IonToolbar, IonTitle, IonContent,
  IonList, IonListHeader, IonItem, IonLabel, IonInput,
  IonToggle, IonSelect, IonSelectOption, IonRange,
  IonIcon, IonNote, IonBadge, IonButton,
} from '@ionic/vue'
import { chevronForwardOutline, terminalOutline, syncOutline, cloudUploadOutline, hourglassOutline } from 'ionicons/icons'
import { ref, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSettingsStore } from '@/stores/settings'
import { useRouter } from 'vue-router'
import { debugLogger } from '@/services/debugLogger'
import { computed } from 'vue'
import { storeToRefs } from 'pinia'
import { i18n } from '@/main'
import { useAccountStore } from '@/stores/account'
import { useConversationsStore } from '@/stores/conversations'
import { nostrService } from '@/services/nostrService'
import { bleMessaging } from '@/services/bleMessaging'
import { bleService } from '@/services/bleService'
import { transportPolicy, routesForMode } from '@/services/transportPolicy'
import { WifiAware } from '@/plugins/WifiAware'

const { t } = useI18n()
const settingsStore = useSettingsStore()
const accountStore = useAccountStore()
const conversationsStore = useConversationsStore()
const { settings } = storeToRefs(settingsStore)

// 接続通知トグル（undefined → true をデフォルトとして扱う）
const connectionNotificationsEnabled = ref<boolean>(
  settings.value.connectionNotificationsEnabled !== false
)
const messageNotificationsEnabled = ref<boolean>(
  settings.value.messageNotificationsEnabled !== false
)
const isSyncing = ref(false)
const isPublishing = ref(false)
const enabledRoutes = computed(() => routesForMode(settings.value.transportMode))
const nostrAllowed = computed(() => enabledRoutes.value.nostr)
const transportModeDescription = computed(() => ({
  auto: '近距離通信を優先し、届かない場合だけNostrへフォールバックします。',
  'local-only': 'インターネットを使わず、BLEとWi‑Fi Awareだけを使います。',
  'ble-only': 'BLEだけを起動・送受信します。',
  'wifi-aware-only': 'Wi‑Fi Awareだけを起動・送受信します。',
  'nostr-only': 'Nostrだけを起動・送受信します。',
}[settings.value.transportMode ?? 'auto']))

onMounted(() => {
  connectionNotificationsEnabled.value = settings.value.connectionNotificationsEnabled !== false
  messageNotificationsEnabled.value = settings.value.messageNotificationsEnabled !== false
})

async function save() {
  await settingsStore.save()
}

async function onTransportModeChange() {
  await save()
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

function onDarkModeChange() {
  document.documentElement.classList.toggle('ion-palette-dark', !!settings.value.darkMode)
  save()
}

function onLanguageChange() {
  const lang = settings.value.language
  if (lang) {
    ;(i18n.global.locale as any).value = lang
  }
  save()
}

async function onConnectionNotifChange() {
  await settingsStore.update({ connectionNotificationsEnabled: connectionNotificationsEnabled.value })
}

async function onMessageNotifChange() {
  await settingsStore.update({ messageNotificationsEnabled: messageNotificationsEnabled.value })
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
