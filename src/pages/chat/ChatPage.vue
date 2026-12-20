<template>
  <ion-page>
    <ion-header>
      <ion-toolbar>
        <ion-buttons slot="start">
          <ion-back-button :text="t('common.back')" default-href="/tabs/conversations" />
        </ion-buttons>
        <ion-title @click="openPeerProfile">
          <div class="peer-title">
            <ion-avatar class="small-avatar">
              <img v-if="peerProfile?.avatarUri" :src="peerProfile.avatarUri" />
              <div v-else class="avatar-placeholder">
                {{ (peerProfile?.displayName ?? '?').charAt(0).toUpperCase() }}
              </div>
            </ion-avatar>
            <div>
              <div class="peer-name">{{ peerProfile?.displayName ?? shortKey }}</div>
              <div v-if="peerProfile?.handle" class="peer-handle">@{{ peerProfile.handle }}</div>
            </div>
          </div>
        </ion-title>
        <ion-buttons slot="end">
          <ion-button @click="showExportMenu = true" color="dark">
            <ion-icon :icon="downloadOutline" />
          </ion-button>
        </ion-buttons>
      </ion-toolbar>

      <!-- トランスポート表示 -->
      <div class="transport-bar">
        <ion-chip :color="transportColor" size="small">
          <ion-icon :icon="transportIcon" />
          <ion-label>{{ transportLabel }}</ion-label>
        </ion-chip>
        <ion-chip v-if="isBleAvailable && !isAwareConnected" color="warning" size="small" style="margin-left:4px">
          <ion-icon :icon="bluetoothOutline" />
          <ion-label> {{ t('ui.prefer_ble') }} </ion-label>
        </ion-chip>
        <ion-chip v-if="isAwareConnected" color="success" outline size="small" style="margin-left:4px">
          <ion-label> {{ t('ui.high_speed_mode') }} </ion-label>
        </ion-chip>
      </div>
    </ion-header>

    <ion-content ref="contentRef" :keyboard-scroll="true">
      <!-- 新着メッセージバッジ（スクロールしても画面下部に固定） -->
      <div
        v-if="hasNewMessages"
        slot="fixed"
        class="new-msg-badge"
        @click="scrollToBottom(); hasNewMessages = false"
      > {{ t('ui.new_messages') }} </div>

      <div ref="messageListRef" class="messages-container">
        <!-- 古いメッセージは上までスクロールした時に追加で描画する(全件描画すると開くのが重い)。 -->
        <div v-if="olderHidden > 0" ref="olderSentinelRef" class="older-messages">
          <button type="button" class="older-messages-button" @click="showOlderMessages">
            {{ t('ui.show_older_messages', { p0: olderHidden }) }}
          </button>
        </div>
        <div
          v-for="msg in displayMessages"
          :key="msg.id"
          :class="['msg-row', isMyMessage(msg) ? 'me' : 'peer']"
        >
          <!-- peer側アイコン -->
          <div v-if="!isMyMessage(msg)" class="peer-avatar">
            <img v-if="peerProfile?.avatarUri" :src="peerProfile.avatarUri" />
            <div v-else class="peer-avatar-placeholder">
              {{ (peerProfile?.displayName ?? '?').charAt(0).toUpperCase() }}
            </div>
          </div>

          <div class="bubble-col">
            <!-- 相手名（peerのみ） -->
            <div v-if="!isMyMessage(msg)" class="peer-name-label">
              {{ peerProfile?.displayName ?? shortKey }}
            </div>

            <div :class="['message-bubble', isMyMessage(msg) ? 'me' : 'peer', msg.status === 'retracted' ? 'retracted' : '']"
              @contextmenu.prevent="isMyMessage(msg) && msg.status !== 'retracted' ? onLongPress(msg) : null"
              @touchstart="isMyMessage(msg) && msg.status !== 'retracted' ? startLongPress(msg, $event) : null"
              @touchend="cancelLongPress"
              @touchmove="cancelLongPress"
            >
              <!-- Markdownレンダリング -->
              <div class="message-content" v-html="renderMarkdown(msg.content)" />
              <!-- OGPプレビュー -->
              <template v-if="ogpMap.get(msg.id)?.length">
                <OgpPreview
                  v-for="(ogp, oi) in ogpMap.get(msg.id)"
                  :key="oi"
                  :ogp="ogp"
                  class="ogp-preview-wrapper"
                />
              </template>
              <!-- 受信メッセージのリンクプレビューはIPリーク防止のためタップで読込 -->
              <button
                v-if="canOfferOgpLoad(msg)"
                class="ogp-load-chip"
                @click.stop="loadOgpForMessage(msg, true)"
              > {{ t('ui.load_link_preview') }} </button>

              <!-- 添付ファイル -->
              <div v-if="(msg.attachments?.length ?? 0) > 0" class="attachments">
                <div v-for="att in msg.attachments" :key="att.id" class="attachment-item">
                  <img v-if="att.mimeType.startsWith('image/') && attachmentPreviewUrl(att)"
                    :src="attachmentPreviewUrl(att)"
                    class="image-preview" @click="viewImage(attachmentPreviewUrl(att))" />
                  <video v-else-if="att.mimeType.startsWith('video/') && attachmentPreviewUrl(att)"
                    :src="attachmentPreviewUrl(att)"
                    controls class="video-preview" />
                  <div v-else class="file-chip">
                    <ion-icon :icon="documentOutline" />
                    <span>{{ att.name ?? att.fileName }}</span>
                  </div>
                  <ion-progress-bar
                    v-if="att.transferState === 'offered' || att.transferState === 'accepted' || att.transferState === 'transferring'"
                    :value="(att.progress ?? 0) / 100"
                    :type="att.progress == null ? 'indeterminate' : 'determinate'"
                  />
                  <div class="attachment-actions">
                    <small>{{ attachmentStateLabel(att) }}</small>
                    <ion-button v-if="att.transferState === 'complete' && isReceivedAttachment(att)"
                      size="small" fill="clear" @click.stop="saveAttachment(att)"> {{ t('ui.save') }} </ion-button>
                    <ion-button v-if="['offered','accepted','transferring'].includes(att.transferState ?? '')"
                      size="small" fill="clear" color="danger" @click.stop="cancelAttachment(att, msg)"> {{ t('ui.cancel_transfer') }} </ion-button>
                  </div>
                </div>
              </div>

              <!-- メッセージメタ（右下インライン） -->
              <div class="message-meta">
                <span class="message-time">{{ formatTime(msg.createdAt) }}</span>
                <span v-if="isMyMessage(msg)" v-status-trace="[msg.id, msg.status]" :class="['message-status', msg.status]">{{ statusLabel(msg.status, msg.transport) }}</span>
              </div>
              <!-- 保留中メッセージの再送ボタン -->
              <span
                v-if="isMyMessage(msg) && !msg.attachments?.length && ['pending', 'failed'].includes(msg.status)"
                class="retry-btn"
                @click="retryMessage(msg)"
              > {{ t('ui.retry') }} </span>
              <ion-button v-if="isMyMessage(msg) && !msg.attachments?.length && ['pending', 'sending', 'sent'].includes(msg.status)"
                size="small" fill="clear" color="danger" @click.stop="stopPendingMessage(msg)">
                {{ t('outbox.stop') }}
              </ion-button>
            </div>
          </div>
        </div>
      </div>
    </ion-content>

    <!-- 入力エリア -->
    <ion-footer>
      <ion-toolbar class="input-toolbar">
        <div class="input-row">
          <ion-button fill="clear" class="attach-btn" @click="attachFile">
            <ion-icon :icon="attachOutline" slot="icon-only" />
          </ion-button>

          <ion-textarea
            v-model="inputText"
            :placeholder="t('chat.placeholder')"
            :rows="3"
            :auto-grow="false"
            class="message-input"
            @keydown.enter.exact="onEnterKey"
          />

          <ion-button
            class="send-btn"
            :fill="inputText.trim() ? 'solid' : 'clear'"
            :color="inputText.trim() ? 'primary' : 'medium'"
            :disabled="!inputText.trim()"
            @click="sendMessage"
          >
            <ion-icon :icon="sendOutline" slot="icon-only" />
          </ion-button>
        </div>
      </ion-toolbar>
    </ion-footer>

    <!-- エクスポートメニュー -->
    <ion-action-sheet
      :is-open="showExportMenu"
      :header="t('chat.export')" css-class="export-action-sheet"
      :buttons="exportButtons"
      @didDismiss="showExportMenu = false"
    />

    <ion-modal :is-open="!!previewImage" @didDismiss="previewImage = ''" class="image-viewer-modal">
      <ion-content class="ion-padding" @click="previewImage = ''">
        <div class="image-viewer"><img v-if="previewImage" :src="previewImage" /></div>
      </ion-content>
    </ion-modal>
  </ion-page>
