<template>
  <ion-page>
    <ion-header>
      <ion-toolbar>
        <ion-buttons slot="start">
          <ion-back-button :text="t('common.back')" default-href="/tabs/settings" />
        </ion-buttons>
        <ion-title> {{ t('ui.debug_log') }} </ion-title>
        <ion-buttons slot="end">
          <ion-button @click="exportLog">
            <ion-icon :icon="shareOutline" />
          </ion-button>
          <ion-button @click="clearLog" color="danger">
            <ion-icon :icon="trashOutline" />
          </ion-button>
        </ion-buttons>
      </ion-toolbar>

      <!-- フィルター -->
      <ion-toolbar>
        <div class="filter-row">
          <!-- タグフィルター -->
          <div class="filter-group">
            <button
              v-for="tag in TAGS" :key="tag"
              :class="['tag-btn', `tag-${tag.toLowerCase()}`, { active: filterTag === tag }]"
              @click="filterTag = filterTag === tag ? null : tag"
            >{{ tag }}</button>
            <button :class="['tag-btn', { active: filterTag === null }]" @click="filterTag = null">ALL</button>
          </div>
          <!-- レベルフィルター -->
          <div class="filter-group">
            <button
              v-for="lv in LEVELS" :key="lv"
              :class="['level-btn', `lv-${lv.toLowerCase()}`, { active: filterLevel === lv }]"
              @click="filterLevel = filterLevel === lv ? null : lv"
            >{{ lv }}</button>
          </div>
        </div>
      </ion-toolbar>

      <!-- ステータスサマリー -->
      <ion-toolbar class="summary-bar">
        <div class="summary-row">
          <span class="summary-item policy"> {{ t('ui.transport', { p0: policy.mode }) }} </span>
          <span class="summary-item error">❌ {{ counts.ERROR }}</span>
          <span class="summary-item warn">⚠️ {{ counts.WARN }}</span>
          <span class="summary-item success">✅ {{ counts.SUCCESS }}</span>
          <span class="summary-item info">ℹ️ {{ counts.INFO }}</span>
          <span class="summary-item total"> {{ t('ui.entries', { p0: filteredEntries.length }) }} </span>
          <ion-toggle v-model="autoScroll" size="small" class="autoscroll-toggle">
            <ion-label> {{ t('ui.automatic') }} </ion-label>
          </ion-toggle>
        </div>
      </ion-toolbar>
    </ion-header>

    <ion-content ref="contentRef" :scroll-events="true">
      <div class="log-container" ref="logListRef">
        <div
          v-for="entry in filteredEntries"
          :key="`${entry.sessionId}:${entry.id}`"
          :class="['log-row', `lv-${entry.level.toLowerCase()}`]"
          @click="selectedEntry = selectedEntry?.sessionId === entry.sessionId && selectedEntry?.id === entry.id ? null : entry"
        >
          <div class="log-main">
            <span class="log-time">{{ formatTime(entry.ts) }}</span>
            <span :class="['log-tag', `tag-${entry.tag.toLowerCase()}`]">{{ entry.tag }}</span>
            <span :class="['log-level', `lv-${entry.level.toLowerCase()}`]">{{ levelIcon(entry.level) }}</span>
            <span class="log-msg">{{ entry.msg }}</span>
          </div>
          <!-- 詳細展開 -->
          <div v-if="selectedEntry?.sessionId === entry.sessionId && selectedEntry?.id === entry.id && (entry.detail || entry.trace)" class="log-detail">
            <div v-if="entry.trace">{{ JSON.stringify(entry.trace, null, 2) }}</div>
            <div v-if="entry.detail">{{ entry.detail }}</div>
          </div>
        </div>
        <div v-if="filteredEntries.length === 0" class="empty-log">
          <p> {{ t('ui.no_log_entries') }} </p>
          <p style="font-size:0.8rem;color:var(--ion-color-medium)"> {{ t('ui.use_rescan_to_check_discovery_in_the') }} </p>
        </div>
      </div>
    </ion-content>

    <!-- エクスポートモーダル -->
    <ion-modal :is-open="showExport" @didDismiss="showExport = false">
      <ion-header>
        <ion-toolbar>
          <ion-title> {{ t('ui.export_logs') }} </ion-title>
          <ion-buttons slot="end">
            <ion-button @click="showExport = false"> {{ t('ui.close') }} </ion-button>
          </ion-buttons>
        </ion-toolbar>
      </ion-header>
      <ion-content class="ion-padding">
        <ion-button expand="block" @click="copyToClipboard">
          <ion-icon :icon="copyOutline" slot="start" /> {{ t('ui.copy_to_clipboard_json') }} </ion-button>
        <ion-button expand="block" fill="outline" @click="shareFile" class="ion-margin-top">
          <ion-icon :icon="shareOutline" slot="start" /> {{ t('ui.share_as_file_json') }} </ion-button>
        <div class="export-preview">
          <p class="preview-label"> {{ t('ui.preview_latest_20_entries') }} </p>
          <pre class="preview-text">{{ exportPreview }}</pre>
        </div>
      </ion-content>
    </ion-modal>
  </ion-page>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
