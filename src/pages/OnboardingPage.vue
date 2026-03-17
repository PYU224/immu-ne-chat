<template>
  <ion-page>
    <ion-content class="ion-padding" :fullscreen="true">
      <div class="onboarding-container">
        <div class="logo-area">
          <div class="logo-icon-wrapper">
            <img :src="logoImg" class="logo-img" alt="Immu(ne)Chat" />
          </div>
          <h1>Immu(ne)Chat</h1>
          <p class="subtitle">{{ t('onboarding.subtitle') }}</p>
        </div>

        <!-- 権限説明ステップ -->
        <div v-if="step === 'permissions'" class="actions">
          <div class="perm-card">
            <div class="perm-icon">📡</div>
            <h3>近くのデバイスとの通信</h3>
            <p class="perm-desc">
              WiFi Direct / WiFi Aware を使った高速通信のために<strong>「付近のデバイス」権限</strong>が必要です。
              BLE通信は権限なしでも動作しますが、より広い範囲・高速な通信には許可が必要です。
            </p>
          </div>
          <div class="perm-card">
            <div class="perm-icon">📍</div>
            <h3>位置情報（Nostr範囲検索）</h3>
            <p class="perm-desc">
              Nostrを使った周辺ユーザー検索のために位置情報が使われます。
              BLE通信には影響しません。
            </p>
          </div>
          <ion-button expand="block" class="ion-margin-top" @click="requestPermsAndProceed">
            権限を許可して始める
          </ion-button>
          <ion-button expand="block" fill="clear" @click="step = 'done'; finalize()">
            スキップ（BLEのみで使用）
          </ion-button>
        </div>

        <!-- 新規作成 -->
        <div v-else-if="step === 'create'" class="actions">
          <div class="field-group">
            <label class="field-label">表示名</label>
            <input
              v-model="displayName"
              class="field-input"
              type="text"
              placeholder="例: てすやする"
              @input="suggestId"
            />
          </div>
          <div class="field-group">
            <label class="field-label">ID（検索・接続に使用）</label>
            <div class="at-input-wrapper">
              <span class="at-prefix">@</span>
              <input
                v-model="handle"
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
          <p class="id-hint">半角英数字・アンダースコアのみ。後から変更可能です。</p>

          <ion-button
            expand="block"
            class="ion-margin-top"
            :disabled="!handle || !displayName || loading"
            @click="createNew"
          >
            <ion-spinner v-if="loading" name="dots" />
            <span v-else>{{ t('onboarding.create') }}</span>
          </ion-button>
          <ion-button expand="block" fill="outline" @click="step = 'import'">
            {{ t('onboarding.import') }}
          </ion-button>
        </div>

        <!-- インポート（秘密鍵テキスト or QRスキャン） -->
        <div v-else-if="step === 'import'" class="actions">
          <p class="import-hint">他の端末からアカウントを移行します</p>

          <!-- QRスキャンモード -->
          <div v-if="scanning" class="qr-scan-area">
            <p class="scan-label">カメラをQRコードに向けてください</p>
            <div class="video-wrapper">
              <video ref="videoRef" class="scan-video" autoplay playsinline muted />
              <canvas ref="canvasRef" class="scan-canvas" />
              <div class="scan-overlay">
                <div class="scan-frame" />
              </div>
            </div>
            <ion-button expand="block" fill="outline" @click="stopScan">
              キャンセル
            </ion-button>
          </div>

          <!-- 手動入力モード -->
          <div v-else>
            <ion-button expand="block" fill="outline" class="ion-margin-bottom" @click="startScan">
              📷　QRコードをスキャン
            </ion-button>
            <div class="or-divider"><span>または</span></div>
            <div class="field-group">
              <label class="field-label">秘密鍵（16進数64文字）</label>
              <textarea
                v-model="importKey"
                class="field-input field-textarea"
                placeholder="64文字の秘密鍵..."
                rows="3"
              />
            </div>
            <div class="field-group">
              <label class="field-label">表示名</label>
              <input v-model="displayName" class="field-input" type="text" placeholder="例: てすやする" />
            </div>
            <div class="field-group">
              <label class="field-label">ID（検索・接続に使用）</label>
              <div class="at-input-wrapper">
                <span class="at-prefix">@</span>
                <input
                  v-model="handle"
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
            <ion-button
              expand="block"
              class="ion-margin-top"
              :disabled="!importKey || !handle || !displayName || loading"
              @click="importExisting"
            >
              <ion-spinner v-if="loading" name="dots" />
              <span v-else>{{ t('onboarding.start') }}</span>
            </ion-button>
            <ion-button expand="block" fill="clear" @click="step = 'create'">
              {{ t('common.cancel') }}
            </ion-button>
          </div>
        </div>

        <p v-if="errorMsg" class="error-msg">{{ errorMsg }}</p>
      </div>
    </ion-content>
  </ion-page>