</template>

<script setup lang="ts">
import { transportPolicy } from '@/services/transportPolicy'
import {
  IonPage, IonHeader, IonToolbar, IonTitle, IonContent, IonFooter,
  IonButtons, IonButton, IonBackButton, IonTextarea, IonChip,
  IonIcon, IonLabel, IonAvatar, IonActionSheet, IonModal, IonProgressBar,
  toastController, actionSheetController, alertController, onIonViewWillEnter, onIonViewDidEnter, onIonViewWillLeave,
} from '@ionic/vue'
import {
  sendOutline, attachOutline, downloadOutline,
  documentOutline, globeOutline, bluetoothOutline, wifiOutline,
} from 'ionicons/icons'
import { followChatBottom, type ChatFollower } from './chatScroll'
import { type ObjectDirective, ref, computed, onMounted, onUnmounted, nextTick, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter, useRoute } from 'vue-router'
import { marked } from 'marked'
import { extractUrls, fetchOgp, type OgpData } from '@/services/ogpService'
import DOMPurify from 'dompurify'
import OgpPreview from '@/components/OgpPreview.vue'
import { useAccountStore } from '@/stores/account'
import { useConversationsStore } from '@/stores/conversations'
import type { Attachment, Message, MessageTransport } from '@/types'
import { bleService } from '@/services/bleService'
import { nostrService } from '@/services/nostrService'
import { needsPeerProfile, profileRefreshDue } from '@/services/peerProfile'
import { attachmentFailureKey } from '@/services/attachmentFailure'
import { debugLogger } from '@/services/debugLogger'
import { useTransport } from '@/composables/useTransport'
import { Capacitor } from '@capacitor/core'
import { Filesystem, Directory } from '@capacitor/filesystem'
import { Share } from '@capacitor/share'
import { useSettingsStore } from '@/stores/settings'
import { Clipboard } from '@capacitor/clipboard'
import { WifiAware } from '@/plugins/WifiAware'
import { getAwareFileKey, getAwarePsk, getTransportPubkey } from '@/services/transportCrypto'

const props = defineProps<{ publicKey?: string }>()
const route = useRoute()
// router props:true が動作しない場合のフォールバック
const peerPubkey = computed<string>(() => props.publicKey || (route.params.pubkey as string) || '')
const { t, locale } = useI18n()
const router = useRouter()
const accountStore = useAccountStore()
const conversationsStore = useConversationsStore()
const settingsStore = useSettingsStore()
const contentRef = ref()
const messageListRef = ref<HTMLElement>()
const inputText = ref('')
const showExportMenu = ref(false)
const previewImage = ref('')

const shortKey = computed(() => peerPubkey.value.slice(0, 12) + '...')
const conversation = computed(() => conversationsStore.getOrCreateConversation(peerPubkey.value))
const peerProfile = computed(() => conversationsStore.contacts.get(peerPubkey.value) ?? null)
const allMessages = computed(() => conversationsStore.getMessages(conversation.value.id))

// ── 描画するメッセージの範囲 ──
// 長い会話を全件描画すると、開くたびに数百〜数千行の部品を作ることになり重い。
// 最新のCHAT_PAGE_SIZE件から描画し、上端までスクロールしたら古い分を足していく。
// 新着は末尾に足すだけなので、読んでいる位置はずれない。
const CHAT_PAGE_SIZE = 50
/** 先頭から描画しない件数。 */
const olderHidden = ref(0)
const olderSentinelRef = ref<HTMLElement>()
function resetMessageWindow() {
  olderHidden.value = Math.max(0, allMessages.value.length - CHAT_PAGE_SIZE)
}
watch(() => conversation.value.id, resetMessageWindow, { immediate: true })
// 起動直後に開いた場合、履歴の読み込みが後から終わる。最初に届いた時に範囲を決め直す。
watch(() => allMessages.value.length, (length, previous) => { if (!previous && length) resetMessageWindow() })
const displayMessages = computed(() =>
  allMessages.value.slice(Math.min(olderHidden.value, allMessages.value.length))
)

let showingOlder = false
async function showOlderMessages() {
  if (showingOlder || olderHidden.value === 0) return
  showingOlder = true
  try {
    const viewport: HTMLElement | undefined = await contentRef.value?.$el?.getScrollElement()
    // 下端からの距離を保つ。上に行が増えても、見ていたメッセージが動かない。
    const fromBottom = viewport ? viewport.scrollHeight - viewport.scrollTop : 0
    olderHidden.value = Math.max(0, olderHidden.value - CHAT_PAGE_SIZE)
    await nextTick()
    if (viewport) viewport.scrollTop = viewport.scrollHeight - fromBottom
  } finally {
    showingOlder = false
  }
}

