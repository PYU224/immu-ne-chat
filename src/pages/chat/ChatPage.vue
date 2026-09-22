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
              <div class="peer-handle">@{{ peerProfile?.handle ?? '' }}</div>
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

    <ion-content ref="contentRef" :scroll-events="true" :keyboard-scroll="true" @ionScroll="onScroll">
      <!-- 新着メッセージバッジ -->
      <div
        v-if="hasNewMessages"
        class="new-msg-badge"
        @click="scrollToBottom(); hasNewMessages = false"
      > {{ t('ui.new_messages') }} </div>

      <div class="messages-container">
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
                <span v-if="isMyMessage(msg)" :class="['message-status', msg.status]">{{ statusLabel(msg.status) }}</span>
              </div>
              <!-- 保留中メッセージの再送ボタン -->
              <span
                v-if="isMyMessage(msg) && msg.status === 'pending'"
                class="retry-btn"
                @click="retryMessage(msg)"
              > {{ t('ui.retry') }} </span>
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
            :rows="1"
            :auto-grow="true"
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
import {
  IonPage, IonHeader, IonToolbar, IonTitle, IonContent, IonFooter,
  IonButtons, IonButton, IonBackButton, IonTextarea, IonChip,
  IonIcon, IonLabel, IonAvatar, IonActionSheet, IonModal, IonProgressBar,
  toastController, actionSheetController, alertController,
} from '@ionic/vue'
import {
  sendOutline, attachOutline, downloadOutline,
  documentOutline, globeOutline, bluetoothOutline, wifiOutline,
} from 'ionicons/icons'
import { ref, computed, onMounted, onUnmounted, nextTick, watch } from 'vue'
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
const inputText = ref('')
const showExportMenu = ref(false)
const previewImage = ref('')

const shortKey = computed(() => peerPubkey.value.slice(0, 12) + '...')
const conversation = computed(() => conversationsStore.getOrCreateConversation(peerPubkey.value))
const peerProfile = computed(() => conversationsStore.contacts.get(peerPubkey.value) ?? null)
const displayMessages = computed(() =>
  conversationsStore.getMessages(conversation.value.id)
)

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
  // OGP読み込みでメッセージ高さが変わるため、最下部付近なら再スクロール
  if (isNearBottom.value) {
    nextTick(() => scrollToBottom())
  }
}

