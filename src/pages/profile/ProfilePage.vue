<template>
  <ion-page>
    <ion-header>
      <ion-toolbar>
        <ion-title>{{ t('profile.title') }}</ion-title>
        <ion-buttons slot="end">
          <template v-if="!editing">
            <ion-button @click="startEdit">編集</ion-button>
          </template>
          <template v-else>
            <ion-button @click="cancelEdit" color="medium">キャンセル</ion-button>
            <ion-button @click="saveProfile" color="primary" strong>保存</ion-button>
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
          </div>
        </div>
        <!-- bio表示（URLはリンク化） -->
        <div
          v-if="account.bio"
          class="bio-view"
          v-html="renderBio(account.bio)"
          @click="openBioLink($event)"
        />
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
              <span>変更</span>
            </div>
          </div>
          <p v-if="avatarLoading" class="avatar-hint">画像を処理中...</p>
          <p v-else class="avatar-hint">タップしてプロフィール画像を変更</p>
        </div>

        <!-- 表示名 -->
        <div class="field-group">
          <label class="field-label">表示名</label>
          <input v-model="editDisplayName" class="field-input" type="text" placeholder="例: てすやする" />
        </div>

        <!-- プロフィール文 -->
        <div class="field-group">
          <label class="field-label">プロフィール（自由記述・URLも書けます）</label>
          <textarea
            v-model="editBio"
            class="field-input bio-textarea"
            placeholder="自己紹介やリンクなど（任意）"
            rows="3"
            maxlength="500"
          />
          <span class="field-count">{{ editBio.length }}/500</span>
        </div>

        <!-- @ID -->
        <div class="field-group">
          <label class="field-label">ID（検索・接続に使用）</label>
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
        <p class="field-hint">半角英数字・アンダースコアのみ。後から変更可能です。</p>

        <!-- 変更がある場合の警告 -->
        <div v-if="hasChanges" class="change-warning">
          <ion-icon :icon="warningOutline" />
          <span>「保存」で反映、「キャンセル」で変更を破棄します</span>
        </div>
      </template>

      <!-- 画像切り抜きモーダル -->
      <ion-modal :is-open="showCropper" @didDismiss="showCropper = false" :css-class="'cropper-modal'">
        <ion-header>
          <ion-toolbar>
            <ion-title>画像を切り抜く</ion-title>
            <ion-buttons slot="start">
              <ion-button @click="cancelCrop" color="medium">キャンセル</ion-button>
            </ion-buttons>
            <ion-buttons slot="end">
              <ion-button @click="confirmCrop" color="primary" strong>完了</ion-button>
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
            <p class="crop-hint">ドラッグで位置調整、ピンチでズーム</p>
          </div>
        </ion-content>
      </ion-modal>

      <!-- 公開鍵 -->
      <div class="section-header"><span>公開鍵 (内部ID・変更不可)</span></div>
      <div class="field-group key-group">
        <p class="key-text">{{ account.publicKey }}</p>
        <ion-button fill="clear" size="small" class="copy-btn" @click="copyKey">
          <ion-icon :icon="copyOutline" />
        </ion-button>
      </div>

      <!-- アカウント同期 -->
      <div class="section-header">
        <span>アカウント同期</span>
      </div>
      <div class="qr-notice-box">
        <ion-icon :icon="informationCircleOutline" color="primary" />
        <p>QRコードは<strong>自分の秘密鍵</strong>を別のデバイスに移すためのものです。他人には見せないでください。</p>
      </div>
      <ion-list>
        <ion-item button @click="openContactQR">
          <ion-icon :icon="qrCodeOutline" slot="start" color="primary" />
          <ion-label>
            コンタクトQRを表示
            <p>相手にスキャンしてもらってフォローしてもらう</p>
          </ion-label>
        </ion-item>
        <ion-item button @click="scanQR">
          <ion-icon :icon="scanOutline" slot="start" />
          <ion-label>
            QRコードをスキャン
            <p>コンタクト追加・アカウントインポート</p>
          </ion-label>
        </ion-item>
        <ion-item button @click="openQR">
          <ion-icon :icon="qrCodeOutline" slot="start" color="warning" />
          <ion-label>
            アカウント移行QRを表示
            <p>秘密鍵を含む — 別デバイスへの移行専用</p>
          </ion-label>
        </ion-item>
      </ion-list>

      <!-- フォロー/ブロック -->
      <div class="section-header">
        <span>フォロー中 ({{ followList.size }}) · ブロック中 ({{ blockList.size }})</span>
      </div>
      <ion-list>
        <ion-item button @click="showFollowSheet = true">
          <ion-icon :icon="peopleOutline" slot="start" color="primary" />
          <ion-label>フォロー中のアカウント<p>{{ followList.size }}件</p></ion-label>
          <ion-icon :icon="chevronForwardOutline" slot="end" />
        </ion-item>
        <ion-item button @click="showBlockSheet = true">
          <ion-icon :icon="banOutline" slot="start" color="danger" />
          <ion-label>ブロック中のアカウント<p>{{ blockList.size }}件</p></ion-label>
          <ion-icon :icon="chevronForwardOutline" slot="end" />
        </ion-item>
      </ion-list>

      <!-- 危険な操作 -->
      <div class="section-header danger-header"><span>危険な操作</span></div>
      <ion-list>
        <ion-item button @click="confirmDelete">
          <ion-icon :icon="trashOutline" slot="start" color="danger" />
          <ion-label color="danger">アカウントを削除</ion-label>
        </ion-item>
      </ion-list>
    </ion-content>

    <!-- QRコードモーダル -->
    <ion-modal :is-open="showQR" @didDismiss="showQR = false">
      <ion-header>
        <ion-toolbar>
          <ion-title>QRコードを表示</ion-title>
          <ion-buttons slot="end">
            <ion-button @click="showQR = false">閉じる</ion-button>
          </ion-buttons>
        </ion-toolbar>
      </ion-header>
      <ion-content class="ion-padding ion-text-center">
        <div class="qr-warning">
          <ion-icon :icon="warningOutline" color="warning" />
          <p>このQRコードには<strong>秘密鍵</strong>が含まれています。<br>信頼できる場所でのみ表示してください。</p>
        </div>
        <div class="qr-container">
          <img v-if="qrDataUrl" :src="qrDataUrl" class="qr-image" alt="QR Code" />
          <div v-else class="qr-error-box">
            <ion-spinner name="crescent" />
            <p class="qr-error-hint">生成中...</p>
          </div>
        </div>
        <p class="qr-sub">@{{ account?.handle }} / {{ account?.displayName }}</p>
        <p class="qr-usage">スキャンしたデバイスでアカウントをインポートできます（プロフィール画像は別途再設定が必要です）</p>
      </ion-content>
    </ion-modal>


    <!-- コンタクト用QRモーダル -->
    <ion-modal :is-open="showContactQR" @didDismiss="showContactQR = false">
      <ion-header>
        <ion-toolbar>
          <ion-title>コンタクトQR</ion-title>
          <ion-buttons slot="end">
            <ion-button @click="showContactQR = false">閉じる</ion-button>
          </ion-buttons>
        </ion-toolbar>
      </ion-header>
      <ion-content class="ion-padding ion-text-center">
        <div class="qr-notice-box" style="margin-bottom: 1rem;">
          <ion-icon :icon="informationCircleOutline" color="primary" />
          <p>このQRコードには<strong>公開鍵のみ</strong>が含まれています。相手に見せてフォローしてもらえます。秘密情報は含まれません。</p>
        </div>
        <div class="qr-container">
          <img v-if="contactQrDataUrl" :src="contactQrDataUrl" class="qr-image" alt="Contact QR Code" />
          <div v-else class="qr-error-box">
            <ion-spinner name="crescent" />
            <p class="qr-error-hint">生成中...</p>
          </div>
        </div>
        <p class="qr-sub">@{{ account?.handle }} / {{ account?.displayName }}</p>
        <p class="qr-usage">公開鍵: {{ account?.publicKey?.slice(0, 16) }}...</p>
      </ion-content>
    </ion-modal>


    <!-- リアルタイムQRスキャナーモーダル -->
    <ion-modal :is-open="showScanner" @didPresent="startScanner" @didDismiss="stopScanner">
      <ion-header>
        <ion-toolbar>
          <ion-title>QRコードをスキャン</ion-title>
          <ion-buttons slot="end">
            <ion-button @click="stopScanner">閉じる</ion-button>
          </ion-buttons>
        </ion-toolbar>
      </ion-header>
      <ion-content>
        <div class="scanner-container">
          <video ref="scannerVideoRef" class="scanner-video" autoplay playsinline muted />
          <canvas ref="scannerCanvasRef" style="display:none" />
          <div class="scanner-frame">
            <div class="scanner-corner tl" />
            <div class="scanner-corner tr" />
            <div class="scanner-corner bl" />
            <div class="scanner-corner br" />
          </div>
          <p class="scanner-hint">QRコードを枠内に合わせてください</p>
        </div>
      </ion-content>
    </ion-modal>

    <!-- フォロー中リスト -->
    <ion-modal :is-open="showFollowSheet" :initial-breakpoint="0.75" :breakpoints="[0,0.75,1]"
      handle-behavior="cycle" @didDismiss="showFollowSheet = false">
      <ion-header><ion-toolbar>
        <ion-title>フォロー中 ({{ followList.size }})</ion-title>
        <ion-buttons slot="end"><ion-button @click="showFollowSheet = false">閉じる</ion-button></ion-buttons>
      </ion-toolbar></ion-header>
      <ion-content>
        <ion-list v-if="followList.size > 0">
          <ion-item v-for="pubkey in followList" :key="pubkey">
            <ion-avatar slot="start"><div class="avatar-sm">{{ getContactInitial(pubkey) }}</div></ion-avatar>
            <ion-label><h2>{{ getContactName(pubkey) }}</h2><p>{{ pubkey.slice(0,20) }}...</p></ion-label>
            <ion-button fill="outline" color="medium" slot="end" size="small" @click="confirmUnfollow(pubkey)">解除</ion-button>
          </ion-item>
        </ion-list>
        <div v-else class="empty-list"><ion-icon :icon="peopleOutline" /><p>フォロー中のアカウントはありません</p></div>
      </ion-content>
    </ion-modal>

    <!-- ブロック中リスト -->
    <ion-modal :is-open="showBlockSheet" :initial-breakpoint="0.75" :breakpoints="[0,0.75,1]"
      handle-behavior="cycle" @didDismiss="showBlockSheet = false">
      <ion-header><ion-toolbar>
        <ion-title>ブロック中 ({{ blockList.size }})</ion-title>
        <ion-buttons slot="end"><ion-button @click="showBlockSheet = false">閉じる</ion-button></ion-buttons>
      </ion-toolbar></ion-header>
      <ion-content>
        <ion-list v-if="blockList.size > 0">
          <ion-item v-for="pubkey in blockList" :key="pubkey">
            <ion-avatar slot="start"><div class="avatar-sm blocked">{{ getContactInitial(pubkey) }}</div></ion-avatar>
            <ion-label><h2>{{ getContactName(pubkey) }}</h2><p>{{ pubkey.slice(0,20) }}...</p></ion-label>
            <ion-button fill="outline" color="danger" slot="end" size="small" @click="confirmUnblock(pubkey)">解除</ion-button>
          </ion-item>
        </ion-list>
        <div v-else class="empty-list"><ion-icon :icon="banOutline" /><p>ブロック中のアカウントはありません</p></div>
      </ion-content>
    </ion-modal>
  </ion-page>
