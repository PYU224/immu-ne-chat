<template>
  <ion-page>
    <ion-header>
      <ion-toolbar>
        <ion-title>{{ t('profile.title') }}</ion-title>
        <ion-buttons slot="end">
          <template v-if="!editing">
            <ion-button @click="startEdit"> {{ t('ui.edit') }} </ion-button>
          </template>
          <template v-else>
            <ion-button @click="cancelEdit" color="medium"> {{ t('ui.cancel') }} </ion-button>
            <ion-button @click="saveProfile" color="primary" strong> {{ t('ui.save') }} </ion-button>
          </template>
        </ion-buttons>
      </ion-toolbar>
    </ion-header>

    <ion-content v-if="account">

      <!-- ── 閲覧モード ── -->
      <template v-if="!editing">
        <div class="profile-header">
          <div class="avatar-circle">
            <img v-if="account.avatar ?? account.avatarUri" :src="(account.avatar ?? account.avatarUri)" class="avatar-img" />
            <div v-else class="avatar-initials">{{ account.displayName.charAt(0).toUpperCase() }}</div>
          </div>
          <div class="profile-names">
            <p class="display-name">{{ account.displayName }}</p>
            <p class="handle-text">@{{ account.handle }}</p>
            <p v-if="account.bio" class="bio-text" v-html="renderBio(account.bio)"></p>
          </div>
        </div>
      </template>

      <!-- ── 編集モード ── -->
      <template v-else>
        <div class="edit-header">
          <!-- アバター（タップで変更） -->
          <div class="avatar-circle edit" @click="changeAvatar">
            <img v-if="editAvatarUri" :src="editAvatarUri" class="avatar-img" />
            <div v-else class="avatar-initials">{{ editDisplayName.charAt(0).toUpperCase() || '?' }}</div>
            <div class="avatar-overlay">
              <ion-icon :icon="cameraOutline" />
              <span> {{ t('ui.change') }} </span>
            </div>
          </div>
          <p v-if="avatarLoading" class="avatar-hint"> {{ t('ui.processing_image') }} </p>
          <p v-else class="avatar-hint"> {{ t('ui.tap_to_change_profile_picture') }} </p>
        </div>

        <!-- 表示名 -->
        <div class="field-group">
          <label class="field-label"> {{ t('ui.display_name') }} </label>
          <input v-model="editDisplayName" class="field-input" type="text" :placeholder="t('ui.e_g_alex')" />
        </div>

        <!-- bio -->
        <div class="field-group">
          <label class="field-label"> {{ t('ui.about_you_optional') }} </label>
          <textarea
            v-model="editBio"
            class="field-input bio-textarea"
            :placeholder="t('ui.write_a_little_about_yourself')"
            rows="3"
            maxlength="160"
          ></textarea>
          <p class="field-hint">{{ editBio.length }}/160</p>
        </div>

        <!-- @ID -->
        <div class="field-group">
          <label class="field-label"> {{ t('ui.id_used_for_search_and_connections') }} </label>
          <div class="at-wrapper">
            <span class="at-sign">@</span>
            <input
              v-model="editHandle"
              class="at-input"
              type="text"
              placeholder="your_id"
              autocomplete="off"
              autocorrect="off"
              spellcheck="false"
              autocapitalize="none"
              @input="sanitizeHandle"
            />
          </div>
        </div>
        <p class="field-hint"> {{ t('ui.use_letters_numbers_and_underscores_you_can') }} </p>

        <!-- 変更がある場合の警告 -->
        <div v-if="hasChanges" class="change-warning">
          <ion-icon :icon="warningOutline" />
          <span> {{ t('ui.save_to_apply_changes_or_cancel_to') }} </span>
        </div>
      </template>

      <!-- 画像切り抜きモーダル -->
      <ion-modal :is-open="showCropper" @didDismiss="showCropper = false" :css-class="'cropper-modal'">
        <ion-header>
          <ion-toolbar>
            <ion-title> {{ t('ui.crop_image') }} </ion-title>
            <ion-buttons slot="start">
              <ion-button @click="cancelCrop" color="medium"> {{ t('ui.cancel') }} </ion-button>
            </ion-buttons>
            <ion-buttons slot="end">
              <ion-button @click="confirmCrop" color="primary" strong> {{ t('ui.done') }} </ion-button>
            </ion-buttons>
          </ion-toolbar>
        </ion-header>
        <ion-content>
          <div class="cropper-container" ref="cropperContainerRef">
            <!-- 元画像 -->
            <div class="crop-area-wrapper" @touchstart="onTouchStart" @touchmove="onTouchMove" @touchend="onTouchEnd">
              <img :src="rawImageSrc" class="crop-source-img" ref="sourceImgRef" @load="onImageLoad" />
              <!-- 切り抜き枠 -->
              <div
                class="crop-frame"
                :style="{
                  left: cropFrame.x + 'px',
                  top: cropFrame.y + 'px',
                  width: cropFrame.size + 'px',
                  height: cropFrame.size + 'px',
                }"
              />
            </div>
            <p class="crop-hint"> {{ t('ui.drag_to_reposition_pinch_to_zoom') }} </p>
          </div>
        </ion-content>
      </ion-modal>

      <!-- 公開鍵 -->
      <div class="section-header"><span> {{ t('ui.public_key_internal_id_cannot_be_changed') }} </span></div>
      <div class="field-group key-group">
        <p class="key-text">{{ account.publicKey }}</p>
        <ion-button fill="clear" size="small" class="copy-btn" @click="copyKey">
          <ion-icon :icon="copyOutline" />
        </ion-button>
      </div>

      <!-- アカウント同期 -->
      <div class="section-header">
        <span> {{ t('ui.account_transfer') }} </span>
      </div>
      <div class="qr-notice-box">
        <ion-icon :icon="informationCircleOutline" color="primary" />
        <p> {{ t('ui.this_qr_code_transfers') }} <strong> {{ t('ui.your_private_key') }} </strong> {{ t('ui.to_another_device_do_not_show_it') }} </p>
      </div>
      <ion-list>
        <ion-item button @click="openContactQR">
          <ion-icon :icon="qrCodeOutline" slot="start" color="primary" />
          <ion-label> {{ t('ui.show_contact_qr') }} <p> {{ t('ui.public_key_only_safe_to_share') }} </p>
          </ion-label>
        </ion-item>
        <ion-item button @click="openQR">
          <ion-icon :icon="qrCodeOutline" slot="start" color="warning" />
          <ion-label> {{ t('ui.show_account_transfer_qr') }} <p> {{ t('ui.transfer_your_private_key_and_social_data') }} </p>
          </ion-label>
        </ion-item>
        <ion-item button @click="openScanModal">
          <ion-icon :icon="scanOutline" slot="start" />
          <ion-label> {{ t('ui.scan_qr_code_ceee50') }} <p> {{ t('ui.add_a_contact_or_import_an_account') }} </p>
          </ion-label>
        </ion-item>
        <ion-item button @click="pickQrImage">
          <ion-icon :icon="imageOutline" slot="start" />
          <ion-label> {{ t('ui.read_contact_qr_from_image') }} <p> {{ t('ui.read_contact_qr_from_image_hint') }} </p>
          </ion-label>
        </ion-item>
      </ion-list>
      <input ref="qrImageInputRef" type="file" accept="image/*" style="display:none" @change="onQrImagePicked" />

      <!-- フォロー/ブロック -->
      <div class="section-header">
        <span> {{ t('ui.following_blocked', { p0: followList.size, p1: blockList.size }) }} </span>
      </div>
      <ion-list>
        <ion-item button @click="showFollowSheet = true">
          <ion-icon :icon="peopleOutline" slot="start" color="primary" />
          <ion-label> {{ t('ui.accounts_you_follow') }} <p> {{ t('ui.accounts', { p0: followList.size }) }} </p></ion-label>
          <ion-icon :icon="chevronForwardOutline" slot="end" />
        </ion-item>
        <ion-item button @click="showBlockSheet = true">
          <ion-icon :icon="banOutline" slot="start" color="danger" />
          <ion-label> {{ t('ui.blocked_accounts') }} <p> {{ t('ui.accounts', { p0: blockList.size }) }} </p></ion-label>
          <ion-icon :icon="chevronForwardOutline" slot="end" />
        </ion-item>
      </ion-list>

      <!-- 危険な操作 -->
      <div class="section-header danger-header"><span> {{ t('ui.danger_zone') }} </span></div>
      <ion-list>
        <ion-item button @click="confirmDelete">
          <ion-icon :icon="trashOutline" slot="start" color="danger" />
          <ion-label color="danger"> {{ t('ui.delete_account') }} </ion-label>
        </ion-item>
      </ion-list>
    </ion-content>

    <!-- QRコードモーダル -->
    <ion-modal :is-open="showQR" @didDismiss="showQR = false">
      <ion-header>
        <ion-toolbar>
          <ion-title> {{ t('ui.show_qr_code') }} </ion-title>
          <ion-buttons slot="end">
            <ion-button @click="showQR = false"> {{ t('ui.close') }} </ion-button>
          </ion-buttons>
        </ion-toolbar>
      </ion-header>
      <ion-content class="ion-padding ion-text-center">
        <div class="qr-warning">
          <ion-icon :icon="warningOutline" color="warning" />
          <p> {{ t('ui.this_qr_code_contains_your') }} <strong> {{ t('ui.private_key') }} </strong> {{ t('ui.label') }} <br> {{ t('ui.only_display_it_in_a_trusted_place') }} </p>
        </div>
        <div class="qr-container">
          <img v-if="qrDataUrl" :src="qrDataUrl" class="qr-image" alt="QR Code" />
          <ion-spinner v-else />
        </div>
        <p class="qr-sub">@{{ account?.handle }} / {{ account?.displayName }}</p>
        <p class="qr-usage"> {{ t('ui.a_device_that_scans_this_code_can') }} </p>
      </ion-content>
    </ion-modal>


    <!-- コンタクトQRモーダル -->
    <ion-modal :is-open="showContactQR" @didDismiss="showContactQR = false">
      <ion-header>
        <ion-toolbar>
          <ion-title> {{ t('ui.contact_qr') }} </ion-title>
          <ion-buttons slot="end">
            <ion-button @click="showContactQR = false"> {{ t('ui.close') }} </ion-button>
          </ion-buttons>
        </ion-toolbar>
      </ion-header>
      <ion-content class="ion-padding ion-text-center">
        <p style="font-size:0.85rem;color:var(--ion-color-medium);margin-bottom:12px"> {{ t('ui.this_qr_code_contains') }} <strong> {{ t('ui.public_information_only') }} </strong> {{ t('ui.others_can_scan_it_to_follow_you') }} </p>
        <div class="qr-container">
          <img v-if="contactQrDataUrl" :src="contactQrDataUrl" class="qr-image" alt="Contact QR" />
          <ion-spinner v-else />
        </div>
        <p class="qr-sub">@{{ account?.handle }} / {{ account?.displayName }}</p>
        <ion-button fill="outline" @click="copyContactReference">{{ t('ui.copy_contact_id') }}</ion-button>
        <ion-button fill="outline" @click="shareContactReference">
          <ion-icon :icon="shareSocialOutline" slot="start" />{{ t('ui.share_contact') }}
        </ion-button>
      </ion-content>
    </ion-modal>

    <!-- QRスキャンモーダル -->
    <ion-modal :is-open="showScanModal" @didDismiss="closeScanModal">
      <ion-header>
        <ion-toolbar>
          <ion-title> {{ t('ui.scan_qr_code_ceee50') }} </ion-title>
          <ion-buttons slot="end">
            <ion-button @click="closeScanModal"> {{ t('ui.close') }} </ion-button>
          </ion-buttons>
        </ion-toolbar>
      </ion-header>
      <ion-content class="ion-padding ion-text-center">
        <p style="font-size:0.82rem;color:var(--ion-color-medium);margin-bottom:12px"> {{ t('ui.supports_contact_qr_codes_public_keys_and') }} </p>
        <div class="video-wrapper">
          <video ref="scanVideoRef" class="scan-video" autoplay playsinline muted />
          <canvas ref="scanCanvasRef" style="display:none" />
          <div class="scan-overlay"><div class="scan-frame" /></div>
        </div>
        <ion-button fill="clear" @click="pickQrImage">
          <ion-icon :icon="imageOutline" slot="start" />{{ t('ui.read_contact_qr_from_image') }}
        </ion-button>
      </ion-content>
    </ion-modal>

    <!-- フォロー中リスト -->
    <ion-modal :is-open="showFollowSheet" :initial-breakpoint="0.75" :breakpoints="[0,0.75,1]"
      handle-behavior="cycle" @didDismiss="showFollowSheet = false">
      <ion-header><ion-toolbar>
        <ion-title> {{ t('ui.following', { p0: followList.size }) }} </ion-title>
        <ion-buttons slot="end"><ion-button @click="showFollowSheet = false"> {{ t('ui.close') }} </ion-button></ion-buttons>
      </ion-toolbar></ion-header>
      <ion-content>
        <ion-list v-if="followList.size > 0">
          <ion-item v-for="pubkey in followList" :key="pubkey" button @click="openFollowChat(pubkey)">
            <ion-avatar slot="start"><div class="avatar-sm">{{ getContactInitial(pubkey) }}</div></ion-avatar>
            <ion-label><h2>{{ getContactName(pubkey) }}</h2><p>{{ pubkey.slice(0,20) }}...</p></ion-label>
            <ion-button fill="outline" color="medium" slot="end" size="small" @click.stop="confirmUnfollow(pubkey)"> {{ t('ui.remove') }} </ion-button>
          </ion-item>
        </ion-list>
        <div v-else class="empty-list"><ion-icon :icon="peopleOutline" /><p> {{ t('ui.you_are_not_following_anyone') }} </p></div>
      </ion-content>
    </ion-modal>

    <!-- ブロック中リスト -->
    <ion-modal :is-open="showBlockSheet" :initial-breakpoint="0.75" :breakpoints="[0,0.75,1]"
      handle-behavior="cycle" @didDismiss="showBlockSheet = false">
      <ion-header><ion-toolbar>
        <ion-title> {{ t('ui.blocked', { p0: blockList.size }) }} </ion-title>
        <ion-buttons slot="end"><ion-button @click="showBlockSheet = false"> {{ t('ui.close') }} </ion-button></ion-buttons>
      </ion-toolbar></ion-header>
      <ion-content>
        <ion-list v-if="blockList.size > 0">
          <ion-item v-for="pubkey in blockList" :key="pubkey">
            <ion-avatar slot="start"><div class="avatar-sm blocked">{{ getContactInitial(pubkey) }}</div></ion-avatar>
            <ion-label><h2>{{ getContactName(pubkey) }}</h2><p>{{ pubkey.slice(0,20) }}...</p></ion-label>
            <ion-button fill="outline" color="danger" slot="end" size="small" @click="confirmUnblock(pubkey)"> {{ t('ui.remove') }} </ion-button>
          </ion-item>
        </ion-list>
        <div v-else class="empty-list"><ion-icon :icon="banOutline" /><p> {{ t('ui.no_blocked_accounts') }} </p></div>
      </ion-content>
    </ion-modal>
  </ion-page>