let olderObserver: IntersectionObserver | undefined
function observeOlderSentinel(viewport: HTMLElement) {
  olderObserver?.disconnect()
  olderObserver = new IntersectionObserver(entries => {
    // 開いた直後(最新を追っている間)は足さない。ユーザーが上へ戻った時だけ。
    if (entries.some(entry => entry.isIntersecting) && !followingLatest.value) void showOlderMessages()
  }, { root: viewport, rootMargin: '200px 0px 0px 0px' })
  if (olderSentinelRef.value) olderObserver.observe(olderSentinelRef.value)
}
watch(olderSentinelRef, element => {
  olderObserver?.disconnect()
  if (element && olderObserver) olderObserver.observe(element)
})

// BLEで相手が見えている場合はBLE表示
const isBleAvailable = computed(() => !!bleService.getDeviceAddressByPubkey(peerPubkey.value))

// ── useTransport 統合 ─────────────────────────────────────────────
const transport = useTransport()
// WiFi Aware失敗→BLEフォールバックも失敗した場合、今まではログに残るだけで
// メッセージは「送信済み」表示のまま静かに取り残されていた。ここで正しく
// pending化してretry対象にする。
transport.setOnTotalFailure((mid: string, dstPubkey: string) => {
  debugLogger.warn('APP', `ChatPage: WiFi Aware + BLE fallback both failed, marking pending`, `mid=${mid.slice(0,16)}`)
  conversationsStore.markSendFailed(mid, dstPubkey)
})
const isAwareConnected = computed(() => transport.wifiAwareReady.value && (transport.peerCapabilities.get(peerPubkey.value)?.wifiAware ?? false))
// モバイル判定: Android/iOS ではEnterで改行、送信ボタンで送信
const isMobile = Capacitor.getPlatform() !== 'web'

// OGPプレビュー: msg.id → OgpData のマップ
const ogpMap = ref<Map<string, OgpData[]>>(new Map())

/** 受信メッセージにURLが含まれ、まだプレビュー未取得なら手動読込チップを出す */
function canOfferOgpLoad(msg: Message): boolean {
  if (isMyMessage(msg)) return false
  if (ogpMap.value.has(msg.id)) return false
  if (settingsStore.settings.ogpAutoPreview === false) return false
  return extractUrls(msg.content).length > 0
}

async function loadOgpForMessage(msg: Message, manual = false) {
  if (ogpMap.value.has(msg.id)) return
  // 設定でリンクプレビューが無効の場合はスキップ
  if (settingsStore.settings.ogpAutoPreview === false && !manual) return
  // ── IPリーク対策 (2026-07-18) ──
  // 受信メッセージ内URLへの自動アクセスは、悪意あるURLを送るだけで
  // 受信者のIPアドレスと開封タイミングを第三者サーバーに知らせてしまう。
  // 受信メッセージはタップ(manual=true)された時のみ取得する。
  if (!manual && !isMyMessage(msg)) return
  // 先にマーク（重複fetch防止）
  ogpMap.value.set(msg.id, [])
  const urls = extractUrls(msg.content)
  if (urls.length === 0) return
  // 並列で全URL取得（最大5件）
  const results = await Promise.all(urls.map(u => fetchOgp(u)))
  const ogps = results.filter((o): o is OgpData => o !== null && o.url !== undefined)
  // Vue 3 リアクティビティ: Map を新しいインスタンスに置き換えて確実に検知
  const next = new Map(ogpMap.value)
  next.set(msg.id, ogps)
  ogpMap.value = next
}

// トランスポート状態は useTransport から取得
// 自端末がWiFi Aware対応 かつ 相手がWiFi Awareで発見済みの場合のみ 'wifiaware' 表示
const currentTransport = computed<MessageTransport | 'waiting'>(() => {
  if (transportPolicy.isAllowed('aware') && transport.wifiAwareReady.value && transport.peerCapabilities.get(peerPubkey.value)?.wifiAware) {
    return 'wifiaware'
  }
  if (transportPolicy.isAllowed('ble') && isBleAvailable.value) return 'ble'
  return transportPolicy.isAllowed('nostr') ? 'nostr' : 'waiting'
})

const transportColor = computed(() => {
  const map: Record<string, string> = { nostr: 'primary', ble: 'warning', wifiaware: 'success', wifidirect: 'success' }
  return map[currentTransport.value] ?? 'medium'
})

const transportIcon = computed(() => {
  const map: Record<string, string> = { nostr: globeOutline, ble: bluetoothOutline, wifiaware: wifiOutline, wifidirect: wifiOutline }
  return map[currentTransport.value] ?? globeOutline
})

const transportLabel = computed(() => t(`chat.transport_${currentTransport.value}`))

function isMyMessage(msg: Message): boolean {
  return (msg.senderPublicKey ?? msg.senderPubkey) === accountStore.account?.publicKey ||
    (msg.senderPublicKey ?? msg.senderPubkey) === ''
}

// ── XSS対策 (2026-07-18) ─────────────────────────────────────
// 以前は marked.parse の出力と添付メタデータ(uri/name)を無サニタイズで
// v-html に渡していた。受信メッセージに <img onerror=...> 等を仕込むだけで
// WebView内で任意JSが実行され、CapacitorのPreferences経由で秘密鍵の窃取まで
// 可能だった(本アプリ最悪の脆弱性)。全HTML出力をDOMPurifyで浄化する。
function escapeHtml(text: string): string {
  return String(text)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

/** 添付URIとして許可するスキーム: data:image|video / http(s) のみ */
function isSafeAttachmentUri(uri: unknown): uri is string {
  if (typeof uri !== 'string') return false
  return /^data:(image|video)\//i.test(uri) || /^https?:\/\//i.test(uri)
}

function sanitizeHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'iframe', 'object', 'embed'],
    FORBID_ATTR: ['style'],
    ADD_ATTR: ['controls'],  // 動画プレビュー用
  })
}

function renderMarkdown(content: string): string {
  if (content === '(このメッセージは取り消されました)') return escapeHtml(t('chat.retracted'))
  if (content.startsWith('__IMG__')) {
    try {
      const att = JSON.parse(content.slice(7))
      if (!isSafeAttachmentUri(att.uri)) return escapeHtml(String(att.name ?? t('ui.attachment')))
      return sanitizeHtml(
        `<img src="${escapeHtml(att.uri)}" class="msg-att-img" /><div class="msg-att-name">${escapeHtml(att.name ?? '')}</div>`)
    } catch { return escapeHtml(content) }
  }
  if (content.startsWith('__FILE__')) {
    try {
      const att = JSON.parse(content.slice(8))
      const sizeKb = Number.isFinite(att.size) ? (att.size / 1024).toFixed(0) : '?'
      return sanitizeHtml(
        `<div class="msg-att-file">📎 ${escapeHtml(att.name ?? '')} <span class="msg-att-size">${sizeKb}KB</span></div>`)
    } catch { return escapeHtml(content) }
  }
  try {
    return sanitizeHtml(marked.parse(content) as string)
  } catch {
    return escapeHtml(content)
  }
}