</template>

<script setup lang="ts">
import {
  IonPage, IonHeader, IonToolbar, IonTitle, IonContent,
  IonList, IonItem, IonLabel, IonButton, IonButtons, IonIcon,
  IonModal, IonAvatar, IonSpinner,
  alertController, toastController,
} from '@ionic/vue'
import {
  cameraOutline, copyOutline, qrCodeOutline, scanOutline, trashOutline,
  peopleOutline, banOutline, chevronForwardOutline, warningOutline,
  informationCircleOutline, linkOutline,
} from 'ionicons/icons'
import { ref, computed, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { Clipboard } from '@capacitor/clipboard'
import QRCode from 'qrcode'
import jsQR from 'jsqr'
import { Browser } from '@capacitor/browser'
import { useAccountStore } from '@/stores/account'
import { useConversationsStore } from '@/stores/conversations'
import { nostrService } from '@/services/nostrService'
import { bleService } from '@/services/bleService'
import { bleMessaging } from '@/services/bleMessaging'

const { t } = useI18n()
const router = useRouter()
const accountStore = useAccountStore()
const conversationsStore = useConversationsStore()

const account = computed(() => accountStore.account)
const editing = ref(false)
const showQR = ref(false)
const showContactQR = ref(false)
const contactQrDataUrl = ref('')
const showScanner = ref(false)
const scannerVideoRef = ref<HTMLVideoElement | null>(null)
const scannerCanvasRef = ref<HTMLCanvasElement | null>(null)
let scannerStream: MediaStream | null = null
let scannerAnimId: number | null = null
const showFollowSheet = ref(false)
const showBlockSheet = ref(false)
const qrDataUrl = ref('')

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
      message: '画像の切り抜きに失敗しました', duration: 2000, color: 'danger', position: 'top',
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
    bio: editBio.value.trim() || undefined,
    avatar: editAvatarUri.value ?? undefined,
  })

  const acc = accountStore.account!

  // nostrService の内部accountを最新に同期（DM受信フィルタに影響）
  nostrService.setAccount(acc)
  nostrService.publishProfile().catch(() => {})

  // BLEアドバタイズのhandle/displayNameを更新（接続・フォロー状態は維持）
  await bleService.updateIdentity(acc.handle, acc.displayName ?? acc.handle)
  bleMessaging.setup(acc.publicKey, acc.displayName ?? acc.handle, acc.handle, acc.privateKey)

  editing.value = false
  ;(await toastController.create({
    message: 'プロフィールを更新しました', duration: 1500, color: 'success', position: 'top',
  })).present()
}