</template>

<script setup lang="ts">
import { requestConnection } from '@/services/connectionService'
import { debugLogger } from '@/services/debugLogger'
import {
  IonPage, IonHeader, IonToolbar, IonTitle, IonContent,
  IonList, IonItem, IonLabel, IonButton, IonButtons, IonIcon,
  IonModal, IonAvatar, IonSpinner,
  alertController, toastController,
} from '@ionic/vue'
import {
  cameraOutline, copyOutline, qrCodeOutline, scanOutline, trashOutline,
  peopleOutline, banOutline, chevronForwardOutline, warningOutline,
  informationCircleOutline, imageOutline, shareSocialOutline,
} from 'ionicons/icons'
import { ref, computed, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { Clipboard } from '@capacitor/clipboard'
import { Share } from '@capacitor/share'
import QRCode from 'qrcode'
import { parseNostrContact } from '@/services/nostrContact'
import { useAccountStore } from '@/stores/account'
import { useConversationsStore } from '@/stores/conversations'
import { nostrService } from '@/services/nostrService'

const { t } = useI18n()
const router = useRouter()
const accountStore = useAccountStore()
const conversationsStore = useConversationsStore()

const account = computed(() => accountStore.account)
const editing = ref(false)
const showQR = ref(false)
const showContactQR = ref(false)
const showScanModal = ref(false)
const showFollowSheet = ref(false)
const showBlockSheet = ref(false)
const qrDataUrl = ref('')
const contactQrDataUrl = ref('')
// QRスキャン
const scanVideoRef = ref<HTMLVideoElement | null>(null)
const scanCanvasRef = ref<HTMLCanvasElement | null>(null)
let scanMediaStream: MediaStream | null = null
let scanIntervalId: ReturnType<typeof setInterval> | null = null
const qrImageInputRef = ref<HTMLInputElement | null>(null)

const editHandle = ref('')
const editDisplayName = ref('')
const editBio = ref('')
const editAvatarUri = ref<string | undefined>(undefined)
const avatarLoading = ref(false)

// 画像切り抜き
const showCropper = ref(false)
const rawImageSrc = ref('')
const sourceImgRef = ref<HTMLImageElement | null>(null)
const cropperContainerRef = ref<HTMLElement | null>(null)
const cropFrame = ref({ x: 0, y: 0, size: 200 })
let touchStartData: { x: number; y: number; frameX: number; frameY: number } | null = null

const followList = computed(() => conversationsStore.followList)
const blockList = computed(() => conversationsStore.blockList)

// 変更検知
const hasChanges = computed(() => {
  if (!account.value) return false
  return editHandle.value !== account.value.handle
    || editDisplayName.value !== account.value.displayName
    || editBio.value !== (account.value.bio ?? '')
    || editAvatarUri.value !== (account.value.avatar ?? account.value.avatarUri)
})

function startEdit() {
  editHandle.value = account.value?.handle ?? ''
  editDisplayName.value = account.value?.displayName ?? ''
  editBio.value = account.value?.bio ?? ''
  editAvatarUri.value = account.value?.avatar ?? account.value?.avatarUri
  editing.value = true
}

function cancelEdit() {
  editing.value = false
  // 変更を破棄（refをリセット）
  editHandle.value = ''
  editDisplayName.value = ''
  editBio.value = ''
  editAvatarUri.value = undefined
}

// bioのURL検出・リンク化
function renderBio(bio: string): string {
  // 2026-07-18: 引用符もエスケープ(URL経由のhref属性インジェクション対策)
  const escaped = bio
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
  const urlRe = /(https?:\/\/[^\s<>]+)/g
  return escaped.replace(urlRe, (url) => {
    const display = url.length > 40 ? url.slice(0, 37) + '...' : url
    return `<a href="${url}" target="_blank" rel="noopener noreferrer" class="bio-link">${display}</a>`
  })
}

function sanitizeHandle() {
  editHandle.value = editHandle.value.replace(/[^a-zA-Z0-9_]/g, '').slice(0, 30)
}

// ── アバター変更（ネイティブ input[file] 使用） ──
function changeAvatar() {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = 'image/*'
  input.onchange = (e: Event) => {
    const file = (e.target as HTMLInputElement).files?.[0]
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      rawImageSrc.value = reader.result as string
      showCropper.value = true
    }
    reader.readAsDataURL(file)
  }
  input.click()
}