</template>

<script setup lang="ts">
import { IonPage, IonContent, IonButton, IonSpinner, toastController } from '@ionic/vue'
import { ref, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { useAccountStore } from '@/stores/account'
import { useConversationsStore } from '@/stores/conversations'
import { nostrService } from '@/services/nostrService'
import { BleMesh } from '../../ble-mesh-plugin/src/index'
import logoImg from '@/assets/icon/icon.png'

const { t } = useI18n()
const router = useRouter()
const accountStore = useAccountStore()
const conversationsStore = useConversationsStore()

type Step = 'create' | 'import' | 'permissions' | 'done'
const step = ref<Step>('create')

const handle = ref('')
const displayName = ref('')
const importKey = ref('')
const loading = ref(false)
const errorMsg = ref('')

// QRスキャン
const scanning = ref(false)
const videoRef = ref<HTMLVideoElement | null>(null)
const canvasRef = ref<HTMLCanvasElement | null>(null)
let mediaStream: MediaStream | null = null
let scanInterval: ReturnType<typeof setInterval> | null = null

function sanitizeHandle() {
  handle.value = handle.value.replace(/[^a-zA-Z0-9_]/g, '').slice(0, 30)
}

function suggestId() {
  if (!handle.value || handle.value === _lastSuggested) {
    const raw = displayName.value
      .toLowerCase()
      .replace(/[\s　]+/g, '_')
      .replace(/[^a-z0-9_]/g, '')
      .slice(0, 20)
    handle.value = raw
    _lastSuggested = raw
  }
}
let _lastSuggested = ''

async function startScan() {
  scanning.value = true
  errorMsg.value = ''
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })
    await new Promise(r => setTimeout(r, 100)) // DOM更新待ち
    if (videoRef.value) {
      videoRef.value.srcObject = mediaStream
      await videoRef.value.play()
    }
    // jsQRを動的import
    const { default: jsQR } = await import('jsqr')
    scanInterval = setInterval(() => {
      if (!videoRef.value || !canvasRef.value) return
      const video = videoRef.value
      if (video.readyState !== video.HAVE_ENOUGH_DATA) return
      const canvas = canvasRef.value
      canvas.width = video.videoWidth
      canvas.height = video.videoHeight
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height)
      const code = jsQR(imageData.data, imageData.width, imageData.height)
      if (code?.data) {
        stopScan()
        handleScannedData(code.data)
      }
    }, 300)
  } catch (e: any) {
    scanning.value = false
    errorMsg.value = 'カメラにアクセスできませんでした'
  }
}

function stopScan() {
  scanning.value = false
  if (scanInterval) { clearInterval(scanInterval); scanInterval = null }
  if (mediaStream) { mediaStream.getTracks().forEach(t => t.stop()); mediaStream = null }
}

async function handleScannedData(data: string) {
  try {
    const parsed = JSON.parse(data)
    // アカウントQR（秘密鍵入りJSON）
    if (parsed.privateKey) {
      importKey.value = parsed.privateKey
      if (parsed.handle) handle.value = parsed.handle
      if (parsed.displayName) displayName.value = parsed.displayName
      // フォロー・ブロック・コンタクトも同時にインポート
      if (parsed.following || parsed.blocked || parsed.contacts) {
        await conversationsStore.importSocialData(parsed)
      }
      ;(toastController.create({ message: 'QRコードを読み込みました', duration: 1500, color: 'success', position: 'top' }))
        .then(t => t.present())
      return
    }
  } catch {}
  // 64文字hex文字列（秘密鍵のみ）
  if (/^[0-9a-fA-F]{64}$/.test(data.trim())) {
    importKey.value = data.trim()
    ;(toastController.create({ message: '秘密鍵を読み込みました', duration: 1500, color: 'success', position: 'top' }))
      .then(t => t.present())
    return
  }
  errorMsg.value = 'ImmuneChat用のQRコードではありません'
}

async function createNew() {
  loading.value = true
  errorMsg.value = ''
  try {
    const cleanHandle = handle.value.trim()
    await accountStore.createAccount(cleanHandle, displayName.value || cleanHandle)
    if (accountStore.account) {
      nostrService.setAccount(accountStore.account)
      nostrService.publishProfile().catch(() => {})
    }
    // 権限説明ステップへ
    step.value = 'permissions'
  } catch {
    errorMsg.value = t('common.error')
  } finally {
    loading.value = false
  }
}