// ── QRコード ──
async function openQR() {
  showQR.value = true
  qrDataUrl.value = ''
  try {
    const exportData = accountStore.exportAccountData()
    qrDataUrl.value = await QRCode.toDataURL(exportData, {
      width: 280, margin: 2, errorCorrectionLevel: 'L',
      color: { dark: '#000000', light: '#ffffff' },
    })
  } catch (e) {
    console.error('QR generation failed:', e)
    ;(await toastController.create({
      message: 'QRコードの生成に失敗しました', duration: 2500, color: 'danger', position: 'top',
    })).present()
    showQR.value = false
  }
}

async function openContactQR() {
  showContactQR.value = true
  contactQrDataUrl.value = ''
  try {
    const contactData = accountStore.exportContactQR()
    contactQrDataUrl.value = await QRCode.toDataURL(contactData, {
      width: 280, margin: 2, errorCorrectionLevel: 'M',
      color: { dark: '#000000', light: '#ffffff' },
    })
  } catch (e) {
    console.error('Contact QR generation failed:', e)
    ;(await toastController.create({
      message: 'QRコードの生成に失敗しました', duration: 2500, color: 'danger', position: 'top',
    })).present()
    showContactQR.value = false
  }
}

// ── リアルタイムQRスキャナー ──
function scanQR() {
  showScanner.value = true
}