function onImageLoad() {
  const img = sourceImgRef.value
  if (!img) return
  // object-fit:contain のレンダリング領域を考慮して初期フレームを配置
  const rendered = getImageRenderedRect(img)
  const size = Math.min(rendered.w, rendered.h) * 0.8
  cropFrame.value = {
    x: rendered.x + (rendered.w - size) / 2,
    y: rendered.y + (rendered.h - size) / 2,
    size,
  }
}

function onTouchStart(e: TouchEvent) {
  if (e.touches.length === 1) {
    touchStartData = {
      x: e.touches[0].clientX,
      y: e.touches[0].clientY,
      frameX: cropFrame.value.x,
      frameY: cropFrame.value.y,
    }
  }
}

function onTouchMove(e: TouchEvent) {
  e.preventDefault()
  if (e.touches.length === 1 && touchStartData) {
    const dx = e.touches[0].clientX - touchStartData.x
    const dy = e.touches[0].clientY - touchStartData.y
    const img = sourceImgRef.value
    if (!img) return
    const rendered = getImageRenderedRect(img)
    cropFrame.value = {
      ...cropFrame.value,
      x: Math.max(rendered.x, Math.min(rendered.x + rendered.w - cropFrame.value.size, touchStartData.frameX + dx)),
      y: Math.max(rendered.y, Math.min(rendered.y + rendered.h - cropFrame.value.size, touchStartData.frameY + dy)),
    }
  } else if (e.touches.length === 2) {
    const dist = Math.hypot(
      e.touches[0].clientX - e.touches[1].clientX,
      e.touches[0].clientY - e.touches[1].clientY,
    )
    const img = sourceImgRef.value
    if (!img) return
    const rendered = getImageRenderedRect(img)
    const newSize = Math.max(80, Math.min(Math.min(rendered.w, rendered.h), dist))
    cropFrame.value = { ...cropFrame.value, size: newSize }
  }
}