async function importExisting() {
  loading.value = true
  errorMsg.value = ''
  try {
    const cleanHandle = handle.value.trim()
    await accountStore.importAccount(importKey.value.trim(), cleanHandle, displayName.value || cleanHandle)
    if (accountStore.account) {
      nostrService.setAccount(accountStore.account)
      nostrService.publishProfile().catch(() => {})
    }
    step.value = 'permissions'
  } catch {
    errorMsg.value = t('common.error')
  } finally {
    loading.value = false
  }
}

async function requestPermsAndProceed() {
  try {
    await (BleMesh as any).requestPermissions()
  } catch {
    // エラーでも続行
  }
  finalize()
}

function finalize() {
  router.replace('/tabs/discovery')
}

onUnmounted(() => { stopScan() })
</script>

<style scoped>
.onboarding-container {
  display: flex; flex-direction: column; justify-content: center;
  min-height: 100%; padding: 2rem 0;
}
.logo-area { text-align: center; margin-bottom: 2.5rem; }
.logo-icon-wrapper { display: flex; justify-content: center; margin-bottom: 0.75rem; }
.logo-img { width: 96px; height: 96px; border-radius: 20px; object-fit: cover; }
.logo-area h1 {
  font-size: 2rem; font-weight: 700; margin: 0.5rem 0;
  color: var(--ion-color-primary);
}
.subtitle { color: var(--ion-color-medium); font-size: 0.9rem; }

/* フィールド共通 */
.field-group {
  background: var(--ion-card-background, #fff);
  border-radius: 10px;
  padding: 10px 14px 12px;
  margin-bottom: 10px;
  border: 1px solid var(--ion-color-light-shade, #e0e0e0);
}
.field-label {
  display: block; font-size: 0.72rem;
  color: var(--ion-color-medium); margin-bottom: 4px;
}
.field-input {
  width: 100%; border: none; outline: none;
  background: transparent; font-size: 1rem;
  color: var(--ion-text-color); font-family: inherit;
  padding: 0;
}
.field-textarea { resize: none; min-height: 60px; }

/* @ID入力 */
.at-input-wrapper { display: flex; align-items: center; gap: 2px; }
.at-prefix {
  font-size: 1.05rem; font-weight: 700;
  color: var(--ion-color-primary);
  flex-shrink: 0; line-height: 1; user-select: none;
}
.at-input {
  flex: 1; border: none; outline: none;
  background: transparent; font-size: 1rem;
  color: var(--ion-text-color); font-family: inherit;
  padding: 0; min-width: 0;
}

.id-hint {
  font-size: 0.78rem; color: var(--ion-color-medium);
  margin: -4px 2px 12px; line-height: 1.5;
}
.import-hint { font-size: 0.85rem; color: var(--ion-color-medium); margin-bottom: 10px; }
.error-msg { color: var(--ion-color-danger); text-align: center; font-size: 0.85rem; margin-top: 1rem; }

/* 権限説明カード */
.perm-card {
  background: var(--ion-card-background, #fff);
  border: 1px solid var(--ion-color-light-shade, #e0e0e0);
  border-radius: 12px;
  padding: 16px;
  margin-bottom: 12px;
  text-align: center;
}
.perm-icon { font-size: 2rem; margin-bottom: 8px; }
.perm-card h3 { font-size: 1rem; font-weight: 600; margin: 0 0 6px; }
.perm-desc { font-size: 0.82rem; color: var(--ion-color-medium); line-height: 1.5; margin: 0; }

/* OR区切り */
.or-divider {
  display: flex; align-items: center; margin: 12px 0;
  color: var(--ion-color-medium); font-size: 0.8rem;
}
.or-divider::before, .or-divider::after {
  content: ''; flex: 1; height: 1px;
  background: var(--ion-color-light-shade, #e0e0e0);
}
.or-divider span { padding: 0 8px; }

/* QRスキャン */
.qr-scan-area { text-align: center; }
.scan-label { font-size: 0.85rem; color: var(--ion-color-medium); margin-bottom: 12px; }
.video-wrapper {
  position: relative; width: 100%; max-width: 320px;
  margin: 0 auto 16px; border-radius: 12px; overflow: hidden;
  background: #000;
}
.scan-video { width: 100%; display: block; }
.scan-canvas { display: none; }
.scan-overlay {
  position: absolute; inset: 0;
  display: flex; align-items: center; justify-content: center;
}
.scan-frame {
  width: 200px; height: 200px;
  border: 3px solid #00e676;
  border-radius: 12px;
  box-shadow: 0 0 0 9999px rgba(0,0,0,0.4);
}
</style>