// トランスポート状態は useTransport から取得
// 自端末がWiFi Aware対応 かつ 相手がWiFi Awareで発見済みの場合のみ 'wifiaware' 表示
const currentTransport = computed<MessageTransport>(() => {
  if (transport.wifiAwareReady.value && transport.peerCapabilities.get(peerPubkey.value)?.wifiAware) {
    return 'wifiaware'
  }
  if (isBleAvailable.value) return 'ble'
  return 'nostr'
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

function statusLabel(status: string): string {
  const map: Record<string, string> = {
    sending: t('ui.sending'), sent: t('ui.sent'), delivered: t('ui.delivered'),
    failed: t('ui.send_failed'), pending: t('ui.pending')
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
      conversationsStore.markSent(messageId, peerPubkey.value)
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

async function retryMessage(msg: any) {
  if (!msg || msg.status !== 'pending') return
  const target = msg
  // 同じmessage idのまま、利用者操作による即時再送を1回だけ試みる。
  // (conversationsStore.sendMessageを再度呼ぶと別IDの新規メッセージが複製されてしまうため使わない)
  const deviceAddress = bleService.getDeviceAddressByPubkey(peerPubkey.value)
  const usedTransport = await transport.sendMessage({
    dstPubkey: peerPubkey.value,
    deviceAddress: deviceAddress ?? undefined,
    content: target.content,
    mid: target.id,
  }).catch(() => null)
  if (!usedTransport) {
    await conversationsStore.markSendFailed(target.id, peerPubkey.value)
  } else {
    await conversationsStore.markSent(target.id, peerPubkey.value)
  }
}

async function scrollToBottom(smooth = true) {
  await nextTick()
  try {
    // ion-content の scrollToBottom API（Gemini提案通りの正攻法）
    await contentRef.value?.$el?.scrollToBottom(smooth ? 300 : 0)
  } catch { /* ignore */ }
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
  if (!isAwareConnected.value) {
    ;(await toastController.create({
      message: t('ui.file_transfers_require_a_wi_fi_aware'),
      duration: 4000, color: 'warning', position: 'top',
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
          : t('ui.could_not_send_attachment', { p0: reason }),
        duration: 4500, color: /(?:already active|another file transfer)/i.test(reason) ? 'warning' : 'danger', position: 'top',
      })).present()
    }
  } finally {
    attachmentSelectionBusy = false
  }
}

/** Phase 1以前のWebView/Base64経路。移行確認中の参照用で、新規送信からは呼ばない。 */
async function attachFileLegacy() {
  // WiFi Aware または Nostr が使える時のみ添付可能（BLEは容量制限で不可）
  if (!isAwareConnected.value) {
    // Nostrリレーへの接続確認（fallback可能かチェック）
    const hasNostrFallback = true // Nostrは常時接続試行中のため許可
    if (!hasNostrFallback) {
      ;(await toastController.create({
        message: t('ui.file_transfers_require_wi_fi_aware_high'),
        duration: 4000, color: 'warning', position: 'top',
      })).present()
      return
    }
  }

  const input = document.createElement('input')
  input.type = 'file'
  input.accept = 'image/*,.pdf,.txt,.md'
  input.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0'
  document.body.appendChild(input)

  await new Promise<void>((resolve) => {
    input.onchange = async (e: Event) => {
      try {
        const file = (e.target as HTMLInputElement).files?.[0]
        if (!file) { resolve(); return }
        const MAX = 5 * 1024 * 1024
        if (file.size > MAX) {
          ;(await toastController.create({
            message: t('ui.file_too_large_maximum_5_mb_mb', { p0: (file.size/1024/1024).toFixed(1) }),
            duration: 3000, color: 'warning', position: 'top',
          })).present()
          resolve(); return
        }
        const isImage = file.type.startsWith('image/')
        debugLogger.info('APP', `attachFile: selected ${file.name}`,
          `size=${file.size}B type=${file.type} isImage=${isImage}`)

        // ── ファイル本体の読み込み (2026-08-07 改修) ──────────────────
        // 実測(2026-08-06 20:43:55)で、選択直後に FileReader が
        // NotFoundError「A requested file or directory could not be found」
        // で失敗するケースを確認。ほぼ同サイズの別ファイルは同じ操作で
        // 読めているため、サイズや形式ではなく
        // SAF(Storage Access Framework)で得たURIが読み込み前に失効するのが原因。
        // クラウド同期フォルダやギャラリーアプリ経由の選択で起きやすい。
        //
        // 完全には防げないため、(1)一度だけ即座に再試行し、
        // (2)それでも駄目なら原因が分かるメッセージを出す。
        // 「読み込みに失敗しました」だけでは利用者が次の行動を取れない。
        const readAsDataUrl = (f: File) => new Promise<string>((res, rej) => {
          const reader = new FileReader()
          reader.onload  = () => res(reader.result as string)
          reader.onerror = () => rej(reader.error ?? new Error('FileReader error'))
          reader.readAsDataURL(f)
        })

        let dataUrl: string
        try {
          dataUrl = await readAsDataUrl(file)
        } catch (e1: any) {
          debugLogger.warn('APP', `attachFile: FileReader 1回目失敗 — 再試行します`,
            `${e1?.name ?? ''}: ${e1?.message ?? e1}`)
          try {
            dataUrl = await readAsDataUrl(file)
          } catch (e2: any) {
            const notFound = e2?.name === 'NotFoundError'
            debugLogger.error('APP', `attachFile: FileReader error (再試行も失敗)`,
              `${e2?.name ?? ''}: ${e2?.message ?? e2}`)
            ;(await toastController.create({
              message: notFound
                ? t('ui.could_not_access_the_file_choose_a')
                : t('ui.could_not_read_file', { p0: e2?.message ?? t('common.unknown_error') }),
              duration: 5000, color: 'danger', position: 'top',
            })).present()
            resolve(); return
          }
        }

        try {
          debugLogger.debug('APP', `attachFile: read OK`, `dataUrl=${dataUrl.length}chars`)
          if (isImage) {
            const t0 = Date.now()
            dataUrl = await compressImage(dataUrl, 800, 0.7)
            debugLogger.debug('APP', `attachFile: compressed in ${Date.now() - t0}ms`,
              `dataUrl=${dataUrl.length}chars`)
          }
          const compressedSize = Math.round(dataUrl.length * 0.75)
          if (isImage && compressedSize > 200 * 1024) {
            debugLogger.warn('APP', `attachFile: rejected — over 200KB after compression`,
              `${Math.round(compressedSize / 1024)}KB`)
            ;(await toastController.create({
              message: t('ui.image_too_large_kb_choose_a_smaller', { p0: Math.round(compressedSize/1024) }),
              duration: 4000, color: 'warning', position: 'top',
            })).present()
            resolve(); return
          }
          const prefix = isImage ? '__IMG__' : '__FILE__'
          const att = JSON.stringify({
            id: `att_${Date.now()}`,
            name: file.name,
            mimeType: isImage ? 'image/jpeg' : file.type,
            uri: isImage ? dataUrl : dataUrl,
            size: compressedSize,
          })
          debugLogger.info('APP', `attachFile: → sendMessage`,
            `payload=${(prefix + att).length}chars (${Math.round((prefix + att).length / 1024)}KB)`)
          const payload = prefix + att
          const messageId = await conversationsStore.sendMessage(peerPubkey.value, payload)
          if (!messageId) {
            debugLogger.error('APP', 'attachFile: sendMessage returned empty id — 送信されません')
            resolve(); return
          }

          // ── 実送信 (2026-08-06 修正) ────────────────────────────
          // conversationsStore.sendMessage は「保存のみ」で、電波には出さない
          // (関数内コメントにも明記されている)。テキスト送信は sendMessage() 内で
          // 別途 transport.sendMessage を呼んでいたが、添付経路はそれが抜けており、
          // 保存だけされて status:'sending' のまま永久に止まっていた。
          // ログ上 transportSend[IMG] が一度も出ないのがその証拠。
          // テキスト送信と同じ経路に合流させる。
          const deviceAddress = bleService.getDeviceAddressByPubkey(peerPubkey.value)
          transport.sendMessage({
            dstPubkey: peerPubkey.value,
            deviceAddress: deviceAddress ?? undefined,
            content: payload,
            mid: messageId,
          }).then(usedTransport => {
            if (usedTransport) {
              debugLogger.info('APP', `attachFile: sent via ${usedTransport}`)
              conversationsStore.markSent(messageId, peerPubkey.value)
            } else {
              debugLogger.warn('APP', 'attachFile: all transports failed, queuing for retry')
              conversationsStore.markSendFailed(messageId, peerPubkey.value)
            }
          }).catch(e => {
            debugLogger.warn('APP', `attachFile: transport send failed: ${e}`)
            conversationsStore.markSendFailed(messageId, peerPubkey.value)
          })

          await nextTick()
          scrollToBottom()
        } catch (err: any) {
          debugLogger.error('APP', `attachFile: send failed`, err?.message ?? String(err))
          ;(await toastController.create({
            message: t('ui.send_failed_fca3e3', { p0: err?.message ?? t('common.unknown_error') }),
            duration: 3000, color: 'danger', position: 'top',
          })).present()
        }
      } catch (err: any) {
        ;(await toastController.create({
          message: t('ui.attachment_failed', { p0: err?.message ?? t('common.unknown_error') }),
          duration: 3000, color: 'danger', position: 'top',
        })).present()
      } finally {
        resolve()
      }
    }
    input.oncancel = () => resolve()
    // DOMから削除してからclickするとiOSで問題が起きるため、click後に削除
    input.click()
  })
  // resolve後に安全に削除
  setTimeout(() => {
    if (document.body.contains(input)) document.body.removeChild(input)
  }, 500)
}

function attachmentPreviewUrl(att: Attachment): string {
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
  return !!att.localPath && !att.sourceUri && !att.localPath.startsWith('content://')
}

function attachmentStateLabel(att: Attachment): string {
  if (!att.transferState) return ''
  const labels: Record<string, string> = {
    offered: t('ui.waiting_for_permission'), accepted: t('ui.connecting'), transferring: t('ui.transferring', { p0: att.progress ?? 0 }),
    complete: t('ui.verified'), failed: t('ui.failed', { p0: att.error ? `: ${att.error}` : '' }),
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

// ── 画像圧縮: canvasでリサイズ+JPEG変換 ──
function compressImage(dataUrl: string, maxPx: number, quality: number): Promise<string> {
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => {
      let w = img.width, h = img.height
      if (w > maxPx || h > maxPx) {
        if (w > h) { h = Math.round(h * maxPx / w); w = maxPx }
        else { w = Math.round(w * maxPx / h); h = maxPx }
      }
      const canvas = document.createElement('canvas')
      canvas.width = w; canvas.height = h
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(img, 0, 0, w, h)
      resolve(canvas.toDataURL('image/jpeg', quality))
    }
    img.onerror = () => resolve(dataUrl) // 失敗したら元のまま
    img.src = dataUrl
  })
}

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

// 新着メッセージ時: 最下部付近なら自動スクロール、そうでなければ「新着」バッジ表示
const isNearBottom = ref(true)
const hasNewMessages = ref(false)

// ionScrollイベントはev.detail.scrollTopを持つ
// getScrollElement()で正確な底部までの距離を計算
function onScroll(_ev: any) {
  const el = contentRef.value?.$el
  if (!el) return
  el.getScrollElement().then((scrollEl: HTMLElement) => {
    const dist = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight
    // 閾値300px（メッセージ1〜2件分）
    isNearBottom.value = dist < 300
    if (isNearBottom.value) hasNewMessages.value = false
  }).catch(() => {})
}

watch(displayMessages, (newMsgs, oldMsgs) => {
  const lengthChanged = !oldMsgs || newMsgs.length > oldMsgs.length
  if (lengthChanged) {
    const added = newMsgs[newMsgs.length - 1]
    const isMine = added ? isMyMessage(added) : false
    if (isMine || isNearBottom.value) {
      // 自分の送信 or 最下部付近 → 自動スクロール
      scrollToBottom()
    } else {
      // 上にスクロール中 → バッジ表示
      hasNewMessages.value = true
    }
  }
  // OGP: 長さ変化に関わらず未処理メッセージをチェック（送信側も含む）
  newMsgs.forEach((msg: any) => {
    if (!ogpMap.value.has(msg.id)) loadOgpForMessage(msg)
  })
})

onUnmounted(() => {
  window.dispatchEvent(new CustomEvent('immunechat:closed', { detail: { pubkey: peerPubkey.value } }))
  // bleMessaging.onMessage は App.vue が管理しているため、ここでは変更しない
  // （undefined にすると App.vue の handleBleMessage チェーンが切れる）
})

onMounted(async () => {
  window.dispatchEvent(new CustomEvent('immunechat:opened', { detail: { pubkey: peerPubkey.value } }))

  // NOTE: bleMessaging.onMessage はApp.vueが一元管理する。
  // ここでonMessageを上書きするとonUnmounted時に undefined になり、
  // App.vueのhandleBleMessageチェーンが永続的に切れるため行わない。
  // ChatPageはconversationsStore.getMessages()をリアクティブに監視するだけでよい。
  await conversationsStore.markAsRead(conversation.value.id)
  await nextTick()
  scrollToBottom(false)  // 初回は即座にスクロール
  // 既存メッセージのOGP取得
  // 初期表示: OGP取得完了後にスクロール位置を最下部に補正
  await Promise.allSettled(displayMessages.value.map((msg: any) => loadOgpForMessage(msg)))
  await nextTick()
  scrollToBottom()
  isNearBottom.value = true

  // プロフィールが未取得の場合: BLEピア情報 → Nostr の順で補完
  if (!peerProfile.value || !peerProfile.value.displayName) {
    // BLEで見えているピアから情報を補完
    const blePeer = bleService.getPeersSortedByDistance().find(p => p.pubkey === peerPubkey.value)
    if (blePeer) {
      await conversationsStore.saveContact({
        publicKey: peerPubkey.value,
        handle: blePeer.handle ?? '',
        displayName: blePeer.displayName ?? peerPubkey.value.slice(0, 12),
        avatarUri: blePeer.avatar ?? undefined,
        following: true,
        blocked: false,
      })
      debugLogger.info('APP', `ChatPage: profile from BLE: ${blePeer.displayName}`)
    }
    // Nostrからも非同期で取得（アバター更新のため）
    nostrService.fetchProfile(peerPubkey.value).then(async profile => {
      if (profile) {
        // 既存のprofileとマージ（BLEデータを優先しつつアバターをNostrから補完）
        const current = conversationsStore.contacts.get(peerPubkey.value)
        await conversationsStore.saveContact({
          publicKey: peerPubkey.value,
          handle: current?.handle || profile.handle,
          displayName: current?.displayName || profile.displayName,
          avatarUri: profile.avatarUri ?? current?.avatarUri,
          following: current?.following ?? true,
          blocked: current?.blocked ?? false,
        })
        debugLogger.info('APP', `ChatPage: profile updated from Nostr: ${profile.displayName}`)
      }
    })
  }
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

/* ── メッセージ一覧 ── */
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
  background: #cce8ff;
  border-bottom-right-radius: 3px;
  color: #1a1a1a;
}
.message-bubble.peer {
  background: #f0f0f0;
  border-bottom-left-radius: 3px;
  color: #1a1a1a;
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
.message-time { font-size: 10px; color: rgba(0,0,0,0.38); }
.message-bubble.me .message-time { color: rgba(0,0,0,0.45); }
.message-status { font-size: 10px; color: rgba(0,0,0,0.38); }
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
  --background: #1c1c1e;
  --border-color: #3a3a3c;
  padding-bottom: env(safe-area-inset-bottom, 0px);
}
ion-footer { background: #1c1c1e; }
.input-row {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px 8px;
  background: #1c1c1e;
}
.message-input {
  flex: 1;
  --background: #2c2c2e;
  --color: #ffffff;
  --placeholder-color: #8e8e93;
  --border-radius: 20px;
  --padding-start: 14px;
  --padding-end: 14px;
  --padding-top: 8px;
  --padding-bottom: 8px;
  max-height: 120px;
  border: 1px solid #3a3a3c;
  border-radius: 20px;
  font-size: 0.95rem;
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