// 長押し取り消し
let longPressTimer: ReturnType<typeof setTimeout> | null = null
function startLongPress(msg: Message, e: TouchEvent) {
  longPressTimer = setTimeout(() => onLongPress(msg), 600)
}
function cancelLongPress() {
  if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null }
}
async function onLongPress(msg: Message) {
  if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null }
  const retractHours = settingsStore.settings.messageRetractHours ?? 1
  const age = Date.now() - msg.createdAt
  const canRetract = age <= retractHours * 3600000

  // メッセージ本文を取得（HTML除去）
  const plainContent = msg.content.replace(/<[^>]+>/g, '').trim()

  const buttons: any[] = [
    {
      text: t('ui.copy_text'),
      icon: 'copy-outline',
      handler: async () => {
        try {
          await Clipboard.write({ string: plainContent })
          ;(await toastController.create({
            message: t('ui.copied'), duration: 1200, color: 'success', position: 'top',
          })).present()
        } catch {
          ;(await toastController.create({
            message: t('ui.could_not_copy'), duration: 1500, color: 'danger', position: 'top',
          })).present()
        }
      }
    },
  ]

  // 自分のメッセージで取り消し期限内のみ「取り消す」を表示
  if (canRetract) {
    buttons.push({
      text: t('ui.retract_message'),
      role: 'destructive',
      icon: 'trash-outline',
      handler: async () => {
        const ok = await conversationsStore.unsendMessage(conversation.value.id, msg.id)
        if (!ok) {
          ;(await toastController.create({ message: t('ui.could_not_retract_this_message'), duration: 2000, color: 'danger', position: 'top' })).present()
        }
      }
    })
  }

  buttons.push({ text: t('ui.cancel'), role: 'cancel' })

  const sheet = await actionSheetController.create({
    header: t('ui.message_actions'),
    cssClass: 'msg-action-sheet',
    buttons,
  })
  await sheet.present()
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString(locale.value, { hour: '2-digit', minute: '2-digit' })
}

function logRenderedStatus(el: HTMLElement, [id, status]: [string, string]) {
  debugLogger.info('DIAG', 'outgoing_status_rendered', JSON.stringify({
    messageId: debugLogger.diagnosticId(id), status, label: el.textContent,
    documentVisibility: document.visibilityState, pageHidden: !!el.closest('.ion-page-hidden'),
  }))
}

// Sample the latest outgoing bubble on entry and every subsequent status change.
const latestOutgoing = computed(() => displayMessages.value.slice().reverse().find(isMyMessage)?.id)
const vStatusTrace: ObjectDirective<HTMLElement, [string, string]> = {
  mounted(el, { value }) {
    if (value[0] === latestOutgoing.value) logRenderedStatus(el, value)
  },
  updated(el, { value, oldValue }) {
    if (value[0] !== oldValue?.[0] || value[1] !== oldValue?.[1]) logRenderedStatus(el, value)
  },
}

function statusLabel(status: string, via?: string): string {
  if (status === 'sent' && via === 'nostr') return t('ui.relay_accepted')
  const map: Record<string, string> = {
    sending: t('ui.sending'), sent: t('ui.sent'), delivered: t('ui.delivered'),
    failed: t('ui.send_failed'), pending: t('ui.pending'), cancelled: t('outbox.stopped')
  }
  return map[status] ?? status
}


function onEnterKey(e: KeyboardEvent) {
  if (isMobile) {
    // モバイル: Enter は改行（デフォルト動作に任せる）
    return
  }
  // PC: Enter で送信（Shift+Enter は textarea のデフォルトで改行）
  e.preventDefault()
  sendMessage()
}

async function sendMessage() {
  const text = inputText.value.trim()
  if (!text) return
  inputText.value = ''

  // ストアに保存してmessageIdを取得（このIDで重複排除も行う）
  const messageId = await conversationsStore.sendMessage(peerPubkey.value, text)
  if (!messageId) return

  // useTransport 経由で実際に送信（唯一の送信経路）
  // midにmessageIdを渡すことでBLE/WiFi Aware/Nostr間で重複排除が効く
  const deviceAddress = bleService.getDeviceAddressByPubkey(peerPubkey.value)
  transport.sendMessage({
    dstPubkey: peerPubkey.value,
    deviceAddress: deviceAddress ?? undefined,
    content: text,
    mid: messageId,
  }).then(usedTransport => {
    if (usedTransport) {
      debugLogger.info('APP', `ChatPage: sent via ${usedTransport}`)
      conversationsStore.markSent(messageId, peerPubkey.value, usedTransport)
    } else {
      debugLogger.warn('APP', 'ChatPage: all transports failed, queuing for retry')
      conversationsStore.markSendFailed(messageId, peerPubkey.value)
    }
  }).catch(e => {
    debugLogger.warn('APP', `ChatPage: transport send failed: ${e}`)
    conversationsStore.markSendFailed(messageId, peerPubkey.value)
  })

  // 送信後すぐにOGP取得（watchのタイミング待ちを避ける）
  const lastMsg = displayMessages.value[displayMessages.value.length - 1]
  if (lastMsg && !ogpMap.value.has(lastMsg.id)) loadOgpForMessage(lastMsg)
  await nextTick()
  scrollToBottom()
}

const outboxActions = new Set<string>()
async function retryMessage(msg: Message) {
  if (outboxActions.has(msg.id)) return
  const conv = conversationsStore.getConversationByPeer(peerPubkey.value)
  if (!conv) return
  outboxActions.add(msg.id)
  try { await conversationsStore.retryPendingMessage(conv.id, msg.id) }
  catch { (await toastController.create({ message: t('outbox.action_failed'), duration: 4000, color: 'warning' })).present() }
  finally { outboxActions.delete(msg.id) }
}
async function stopPendingMessage(msg: Message) {
  const conv = conversationsStore.getConversationByPeer(peerPubkey.value)
  if (!conv) return
  const alert = await alertController.create({
    header: t('outbox.stop'), message: t('outbox.stop_confirm'),
    buttons: [{ text: t('common.cancel'), role: 'cancel' }, { text: t('outbox.stop'), role: 'confirm' }],
  })
  await alert.present()
  if ((await alert.onDidDismiss()).role !== 'confirm') return
  // Stopping remains available while a manual send is awaiting the network.
  try { await conversationsStore.cancelPendingMessage(conv.id, msg.id) }
  catch { (await toastController.create({ message: t('outbox.action_failed'), duration: 5000, color: 'warning' })).present() }
}

