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
        <ion-item button @click="editRelays">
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
            <ion-select-option :value="null">無期限</ion-select-option>
          </ion-select>
        </ion-item>
      </ion-list>

      <!-- Torネットワーク -->
      <ion-list-header><ion-label>Torネットワーク</ion-label></ion-list-header>
      <ion-list>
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
          <ion-note slot="end">PYU224</ion-note>
        </ion-item>
        <ion-item>
          <ion-label>ライセンス</ion-label>
          <ion-note slot="end">MIT</ion-note>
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
  IonIcon, IonNote, IonBadge,
} from '@ionic/vue'
import { chevronForwardOutline, terminalOutline } from 'ionicons/icons'
import { ref, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSettingsStore } from '@/stores/settings'
import { useRouter } from 'vue-router'
import { debugLogger } from '@/services/debugLogger'
import { computed } from 'vue'
import { storeToRefs } from 'pinia'
import { i18n } from '@/main'

const { t } = useI18n()
const settingsStore = useSettingsStore()
const { settings } = storeToRefs(settingsStore)

// 接続通知トグル（undefined → true をデフォルトとして扱う）
const connectionNotificationsEnabled = ref<boolean>(
  settings.value.connectionNotificationsEnabled !== false
)
const messageNotificationsEnabled = ref<boolean>(
  settings.value.messageNotificationsEnabled !== false
)

onMounted(() => {
  connectionNotificationsEnabled.value = settings.value.connectionNotificationsEnabled !== false
  messageNotificationsEnabled.value = settings.value.messageNotificationsEnabled !== false
})

async function save() {
  await settingsStore.save()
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
  // TODO: リレー編集画面
}

const router = useRouter()
const errorCount = computed(() =>
  debugLogger.getEntries(undefined, 'ERROR').length
)
function openDebugLog() {
  router.push('/debug/log')
}
</script>