async function startScanner() {
  try {
    scannerStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } },
    })
    if (scannerVideoRef.value) {
      scannerVideoRef.value.srcObject = scannerStream
      await scannerVideoRef.value.play()
      scanLoop()
    }
  } catch (e) {
    ;(await toastController.create({
      message: 'カメラの起動に失敗しました。権限を確認してください。',
      duration: 3000, color: 'danger', position: 'top',
    })).present()
    showScanner.value = false
  }
}

function scanLoop() {
  const video = scannerVideoRef.value
  const canvas = scannerCanvasRef.value
  if (!video || !canvas || !showScanner.value) return
  if (video.readyState !== video.HAVE_ENOUGH_DATA) {
    scannerAnimId = requestAnimationFrame(scanLoop)
    return
  }
  canvas.width = video.videoWidth
  canvas.height = video.videoHeight
  const ctx = canvas.getContext('2d')!
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height)
  const code = jsQR(imageData.data, imageData.width, imageData.height, {
    inversionAttempts: 'dontInvert',
  })
  if (code) {
    stopScanner()
    handleQRResult(code.data)
    return
  }
  scannerAnimId = requestAnimationFrame(scanLoop)
}

function stopScanner() {
  if (scannerAnimId !== null) {
    cancelAnimationFrame(scannerAnimId)
    scannerAnimId = null
  }
  if (scannerStream) {
    scannerStream.getTracks().forEach(t => t.stop())
    scannerStream = null
  }
  showScanner.value = false
}