function onTouchEnd() { touchStartData = null }

function cancelCrop() { showCropper.value = false }

// object-fit:contain で表示された画像の実際のレンダリング領域を計算
function getImageRenderedRect(img: HTMLImageElement): { x: number; y: number; w: number; h: number } {
  const containerW = img.clientWidth
  const containerH = img.clientHeight
  const natW = img.naturalWidth
  const natH = img.naturalHeight
  if (!natW || !natH) return { x: 0, y: 0, w: containerW, h: containerH }

  const containerRatio = containerW / containerH
  const imageRatio = natW / natH

  let renderedW: number, renderedH: number
  if (imageRatio > containerRatio) {
    // 横長画像: 幅いっぱい、上下にレターボックス
    renderedW = containerW
    renderedH = containerW / imageRatio
  } else {
    // 縦長画像: 高さいっぱい、左右にピラーボックス
    renderedH = containerH
    renderedW = containerH * imageRatio
  }

  return {
    x: (containerW - renderedW) / 2,
    y: (containerH - renderedH) / 2,
    w: renderedW,
    h: renderedH,
  }
}

async function confirmCrop() {
  avatarLoading.value = true
  showCropper.value = false
  try {
    const img = sourceImgRef.value
    if (!img || !rawImageSrc.value) return

    const OUTPUT_SIZE = 256
    const canvas = document.createElement('canvas')
    canvas.width = OUTPUT_SIZE
    canvas.height = OUTPUT_SIZE
    const ctx = canvas.getContext('2d')!

    // object-fit:contain のレンダリング領域を取得
    const rendered = getImageRenderedRect(img)

    // cropFrameはcontainer座標 → rendered領域内の相対座標 → 自然座標に変換
    const scaleX = img.naturalWidth / rendered.w
    const scaleY = img.naturalHeight / rendered.h

    // cropFrameからrenderedの原点を引いてrendered内座標にする
    const frameInRenderedX = cropFrame.value.x - rendered.x
    const frameInRenderedY = cropFrame.value.y - rendered.y

    const sx = frameInRenderedX * scaleX
    const sy = frameInRenderedY * scaleY
    // cropFrame.sizeはcontainer座標なので、rendered領域のスケールで変換（縦横同比率を保証）
    const scaleFactor = img.naturalWidth / rendered.w
    const sw = cropFrame.value.size * scaleFactor
    const sh = sw  // 正方形を維持

    // 円形クリッピング
    ctx.beginPath()
    ctx.arc(OUTPUT_SIZE / 2, OUTPUT_SIZE / 2, OUTPUT_SIZE / 2, 0, Math.PI * 2)
    ctx.clip()

    const tempImg = new Image()
    tempImg.src = rawImageSrc.value
    await new Promise(resolve => { tempImg.onload = resolve })
    ctx.drawImage(tempImg, sx, sy, sw, sh, 0, 0, OUTPUT_SIZE, OUTPUT_SIZE)

    editAvatarUri.value = canvas.toDataURL('image/jpeg', 0.85)
  } catch (e) {
    console.error('crop error', e)
    ;(await toastController.create({
      message: t('ui.could_not_crop_the_image'), duration: 2000, color: 'danger', position: 'top',
    })).present()
  } finally {
    avatarLoading.value = false
  }
}

