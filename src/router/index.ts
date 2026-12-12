import { createRouter, createWebHashHistory } from '@ionic/vue-router'
import type { RouteRecordRaw } from 'vue-router'

const routes: RouteRecordRaw[] = [
  { path: '/', redirect: '/tabs/discovery' },
  { path: '/onboarding', component: () => import('@/pages/OnboardingPage.vue') },
  {
    path: '/tabs',
    component: () => import('@/pages/TabsPage.vue'),
    children: [
      { path: '', redirect: '/tabs/discovery' },
      { path: 'discovery', component: () => import('@/pages/discovery/DiscoveryPage.vue'), meta: { requiresAuth: true } },
      { path: 'search', component: () => import('@/pages/search/SearchPage.vue'), meta: { requiresAuth: true } },
      { path: 'conversations', component: () => import('@/pages/chat/ConversationsPage.vue'), meta: { requiresAuth: true } },
      { path: 'chats', redirect: '/tabs/conversations' },
      { path: 'profile', component: () => import('@/pages/profile/ProfilePage.vue'), meta: { requiresAuth: true } },
      { path: 'settings', component: () => import('@/pages/settings/SettingsPage.vue'), meta: { requiresAuth: true } },
    ],
  },
  { path: '/settings/relays', component: () => import('@/pages/settings/RelaySettingsPage.vue'), meta: { requiresAuth: true } },
  { path: '/chat/:pubkey', component: () => import('@/pages/chat/ChatPage.vue'), props: true, meta: { requiresAuth: true } },
  // The page's prop is publicKey; `props: true` would pass `pubkey` and leave it undefined.
  { path: '/profile/:pubkey', component: () => import('@/pages/profile/PeerProfilePage.vue'), props: route => ({ publicKey: String(route.params.pubkey) }), meta: { requiresAuth: true } },
  { path: '/account', component: () => import('@/pages/profile/ProfilePage.vue'), meta: { requiresAuth: true } },
  { path: '/debug/log', component: () => import('@/pages/debug/DebugLogPage.vue'), meta: { requiresAuth: true } },
]

const router = createRouter({
  history: createWebHashHistory(),
  routes,
})

export { router }
export default router