async function handleQRResult(data: string) {
  try {
    const parsed = JSON.parse(data)

    // コンタクトQRの場合（公開鍵のみ）
    if (parsed.type === 'contact' && parsed.pubkey) {
      const alert = await alertController.create({
        header: 'コンタクト追加',
        message: `@${parsed.handle ?? parsed.pubkey.slice(0,16)}\n\nをフォローしますか？`,
        buttons: [
          { text: 'キャンセル', role: 'cancel' },
          {
            text: 'フォロー', role: 'confirm',
            handler: async () => {
              await conversationsStore.follow(parsed.pubkey)
              ;(await toastController.create({
                message: `@${parsed.handle ?? parsed.pubkey.slice(0,16)} をフォローしました`,
                duration: 2000, color: 'success', position: 'top',
              })).present()
            },
          },
        ],
      })
      await alert.present()
      return
    }

    // アカウントJSONの場合（秘密鍵を含む自分のアカウントデータ）
    if (parsed.version === 1 && parsed.privateKey) {
      const alert = await alertController.create({
        header: 'アカウントをインポート',
        message: `ハンドル: @${parsed.handle}\n\nこのデバイスの現在のアカウントを上書きします。よろしいですか？`,
        buttons: [
          { text: 'キャンセル', role: 'cancel' },
          {
            text: 'インポート', role: 'confirm',
            handler: async () => {
              await accountStore.importAccount(data)
              ;(await toastController.create({
                message: 'アカウントをインポートしました', duration: 2000, color: 'success', position: 'top',
              })).present()
            },
          },
        ],
      })
      await alert.present()
      return
    }
  } catch { /* JSON以外の場合は以下で処理 */ }

  // 公開鍵（64文字hex）の場合 → フォロー追加
  if (/^[0-9a-f]{64}$/i.test(data.trim())) {
    const pubkey = data.trim().toLowerCase()
    const alert = await alertController.create({
      header: 'フォロー追加',
      message: `公開鍵: ${pubkey.slice(0, 16)}...\n\nこのアカウントをフォローしますか？`,
      buttons: [
        { text: 'キャンセル', role: 'cancel' },
        {
          text: 'フォロー', role: 'confirm',
          handler: async () => {
            await conversationsStore.follow(pubkey)
            ;(await toastController.create({
              message: 'フォローしました', duration: 2000, color: 'success', position: 'top',
            })).present()
          },
        },
      ],
    })
    await alert.present()
    return
  }

  // それ以外はテキストとして表示
  ;(await toastController.create({
    message: `QR: ${data.slice(0, 40)}${data.length > 40 ? '...' : ''}`,
    duration: 3000, color: 'medium', position: 'top',
  })).present()
}

