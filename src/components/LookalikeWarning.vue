<template>
  <div v-if="lookalikes.length" class="lookalike-warning" role="alert">
    <ion-icon :icon="warningOutline" />
    <div>
      <div v-for="item in lookalikes" :key="item.contact.publicKey" class="match">
        <p>{{ t(item.reason === 'name' ? 'ui.lookalike_same_name' : 'ui.lookalike_same_avatar', { p0: item.contact.displayName }) }}</p>
        <!-- 比べた連絡先の公開鍵。名前だけでは、どの連絡先なのか見分けられない。 -->
        <p class="match-key">{{ t('ui.lookalike_contact_key') }} <key-identity :public-key="item.contact.publicKey" :size="18" /></p>
      </div>
      <p class="hint">{{ t('ui.lookalike_hint') }}</p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { IonIcon } from '@ionic/vue'
import { warningOutline } from 'ionicons/icons'
import { useConversationsStore } from '@/stores/conversations'
import { findLookalikes } from '@/services/keyIdentity'
import KeyIdentity from '@/components/KeyIdentity.vue'
import type { PeerProfile } from '@/types'

const props = defineProps<{ profile: Pick<PeerProfile, 'publicKey' | 'displayName' | 'avatarUri'> }>()
const { t } = useI18n()
const conversationsStore = useConversationsStore()
const lookalikes = computed(() => findLookalikes(props.profile, conversationsStore.contacts.values()))
</script>

<style scoped>
.lookalike-warning {
  display: flex; gap: 10px; align-items: flex-start; text-align: left;
  margin: 12px 0; padding: 10px 12px; border-radius: 10px;
  background: rgba(var(--ion-color-warning-rgb, 255, 196, 9), 0.16);
  color: var(--ion-text-color); font-size: 0.85rem; line-height: 1.5;
}
.lookalike-warning ion-icon { font-size: 1.3rem; color: var(--ion-color-warning-shade, #e0ac08); flex: none; margin-top: 1px; }
.lookalike-warning .match + .match { margin-top: 6px; }
.lookalike-warning .match-key { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 2px; color: var(--ion-color-medium); }
.lookalike-warning .hint { color: var(--ion-color-medium); margin-top: 4px; }
</style>