const { t } = useI18n()
import {
  IonPage, IonHeader, IonToolbar, IonTitle, IonContent, IonButtons, IonButton,
  IonIcon, IonModal, IonBackButton, IonToggle, IonLabel,
  toastController,
} from '@ionic/vue'
import { shareOutline, trashOutline, copyOutline } from 'ionicons/icons'
import { ref, computed, onMounted, onUnmounted, nextTick, watch } from 'vue'
import { debugLogger, type LogEntry, type LogLevel, type LogTag } from '@/services/debugLogger'
import { Clipboard } from '@capacitor/clipboard'
import { Share } from '@capacitor/share'
import { Filesystem, Directory } from '@capacitor/filesystem'
import { WifiAware } from '@/plugins/WifiAware'
import { transportPolicy } from '@/services/transportPolicy'

const TAGS: LogTag[] = [
  'BLE', 'GATT', 'NOSTR', 'WIFI', 'WIFI_AWARE', 'TRANSPORT', 'POLICY', 'DB', 'E2EE', 'DIAG', 'APP', 'PERM',
]
const LEVELS: LogLevel[] = ['ERROR', 'WARN', 'SUCCESS', 'INFO', 'DEBUG']

const allEntries = ref<LogEntry[]>(debugLogger.getAll())
const filterTag = ref<LogTag | null>(null)
const filterLevel = ref<LogLevel | null>(null)
const selectedEntry = ref<LogEntry | null>(null)
const showExport = ref(false)
const autoScroll = ref(true)
const contentRef = ref<any>(null)
const logListRef = ref<HTMLElement | null>(null)
const policy = computed(() => transportPolicy.snapshot())

const filteredEntries = computed(() => {
  return allEntries.value.filter(e =>
    (!filterTag.value || e.tag === filterTag.value) &&
    (!filterLevel.value || e.level === filterLevel.value)
  )
})

const counts = computed(() => {
  const all = allEntries.value
  return {
    ERROR: all.filter(e => e.level === 'ERROR').length,
    WARN: all.filter(e => e.level === 'WARN').length,
    SUCCESS: all.filter(e => e.level === 'SUCCESS').length,
    INFO: all.filter(e => e.level === 'INFO').length,
  }
})

const exportPreview = computed(() => {
  const last20 = allEntries.value.slice(-20)
  return last20.map(e =>
    `[${formatTime(e.ts)}][${e.tag}][${e.level}] ${e.msg}${e.detail ? '\n  → ' + e.detail : ''}`
  ).join('\n')
})

function formatTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`
}

function levelIcon(level: LogLevel): string {
  return { ERROR: '❌', WARN: '⚠️', SUCCESS: '✅', INFO: 'ℹ️', DEBUG: '·' }[level] ?? '·'
}

async function scrollToBottom() {
  if (!autoScroll.value) return
  await nextTick()
  const el = logListRef.value
  if (el) el.scrollTop = el.scrollHeight
}

// ログ変化を監視
let unsubscribe: (() => void) | null = null
onMounted(async () => {
  unsubscribe = debugLogger.onChange(() => {
    allEntries.value = debugLogger.getAll()
    scrollToBottom()
  })
  scrollToBottom()

  // WiFi Aware 対応チェック（実機確認用）
  try {
    const result = await WifiAware.isAvailable()
    if (result.available) {
      debugLogger.success('WIFI', 'WiFi Aware: 対応 ✅', `reason=${result.reason ?? 'ok'}`)
    } else {
      debugLogger.warn('WIFI', 'WiFi Aware: 非対応 ❌', `reason=${result.reason ?? 'unknown'}`)
    }
  } catch (e: any) {
    debugLogger.error('WIFI', 'WiFi Aware: チェック失敗', e?.message)
  }
})
onUnmounted(() => unsubscribe?.())

watch(filteredEntries, () => scrollToBottom())

async function clearLog() {
  try {
    await debugLogger.clear()
    allEntries.value = []
  } catch {
    ;(await toastController.create({ message: t('ui.could_not_clear_logs'), duration: 2500, color: 'danger', position: 'top' })).present()
  }
}

function exportLog() { showExport.value = true }

async function copyToClipboard() {
  const text = await debugLogger.exportFullJSON({ transportPolicy: transportPolicy.snapshot() })
  await Clipboard.write({ string: text })
  showExport.value = false
  ;(await toastController.create({ message: t('ui.copied_to_clipboard'), duration: 1500, color: 'success', position: 'top' })).present()
}

async function shareFile() {
  try {
    let nativeAware: Record<string, unknown>
    try {
      nativeAware = await WifiAware.getDiagnostics()
      debugLogger.info('DIAG', 'Native WiFi Aware snapshot captured', JSON.stringify(nativeAware))
    } catch (e) {
      nativeAware = { error: String(e) }
      debugLogger.warn('DIAG', `Native WiFi Aware snapshot failed: ${e}`)
    }
    const json = await debugLogger.exportFullJSON({
      nativeAware,
      transportPolicy: transportPolicy.snapshot(),
      visibleEntries: debugLogger.getAll().length,
      pageCapturedAt: new Date().toISOString(),
    })
    const filename = debugLogger.buildFileName()
    await Filesystem.writeFile({
      path: filename, data: json, directory: Directory.Cache, encoding: 'utf8' as any,
    })
    const result = await Filesystem.getUri({ path: filename, directory: Directory.Cache })
    await Share.share({
      // 保存先アプリ(クラウドストレージ等)によっては、共有元ファイルの実ファイル名ではなく
      // ここのtitle/subjectを保存名の候補として使うことがある。titleを固定文字列にしていると
      // どの端末・どの時刻のログをエクスポートしても外部ストレージ上で同じ名前に見えてしまい
      // 判別できなくなるため、実ファイルと同じ一意なファイル名(拡張子なし)をtitleにも使う。
      title: filename.replace(/\.json$/, ''),
      text: t('ui.debug_log'),
      url: result.uri,
      dialogTitle: t('ui.share_logs'),
    })
  } catch (e: any) {
    // Share非対応環境はクリップボードにフォールバック
    await copyToClipboard()
  }
}
</script>

<style scoped>
/* フィルター行 */
.filter-row { display: flex; flex-direction: column; gap: 4px; padding: 4px 8px; }
.filter-group { display: flex; gap: 4px; flex-wrap: wrap; }

.tag-btn, .level-btn {
  font-size: 0.7rem; padding: 2px 8px; border-radius: 12px;
  border: 1px solid var(--ion-color-medium); background: transparent;
  color: var(--ion-color-medium); cursor: pointer; font-weight: 600;
  transition: all 0.15s;
}
.tag-btn.active, .level-btn.active { color: white; }
.tag-ble.active    { background: var(--ion-color-primary); border-color: var(--ion-color-primary); }
.tag-gatt.active   { background: #7c4dff; border-color: #7c4dff; }
.tag-nostr.active  { background: var(--ion-color-tertiary); border-color: var(--ion-color-tertiary); }
.tag-wifi.active   { background: var(--ion-color-success); border-color: var(--ion-color-success); }
.tag-wifi_aware.active, .tag-transport.active, .tag-diag.active {
  background: var(--ion-color-success-shade); border-color: var(--ion-color-success-shade);
}
.tag-db.active, .tag-e2ee.active { background: #455a64; border-color: #455a64; }
.tag-app.active    { background: var(--ion-color-medium); border-color: var(--ion-color-medium); }
.tag-perm.active   { background: var(--ion-color-warning-shade); border-color: var(--ion-color-warning-shade); }
.lv-error.active   { background: var(--ion-color-danger); border-color: var(--ion-color-danger); }
.lv-warn.active    { background: var(--ion-color-warning-shade); border-color: var(--ion-color-warning-shade); }
.lv-success.active { background: var(--ion-color-success); border-color: var(--ion-color-success); }
.lv-info.active    { background: var(--ion-color-primary); border-color: var(--ion-color-primary); }
.lv-debug.active   { background: var(--ion-color-medium); border-color: var(--ion-color-medium); }

/* サマリーバー */
.summary-bar { --min-height: 32px; }
.summary-row {
  display: flex; align-items: center; gap: 10px;
  padding: 2px 12px; font-size: 0.78rem;
}
.summary-item { font-weight: 600; }
.summary-item.error  { color: var(--ion-color-danger); }
.summary-item.warn   { color: var(--ion-color-warning-shade); }
.summary-item.success{ color: var(--ion-color-success); }
.summary-item.info   { color: var(--ion-color-primary); }
.summary-item.total  { color: var(--ion-color-medium); margin-left: auto; }
.summary-item.policy { color: var(--ion-color-secondary); }
.autoscroll-toggle { margin-left: 8px; --handle-height: 16px; --handle-width: 16px; height: 20px; }

/* ログコンテナ */
.log-container {
  padding: 4px 0;
  height: 100%; overflow-y: auto;
}

.log-row {
  padding: 3px 10px;
  border-bottom: 1px solid rgba(0,0,0,0.04);
  cursor: pointer;
}
.log-row:active { background: var(--ion-color-light); }
.log-row.lv-error   { background: rgba(235,68,90,0.06); }
.log-row.lv-warn    { background: rgba(255,196,9,0.06); }
.log-row.lv-success { background: rgba(45,211,111,0.06); }

.log-main { display: flex; align-items: baseline; gap: 5px; font-size: 0.72rem; font-family: monospace; }
.log-time { color: var(--ion-color-medium); flex-shrink: 0; font-size: 0.68rem; }
.log-tag {
  font-size: 0.62rem; font-weight: 700; padding: 1px 5px;
  border-radius: 3px; flex-shrink: 0;
  background: var(--ion-color-light-shade); color: var(--ion-color-medium);
}
.log-tag.tag-ble    { background: var(--ion-color-primary-tint); color: var(--ion-color-primary-shade); }
.log-tag.tag-gatt   { background: #ede7f6; color: #6200ea; }
.log-tag.tag-nostr  { background: var(--ion-color-tertiary-tint); color: var(--ion-color-tertiary-shade); }
.log-tag.tag-perm   { background: var(--ion-color-warning-tint); color: var(--ion-color-warning-shade); }
.log-tag.tag-wifi   { background: var(--ion-color-success-tint); color: var(--ion-color-success-shade); }

.log-level { font-size: 0.65rem; flex-shrink: 0; }
.log-msg { flex: 1; word-break: break-all; line-height: 1.4; }

.log-detail {
  font-size: 0.68rem; font-family: monospace;
  color: var(--ion-color-medium); background: var(--ion-color-light);
  border-radius: 4px; padding: 4px 8px; margin: 2px 0 4px;
  word-break: break-all; white-space: pre-wrap;
}

.empty-log {
  display: flex; flex-direction: column; align-items: center;
  padding: 4rem 2rem; gap: 0.5rem; color: var(--ion-color-medium);
  text-align: center;
}

/* エクスポートプレビュー */
.export-preview { margin-top: 1.5rem; }
.preview-label { font-size: 0.8rem; color: var(--ion-color-medium); margin-bottom: 4px; }
.preview-text {
  font-size: 0.65rem; font-family: monospace;
  background: var(--ion-color-light); border-radius: 6px;
  padding: 8px; white-space: pre-wrap; word-break: break-all;
  max-height: 40vh; overflow-y: auto;
}
</style>