/** An animated ion-content scroll targets the bottom measured when it starts and
 * keeps writing scrollTop for 300 ms, undoing the follower's correction when a
 * row grows meanwhile. Jump instead and let the follower track later growth. */
async function scrollToBottom() {
  await nextTick()
  if (follower) { follower.jumpToLatest(); return }
  try { await contentRef.value?.$el?.scrollToBottom(0) } catch { /* ignore */ }
}

let attachmentSelectionBusy = false
async function attachFile() {
  if (Capacitor.getPlatform() !== 'android') {
    ;(await toastController.create({
      message: t('ui.file_transfers_are_currently_available_on_android'),
      duration: 3000, color: 'warning', position: 'top',
    })).present()
    return
  }
  if (!transportPolicy.isAllowed('aware')) {
    ;(await toastController.create({
      message: t('ui.file_transfers_require_a_wi_fi_aware'),
      duration: 4000, color: 'warning', position: 'top',
    })).present()
    return
  }
  // Check before the file picker opens: a device without Wi-Fi Aware hardware can never send,
  // and one with Wi-Fi off cannot until it is turned on.
  const awareState = await WifiAware.isAvailable().catch(() => ({ available: false, supported: undefined }))
  if (!awareState.available) {
    ;(await toastController.create({
      message: awareState.supported === false
        ? t('ui.this_device_does_not_support_wifi_aware')
        : t('ui.wifi_aware_is_off_turn_on_wifi'),
      duration: 4500, color: 'warning', position: 'top',
    })).present()
    return
  }

  if (attachmentSelectionBusy) {
    ;(await toastController.create({
      message: t('ui.a_file_is_being_selected_or_sent'),
      duration: 3000, color: 'warning', position: 'top',
    })).present()
    return
  }
  attachmentSelectionBusy = true
  const peerId = peerPubkey.value
  let messageId = ''
  try {
    if ((await WifiAware.getFileTransferStatus({ peerId })).busy) throw new Error('file transfer already active for peer')
    const picked = await WifiAware.pickAttachment()
    if ((await WifiAware.getFileTransferStatus({ peerId })).busy) throw new Error('file transfer already active for peer')
    const maxUiBytes = 5 * 1024 * 1024
    if (picked.size <= 0 || picked.size > maxUiBytes) {
      throw new Error(t('ui.choose_a_file_no_larger_than_5', { p0: (picked.size / 1024 / 1024).toFixed(1) }))
    }
    if (!/^[0-9a-f]{64}$/i.test(picked.sha256)) throw new Error(t('ui.could_not_read_the_file_verification_data'))

    messageId = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const attachment: Attachment = {
      id: `att_${messageId}`,
      transferId: messageId,
      type: picked.mimeType.startsWith('image/') ? 'image'
        : picked.mimeType.startsWith('video/') ? 'video' : 'file',
      localPath: picked.uri,
      sourceUri: picked.uri,
      fileName: picked.fileName,
      name: picked.fileName,
      mimeType: picked.mimeType,
      size: picked.size,
      sha256: picked.sha256,
      transferState: 'offered',
      progress: 0,
    }
    await conversationsStore.createAttachmentMessage(peerId, attachment)
    const [psk, fileKey] = await Promise.all([
      getAwarePsk(peerId),
      getAwareFileKey(peerId, messageId),
    ])
    debugLogger.info('WIFI_AWARE', `[attachment_send_requested] gid=${messageId}`,
      JSON.stringify({ peer: peerId.slice(0, 16), direction: 'outgoing', total: picked.size }))
    await WifiAware.sendAttachment({
      peerId: peerId,
      gid: messageId,
      uri: picked.uri,
      fileName: picked.fileName,
      mimeType: picked.mimeType,
      size: picked.size,
      sha256: picked.sha256,
      psk,
      fileKey,
      srcPubkey: getTransportPubkey(),
    })
    debugLogger.info('WIFI_AWARE', `[attachment_send_resolved] gid=${messageId}`,
      JSON.stringify({ direction: 'outgoing', total: picked.size }))
    await conversationsStore.updateAttachmentTransfer(messageId, {
      transferState: 'complete', progress: 100, error: undefined,
    }, 'sent')
    ;(await toastController.create({
      message: t('ui.sent_efe961', { p0: picked.fileName }), duration: 1800,
      color: 'success', position: 'top',
    })).present()
  } catch (err: any) {
    const reason = err?.message ?? String(err)
    if (messageId) {
      debugLogger.info('WIFI_AWARE', `[attachment_send_rejected] gid=${messageId}`,
        JSON.stringify({ direction: 'outgoing', cancelled: /cancel/i.test(reason), reason }))
      await conversationsStore.updateAttachmentTransfer(messageId, {
        transferState: /cancel/i.test(reason) ? 'cancelled' : 'failed',
        error: /cancel/i.test(reason) ? undefined : reason,
      }, 'failed')
    }
    // ファイル選択のキャンセルはエラー色で騒がせない。
    if (!/cancel/i.test(reason)) {
      ;(await toastController.create({
        message: /(?:already active|another file transfer)/i.test(reason)
          ? t('ui.another_file_transfer_with_this_person_is')
          : t('ui.could_not_send_attachment', { p0: attachmentFailureKey(reason) ? t(attachmentFailureKey(reason)!) : reason }),
        duration: 4500, color: /(?:already active|another file transfer)/i.test(reason) ? 'warning' : 'danger', position: 'top',
      })).present()
    }
  } finally {
    attachmentSelectionBusy = false
  }
}

function attachmentPreviewUrl(att: Attachment): string {
  if (att.localDeleted) return ''
  if (att.transferState !== 'complete') return ''
  if (att.uri?.startsWith('data:image/')) return att.uri
  const path = att.localPath
  if (!path || path.startsWith('content://')) return ''
  const fileUrl = path.startsWith('file://') ? path : `file://${path}`
  return Capacitor.convertFileSrc(fileUrl)
}

function viewImage(uri: string) {
  if (uri) previewImage.value = uri
}

function isReceivedAttachment(att: Attachment): boolean {
  if (att.localDeleted) return false
  return !!att.localPath && !att.sourceUri && !att.localPath.startsWith('content://')
}