// ── bioのURLリンク化 ──
function renderBio(bio: string): string {
  const urlRegex = /https?:\/\/[^\s<>'"）】\]]+/g
  return bio
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(urlRegex, url => `<a href="${url}" class="bio-link">${url}</a>`)
    .replace(/\n/g, '<br>')
}

async function openBioLink(event: MouseEvent) {
  const target = event.target as HTMLElement
  if (target.tagName === 'A' && target.classList.contains('bio-link')) {
    event.preventDefault()
    const href = target.getAttribute('href')
    if (href) await Browser.open({ url: href })
  }
}

// ── 公開鍵コピー ──
async function copyKey() {
  if (!account.value) return
  await Clipboard.write({ string: account.value.publicKey })
  ;(await toastController.create({
    message: '公開鍵をコピーしました', duration: 1500, color: 'success', position: 'top',
  })).present()
}

// ── フォロー/ブロック ──
function getContactName(pubkey: string) {
  return conversationsStore.contacts.get(pubkey)?.displayName ?? pubkey.slice(0, 12) + '...'
}
function getContactInitial(pubkey: string) {
  return getContactName(pubkey).charAt(0).toUpperCase()
}

async function confirmUnfollow(pubkey: string) {
  const name = getContactName(pubkey)
  const alert = await alertController.create({
    header: 'フォロー解除', message: `${name} のフォローを解除しますか？`,
    buttons: [
      { text: 'キャンセル', role: 'cancel' },
      { text: '解除', handler: async () => {
        await conversationsStore.unfollow(pubkey)
        ;(await toastController.create({ message: `フォロー解除しました`, duration: 2000, color: 'medium', position: 'top' })).present()
      }},
    ],
  })
  await alert.present()
}

async function confirmUnblock(pubkey: string) {
  const name = getContactName(pubkey)
  const alert = await alertController.create({
    header: 'ブロック解除', message: `${name} のブロックを解除しますか？`,
    buttons: [
      { text: 'キャンセル', role: 'cancel' },
      { text: '解除', role: 'destructive', handler: async () => {
        await conversationsStore.unblock(pubkey)
        ;(await toastController.create({ message: `ブロックを解除しました`, duration: 2000, color: 'success', position: 'top' })).present()
      }},
    ],
  })
  await alert.present()
}

// ── アカウント削除 ──
async function confirmDelete() {
  const alert = await alertController.create({
    header: 'アカウント削除', message: 'アカウントを削除しますか？この操作は取り消せません。',
    buttons: [
      { text: 'キャンセル', role: 'cancel' },
      { text: '削除', role: 'destructive', handler: async () => {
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
.profile-names { display: flex; flex-direction: column; gap: 3px; }
.display-name { font-size: 1.4rem; font-weight: 700; margin: 0; }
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

/* bio表示 */
.bio-view {
  margin: 0 16px 12px;
  font-size: 0.9rem; line-height: 1.6;
  color: var(--ion-text-color);
  word-break: break-word;
}
.bio-view :deep(.bio-link) {
  color: var(--ion-color-primary);
  text-decoration: none;
  word-break: break-all;
}

/* bio編集 */
.bio-textarea {
  resize: none; width: 100%;
  font-family: inherit; line-height: 1.5;
}
.field-count {
  display: block; text-align: right;
  font-size: 0.7rem; color: var(--ion-color-medium);
  margin-top: 2px;
}

.scanner-container {
  position: relative; width: 100%; height: calc(100vh - 56px);
  background: #000; display: flex; flex-direction: column;
  align-items: center; justify-content: center; overflow: hidden;
}
.scanner-video {
  width: 100%; height: 100%; object-fit: cover;
}
.scanner-frame {
  position: absolute; width: 220px; height: 220px; pointer-events: none;
}
.scanner-corner {
  position: absolute; width: 28px; height: 28px;
  border-color: #00e676; border-style: solid;
}
.scanner-corner.tl { top: 0; left: 0; border-width: 4px 0 0 4px; border-radius: 4px 0 0 0; }
.scanner-corner.tr { top: 0; right: 0; border-width: 4px 4px 0 0; border-radius: 0 4px 0 0; }
.scanner-corner.bl { bottom: 0; left: 0; border-width: 0 0 4px 4px; border-radius: 0 0 0 4px; }
.scanner-corner.br { bottom: 0; right: 0; border-width: 0 4px 4px 0; border-radius: 0 0 4px 0; }
.scanner-hint {
  position: absolute; bottom: 2.5rem;
  color: white; font-size: 0.85rem;
  text-shadow: 0 1px 3px rgba(0,0,0,0.8); margin: 0;
}

.qr-error-box {
  display: flex; flex-direction: column; align-items: center;
  gap: 12px; padding: 2rem;
}
.qr-error-hint { font-size: 0.82rem; color: var(--ion-color-medium); margin: 0; }
</style>