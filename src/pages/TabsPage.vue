<template>
  <ion-page>
    <ion-tabs>
      <ion-router-outlet />
      <ion-tab-bar slot="bottom">
        <ion-tab-button tab="discovery" href="/tabs/discovery">
          <ion-icon :icon="peopleOutline" />
          <ion-label>{{ t('tabs.discovery') }}</ion-label>
        </ion-tab-button>

        <ion-tab-button tab="search" href="/tabs/search">
          <ion-icon :icon="searchOutline" />
          <ion-label> {{ t('ui.search') }} </ion-label>
        </ion-tab-button>

        <ion-tab-button tab="conversations" href="/tabs/conversations">
          <ion-icon :icon="chatbubblesOutline" />
          <ion-label>{{ t('tabs.conversations') }}</ion-label>
          <ion-badge v-if="totalUnread > 0" color="danger">{{ totalUnread }}</ion-badge>
        </ion-tab-button>

        <ion-tab-button tab="profile" href="/tabs/profile">
          <ion-icon :icon="personOutline" />
          <ion-label>{{ t('tabs.profile') }}</ion-label>
        </ion-tab-button>

        <ion-tab-button tab="settings" href="/tabs/settings">
          <ion-icon :icon="settingsOutline" />
          <ion-label>{{ t('tabs.settings') }}</ion-label>
        </ion-tab-button>
      </ion-tab-bar>
    </ion-tabs>
  </ion-page>
</template>

<script setup lang="ts">
import {
  IonPage, IonTabs, IonRouterOutlet, IonTabBar, IonTabButton,
  IonIcon, IonLabel, IonBadge,
} from '@ionic/vue'
import { peopleOutline, chatbubblesOutline, personOutline, settingsOutline, searchOutline } from 'ionicons/icons'
import { useI18n } from 'vue-i18n'
import { computed } from 'vue'
import { useConversationsStore } from '@/stores/conversations'

const { t } = useI18n()
const conversationsStore = useConversationsStore()

const totalUnread = computed<number>(() =>
  Array.from(conversationsStore.conversations.values())
    .reduce((sum: number, c) => sum + (c.unreadCount ?? 0), 0)
)
</script>

<style>
/* Androidナビゲーションバーの背景色をタブバーに合わせる */
ion-tab-bar {
  --background: #1c1c1e;
  --color: rgba(255,255,255,0.55);
  --color-selected: #ffffff;
  --border: 1px solid var(--ion-color-light-shade);
}
/* ライトモードでのシステムナビゲーションバー対応 */
:root {
  color-scheme: light dark;
}
</style>