function attachmentStateLabel(att: Attachment): string {
  if (att.localDeleted) return t('storage.deleted_attachment')
  const failureKey = attachmentFailureKey(att.error)
  const failure = failureKey ? t(failureKey) : att.error
  if (!att.transferState) return ''
  const labels: Record<string, string> = {
    offered: t('ui.waiting_for_permission'), accepted: t('ui.connecting'), transferring: t('ui.transferring', { p0: att.progress ?? 0 }),
    complete: t('ui.verified'), failed: t('ui.failed', { p0: failure ? `: ${failure}` : '' }),
    cancelled: t('ui.cancelled'),
  }
  return labels[att.transferState] ?? att.transferState
}

async function cancelAttachment(att: Attachment, msg: Message) {
  const gid = att.transferId
  const peerId = peerPubkey.value
  debugLogger.info('WIFI_AWARE', `[cancel_button_pressed] gid=${gid ?? ''}`,
    JSON.stringify({ peer: peerId.slice(0, 16),
      direction: isMyMessage(msg) ? 'outgoing' : 'incoming',
      renderedState: att.transferState, progressPercent: att.progress, total: att.size }))
  if (!gid) return
  try {
    const fileKey = await getAwareFileKey(peerId, gid)
    const result = await WifiAware.cancelFile({ gid, peerId, fileKey, reason: 'cancelled_by_user' })
    debugLogger.info('WIFI_AWARE', `[cancel_call_resolved] gid=${gid}`,
      JSON.stringify({ status: result.status, notification: result.notification }))
    if (result.status === 'cancelled') {
      await conversationsStore.updateAttachmentTransfer(gid, {
        transferState: 'cancelled', error: undefined,
      }, 'failed')
      debugLogger.info('WIFI_AWARE', `[cancel_ui_update_completed] gid=${gid}`,
        JSON.stringify({ requestedState: 'cancelled' }))
    }
    if (result.notification === 'failed' || result.status === 'not_found') {
      ;(await toastController.create({
        message: result.status === 'not_found' ? t('ui.this_transfer_has_already_ended')
          : t('ui.cancelled_locally_but_the_recipient_could_not'),
        duration: 4000, color: 'warning', position: 'top',
      })).present()
    }
  } catch (e: any) {
    debugLogger.warn('WIFI_AWARE', `[cancel_call_rejected] gid=${gid}`, String(e?.message ?? e))
    ;(await toastController.create({
      message: t('ui.could_not_cancel_the_transfer_try_again'),
      duration: 3000, color: 'warning', position: 'top',
    })).present()
  }
}

async function saveAttachment(att: Attachment) {
  if (!isReceivedAttachment(att)) return
  try {
    await WifiAware.saveReceivedFile({
      localPath: att.localPath,
      fileName: att.fileName,
      mimeType: att.mimeType,
    })
    ;(await toastController.create({
      message: t('ui.saved', { p0: att.fileName }), duration: 2000,
      color: 'success', position: 'top',
    })).present()
  } catch (e: any) {
    if (!/cancel/i.test(e?.message ?? '')) {
      ;(await toastController.create({
        message: t('ui.could_not_save', { p0: e?.message ?? e }),
        duration: 3500, color: 'danger', position: 'top',
      })).present()
    }
  }
}

function openPeerProfile() {
  router.push(`/profile/${peerPubkey.value}`)
}

const exportButtons = [
  {
    text: t('ui.markdown_md_share'),
    handler: () => exportAs('markdown', 'share'),
  },
  {
    text: t('ui.html_html_share'),
    handler: () => exportAs('html', 'share'),
  },
  {
    text: t('ui.markdown_download'),
    handler: () => exportAs('markdown', 'download'),
  },
  {
    text: t('ui.html_download'),
    handler: () => exportAs('html', 'download'),
  },
  {
    text: t('common.cancel'),
    role: 'cancel',
  },
]

async function exportAs(format: 'markdown' | 'html', dest: 'share' | 'download' = 'share') {
  try {
    const content = await conversationsStore.exportConversation(conversation.value.id, format)
    const ext = format === 'markdown' ? 'md' : 'html'
    const peerName = (peerProfile.value?.handle ?? peerPubkey.value.slice(0, 8)).replace(/[^a-zA-Z0-9_-]/g, '_')
    const filename = `immunechat_${peerName}_${new Date().toISOString().slice(0,10)}.${ext}`

    if (dest === 'share') {
      try {
        const { Filesystem, Directory } = await import('@capacitor/filesystem')
        const { Share } = await import('@capacitor/share')
        await Filesystem.writeFile({ path: filename, data: content, directory: Directory.Cache, encoding: 'utf8' as any })
        const { uri } = await Filesystem.getUri({ directory: Directory.Cache, path: filename })
        await Share.share({ title: filename, url: uri, dialogTitle: t('ui.export_conversation') })
        ;(await toastController.create({
          message: t('ui.share', { p0: filename }),
          duration: 2000, color: 'success', position: 'top',
        })).present()
      } catch {
        _downloadExport(content, filename)
      }
    } else {
      // Androidの場合はDocumentsに保存してパス表示
      try {
        const { Filesystem, Directory } = await import('@capacitor/filesystem')
        await Filesystem.mkdir({ path: 'ImmuneChat', directory: Directory.Documents, recursive: true }).catch(() => {})
        await Filesystem.writeFile({ path: `ImmuneChat/${filename}`, data: content, directory: Directory.Documents, encoding: 'utf8' as any })
        const { uri } = await Filesystem.getUri({ directory: Directory.Documents, path: `ImmuneChat/${filename}` })
        ;(await toastController.create({
          message: t('ui.saved_to_downloads_immunechat', { p0: filename }),
          duration: 4000, color: 'success', position: 'top',
        })).present()
      } catch {
        // フォールバック: WebViewダウンロード
        _downloadExport(content, filename)
        ;(await toastController.create({
          message: t('ui.export', { p0: filename }),
          duration: 2500, color: 'success', position: 'top',
        })).present()
      }
    }
  } catch (e: any) {
    ;(await toastController.create({
      message: t('ui.export_failed', { p0: e?.message ?? t('common.unknown_error') }),
      duration: 3000, color: 'danger', position: 'top',
    })).present()
  }
}