// ── プロフィール保存 ──
async function saveProfile() {
  const cleanHandle = editHandle.value.trim()
  if (!cleanHandle) return
  // avatar フィールドに明示的に渡す（avatarUri との混在を防ぐ）
  await accountStore.updateProfile({
    handle: cleanHandle,
    displayName: editDisplayName.value || cleanHandle,
    bio: editBio.value.trim(),
    avatar: editAvatarUri.value ?? undefined,
  })
  if (accountStore.account) nostrService.setAccount(accountStore.account)
  nostrService.publishProfile().catch(() => {})
  editing.value = false
  ;(await toastController.create({
    message: t('ui.profile_updated'), duration: 1500, color: 'success', position: 'top',
  })).present()
}

// ── QRコード ──
async function openQR() {
  showQR.value = true
  qrDataUrl.value = ''
  try {
    const socialData = conversationsStore.exportSocialData()
    const exportData = accountStore.exportAccountData(socialData)
    qrDataUrl.value = await QRCode.toDataURL(exportData, {
      width: 280, margin: 2,
      color: { dark: '#000000', light: '#ffffff' },
    })
  } catch { qrDataUrl.value = '' }
}

async function openContactQR() {
  showContactQR.value = true
  contactQrDataUrl.value = ''
  try {
    const contactData = nostrService.contactReference()
    contactQrDataUrl.value = await QRCode.toDataURL(contactData, {
      width: 280, margin: 2,
      color: { dark: '#000000', light: '#ffffff' },
    })
  } catch { contactQrDataUrl.value = '' }
}

