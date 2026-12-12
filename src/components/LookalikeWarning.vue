<template>
  <div v-if="lookalikes.length" class="lookalike-warning" role="alert">
    <ion-icon :icon="warningOutline" />
    <div>
      <p v-for="item in lookalikes" :key="item.contact.publicKey">
        {{ t(item.reason === 'name' ? 'ui.lookalike_same_name' : 'ui.lookalike_same_avatar', { p0: item.contact.displayName }) }}
      </p>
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
.lookalike-warning .hint { color: var(--ion-color-medium); margin-top: 4px; }
</style>