function _downloadExport(content: string, filename: string) {
  const mimeType = filename.endsWith('.md') ? 'text/markdown' : 'text/html'
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url; a.download = filename; a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

const followingLatest = ref(true)
const hasNewMessages = ref(false)
let follower: ChatFollower | undefined
let viewGeneration = 0

function detachScroll() {
  viewGeneration++
  follower?.stop()
  follower = undefined
  olderObserver?.disconnect()
  olderObserver = undefined
}

async function attachScroll() {
  const generation = viewGeneration
  await nextTick()
  const viewport = await contentRef.value?.$el?.getScrollElement()
  if (follower || generation !== viewGeneration || !viewport || !messageListRef.value) return
  follower = followChatBottom(viewport, messageListRef.value, following => {
    followingLatest.value = following
    if (following) hasNewMessages.value = false
  })
  observeOlderSentinel(viewport)
}

// Attach before the enter transition so the page never shows the oldest rows
// first; DidEnter covers a first render whose scroll element was not ready yet.
onIonViewWillEnter(() => { void attachScroll() })
onIonViewDidEnter(() => { void attachScroll() })
onIonViewWillLeave(detachScroll)

watch(allMessages, (newMsgs, oldMsgs) => {
  const lengthChanged = !oldMsgs || newMsgs.length > oldMsgs.length
  if (lengthChanged && follower && !followingLatest.value) {
    if (isMyMessage(newMsgs[newMsgs.length - 1])) scrollToBottom()
    else hasNewMessages.value = true
  }
})
// OGP: 描画している範囲だけ。古い分は表示した時に調べる。
watch(displayMessages, newMsgs => {
  newMsgs.forEach((msg: any) => {
    if (!ogpMap.value.has(msg.id)) loadOgpForMessage(msg)
  })
})

onUnmounted(() => {
  detachScroll()
  window.dispatchEvent(new CustomEvent('immunechat:closed', { detail: { pubkey: peerPubkey.value } }))
  // bleMessaging.onMessage は App.vue が管理しているため、ここでは変更しない
  // （undefined にすると App.vue の handleBleMessage チェーンが切れる）
})

onMounted(() => {
  displayMessages.value.forEach(msg => { void loadOgpForMessage(msg) })
})

let profileLookup: Promise<void> | undefined
// 名前が確定済みの相手でも、チャットを開くたびに(1分に1回まで)kind 0を取り直す。
// 以前は仮の名前のときしか取得せず、相手が名前を変えても反映されなかった。
const profileCheckedAt = new Map<string, number>()
const CHAT_PROFILE_RECHECK_MS = 60_000
async function refreshPeerProfile() {
  if (profileLookup || conversationsStore.blockList.has(peerPubkey.value)) return
  const key = peerPubkey.value
  if (!needsPeerProfile(peerProfile.value, key) &&
      !profileRefreshDue(profileCheckedAt.get(key), Date.now(), CHAT_PROFILE_RECHECK_MS)) return
  profileCheckedAt.set(key, Date.now())
  const owner = accountStore.publicKey
  profileLookup = (async () => {
    // BLEで見えているピアから情報を補完
    const blePeer = bleService.getPeersSortedByDistance().find(p => p.pubkey === key)
    if (blePeer) {
      await conversationsStore.saveContact({
        publicKey: key,
        handle: blePeer.handle ?? '',
        displayName: blePeer.displayName ?? key.slice(0, 12),
        avatarUri: blePeer.avatar ?? undefined,
        following: conversationsStore.followList.has(key),
        blocked: conversationsStore.blockList.has(key),
      })
      debugLogger.info('APP', `ChatPage: profile from BLE: ${blePeer.displayName}`)
    }
    // Nostrからも非同期で取得（アバター更新のため）
    const profile = await nostrService.fetchProfile(key)
    if (profile && key === peerPubkey.value && owner === accountStore.publicKey && !conversationsStore.blockList.has(key)) {
      const current = conversationsStore.contacts.get(key)
      await conversationsStore.saveContact({
        ...profile,
        publicKey: key,
        avatarUri: profile.avatarUri ?? current?.avatarUri,
        following: current?.following ?? false,
        blocked: current?.blocked ?? false,
      })
      debugLogger.info('APP', `ChatPage: profile updated from Nostr: ${profile.displayName}`)
    }
  })().catch(error => debugLogger.warn('NOSTR', 'Chat profile lookup failed', String(error)))
  try { await profileLookup } finally { profileLookup = undefined }
}
// Ionic keeps pages mounted; re-entry must retry an earlier offline lookup.
onIonViewWillEnter(() => {
  window.dispatchEvent(new CustomEvent('immunechat:opened', { detail: { pubkey: peerPubkey.value } }))
  void refreshPeerProfile()
})
</script>

<style>
/* エクスポートメニューのタイトルを見やすく */
.export-action-sheet .action-sheet-title {
  color: var(--ion-text-color, #000) !important;
  font-weight: 600;
  font-size: 1rem;
  opacity: 1 !important;
}
/* メッセージ操作シートの文字色を明示指定 */
.msg-action-sheet .action-sheet-title {
  color: var(--ion-text-color) !important;
  opacity: 1 !important;
  font-weight: 600;
}
.msg-action-sheet .action-sheet-button {
  color: var(--ion-text-color) !important;
}
.msg-action-sheet .action-sheet-button.action-sheet-destructive {
  color: var(--ion-color-danger) !important;
}
.msg-action-sheet .action-sheet-cancel .action-sheet-button {
  color: var(--ion-color-medium) !important;
}
</style>
<style scoped>
/* ── ヘッダー ── */
.peer-title {
  display: flex;
  align-items: center;
  gap: 8px;
}
.small-avatar { width: 32px; height: 32px; }
.peer-name { font-size: 0.95rem; font-weight: 600; }
.peer-handle { font-size: 0.75rem; color: var(--ion-color-medium); }
.avatar-placeholder {
  width: 100%; height: 100%;
  display: flex; align-items: center; justify-content: center;
  background: var(--ion-color-secondary);
  color: white; font-weight: 700; border-radius: 50%;
}

/* ── トランスポートバー ── */
.transport-bar {
  padding: 3px 10px 4px;
  display: flex;
  gap: 4px;
  background: var(--ion-background-color, #fff);
  border-bottom: 1px solid var(--ion-border-color, #eee);
  z-index: 10;
}

/* ── 新着バッジ（ion-content の fixed スロット） ── */
.new-msg-badge {
  position: absolute;
  left: 50%;
  bottom: 12px;
  transform: translateX(-50%);
  z-index: 10;
  padding: 6px 14px;
  border-radius: 16px;
  background: var(--ion-color-primary);
  color: var(--ion-color-primary-contrast);
  font-size: 0.8rem;
  font-weight: 600;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
  cursor: pointer;
}

/* ── メッセージ一覧 ── */
.older-messages { display: flex; justify-content: center; padding: 4px 0 8px; }
.older-messages-button {
  background: none; border: none; padding: 6px 12px; border-radius: 14px;
  color: var(--ion-color-primary); font-size: 0.85rem;
}
.messages-container {
  padding: 12px 10px 20px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

/* 行：自分は右端、相手は左端 */
.msg-row {
  display: flex;
  align-items: flex-end;
  gap: 6px;
  max-width: 86%;
}
.msg-row.me {
  align-self: flex-end;
  flex-direction: row-reverse;  /* 自分側は逆順（バブルが右） */
}
.msg-row.peer {
  align-self: flex-start;
}

/* 相手アイコン */
.peer-avatar {
  width: 32px; height: 32px;
  border-radius: 50%;
  overflow: hidden;
  flex-shrink: 0;
}
.peer-avatar img { width: 100%; height: 100%; object-fit: cover; }
.peer-avatar-placeholder {
  width: 100%; height: 100%;
  background: var(--ion-color-secondary);
  color: white; font-size: 0.8rem; font-weight: 700;
  display: flex; align-items: center; justify-content: center;
}

.bubble-col {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.peer-name-label {
  font-size: 11px;
  color: var(--ion-color-medium);
  padding-left: 4px;
}

/* ── バブル本体 ── */
.message-bubble {
  padding: 8px 12px 6px;
  border-radius: 16px;
  word-break: break-word;
  /* 長文でも max-width を超えない */
  overflow-wrap: anywhere;
}
.message-bubble.me {
  background: var(--immu-bubble-me);
  border-bottom-right-radius: 3px;
  color: var(--ion-text-color);
}
.message-bubble.peer {
  background: var(--immu-bubble-peer);
  border-bottom-left-radius: 3px;
  color: var(--ion-text-color);
  box-shadow: 0 1px 2px rgba(0,0,0,0.08);
}
.message-content {
  font-size: 0.95rem;
  line-height: 1.55;
  white-space: pre-wrap;      /* 改行を保持 */
  word-break: break-word;
  overflow-wrap: anywhere;
}
.ogp-preview-wrapper { margin-top: 6px; }
.message-content :deep(p) { margin: 0 0 0.2em; }
.message-content :deep(p:last-child) { margin-bottom: 0; }
.message-content :deep(code) {
  background: rgba(0,0,0,0.08);
  padding: 2px 5px; border-radius: 4px; font-size: 0.85em;
}
.message-content :deep(a) {
  color: #3b82f6;
  text-decoration: underline;
  word-break: break-all;
}

/* 時刻・ステータスを右寄せ・小さく */
.message-meta {
  display: flex;
  gap: 3px;
  justify-content: flex-end;
  align-items: center;
  margin-top: 4px;
  /* 長文のときはバブル幅に合わせて折り返さないよう */
  flex-shrink: 0;
}
.message-time { font-size: 10px; color: rgba(var(--ion-text-color-rgb),0.6); }
.message-bubble.me .message-time { color: rgba(var(--ion-text-color-rgb),0.65); }
.message-status { font-size: 10px; color: rgba(var(--ion-text-color-rgb),0.6); }
.message-status.sending { color: #94a3b8; }
.message-status.sent    { color: #64748b; }
.message-status.pending { color: #f59e0b; }
.message-status.delivered { color: #22c55e; }
.message-status.retracted { color: #94a3b8; }

/* 添付 */
.attachments { margin-top: 6px; }
.attachment-item + .attachment-item { margin-top: 4px; }
.image-preview { max-width: 100%; border-radius: 8px; cursor: pointer; }
.video-preview { max-width: 100%; border-radius: 8px; }
.file-chip {
  display: flex; align-items: center; gap: 6px;
  padding: 5px 9px;
  background: rgba(0,0,0,0.06); border-radius: 8px; font-size: 0.83rem;
}
.attachment-actions {
  display: flex; align-items: center; justify-content: space-between;
  min-height: 28px; margin-top: 4px; gap: 8px;
}
.attachment-actions small { font-size: 0.72rem; opacity: 0.72; overflow-wrap: anywhere; }
.image-viewer {
  min-height: 100%; display: flex; align-items: center; justify-content: center;
  background: #050505;
}
.image-viewer img { max-width: 100%; max-height: 90vh; object-fit: contain; }

/* ── 取り消し済みメッセージ ── */
.message-bubble.retry-btn { font-size: 0.72rem; color: var(--ion-color-warning); cursor: pointer; margin-left: 4px; }
.retracted {
  background: transparent !important;
  border: 1px dashed #ccc;
  color: #aaa !important;
  font-style: italic;
}

/* ── 入力エリア + ナビバー対応 ── */
.input-toolbar {
  padding-bottom: env(keyboard-inset-height, 0px);
  --padding-start: 0;
  --padding-end: 0;
  --background: var(--ion-toolbar-background);
  --border-color: var(--immu-border-color);
  padding-bottom: env(safe-area-inset-bottom, 0px);
}
ion-footer { background: var(--ion-toolbar-background); }
.input-row {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px 8px;
  background: var(--ion-toolbar-background);
}
.message-input {
  flex: 1;
  --background: var(--ion-background-color);
  --color: var(--ion-text-color);
  --placeholder-color: #8e8e93;
  --border-radius: 20px;
  --padding-start: 14px;
  --padding-end: 14px;
  --padding-top: 8px;
  --padding-bottom: 8px;
  min-width: 0;
  border: 1px solid var(--immu-border-color);
  border-radius: 20px;
  font-size: 0.95rem;
}
/* Ionic auto-grow expands an internal grid beyond a host max-height.
   Bound the editable native textarea itself and let it scroll. */
.message-input :deep(.native-textarea) {
  max-height: 120px;
  max-height: min(120px, 25dvh);
  overflow-y: auto;
  overscroll-behavior-y: contain;
  resize: none;
}
/* ボタン: 適度なサイズに縮小 */
.attach-btn {
  --padding-start: 4px;
  --padding-end: 4px;
  --color: #8e8e93;
  width: 36px; height: 36px;
  min-height: 36px;
  font-size: 1.15rem;
  flex-shrink: 0;
}
.send-btn {
  --padding-start: 4px;
  --padding-end: 4px;
  width: 36px; height: 36px;
  min-height: 36px;
  font-size: 1.1rem;
  flex-shrink: 0;
  border-radius: 50%;
}
/* ── 2026-07-18 追加: サニタイズ対応で inline style から移設 ── */
.message-content :deep(.msg-att-img) {
  max-width: 100%;
  border-radius: 8px;
  display: block;
}
.message-content :deep(.msg-att-name) {
  font-size: 11px;
  color: #888;
  margin-top: 2px;
}
.message-content :deep(.msg-att-file) {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 6px;
  background: rgba(0, 0, 0, 0.06);
  border-radius: 8px;
}
.message-content :deep(.msg-att-size) {
  font-size: 10px;
  color: #888;
}
.ogp-load-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-top: 6px;
  padding: 4px 10px;
  font-size: 12px;
  border-radius: 12px;
  border: 1px solid var(--ion-color-medium, #92949c);
  background: transparent;
  color: var(--ion-color-medium, #92949c);
}
</style>