async function openScanModal() {
  showScanModal.value = true
  await new Promise(r => setTimeout(r, 300)) // DOM更新待ち
  try {
    scanMediaStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })
    if (scanVideoRef.value) {
      scanVideoRef.value.srcObject = scanMediaStream
      await scanVideoRef.value.play()
    }
    const { default: jsQR } = await import('jsqr')
    scanIntervalId = setInterval(() => {
      if (!scanVideoRef.value || !scanCanvasRef.value) return
      const video = scanVideoRef.value
      if (video.readyState !== video.HAVE_ENOUGH_DATA) return
      const canvas = scanCanvasRef.value
      canvas.width = video.videoWidth
      canvas.height = video.videoHeight
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height)
      const code = jsQR(imageData.data, imageData.width, imageData.height)
      if (code?.data) {
        closeScanModal()
        handleScannedQR(code.data)
      }
    }, 300)
  } catch {
    ;(await toastController.create({ message: t('ui.cannot_access_the_camera'), duration: 2000, color: 'danger', position: 'top' })).present()
    closeScanModal()
  }
}

function closeScanModal() {
  showScanModal.value = false
  if (scanIntervalId) { clearInterval(scanIntervalId); scanIntervalId = null }
  if (scanMediaStream) { scanMediaStream.getTracks().forEach(t => t.stop()); scanMediaStream = null }
}

async function copyContactReference() {
  await Clipboard.write({ string: nostrService.contactReference() })
  ;(await toastController.create({ message: t('ui.contact_id_copied'), duration: 1500 })).present()
}

async function shareContactReference() {
  const reference = nostrService.contactReference()
  try {
    await Share.share({
      title: t('ui.share_contact'),
      text: t('ui.share_contact_message', { p0: reference }),
      dialogTitle: t('ui.share_contact'),
    })
  } catch (e) {
    // Closing the share sheet is not an error; anything else falls back to copying.
    if (/cancel/i.test(String(e))) return
    await copyContactReference()
  }
}

function pickQrImage() {
  const input = qrImageInputRef.value
  if (!input) return
  input.value = ''
  input.click()
}

/** Decodes a QR code from an image, trying a downscaled copy first (large photos are slow). */
async function decodeQrImage(file: File): Promise<string | null> {
  const { default: jsQR } = await import('jsqr')
  const url = URL.createObjectURL(file)
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image()
      img.onload = () => resolve(img)
      img.onerror = () => reject(new Error('image load failed'))
      img.src = url
    })
    const longest = Math.max(image.naturalWidth, image.naturalHeight)
    for (const limit of [1600, 3000]) {
      const scale = Math.min(1, limit / longest)
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
      const ctx = canvas.getContext('2d', { willReadFrequently: true })
      if (!ctx) return null
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height)
      const code = jsQR(data.data, data.width, data.height)
      if (code?.data) return code.data
      if (scale === 1) break
    }
    return null
  } finally {
    URL.revokeObjectURL(url)
  }
}

async function onQrImagePicked(event: Event) {
  const file = (event.target as HTMLInputElement).files?.[0]
  if (!file) return
  if (showScanModal.value) closeScanModal()
  let data: string | null = null
  try { data = await decodeQrImage(file) } catch (e) { debugLogger.warn('APP', 'QR image decode failed', String(e)) }
  // An image can come from anyone, so it may only add a contact: never import an account from it.
  const reference = data ? parseNostrContact(data) : null
  if (!reference) {
    ;(await toastController.create({
      message: data ? t('ui.image_qr_is_not_a_contact') : t('ui.no_qr_code_found_in_image'),
      duration: 3000, color: 'warning', position: 'top',
    })).present()
    return
  }
  await confirmContact(reference)
}

async function confirmContact(reference: NonNullable<ReturnType<typeof parseNostrContact>>) {
  if (reference.publicKey === account.value?.publicKey) return
  const confirmed = await alertController.create({
    header: t('ui.add_contact'),
    // Show the key, not an unverified QR display name or HTML.
    message: reference.publicKey,
    buttons: [
      { text: t('ui.cancel'), role: 'cancel' },
      { text: t('ui.save_contact_only'), handler: () => { void registerQrContact(reference, false) } },
      { text: t('ui.send_connection_request'), handler: () => { void registerQrContact(reference, true) } },
    ],
  })
  await confirmed.present()
}

async function registerQrContact(reference: NonNullable<ReturnType<typeof parseNostrContact>>, connect: boolean) {
  const self = account.value
  if (!self || conversationsStore.blockList.has(reference.publicKey)) return
  try {
    await conversationsStore.saveContact({ publicKey: reference.publicKey, relayHints: reference.relayHints,
      handle: reference.handle ?? '', displayName: reference.displayName ?? reference.publicKey.slice(0,12) })
    nostrService.setContactRelayHints(reference.publicKey, reference.relayHints)
    if (!connect) await conversationsStore.follow(reference.publicKey)
    void nostrService.fetchProfile(reference.publicKey).then(async profile => {
      if (profile && account.value?.publicKey === self.publicKey && !conversationsStore.blockList.has(reference.publicKey)) {
        await conversationsStore.saveContact({ ...profile, following: conversationsStore.followList.has(reference.publicKey) })
      }
    }).catch(e => debugLogger.warn('NOSTR', 'QR profile lookup failed', String(e)))
    const route = connect ? await requestConnection(self, reference.publicKey) : undefined
    ;(await toastController.create({ message: route ? t('ui.connection_waiting_via', { p0: route === 'ble' ? 'BLE' : 'Nostr' }) : t('ui.contact_saved_one_way'),
      duration: 3500, position: 'top' })).present()
  } catch (e) {
    debugLogger.warn('APP', 'QR connection failed', String(e))
    ;(await toastController.create({ message: t('ui.connection_send_failed'), duration: 4500, color: 'warning', position: 'top' })).present()
  }
}

