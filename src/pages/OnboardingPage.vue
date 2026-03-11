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

        <!-- 新規作成 -->
        <div v-if="!showImport" class="actions">
          <!-- 表示名 -->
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

          <!-- @ID -->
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
          <ion-button expand="block" fill="outline" @click="showImport = true">
            {{ t('onboarding.import') }}
          </ion-button>
        </div>

        <!-- インポート -->
        <div v-else class="actions">
          <p class="import-hint">秘密鍵（16進数64文字）を入力してください</p>
          <div class="field-group">
            <label class="field-label">秘密鍵</label>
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
          <ion-button expand="block" fill="clear" @click="showImport = false">
            {{ t('common.cancel') }}
          </ion-button>
        </div>

        <p v-if="errorMsg" class="error-msg">{{ errorMsg }}</p>
      </div>
    </ion-content>
  </ion-page>
</template>

<script setup lang="ts">
import { IonPage, IonContent, IonButton, IonSpinner } from '@ionic/vue'
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { useAccountStore } from '@/stores/account'
import { nostrService } from '@/services/nostrService'
import logoImg from '@/assets/icon/icon.png'

const { t } = useI18n()
const router = useRouter()
const accountStore = useAccountStore()

const handle = ref('')
const displayName = ref('')
const importKey = ref('')
const showImport = ref(false)
const loading = ref(false)
const errorMsg = ref('')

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
    router.replace('/tabs/discovery')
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
    router.replace('/tabs/discovery')
  } catch {
    errorMsg.value = t('common.error')
  } finally {
    loading.value = false
  }
}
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
.at-input-wrapper {
  display: flex; align-items: center; gap: 2px;
}
.at-prefix {
  font-size: 1.05rem; font-weight: 700;
  color: var(--ion-color-primary);
  flex-shrink: 0; line-height: 1;
  user-select: none;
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
</style>