async function handleScannedQR(data: string) {
  const reference = parseNostrContact(data)
  if (reference) {
    await confirmContact(reference)
    return
  }
  try {
    const parsed = JSON.parse(data)
    // アカウント移行QR
    if (parsed.privateKey) {
      const confirmed = await alertController.create({
        header: t('ui.import_account'),
        message: t('ui.import_the_account_your_current_account_will', { p0: parsed.handle ?? '?' }),
        buttons: [
          { text: t('ui.cancel'), role: 'cancel' },
          { text: t('ui.import'), handler: async () => {
            await accountStore.importAccount(data)
            if (parsed.following || parsed.blocked || parsed.contacts) {
              await conversationsStore.importSocialData(parsed)
            }
            ;(await toastController.create({ message: t('ui.account_imported'), duration: 1500, color: 'success', position: 'top' })).present()
          }}
        ]
      })
      await confirmed.present()
      return
    }
  } catch {}
  ;(await toastController.create({ message: t('ui.unsupported_qr_code'), duration: 2000, color: 'warning', position: 'top' })).present()
}

// ── 公開鍵コピー ──
async function copyKey() {
  if (!account.value) return
  await Clipboard.write({ string: account.value.publicKey })
  ;(await toastController.create({
    message: t('ui.public_key_copied'), duration: 1500, color: 'success', position: 'top',
  })).present()
}

// ── フォロー/ブロック ──
function getContactName(pubkey: string) {
  return conversationsStore.contacts.get(pubkey)?.displayName ?? pubkey.slice(0, 12) + '...'
}
function getContactInitial(pubkey: string) {
  return getContactName(pubkey).charAt(0).toUpperCase()
}

function openFollowChat(pubkey: string) {
  showFollowSheet.value = false
  router.push(`/chat/${pubkey}`)
}

async function confirmUnfollow(pubkey: string) {
  const name = getContactName(pubkey)
  const alert = await alertController.create({
    header: t('ui.unfollow'), message: t('ui.unfollow_f158f2', { p0: name }),
    buttons: [
      { text: t('ui.cancel'), role: 'cancel' },
      { text: t('ui.remove'), handler: async () => {
        await conversationsStore.unfollow(pubkey)
        ;(await toastController.create({ message: t('ui.unfollowed'), duration: 2000, color: 'medium', position: 'top' })).present()
      }},
    ],
  })
  await alert.present()
}

async function confirmUnblock(pubkey: string) {
  const name = getContactName(pubkey)
  const alert = await alertController.create({
    header: t('ui.unblock'), message: t('ui.unblock_d0e286', { p0: name }),
    buttons: [
      { text: t('ui.cancel'), role: 'cancel' },
      { text: t('ui.remove'), role: 'destructive', handler: async () => {
        await conversationsStore.unblock(pubkey)
        ;(await toastController.create({ message: t('ui.unblocked'), duration: 2000, color: 'success', position: 'top' })).present()
      }},
    ],
  })
  await alert.present()
}

// ── アカウント削除 ──
async function confirmDelete() {
  const alert = await alertController.create({
    header: t('ui.delete_account_6f3b24'), message: t('ui.delete_your_account_this_cannot_be_undone'),
    buttons: [
      { text: t('ui.cancel'), role: 'cancel' },
      { text: t('ui.delete'), role: 'destructive', handler: async () => {
        await accountStore.deleteAccount()
        router.replace('/onboarding')
      }},
    ],
  })
  await alert.present()
}
</script>

<style scoped>
/* 閲覧モード */
.profile-header {
  display: flex; align-items: center;
  gap: 1.1rem; padding: 1.4rem 1.2rem 0.8rem;
}
.profile-names { display: flex; flex-direction: column; gap: 3px; flex: 1; min-width: 0; }
.display-name { font-size: 1.4rem; font-weight: 700; margin: 0; word-break: break-word; }
.handle-text { font-size: 0.95rem; color: var(--ion-color-medium); margin: 0; }

/* 編集モード */
.edit-header { display: flex; flex-direction: column; align-items: center; padding: 1.4rem 0 0.6rem; gap: 6px; }
.avatar-hint { font-size: 0.78rem; color: var(--ion-color-medium); margin: 0; }

/* アバター */
.avatar-circle {
  position: relative; width: 80px; height: 80px;
  flex-shrink: 0; border-radius: 50%; overflow: hidden;
}
.avatar-circle.edit { cursor: pointer; }
.avatar-img { width: 100%; height: 100%; object-fit: cover; }
.avatar-initials {
  width: 100%; height: 100%;
  display: flex; align-items: center; justify-content: center;
  background: var(--ion-color-primary); color: black;
  font-size: 2rem; font-weight: 700;
}
.avatar-overlay {
  position: absolute; inset: 0; border-radius: 50%;
  background: rgba(0,0,0,0.5);
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  color: white; font-size: 1.3rem; gap: 2px;
}
.avatar-overlay span { font-size: 0.6rem; font-weight: 600; }

/* フィールド */
.field-group {
  background: var(--ion-card-background, #fff);
  border-radius: 10px; padding: 10px 14px 11px;
  margin: 0 16px 10px;
  border: 1px solid var(--ion-color-light-shade, #e0e0e0);
}
.field-label { display: block; font-size: 0.72rem; color: var(--ion-color-medium); margin-bottom: 4px; }
.field-input {
  width: 100%; border: none; outline: none;
  background: transparent; font-size: 1rem;
  color: var(--ion-text-color); font-family: inherit; padding: 0;
}
.field-hint { font-size: 0.78rem; color: var(--ion-color-medium); margin: -4px 18px 12px; line-height: 1.5; }

/* @プレフィックス */
.at-wrapper { display: flex; align-items: center; gap: 1px; }
.at-sign { font-size: 1.05rem; font-weight: 700; color: var(--ion-color-primary); flex-shrink: 0; user-select: none; line-height: 1.4; }
.at-input { flex: 1; border: none; outline: none; min-width: 0; background: transparent; font-size: 1rem; color: var(--ion-text-color); font-family: inherit; padding: 0; }

/* 変更警告 */
.change-warning {
  display: flex; align-items: center; gap: 8px;
  margin: 0 16px 12px; padding: 8px 12px;
  background: var(--ion-color-warning-tint);
  border-radius: 8px; font-size: 0.78rem; color: var(--ion-color-warning-shade);
}

/* 公開鍵 */
.key-group { display: flex; align-items: flex-start; gap: 8px; }
.key-text { flex: 1; font-size: 0.7rem; word-break: break-all; font-family: monospace; color: var(--ion-color-medium); margin: 0; }
.copy-btn { margin: -4px -6px 0 0; flex-shrink: 0; }

/* QR説明 */
.qr-notice-box {
  display: flex; align-items: flex-start; gap: 10px;
  margin: 0 16px 8px; padding: 10px 12px;
  background: var(--ion-color-primary-tint);
  border-radius: 8px; font-size: 0.8rem; line-height: 1.5;
}
.qr-notice-box ion-icon { flex-shrink: 0; font-size: 1.2rem; margin-top: 1px; }
.qr-notice-box p { margin: 0; }

/* セクション */
.section-header { padding: 16px 16px 6px; font-size: 0.75rem; font-weight: 600; color: var(--ion-color-medium); text-transform: uppercase; letter-spacing: 0.05em; }
.danger-header { color: var(--ion-color-danger); }

/* QRモーダル */
.qr-warning {
  display: flex; align-items: flex-start; gap: 10px;
  background: var(--ion-color-warning-tint); padding: 10px 14px;
  border-radius: 8px; margin-bottom: 1.5rem; text-align: left;
}
.qr-warning ion-icon { flex-shrink: 0; font-size: 1.3rem; margin-top: 2px; }
.qr-warning p { margin: 0; font-size: 0.82rem; line-height: 1.5; }
.qr-container { display: flex; justify-content: center; align-items: center; padding: 1rem 0; min-height: 300px; }
.qr-image { width: 280px; height: 280px; border-radius: 8px; }
.qr-sub { color: var(--ion-color-medium); font-size: 0.85rem; margin-top: 0.5rem; }
.qr-usage { font-size: 0.78rem; color: var(--ion-color-medium); margin-top: 4px; }

/* 画像切り抜き */
.cropper-container { display: flex; flex-direction: column; align-items: center; height: 100%; }
.crop-area-wrapper {
  position: relative; width: 100%; flex: 1;
  overflow: hidden; background: #000; touch-action: none;
}
.crop-source-img { width: 100%; height: 100%; object-fit: contain; display: block; }
.crop-frame {
  position: absolute; border: 3px solid white;
  border-radius: 50%; box-shadow: 0 0 0 9999px rgba(0,0,0,0.5);
  pointer-events: none;
}
.crop-hint { font-size: 0.78rem; color: var(--ion-color-medium); padding: 8px; margin: 0; }

/* リスト */
.avatar-sm {
  width: 100%; height: 100%; border-radius: 50%;
  display: flex; align-items: center; justify-content: center;
  background: var(--ion-color-primary); color: black; font-size: 1.1rem; font-weight: 700;
}
.avatar-sm.blocked { background: var(--ion-color-medium); color: white; }
.empty-list { display: flex; flex-direction: column; align-items: center; padding: 3rem 1rem; gap: 1rem; color: var(--ion-color-medium); font-size: 1.5rem; }
.empty-list p { font-size: 0.9rem; margin: 0; }

/* QRスキャン */
.video-wrapper {
  position: relative; width: 100%; max-width: 320px;
  margin: 0 auto 16px; border-radius: 12px; overflow: hidden; background: #000;
}
.scan-video { width: 100%; display: block; }
.scan-overlay {
  position: absolute; inset: 0;
  display: flex; align-items: center; justify-content: center;
}
.scan-frame {
  width: 220px; height: 220px;
  border: 3px solid #00e676; border-radius: 12px;
  box-shadow: 0 0 0 9999px rgba(0,0,0,0.4);
}
.bio-textarea {
  resize: vertical;
  min-height: 72px;
  line-height: 1.5;
}
.bio-link {
  color: var(--ion-color-primary);
  text-decoration: none;
  word-break: break-all;
}
.bio-text {
  font-size: 0.875rem;
  color: var(--ion-color-step-600, #666);
  margin: 4px 0 0;
  text-align: left;
  white-space: pre-wrap;
  word-break: break-word;
  width: 100%;
  line-height: 1.5;
}
</style>

