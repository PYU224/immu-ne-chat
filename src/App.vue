<template>
  <ion-app>
    <ion-router-outlet />

    <!-- 接続リクエスト受信ダイアログ（Nostr/BLE共通） -->
    <ion-modal
      :is-open="showConnectDialog"
      :initial-breakpoint="0.72"
      :breakpoints="[0, 0.72]"
      handle-behavior="cycle"
      @didDismiss="connectionDismissed"
      :can-dismiss="!connectionBusy"
    >
      <ion-header>
        <ion-toolbar>
          <ion-title> {{ t('ui.connection_request') }} </ion-title>
        </ion-toolbar>
      </ion-header>
      <ion-content class="ion-padding modal-body" v-if="incomingRequest">
        <div class="request-info">
          <ion-avatar class="request-avatar">
            <img v-if="avatarSource(incomingRequest.avatarUri, false)" :src="avatarSource(incomingRequest.avatarUri, false)" />
            <div v-else class="avatar-ph">
              {{ incomingRequest.displayName.charAt(0).toUpperCase() }}
            </div>
          </ion-avatar>
          <h2>{{ incomingRequest.displayName }}</h2>
          <p>@{{ incomingRequest.handle }}</p>
          <p class="pub-key">{{ incomingRequest.fromPubkey.slice(0, 24) }}...</p>
          <!-- トランスポート表示 -->
          <ion-chip :color="incomingRequest.transport === 'ble' ? 'primary' : 'tertiary'" size="small">
            <ion-icon :icon="incomingRequest.transport === 'ble' ? bluetoothOutline : globeOutline" />
            <ion-label>{{ incomingRequest.transport === 'ble' ? t('ui.via_ble') : t('ui.via_nostr') }}</ion-label>
          </ion-chip>
          <p class="request-desc"> {{ t('ui.this_person_wants_to_connect_with_you') }} </p>
        </div>
        <div class="request-actions">
          <p v-if="connectionError" role="alert">{{ connectionError }}</p>
          <ion-button v-if="savedDecision !== undefined" expand="block" :disabled="connectionBusy" @click="retryConnectionReply">{{ t('ui.connection_retry_reply') }}</ion-button>
          <ion-button v-else expand="block" color="success" :disabled="connectionBusy" @click="acceptRequest"> {{ t('ui.accept') }} </ion-button>
          <ion-button v-if="savedDecision === undefined" expand="block" fill="outline" color="danger" :disabled="connectionBusy" @click="rejectRequest"> {{ t('ui.decline') }} </ion-button>
          <!-- ナビゲーションバー分の余白（safe-area対応） -->
          <div style="height: env(safe-area-inset-bottom, 16px); min-height: 16px;"></div>
        </div>
      </ion-content>
    </ion-modal>
  </ion-app>
</template>

<script setup lang="ts">
import { unpackNostrMessage } from '@/services/messageOrder'
import { useI18n } from 'vue-i18n'
const { t } = useI18n()
import { AttachmentOffers, verifyAttachmentCancel } from '@/services/attachmentCancellation'
const attachmentOffers = new AttachmentOffers()

import {
  IonApp, IonRouterOutlet, IonModal, IonHeader, IonToolbar, IonTitle,
  IonContent, IonAvatar, IonButton, IonChip, IonIcon, IonLabel,
  toastController, alertController,
} from '@ionic/vue'
import { bluetoothOutline, globeOutline } from 'ionicons/icons'
import { onMounted, onUnmounted, ref, watch } from 'vue'
import { App as CapacitorApp } from '@capacitor/app'
import { Network } from '@capacitor/network'
import { Capacitor, type PluginListenerHandle } from '@capacitor/core'
import { useRouter } from 'vue-router'
import { useAccountStore } from '@/stores/account'
import { useSettingsStore } from '@/stores/settings'
import { pendingRetentionMs } from '@/services/settingsRules'
import { useConversationsStore } from '@/stores/conversations'
import { nostrService, type ConnectRequestPayload } from '@/services/nostrService'
import { LocalNotifications } from '@capacitor/local-notifications'
import { bleService, type NearbyBLEPeer } from '@/services/bleService'
import { bleMessaging, type IncomingBleRequest } from '@/services/bleMessaging'
import { debugLogger } from '@/services/debugLogger'
import { WifiAware, startLocalEventPump } from '@/plugins/WifiAware'
import { avatarSource } from '@/services/messageHtml'
import { NativeLocal, configureNativeLocal, setNativeLocalSync, clearNativeLocal, sendNativeText } from '@/services/nativeLocal'
import { needsPeerProfile, profileRefreshDue } from '@/services/peerProfile'
import { buildLocalProfileProof, verifyLocalProfileProof, pictureFingerprint, textFingerprint, LOCAL_PROFILE_TYPE, MAX_BIO_LENGTH } from '@/services/localProfile'
import { updatePeerWifiAware, updatePeerBle, removePeerBle, clearAllWifiAware, getPeerCapabilities, setTransportFailureHandler, wifiAwareReady, notifyAwareDelivered, transportSend } from '@/composables/useTransport'
import { ingestAwarePacket, sendChunkedAwareMessage, notifyAwareSendFailed, resendChunks, registerPeerResolver, resolveSrcHint } from '@/composables/useWifiAware'
import { setTransportKeys, sealForPeer, openFromPeer, isSealed, getAwareFileKey, getAwarePsk } from '@/services/transportCrypto'
import { transportPolicy } from '@/services/transportPolicy'
import { NetworkRecoveryGate } from '@/services/networkRecoveryGate'
import { BUILD_INFO } from '@/services/buildInfo'
import { WifiAwareLifecycleController } from '@/services/wifiAwareLifecycle'

import { connectionLedger, CONNECTION_TTL, type ConnectionRequest } from '@/services/connectionLedger'
import { replyConnection } from '@/services/connectionService'

const router = useRouter()
const accountStore = useAccountStore()
const settingsStore = useSettingsStore()
const conversationsStore = useConversationsStore()

type IncomingRequestState = ConnectionRequest
const connectionBusy = ref(false)
const connectionError = ref('')
const savedDecision = ref<boolean | undefined>(undefined)
const replying = new Set<string>()

const showConnectDialog = ref(false)
const activeChatPubkey = ref<string | null>(null)
const incomingRequest = ref<IncomingRequestState | null>(null)
let initializedAccountPubkey = ''
let awareLifecycle: WifiAwareLifecycleController | null = null

// プロフィール編集でaccountオブジェクトが差し替わったら、各サービスへ渡し直す。
// nostrServiceは起動時のオブジェクトを持ち続けるため、編集後も古い名前で
// kind 0を公開していた。syncにして直後のpublishProfile()に間に合わせる。
watch(() => accountStore.account, (acc) => {
  if (!acc || acc.publicKey !== initializedAccountPubkey) return
  nostrService.setAccount(acc)
  void bleService.updateIdentity(acc.publicKey, acc.handle, acc.displayName)
}, { flush: 'sync' })

watch(() => accountStore.account?.publicKey, () => {
  showConnectDialog.value = false
  incomingRequest.value = null
  savedDecision.value = undefined
  connectionError.value = ''
})

// Local contact/follow and a peer's consent are independent states.
async function acceptRequest() { if (incomingRequest.value) await decideRequest(incomingRequest.value, true, true) }
async function rejectRequest() { if (incomingRequest.value) await decideRequest(incomingRequest.value, false, true) }
async function retryConnectionReply() {
  if (incomingRequest.value && savedDecision.value !== undefined) await decideRequest(incomingRequest.value, savedDecision.value, true)
}
async function decideRequest(req: IncomingRequestState, accepted: boolean, interactive: boolean) {
  const account = accountStore.account
  if (!account || conversationsStore.blockList.has(req.fromPubkey)) return
  const owner = account.publicKey
  const key = `${owner}:${req.fromPubkey}:${req.requestId}`
  if (replying.has(key)) return
  replying.add(key)
  if (interactive) { connectionBusy.value = true; connectionError.value = '' }
  try {
    await connectionLedger.decide(owner, req, accepted)
    if (interactive) savedDecision.value = accepted
    let sent = false
    for (let attempt = 0; attempt < (interactive ? 3 : 1); attempt++) {
      if (accountStore.account?.publicKey !== owner || conversationsStore.blockList.has(req.fromPubkey)) return
      if (!await connectionLedger.decisionIs(owner, req, accepted)) return
      if (!await connectionLedger.reserveReply(owner, req, interactive)) return
      try { await replyConnection(account, req, accepted); sent = true; break }
      catch (e) {
        debugLogger.warn('APP', 'connection_response_retry', `requestId=${req.requestId} attempt=${attempt+1} error=${String(e)}`)
        if (interactive && attempt < 2) await new Promise(resolve => setTimeout(resolve, attempt === 0 ? 2000 : 5000))
      }
    }
    if (!sent) throw new Error('Reply not sent')
    if (!await connectionLedger.decisionIs(owner, req, accepted)) return
    if (accountStore.account?.publicKey !== owner || conversationsStore.blockList.has(req.fromPubkey)) return
    if (accepted) {
      await conversationsStore.saveContact({ publicKey: req.fromPubkey, handle: req.handle,
        displayName: req.displayName, avatarUri: req.avatarUri })
      if (accountStore.account?.publicKey !== owner || conversationsStore.blockList.has(req.fromPubkey) ||
          !await connectionLedger.decisionIs(owner, req, accepted)) return
      await conversationsStore.follow(req.fromPubkey)
      conversationsStore.getOrCreateConversation(req.fromPubkey)
    }
    await connectionLedger.replied(owner, req)
    debugLogger.info('APP', 'connection_decision_committed', `requestId=${req.requestId} accepted=${accepted}`)
    if (interactive) {
      showConnectDialog.value = false
      ;(await toastController.create({ message: t('ui.connection_reply_sent'), duration: 2500, position: 'top' })).present()
    }
  } catch (e) {
    debugLogger.error('APP', 'connection_response_failed', `requestId=${req.requestId} ${String(e)}`)
    if (interactive) connectionError.value = t('ui.connection_reply_failed')
  } finally {
    replying.delete(key)
    if (interactive) connectionBusy.value = false
  }
}

async function restoreConnectionRequest() {
  const owner = accountStore.account?.publicKey
  if (!owner || showConnectDialog.value || settingsStore.settings.connectionNotificationsEnabled === false) return
  const pending = await connectionLedger.pendingIncoming(owner)
  if (owner !== accountStore.account?.publicKey || showConnectDialog.value) return
  const next = pending.find(v => !conversationsStore.blockList.has(v.request.fromPubkey))
  if (!next) return
  incomingRequest.value = next.request; savedDecision.value = next.decision
  connectionError.value = next.decision === undefined ? '' : t('ui.connection_reply_failed')
  showConnectDialog.value = true
}
async function connectionDismissed() {
  const completed = !showConnectDialog.value
  showConnectDialog.value = false
  if (completed) await restoreConnectionRequest()
}

async function handleIncomingRequest(req: IncomingRequestState) {
  const owner = accountStore.account?.publicKey
  if (!owner || conversationsStore.blockList.has(req.fromPubkey)) return
  const item = await connectionLedger.receive(owner, req)
  if (!item || owner !== accountStore.account?.publicKey) return
  debugLogger.info('APP', 'connection_request_stored', `requestId=${req.requestId} route=${req.transport} decision=${item.decision ?? 'pending'}`)
  // A durable decision can be resent, with a per-request cooldown/attempt budget.
  // A unilateral follow has no decision and must still offer the approval dialog.
  if (item.decision !== undefined) {
    await decideRequest(item.request, item.decision, false)
    return
  }
  await restoreConnectionRequest()
}

// ── 接続応答受信ハンドラ（共通） ──
const processingResponses = new Set<string>()
async function handleConnectResponse(fromPubkey: string, accepted: boolean, payload?: { requestId?: string }) {
  const key = `${accountStore.account?.publicKey}:${fromPubkey}:${payload?.requestId}`
  if (processingResponses.has(key)) return
  processingResponses.add(key)
  try { await applyConnectResponse(fromPubkey, accepted, payload) }
  finally { processingResponses.delete(key) }
}
async function applyConnectResponse(fromPubkey: string, accepted: boolean, payload?: { requestId?: string }) {
  const owner = accountStore.account?.publicKey
  if (!owner || !await connectionLedger.matches(owner, fromPubkey, payload?.requestId)) {
    debugLogger.info('APP', 'connection_response_unmatched', `peer=${fromPubkey.slice(0,16)}`); return
  }
  if (owner !== accountStore.account?.publicKey) return
  if ((conversationsStore.blockList as Set<string>).has(fromPubkey)) {
    debugLogger.info('APP', `connect response from blocked peer discarded: ${fromPubkey.slice(0,16)}`)
    return
  }
  if (accepted) {
    // UI副作用は「未フォロー→フォロー」の実状態遷移にだけ結び付ける。
    // リレー再配達や複数経路で同じ承認を受けても、トースト・画面遷移・
    // LWWタイムスタンプ更新を繰り返さない。
    const changed = await conversationsStore.follow(fromPubkey)
    await connectionLedger.finish(owner, fromPubkey, payload!.requestId!, true)
    if (!changed) {
      debugLogger.info('APP', 'connection_existing_contact_confirmed', `peer=${fromPubkey.slice(0,16)} requestId=${payload!.requestId}`)
      ;(await toastController.create({ message: t('ui.connection_status_accepted'), duration: 2500, position: 'top' })).present()
      return
    }
    // 承認された → 会話を自動作成（チャットルーム即時開設）
    conversationsStore.getOrCreateConversation(fromPubkey)
    const contact = conversationsStore.contacts.get(fromPubkey)
    const name = contact?.displayName ?? fromPubkey.slice(0, 12)
    ;(await toastController.create({
      message: t('ui.accepted_your_connection_request', { p0: name }),
      duration: 3000, color: 'success', position: 'top',
    })).present()
    debugLogger.success('APP', `handleConnectResponse: conversation created, navigating to chat ${fromPubkey.slice(0,16)}`)
    router.push(`/chat/${fromPubkey}`)
    return
  }
  await connectionLedger.finish(owner, fromPubkey, payload!.requestId!, false)
  const contact = conversationsStore.contacts.get(fromPubkey)
  const name = contact?.displayName ?? fromPubkey.slice(0, 12)
  ;(await toastController.create({
    message: t('ui.declined_your_connection_request', { p0: name }),
    duration: 3000, color: 'medium', position: 'top',
  })).present()
}

// peerFoundデバウンス: 同一ピアは10秒以内の再発火を無視（GATT輻輳防止）
const peerFoundDebounce = new Map<string, number>()
const PEER_FOUND_DEBOUNCE_MS = 10_000

// ── BLEピア発見時: 保留キューをフラッシュ + プロフィール同期 ──
// 最後に同期した時刻（pubkey→ts）
const lastSyncSent = new Map<string, number>()

// NANは公開鍵だけでも発見できるため、BLE announceが失敗しても「不明」に
// ならないようプロフィール解決を独立させる。同一ピアへのNostr問い合わせは
// 5分に1回まで、同時実行は1本だけにする。
const profileResolveInFlight = new Map<string, Promise<void>>()
const profileResolveLastAttempt = new Map<string, number>()
const PROFILE_RESOLVE_RETRY_MS = 5 * 60_000

function hasResolvedProfile(peerId: string): boolean {
  return !needsPeerProfile(conversationsStore.contacts.get(peerId), peerId)
}

function resolvePeerProfile(peerId: string): Promise<void> {
  const active = profileResolveInFlight.get(peerId)
  if (active) return active
  const now = Date.now()
  // 名前が確定済みの相手も、間隔を空けて取り直す(名前変更を拾うため)。
  if (hasResolvedProfile(peerId) &&
      !profileRefreshDue(profileResolveLastAttempt.get(peerId), now)) return Promise.resolve()
  if (now - (profileResolveLastAttempt.get(peerId) ?? 0) < PROFILE_RESOLVE_RETRY_MS) {
    return Promise.resolve()
  }
  profileResolveLastAttempt.set(peerId, now)

  const task = (async () => {
    const existing = conversationsStore.contacts.get(peerId)
    if (!existing) {
      // Nostrがオフラインでも公開鍵を表示できる仮連絡先を即座に作る。
      await conversationsStore.saveContact({
        publicKey: peerId,
        handle: peerId.slice(0, 12),
        displayName: t('ui.user_f2d008', { p0: peerId.slice(0, 8) }),
        following: false,
        blocked: false,
      })
      debugLogger.info('APP', `profile provisional: ${peerId.slice(0, 16)}`)
    }
    try {
      const profile = await nostrService.fetchProfile(peerId)
      if (!profile || profile.publicKey !== peerId) {
        debugLogger.info('APP', `profile unresolved: ${peerId.slice(0, 16)}`)
        return
      }
      const current = conversationsStore.contacts.get(peerId)
      if (current?.blocked || conversationsStore.blockList.has(peerId)) return
      await conversationsStore.saveContact({
        ...profile,
        publicKey: peerId,
        following: current?.following ?? false,
        blocked: current?.blocked ?? false,
      })
      debugLogger.success('APP', `profile resolved: ${profile.displayName}`, `@${profile.handle}`)
    } catch (e: any) {
      debugLogger.warn('APP', `profile fetch failed: ${peerId.slice(0, 16)}`, e?.message ?? String(e))
    }
  })().finally(() => profileResolveInFlight.delete(peerId))
  profileResolveInFlight.set(peerId, task)
  return task
}

// 会話のある相手のプロフィール(kind 0)をまとめて取り直す。一覧の名前・アイコンを
// チャットを開かなくても更新するため。古いイベントでの巻き戻しは
// mergePeerProfile(created_at比較)が防ぐ。
let contactProfileRefreshAt: number | undefined
let contactProfileRefreshInFlight = false
async function refreshContactProfiles(reason: string) {
  const owner = accountStore.account?.publicKey
  if (!owner || contactProfileRefreshInFlight || !transportPolicy.isAllowed('nostr') ||
      !nostrService.isEnabled() || !profileRefreshDue(contactProfileRefreshAt, Date.now())) return
  const blocked = conversationsStore.blockList as Set<string>
  const keys = [...new Set([...conversationsStore.conversations.values()]
    .map(c => c.peerPubkey ?? c.peerPublicKey)
    .filter((k): k is string => !!k && k !== owner && !blocked.has(k)))]
  if (!keys.length) return
  contactProfileRefreshInFlight = true
  contactProfileRefreshAt = Date.now()
  try {
    const profiles = await nostrService.fetchProfiles(keys)
    if (owner !== accountStore.account?.publicKey) return
    let updated = 0
    for (const key of keys) {
      const profile = profiles.get(key.toLowerCase())
      const current = conversationsStore.contacts.get(key)
      if (!profile || blocked.has(key) || current?.blocked) continue
      // 署名された指紋と一致すれば、旧い日時のkind 0からでも本体だけは採る。
      if (profile.avatarUri && pendingBodies.avatar.has(key)) await applyPendingBody('avatar', key, profile.avatarUri, 'nostr_refresh')
      if (profile.bio && pendingBodies.bio.has(key)) await applyPendingBody('bio', key, profile.bio, 'nostr_refresh')
      if (current?.profileUpdatedAt !== undefined && profile.profileUpdatedAt !== undefined &&
          profile.profileUpdatedAt <= current.profileUpdatedAt) continue
      await conversationsStore.saveContact({
        ...profile,
        publicKey: key,
        avatarUri: profile.avatarUri ?? current?.avatarUri,
        following: current?.following ?? false,
        blocked: current?.blocked ?? false,
      })
      updated++
    }
    debugLogger.info('APP', `contact profiles refreshed (${reason})`, `checked=${keys.length} updated=${updated}`)
  } catch (e: any) {
    debugLogger.warn('APP', 'contact profile refresh failed', e?.message ?? String(e))
  } finally {
    contactProfileRefreshInFlight = false
  }
}

// ── 近距離(BLE/NAN)でのプロフィール直接同期 ──
// 近くに来た連絡先へ、署名付きの「名前+アイコンの指紋」を暗号化して送る。
// 受け手は保存済みより新しければ名前を更新し、アイコンの指紋が違えば本体を取りに行く。
// アイコン本体は NAN → Nostr の順で取る。NANで直接もらえば、誰が誰のプロフィールを
// 取りに来たかをリレーに知られない。BLEは一度に約20KBまでなのでアイコンには使わない。
const localProfileSent = new Map<string, number>()
const LOCAL_PROFILE_RESEND_MS = 30 * 60_000

function isLocalContact(peerId: string): boolean {
  const contact = conversationsStore.contacts.get(peerId)
  return !!contact && !contact.blocked && !(conversationsStore.blockList as Set<string>).has(peerId)
}

/** Small sealed control to a nearby contact: one NAN follow-up when possible, else BLE. */
async function sendLocalControl(peerId: string, payload: string, tag: string): Promise<'aware' | 'ble' | null> {
  if (getPeerCapabilities().get(peerId)?.wifiAware && transportPolicy.isAllowed('aware')) {
    try {
      const sealed = await sealForPeer(peerId, payload)
      await sendChunkedAwareMessage(peerId, sealed, `pf_${Math.random().toString(36).slice(2, 10)}`, { control: true })
      debugLogger.info('APP', `${tag} sent (aware) to ${peerId.slice(0, 16)}`, `bytes=${sealed.length}`)
      return 'aware'
    } catch (e) {
      debugLogger.warn('WIFI', `${tag} send failed (aware) — trying BLE: ${e}`)
    }
  }
  const address = transportPolicy.isAllowed('ble') ? bleService.getAllDeviceAddressesByPubkey(peerId)[0] : undefined
  if (address && await bleMessaging.sendProfile(address, peerId, payload)) {
    debugLogger.info('APP', `${tag} sent (ble) to ${peerId.slice(0, 16)}`)
    return 'ble'
  }
  debugLogger.debug('APP', `${tag} not sent to ${peerId.slice(0, 16)}: no local route`)
  return null
}

async function sendLocalProfileProof(peerId: string) {
  const account = accountStore.account
  if (!account || peerId === account.publicKey || !account.profileUpdatedAt) return
  // 知らない端末には送らない。名前の配布先を連絡先に限る。
  if (!isLocalContact(peerId)) return
  const key = `${peerId}:${account.publicKey}:${account.profileUpdatedAt}`
  const now = Date.now()
  if (now - (localProfileSent.get(key) ?? 0) < LOCAL_PROFILE_RESEND_MS) return
  localProfileSent.set(key, now)
  let payload: string
  try {
    payload = JSON.stringify(buildLocalProfileProof({
      privateKey: account.privateKey,
      handle: account.handle,
      displayName: account.displayName,
      picture: account.avatar ?? account.avatarUri ?? '',
      bio: account.bio ?? '',
      createdAt: account.profileUpdatedAt,
    }))
  } catch (e) {
    localProfileSent.delete(key)
    debugLogger.warn('APP', 'local profile proof failed', String(e))
    return
  }
  // 次に見つかった時にもう一度試す。
  if (!await sendLocalControl(peerId, payload, 'local profile')) localProfileSent.delete(key)
}

// 近くに居る間にプロフィールを編集した場合も、再発見を待たずに送る。
// Nostrへの公開が終わってから送る: 先に届くと、受け手がNostrに取りに行った時に
// まだ旧いアイコンしか無い(実機ログで確認)。
watch(() => accountStore.account?.profileUpdatedAt, (now, before) => {
  if (!now || before === undefined || now === before) return
  setTimeout(() => {
    void nostrService.profilePublishSettled().then(() => {
      if (accountStore.account?.profileUpdatedAt !== now) return
      const cutoff = Date.now() - 2 * 60_000
      for (const [peerId, cap] of getPeerCapabilities()) {
        if (cap.lastSeen >= cutoff) void sendLocalProfileProof(peerId)
      }
    })
  }, 0)
})

// ── プロフィール本体(アイコン・自己紹介)の取得 (NAN → Nostr) ──
// 署名付きプロフィールには指紋だけが入る。本体は近くに居ればNAN(自己紹介はBLEも)で
// 相手に頼み、届かなければNostrのkind 0から取る。どちらも指紋が一致した時だけ採用する。
type ProfileBody = 'avatar' | 'bio'
interface PendingBody {
  fingerprint: string
  nostrAttempt: number
  localRequestedAt: number
  timer?: ReturnType<typeof setTimeout>
}
const pendingBodies: Record<ProfileBody, Map<string, PendingBody>> = { avatar: new Map(), bio: new Map() }
/** 近距離で返事を待つ時間。NANのデータパスの準備に約5秒かかる。 */
const BODY_LOCAL_WAIT_MS = 20_000
const BODY_LOCAL_REREQUEST_MS = 60_000
/** Nostrの公開直後はリレーからまだ旧いkind 0が返ることがあるので、間隔を空けて取り直す。 */
const BODY_NOSTR_RETRY_MS = [0, 15_000, 45_000, 120_000]
const MAX_AVATAR_CHARS = 300_000

function canRequestBodyLocally(peerId: string, kind: ProfileBody): boolean {
  const aware = transportPolicy.isAllowed('aware') && !!getPeerCapabilities().get(peerId)?.wifiAware
  // アイコンは数十KBあり、NANのデータパスが要る。自己紹介は1000文字までなのでBLEにも乗る。
  if (kind === 'avatar') return aware
  return aware || (transportPolicy.isAllowed('ble') && bleService.getAllDeviceAddressesByPubkey(peerId).length > 0)
}

function wantProfileBody(kind: ProfileBody, peerId: string, fingerprint: string) {
  const pending = pendingBodies[kind]
  const existing = pending.get(peerId)
  if (existing?.fingerprint === fingerprint) {
    retryPendingBody(kind, peerId)
    return
  }
  if (existing?.timer) clearTimeout(existing.timer)
  const entry: PendingBody = { fingerprint, nostrAttempt: 0, localRequestedAt: 0 }
  pending.set(peerId, entry)
  if (canRequestBodyLocally(peerId, kind)) {
    void requestBodyLocally(kind, peerId, entry)
    entry.timer = setTimeout(() => void fetchPendingBodyFromNostr(kind, peerId, fingerprint), BODY_LOCAL_WAIT_MS)
  } else {
    void fetchPendingBodyFromNostr(kind, peerId, fingerprint)
  }
}

function dropPendingBody(kind: ProfileBody, peerId: string) {
  const stale = pendingBodies[kind].get(peerId)
  if (stale?.timer) clearTimeout(stale.timer)
  pendingBodies[kind].delete(peerId)
}

async function requestBodyLocally(kind: ProfileBody, peerId: string, entry: PendingBody) {
  entry.localRequestedAt = Date.now()
  const request = kind === 'avatar'
    ? { type: 'avatar_req', p: entry.fingerprint }
    : { type: 'bio_req', b: entry.fingerprint }
  const sent = await sendLocalControl(peerId, JSON.stringify(request), `${kind} request`)
  if (!sent) entry.localRequestedAt = 0
}

/** 再発見のたびに、取り込めていない本体をもう一度近距離で頼む(1分に1回まで)。 */
function retryPendingBody(kind: ProfileBody, peerId: string) {
  const entry = pendingBodies[kind].get(peerId)
  if (!entry || !canRequestBodyLocally(peerId, kind) ||
      Date.now() - entry.localRequestedAt < BODY_LOCAL_REREQUEST_MS) return
  void requestBodyLocally(kind, peerId, entry)
}

function retryPendingBodies(peerId: string) {
  retryPendingBody('avatar', peerId)
  retryPendingBody('bio', peerId)
}

async function fetchPendingBodyFromNostr(kind: ProfileBody, peerId: string, fingerprint: string) {
  const entry = pendingBodies[kind].get(peerId)
  if (!entry || entry.fingerprint !== fingerprint) return
  entry.timer = undefined
  if (!transportPolicy.isAllowed('nostr')) return
  const attempt = entry.nostrAttempt++
  try {
    const fetched = await nostrService.fetchProfile(peerId)
    const value = kind === 'avatar' ? fetched?.avatarUri : fetched?.bio
    if (value && await applyPendingBody(kind, peerId, value, 'nostr')) return
  } catch (e) {
    debugLogger.warn('APP', `${kind} fetch failed (nostr)`, String(e))
  }
  if (pendingBodies[kind].get(peerId) !== entry) return
  const delay = BODY_NOSTR_RETRY_MS[attempt + 1]
  debugLogger.info('APP', `${kind} not on relays yet: ${peerId.slice(0, 16)}`,
    delay === undefined ? 'retry=periodic' : `retry_in=${delay}ms`)
  // 試し尽くした後も保留は残す。定期確認・再発見・近距離のどれかで揃えば採用する。
  if (delay !== undefined) entry.timer = setTimeout(() => void fetchPendingBodyFromNostr(kind, peerId, fingerprint), delay)
}

/**
 * 署名された指紋と一致する本体だけを採用する。kind 0の日時は問わない:
 * 相手がNostrに公開できない間(近距離のみモード)は、リレーには旧い日時のkind 0しか無い。
 */
async function applyPendingBody(kind: ProfileBody, peerId: string, value: string, via: string): Promise<boolean> {
  const entry = pendingBodies[kind].get(peerId)
  if (!entry || textFingerprint(value) !== entry.fingerprint) return false
  const valid = kind === 'avatar'
    ? value.length <= MAX_AVATAR_CHARS && /^(?:data:image\/(?:jpeg|png|webp);base64,|https:\/\/)/.test(value)
    : value.length <= MAX_BIO_LENGTH && !!value.trim()
  if (!valid) {
    debugLogger.warn('APP', `${kind} rejected: ${peerId.slice(0, 16)}`, `via=${via} length=${value.length}`)
    return false
  }
  const latest = conversationsStore.contacts.get(peerId)
  if (!latest || !isLocalContact(peerId)) return false
  dropPendingBody(kind, peerId)
  await conversationsStore.saveContact(kind === 'avatar' ? { ...latest, avatarUri: value } : { ...latest, bio: value })
  debugLogger.success('APP', `${kind} applied: ${peerId.slice(0, 16)}`, `via=${via}`)
  return true
}

// 相手からの要求に、自分の今のアイコン・自己紹介を返す。
const bodyRepliesSent = new Map<string, number>()
async function handleProfileBodyRequest(kind: ProfileBody, fromPubkey: string, fingerprint: unknown, route: string) {
  const account = accountStore.account
  const value = kind === 'avatar' ? account?.avatar ?? account?.avatarUri : account?.bio
  const transportAllowed = kind === 'avatar'
    ? transportPolicy.isAllowed('aware')
    : transportPolicy.isAllowed('aware') || transportPolicy.isAllowed('ble')
  if (!account || !value || !isLocalContact(fromPubkey) || !transportAllowed) return
  // 指紋が違う要求は旧いプロフィールに対するもの。相手には新しい署名が別に届く。
  if (fingerprint !== textFingerprint(value)) return
  const key = `${kind}:${fromPubkey}:${fingerprint}`
  if (Date.now() - (bodyRepliesSent.get(key) ?? 0) < BODY_LOCAL_REREQUEST_MS) return
  bodyRepliesSent.set(key, Date.now())
  const reply = kind === 'avatar'
    ? { type: 'avatar', p: fingerprint, picture: value }
    : { type: 'bio', b: fingerprint, about: value }
  try {
    // 'pfa_' はネイティブ側で新着通知の対象外。大きければNANのデータパスに乗る。
    const result = await sendNativeText(fromPubkey, JSON.stringify(reply),
      `pfa_${Math.random().toString(36).slice(2, 12)}`)
    debugLogger.info('APP', `${kind} sent to ${fromPubkey.slice(0, 16)}`, `via=${result.route} request=${route}`)
  } catch (e) {
    bodyRepliesSent.delete(key)
    debugLogger.warn('APP', `${kind} send failed to ${fromPubkey.slice(0, 16)}`, String(e))
  }
}

/** BLE 'prof' と NAN の制御メッセージで届く、プロフィール関連の入口。 */
async function handleLocalProfileControl(fromPubkey: string, parsed: any, route: string) {
  if (!parsed || typeof parsed !== 'object' || fromPubkey === accountStore.account?.publicKey) return
  let applied: boolean | undefined
  if (parsed.type === LOCAL_PROFILE_TYPE) await handleLocalProfileProof(fromPubkey, parsed, route)
  else if (parsed.type === 'avatar_req') await handleProfileBodyRequest('avatar', fromPubkey, parsed.p, route)
  else if (parsed.type === 'bio_req') await handleProfileBodyRequest('bio', fromPubkey, parsed.b, route)
  else if (parsed.type === 'avatar' && typeof parsed.picture === 'string') {
    applied = await applyPendingBody('avatar', fromPubkey, parsed.picture, route)
  } else if (parsed.type === 'bio' && typeof parsed.about === 'string') {
    applied = await applyPendingBody('bio', fromPubkey, parsed.about, route)
  }
  if (applied === false) debugLogger.debug('APP', `${parsed.type} ignored from ${fromPubkey.slice(0, 16)}`, `via=${route}`)
}

async function handleLocalProfileProof(fromPubkey: string, proof: unknown, route: string) {
  const owner = accountStore.account?.publicKey
  if (!owner || fromPubkey === owner) return
  const verified = verifyLocalProfileProof(proof, fromPubkey)
  if (!verified) {
    debugLogger.warn('APP', `local profile rejected from ${fromPubkey.slice(0, 16)}`, `via=${route}`)
    return
  }
  const current = conversationsStore.contacts.get(fromPubkey)
  if (!current || !isLocalContact(fromPubkey)) return
  const noAvatar = verified.pictureFingerprint === pictureFingerprint('')
  const bioFingerprint = verified.bioFingerprint
  const avatarChanged = verified.pictureFingerprint !== pictureFingerprint(current.avatarUri)
  const bioChanged = bioFingerprint !== undefined && bioFingerprint !== textFingerprint(current.bio)
  if (current.profileUpdatedAt !== undefined && verified.createdAt <= current.profileUpdatedAt) {
    debugLogger.debug('APP', `local profile not newer: ${fromPubkey.slice(0, 16)}`, `via=${route}`)
    // 名前は最新でも、前回本体を取り損ねていれば取り直す。
    if (verified.createdAt === current.profileUpdatedAt) {
      if (!noAvatar && avatarChanged) wantProfileBody('avatar', fromPubkey, verified.pictureFingerprint)
      if (bioChanged) wantProfileBody('bio', fromPubkey, bioFingerprint)
    }
    return
  }
  await conversationsStore.saveContact({
    ...current,
    publicKey: fromPubkey,
    handle: verified.handle || current.handle,
    displayName: verified.displayName,
    // 指紋が「アイコン無し」を示すなら消す。違うアイコンなら本体が届くまで旧いものを出す。
    avatarUri: noAvatar ? '' : current.avatarUri,
    profileUpdatedAt: verified.createdAt,
  })
  debugLogger.success('APP', `local profile applied: ${verified.displayName}`,
    `via=${route} avatarChanged=${avatarChanged} bioChanged=${bioChanged}`)
  if (noAvatar || !avatarChanged) dropPendingBody('avatar', fromPubkey)
  else wantProfileBody('avatar', fromPubkey, verified.pictureFingerprint)
  // 指紋が無い署名は、自己紹介が空か、自己紹介を送らない旧い版。どちらとも言えないので
  // 保存済みの自己紹介は残し、Nostrの新しいkind 0に任せる。
  if (bioChanged) wantProfileBody('bio', fromPubkey, bioFingerprint)
  else dropPendingBody('bio', fromPubkey)
}

async function handleBlePeerFound(peer: NearbyBLEPeer) {
  if (!peer.pubkey) return
  // ブロックはプロフィールの作成・更新、Capability登録、Outbox再送より先に判定する。
  // ここを後段に置くと、ブロック済み端末を発見しただけで仮連絡先が復活し得る。
  if ((conversationsStore.blockList as Set<string>).has(peer.pubkey)) {
    debugLogger.debug('APP', `blocked peer discovery ignored: ${peer.pubkey.slice(0,16)}`)
    return
  }
  // 生存経路の更新とACK再送は、プロフィール処理やpubkey単位のデバウンスより
  // 先に行う。MACローテーション直後の新アドレスを10秒間捨てないため。
  if (peer.deviceAddress) {
    updatePeerBle(peer.pubkey, peer.deviceAddress)
    retryPendingDeliveryAcks(peer.pubkey, peer.deviceAddress)
  }
  // プロフィール保存はACK再送のデバウンスより前に行う。NAN SSIから得た名前を
  // BLEの直前イベントに遮られて捨てないため。
  if (peer.displayName || peer.handle) {
    const existing = conversationsStore.contacts.get(peer.pubkey)
    await conversationsStore.saveContact({
      publicKey: peer.pubkey,
      handle: peer.handle || existing?.handle || '',
      displayName: peer.displayName || existing?.displayName || peer.pubkey.slice(0, 12),
      avatarUri: peer.avatar ?? existing?.avatarUri,
      following: existing?.following ?? false,
      blocked: existing?.blocked ?? false,
    })
  } else {
    void resolvePeerProfile(peer.pubkey)
  }
  // デバウンス: 同一ピアを10秒以内に複数回発火してもACKリトライは1回だけ実行
  const now = Date.now()
  const debounceKey = `${peer.pubkey}:${peer.deviceAddress ?? ''}`
  const lastSeen = peerFoundDebounce.get(debounceKey) ?? 0
  if (now - lastSeen < PEER_FOUND_DEBOUNCE_MS) return
  peerFoundDebounce.set(debounceKey, now)

  void sendLocalProfileProof(peer.pubkey)
  retryPendingBodies(peer.pubkey)

  // 同一アカウント端末へのソーシャル同期
  const myPubkey = accountStore.account?.publicKey
  if (myPubkey && peer.pubkey === myPubkey) {
    // 同じ公開鍵の端末が見つかった場合は設定に従い同期
    const interval = settingsStore.settings.deviceSyncInterval ?? 'off'
    const intervalMs: Record<string, number> = { '1h': 3600000, '6h': 21600000, '1d': 86400000 }
    const minInterval = intervalMs[interval] ?? Infinity
    const lastSync = lastSyncSent.get(peer.pubkey) ?? 0
    if (interval !== 'off' && now - lastSync >= minInterval) {
      lastSyncSent.set(peer.pubkey, now)
      const bleAddr = bleService.getDeviceAddressByPubkey(peer.pubkey)
      if (bleAddr) {
        const payload = conversationsStore.buildSyncPayload(myPubkey)
        await bleMessaging.sendRawMessage(bleAddr, peer.pubkey, payload)
          .catch(() => debugLogger.warn('APP', 'Social sync send failed'))
      }
    }
  }
  // NOTE: WiFi Direct (DNS-SD) は discoverServices() が BLE ラジオと干渉するため一時無効化。
  // onDnsSdTxtRecordAvailable が安定発火するようになったら下記を解除する。
  //
  // const contact = conversationsStore.contacts.get(peer.pubkey)
  // if (contact?.following && peer.deviceAddress) {
  //   const alreadyConnected = await bleService.isWifiDirectConnected(peer.pubkey).catch(() => false)
  //   if (!alreadyConnected) {
  //     await bleService.sendWdInvite(peer.deviceAddress, accountStore.account?.publicKey ?? '', peer.pubkey)
  //       .catch((e: any) => debugLogger.warn('APP', `wd_invite failed: \${e?.message}`))
  //   }
  // }
  // Outboxの再送所有者はretryAckWaitingだけ。二重キューは使わない。
  await conversationsStore.retryAckWaiting(peer.pubkey)
}

// WiFi Aware用ACK送信ヘルパー。BLEはネイティブ側(BleMeshService.kt sendAck)が
// 自動でACKを返すが、WiFi Awareには同等のネイティブ機構が無いため、JS側で
// 同じ役割(受信確認をチャンネルパケット形式で送り返す)を担う。
// ── 統一配達ACK ──
// v3ではネイティブの平文MSG_ACK(偽装可能)を廃止し、全トランスポートで
// NIP-44暗号化ACKに統一した。会話鍵を持たない第三者は配達偽装できない。
// 受信側は「重複メッセージに対しても」再ACKする(初回ACKが失われた場合に
// 送信側が永遠に保留中のままになるのを防ぐ)。
//
// 【2026-08-17 検討して見送り】
// ペイロードのキー名を {"t":"a","m":...} に短縮してNIP-44の32Bパディング
// 境界に収めることを試したが、**効果が無いので採用しなかった**。
// midが `msg_${Date.now()}_${random}` で29文字あり、キー名を削っても
// 平文は47Bで32Bを超える。sealedは182Bのまま変わらない。
// ここを本当に詰めるならmid形式自体を短くする必要があるが、
// DB・重複排除・Outboxすべてに波及するため見送った。
//
// 実際に効いたのはチャンク外装側の修正(useWifiAware.ts)で、
// チャンク0の容量が122B → 201Bになり、sealed 182BのACKが
// 1チャンクに収まるようになった。
const ackPayload = (mid: string) => JSON.stringify({ type: 'ack', mid })

/**
 * ACKは「送信を試した時」ではなく「送信成功時」に重複排除へ入れる。
 * 旧実装は切断と同時に失敗したACKまで30秒間送信済み扱いにしていたため、
 * 相手が数秒後に再発見されても受信済み表示へ進めなかった。
 */
interface PendingDeliveryAck {
  key: string
  peerId: string
  originalMsgId: string
  preferredAddress?: string
  createdAt: number
  attempt: number
  inFlight: boolean
  timer?: ReturnType<typeof setTimeout>
}

const _sentDeliveryAcks = new Map<string, number>()
const _pendingDeliveryAcks = new Map<string, PendingDeliveryAck>()
const ACK_SUCCESS_DEDUP_MS = 5 * 60_000
const ACK_PENDING_TTL_MS = 5 * 60_000
const ACK_RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 30_000, 60_000]

function _pruneDeliveryAcks(now = Date.now()) {
  for (const [key, sentAt] of _sentDeliveryAcks) {
    if (now - sentAt > ACK_SUCCESS_DEDUP_MS) _sentDeliveryAcks.delete(key)
  }
}

function _completeDeliveryAck(entry: PendingDeliveryAck, via: string) {
  if (entry.timer) clearTimeout(entry.timer)
  _pendingDeliveryAcks.delete(entry.key)
  _sentDeliveryAcks.set(entry.key, Date.now())
  debugLogger.debug('APP',
    `ack sent (${via}) for ${entry.originalMsgId.slice(0,16)}`,
    `attempt=${entry.attempt}`)
}

function _scheduleDeliveryAckRetry(entry: PendingDeliveryAck, reason: string) {
  if (!_pendingDeliveryAcks.has(entry.key)) return
  const age = Date.now() - entry.createdAt
  if (age >= ACK_PENDING_TTL_MS) {
    _pendingDeliveryAcks.delete(entry.key)
    debugLogger.warn('APP',
      `ack expired for ${entry.originalMsgId.slice(0,16)}`,
      `attempts=${entry.attempt} age=${age}ms reason=${reason}`)
    return
  }
  const delay = ACK_RETRY_DELAYS_MS[
    Math.min(Math.max(entry.attempt - 1, 0), ACK_RETRY_DELAYS_MS.length - 1)
  ]
  if (entry.timer) clearTimeout(entry.timer)
  entry.timer = setTimeout(() => {
    entry.timer = undefined
    void _attemptDeliveryAck(entry)
  }, delay)
  debugLogger.info('APP',
    `ack queued for retry ${entry.originalMsgId.slice(0,16)}`,
    `attempt=${entry.attempt} delay=${delay}ms reason=${reason}`)
}

async function _attemptDeliveryAck(entry: PendingDeliveryAck) {
  if (entry.inFlight || !_pendingDeliveryAcks.has(entry.key)) return
  entry.inFlight = true
  entry.attempt++
  let failureReason = 'no_ready_route'
  try {
    const peerId = entry.peerId
    const originalMsgId = entry.originalMsgId
  const cap = getPeerCapabilities().get(peerId)
  if (cap?.wifiAware && transportPolicy.isAllowed('aware')) {
    try {
      // WiFi Aware: 内包JSON {type:'ack'} をsealしてチャンク送信
      const sealed = await sealForPeer(peerId, ackPayload(originalMsgId))
      await sendChunkedAwareMessage(
        peerId, sealed, `ak_${Math.random().toString(36).slice(2, 10)}`, { control: true },
      )
      debugLogger.debug('WIFI', `ack sent (aware) for ${originalMsgId.slice(0,16)}`)
      _completeDeliveryAck(entry, 'aware')
      return
    } catch (e) {
      // ACKは制御メッセージなので、Aware失敗後もBLE経路を必ず試す。
      debugLogger.warn('WIFI', `ack send failed (aware) — trying BLE: ${e}`)
    }
  }
    const liveAddresses = transportPolicy.isAllowed('ble')
      ? bleService.getAllDeviceAddressesByPubkey(peerId) : []
    const bleAddr = entry.preferredAddress && liveAddresses.includes(entry.preferredAddress)
      ? entry.preferredAddress : liveAddresses[0]
    if (bleAddr) {
      // BLE: t:'ack' パケット(ネイティブ通知の対象外)
      const sent = await bleMessaging.sendAck(bleAddr, peerId, originalMsgId)
      if (sent) {
        debugLogger.debug('BLE', `ack sent (ble) for ${originalMsgId.slice(0,16)}`)
        _completeDeliveryAck(entry, 'ble')
        return
      }
      failureReason = 'ble_send_failed'
      debugLogger.warn('BLE', `ack send failed (ble) — checking Nostr policy`)
    }
    // BLE-only時にtransportSendへ戻すと、同じ死んだBLE経路を即座にもう一度
    // 試す。Nostrが許可されている時だけNostr優先の統一経路へ渡す。
    if (transportPolicy.isAllowed('nostr')) {
      const ackMid = `ack_${originalMsgId}_${Math.random().toString(36).slice(2, 8)}`
      const via = await transportSend(
        peerId,
        ackPayload(originalMsgId),
        ackMid,
        { allowNostr: true, preferNostr: true, nostrOnlyOnPreferredFailure: true },
      )
      if (via) {
        _completeDeliveryAck(entry, via)
        return
      }
      failureReason = 'nostr_send_failed'
    }
  } catch (e) {
    failureReason = String(e)
    debugLogger.warn('APP', `delivery ACK attempt failed: ${e}`)
  } finally {
    entry.inFlight = false
  }
  _scheduleDeliveryAckRetry(entry, failureReason)
}

function sendDeliveryAck(peerId: string, originalMsgId: string, preferredAddress?: string) {
  const key = `${peerId}:${originalMsgId}`
  _pruneDeliveryAcks()
  if (_sentDeliveryAcks.has(key)) {
    debugLogger.debug('APP', `ack skipped (already delivered) for ${originalMsgId.slice(0,16)}`)
    return
  }
  const existing = _pendingDeliveryAcks.get(key)
  if (existing) {
    if (preferredAddress) existing.preferredAddress = preferredAddress
    debugLogger.debug('APP', `ack already pending for ${originalMsgId.slice(0,16)}`)
    return
  }
  const entry: PendingDeliveryAck = {
    key, peerId, originalMsgId, preferredAddress,
    createdAt: Date.now(), attempt: 0, inFlight: false,
  }
  _pendingDeliveryAcks.set(key, entry)
  void _attemptDeliveryAck(entry)
}

function retryPendingDeliveryAcks(peerId: string, preferredAddress?: string) {
  for (const entry of _pendingDeliveryAcks.values()) {
    if (entry.peerId !== peerId || entry.inFlight) continue
    if (preferredAddress) entry.preferredAddress = preferredAddress
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = undefined
    debugLogger.debug('APP',
      `peer ready — retrying queued ACK ${entry.originalMsgId.slice(0,16)}`)
    void _attemptDeliveryAck(entry)
  }
}

// ── BLE経由チャットメッセージ受信 ──
async function handleBleMessage(msg: { fromPubkey: string; fromDeviceAddress?: string; content: string; ts: number; mid?: string; type?: string; transport?: string; nativeNostrAccount?: string; nativeReceipt?: boolean }) {
  const route = msg.transport === 'nostr' ? 'nostr'
    : msg.transport === 'wifiaware' ? 'aware' : 'ble'
  const importedNostr = route === 'nostr' && !!msg.nativeNostrAccount
  if (importedNostr && msg.nativeNostrAccount !== accountStore.account?.publicKey) return
  if (!importedNostr && !transportPolicy.guard(route, 'receive_message', msg.mid ? `rx:${msg.mid}` : undefined, msg.fromPubkey)) return
  debugLogger.trace('INFO', {
    traceId: msg.mid ? `msg:${msg.mid}` : debugLogger.createTraceId('rx'),
    operation: 'receive_message', stage: 'REMOTE_RECEIVED', transport: route,
    peerPubkey: msg.fromPubkey, messageId: msg.mid,
  })
  // 全トランスポート共通の受信ポリシー境界。保存・通知より先に判定する。
  //
  // 【2026-08-17】ブロック中でも配達ACKだけは返す。
  // 実機ログで、ブロック中に捨てたメッセージが送信側のOutboxに残り続け、
  // ブロック解除の直後にまとめて配達される事象を確認した
  // (11:27:41に遮断 → 11:29:49に到達)。送信側にも最終的に「受信済み」が
  // 返るため、解除されたことが相手に分かってしまう。
  // ACKを返して受け取ったふりをすれば再送ループが止まり、解除後の
  // 流れ込みも起きない。保存・通知・プロフィール更新は一切行わない。
  if ((conversationsStore.blockList as Set<string>).has(msg.fromPubkey)) {
    debugLogger.info('APP', `inbound message from blocked peer discarded`,
      `peer=${msg.fromPubkey.slice(0,16)} via=${msg.transport ?? 'ble'}`)
    // ACK自体やNACK等の制御メッセージには返さない(ACKのACKになるため)
    if (msg.mid && !msg.content.startsWith('{')) {
      void sendDeliveryAck(msg.fromPubkey, msg.mid)
    }
    return
  }
  debugLogger.info('APP', `inbound message from ${msg.fromPubkey.slice(0,16)}`, `via=${msg.transport ?? 'ble'}`)
  // 復号済みコンテンツの内包JSON型ルーティング(全トランスポート共通)
  if (msg.content.startsWith('{')) {
    let parsed: any = null
    try { parsed = JSON.parse(msg.content) } catch { /* ordinary text */ }
    if (parsed && typeof parsed === 'object') {
      // 統一配達ACK
      if (!msg.nativeReceipt && parsed.type === 'ack' && typeof parsed.mid === 'string') {
        // 配達確認が取れたので、awareの遅延失敗によるフォールバックを止める
        // (AWARE_PENDING_TTL_MS延長に伴う二重送信の防止)
        if (await conversationsStore.handleAck(parsed.mid, msg.fromPubkey, accountStore.publicKey)) {
          notifyAwareDelivered(parsed.mid)
        }
        return
      }
      // awareチャンク欠損の再要求(NACK) → キャッシュから該当チャンク再送
      if (!msg.nativeReceipt && parsed.type === 'nack' && typeof parsed.m === 'string' && Array.isArray(parsed.need)) {
        void resendChunks(parsed.m, parsed.need, msg.fromPubkey)
        return
      }
      if (parsed.type === LOCAL_PROFILE_TYPE || ['avatar_req', 'avatar', 'bio_req', 'bio'].includes(parsed.type)) {
        if (route !== 'nostr') await handleLocalProfileControl(msg.fromPubkey, parsed, route)
        return
      }
      if (parsed.type === 'immunechat_retract' && parsed.msgId) {
        const conv = conversationsStore.getOrCreateConversation(msg.fromPubkey)
        const msgs = conversationsStore.getMessages(conv.id)
        const target = msgs.find((m: any) => m.id === parsed.msgId)
        if (target && (target.senderPublicKey ?? target.senderPubkey) === msg.fromPubkey) {
          target.content = '(このメッセージは取り消されました)'
          target.status = 'retracted' as any
          // 直接上書き保存（addMessageは重複チェックでスキップされる可能性があるため）
          await conversationsStore.markRetracted(conv.id, parsed.msgId)
          debugLogger.info('APP', `retract applied: ${parsed.msgId}`)
        }
        return
      }
    }
  }
  const conv = conversationsStore.getOrCreateConversation(msg.fromPubkey)
  // mid がある場合はそれをIDに使用（Nostrとの重複排除）
  // mid がない場合は送信元pubkey+タイムスタンプで安定したIDを生成
  // ※ Math.random()を使うと再送のたびに異なるIDになり重複チェックをすり抜けるため使用しない
  const bleMessageId = msg.mid ?? `ble-${msg.fromPubkey.slice(0, 16)}-${msg.ts}`
  const isNew = await conversationsStore.addMessage(conv.id, {
    id: bleMessageId,
    senderPubkey: msg.fromPubkey,
    senderPublicKey: msg.fromPubkey,
    recipientPubkey: accountStore.account?.publicKey ?? '',
    conversationId: conv.id,
    content: msg.content,
    attachments: [],
    read: false,
    status: 'delivered',
    transport: (msg.transport ?? 'ble') as any,
    createdAt: msg.ts,
  })
  // DB保存（または既存行の確認）が完了してからACKを返す。WebView終了中の
  // ネイティブ受信箱も、このハンドラの正常完了後にだけ削除される。
  debugLogger.info('DIAG', 'delivery_ack_requested_after_save', JSON.stringify({ messageId: debugLogger.diagnosticId(bleMessageId), transport: route, isNew }))
  if (!msg.nativeReceipt && (!importedNostr || transportPolicy.isAllowed('nostr'))) sendDeliveryAck(msg.fromPubkey, bleMessageId, msg.fromDeviceAddress)
  // 重複メッセージ（既存）の場合は通知しない
  const messageId = debugLogger.diagnosticId(bleMessageId)
  if (!isNew) {
    logNotificationDecision(messageId, 'duplicate')
    return
  }
  let notifyHere = !importedNostr
  // The native inbox receives Nostr in every mode that allows the route, so the
  // WebView and native receivers share one notification ledger.
  if (notifyHere && route === 'nostr' && Capacitor.getPlatform() === 'android' &&
      transportPolicy.isAllowed('nostr')) {
    const result = await NativeLocal.claimNostrNotification({
      account: accountStore.publicKey, peer: msg.fromPubkey, mid: bleMessageId, content: msg.content,
    }).catch(() => ({ claimed: true }))
    notifyHere = result.claimed
  }
  // アクティブチャット時: 既読にして通知しない
  if (await viewingChat(msg.fromPubkey, messageId)) {
    logNotificationDecision(messageId, 'active_chat')
    await conversationsStore.markAsRead(conv.id)
  } else if (notifyHere) {
    await sendMessageNotification(msg.fromPubkey, msg.content, messageId)
  }
  debugLogger.trace('SUCCESS', {
    traceId: `msg:${bleMessageId}`, operation: 'receive_message',
    stage: 'REMOTE_PROCESSED', transport: route, peerPubkey: msg.fromPubkey,
    messageId: bleMessageId, outcome: 'success',
  })
}

// ネイティブ側(BleMeshService.kt notificationIdFor)と全く同じアルゴリズム(Javaの
// String.hashCode()相当)で通知IDを計算する。こうしておくことで、WebViewが凍結中でも
// ネイティブ側が先に出す簡易通知と、後からJSが出す表示名つきの通知が「同じ通知」として
// 扱われ、上書き更新される(二重通知を防ぐ)。
function javaStringHashCode(str: string): number {
  let h = 0
  for (let i = 0; i < str.length; i++) {
    h = (Math.imul(31, h) + str.charCodeAt(i)) | 0
  }
  return h
}
function notificationIdFor(pubkey: string): number {
  return javaStringHashCode(pubkey) & 0x7fffffff
}

async function viewingChat(peer: string, messageId?: string) {
  const decisionAt = Date.now()
  const initiallyVisible = document.visibilityState === 'visible' && router.currentRoute.value.params.pubkey === peer
  const [interactive, appActive] = await Promise.all([
    Capacitor.getPlatform() === 'android'
      ? WifiAware.getInteractiveState().then(s => s.interactive).catch(() => null)
      : Promise.resolve(document.visibilityState === 'visible'),
    CapacitorApp.getState().then(s => s.isActive).catch(() => null),
  ])
  const visibility = document.visibilityState
  const sameChat = router.currentRoute.value.path === `/chat/${peer}`
  const viewing = initiallyVisible && visibility === 'visible' && sameChat && interactive === true && appActive === true
  if (messageId) debugLogger.info('DIAG', 'message_notification_context', JSON.stringify({
    messageId, decisionAt, interactive, appActive, visibility, sameChat, viewing,
  }))
  return viewing
}

async function markVisibleChatRead() {
  const peer = router.currentRoute.value.params.pubkey
  if (typeof peer !== 'string' || document.hidden) return
  const conv = conversationsStore.getConversationByPeer(peer)
  if (conv?.unreadCount && await viewingChat(peer)) await conversationsStore.markAsRead(conv.id)
}

// ── ローカル通知送信 ──
function logNotificationDecision(messageId: string | undefined, outcome: string) {
  if (messageId) debugLogger.info('DIAG', 'message_notification', JSON.stringify({ messageId, outcome }))
}

async function sendMessageNotification(fromPubkey: string, content: string, messageId?: string) {
  if (settingsStore.settings.messageNotificationsEnabled === false) {
    logNotificationDecision(messageId, 'disabled')
    return
  }
  // Callers have already checked whether this message needs a notification.
  try {
    const perm = await LocalNotifications.checkPermissions()
    if (perm.display !== 'granted') {
      const req = await LocalNotifications.requestPermissions()
      if (req.display !== 'granted') {
        logNotificationDecision(messageId, 'permission_denied')
        debugLogger.warn('APP', 'sendMessageNotification: permission not granted, skip', `from=${fromPubkey.slice(0,16)}`)
        return
      }
    }
    const contact = conversationsStore.contacts.get(fromPubkey)
    const name = contact?.displayName ?? fromPubkey.slice(0, 12)
    const preview = content.length > 50 ? content.slice(0, 50) + '…' : content
    logNotificationDecision(messageId, 'schedule_requested')
    await LocalNotifications.schedule({
      notifications: [{
        id: notificationIdFor(fromPubkey),
        title: name,
        body: preview,
        channelId: 'messages',
        extra: { pubkey: fromPubkey },
      }]
    })
    logNotificationDecision(messageId, 'scheduled')
    debugLogger.success('APP', `sendMessageNotification: scheduled for ${name}`, `id=${notificationIdFor(fromPubkey)}`)
  } catch (e: any) {
    // ここで失敗を握りつぶすと「通知が来ない」問題の原因究明ができなくなるため必ずログに残す
    logNotificationDecision(messageId, 'error')
    debugLogger.error('APP', 'sendMessageNotification failed', e?.message ?? String(e))
  }
}

const networkRecovery = new NetworkRecoveryGate()
let nostrRecoveryReady = false
let backgroundSince: number | undefined
const SUSPENDED_SOCKET_RESET_MS = 60_000
let outboxRecoveryTimer: ReturnType<typeof setInterval> | undefined
function recoverNostrOutbox(reason: string, force = false) {
  const account = accountStore.account?.publicKey
  const canContinue = () => !recoveryDisposed && nostrRecoveryReady && networkRecovery.connected === true
    && !!account && account === accountStore.account?.publicKey && transportPolicy.isAllowed('nostr')
  if (!canContinue()) return
  void conversationsStore.retryPendingNostr(reason, force, canContinue)
    .catch(() => debugLogger.warn('NOSTR', 'outbox_recovery_failed'))
}
function observeNetwork(connected: boolean) {
  const restored = networkRecovery.observe(connected)
  if (!restored) return
  debugLogger.info('NOSTR', 'network_restored')
  // Sockets opened on the previous network can stay half-open indefinitely.
  nostrService.resetRelays(undefined, 'network_online')
  nostrService.recoverDMs('network_online')
  recoverNostrOutbox('network_online', true)
}
async function readNetworkStatus() {
  const revision = networkRecovery.revision
  try {
    const status = await Network.getStatus()
    if (!recoveryDisposed && revision === networkRecovery.revision) observeNetwork(status.connected)
  } catch { debugLogger.warn('NOSTR', 'network_status_unavailable') }
}
const recoveryListeners: PluginListenerHandle[] = []
let recoveryDisposed = false
function keepRecoveryListener(pending: Promise<PluginListenerHandle>) {
  void pending.then(handle => {
    if (recoveryDisposed) void handle.remove()
    else recoveryListeners.push(handle)
  }).catch(error => debugLogger.warn('NOSTR', 'recovery_listener_failed', String(error)))
}
onUnmounted(() => {
  document.removeEventListener('visibilitychange', markVisibleChatRead)
  recoveryDisposed = true
  if (outboxRecoveryTimer !== undefined) clearInterval(outboxRecoveryTimer)
  recoveryListeners.splice(0).forEach(handle => void handle.remove())
})

onMounted(async () => {
  document.addEventListener('visibilitychange', markVisibleChatRead)
  keepRecoveryListener(CapacitorApp.addListener('appStateChange', ({ isActive }) => {
    if (!isActive) {
      backgroundSince = Date.now()
      return
    }
    void markVisibleChatRead()
    // A WebView frozen in the background never sees its relay sockets close.
    // After a real suspension, reconnect instead of reusing them.
    const suspendedMs = backgroundSince === undefined ? 0 : Date.now() - backgroundSince
    backgroundSince = undefined
    if (suspendedMs >= SUSPENDED_SOCKET_RESET_MS) nostrService.resetRelays(undefined, `app_resume_after_${Math.round(suspendedMs / 1000)}s`)
    nostrService.recoverDMs('app_resume')
    void readNetworkStatus().then(() => recoverNostrOutbox('app_resume'))
    if (nostrRecoveryReady) void refreshContactProfiles('app_resume')
  }))
  keepRecoveryListener(Network.addListener('networkStatusChange', ({ connected }) => {
    observeNetwork(connected)
  }))
  void readNetworkStatus()
  outboxRecoveryTimer = setInterval(() => {
    void conversationsStore.expirePendingMessages().catch(e => debugLogger.warn('APP', 'outbox_expiry_failed', String(e)))
    recoverNostrOutbox('periodic_30s')
    // 15分間隔はrefreshContactProfiles側で制御する。
    if (nostrRecoveryReady && document.visibilityState === 'visible') void refreshContactProfiles('periodic')
  }, 30_000)
  debugLogger.info('DIAG', 'app_mounted', JSON.stringify({ visibility: document.visibilityState }))
  // WiFi Awareのチャンク外装に載る送信者ヒント(先頭8hex)から
  // 完全なpubkeyを引けるようにする。既知ピアを知っているのはここだけ。
  // 前方一致が2件以上ある場合はnullを返す(誤った相手に紐付けないため)。
  registerPeerResolver((hint) => {
    const candidates = new Set<string>()
    for (const k of getPeerCapabilities().keys()) {
      if (k.toLowerCase().startsWith(hint)) candidates.add(k.toLowerCase())
    }
    for (const c of conversationsStore.contacts.values()) {
      if (c.publicKey.toLowerCase().startsWith(hint)) candidates.add(c.publicKey.toLowerCase())
    }
    for (const conv of conversationsStore.conversations.values()) {
      const c2 = conv as { peerPublicKey?: string; peerPubkey?: string }
      const pk = c2.peerPublicKey ?? c2.peerPubkey
      if (pk && pk.toLowerCase().startsWith(hint)) candidates.add(pk.toLowerCase())
    }
    if (candidates.size !== 1) return null
    return [...candidates][0]
  })
  // 機種情報・権限状態をログ先頭に記録（ファイル名スラッグも生成）
  await debugLogger.collectEnvInfo()
  debugLogger.info(
    'APP',
    `Build identity: ${BUILD_INFO.id}`,
    `bleProtocol=${BUILD_INFO.bleProtocol}`,
  )
  await settingsStore.load()
  const policy = transportPolicy.configure(settingsStore.settings.transportMode, 'startup')
  nostrService.setEnabled(policy.enabled.nostr, `startup:${policy.mode}`)
  // Android通知チャンネル作成
  try {
    await LocalNotifications.createChannel({
      id: 'messages', name: t('ui.messages'), importance: 4, sound: 'default',
    })
    await LocalNotifications.createChannel({
      id: 'requests', name: t('ui.connection_request'), importance: 5, sound: 'default',
    })
  } catch { /* iOS / Web は無視 */ }
  await conversationsStore.load()
  const hasAccount = await accountStore.loadAccount()

  // アカウントが既にある場合はすぐに初期化してDiscoveryへ
  if (hasAccount && accountStore.account) {
    await initializeWithAccount(accountStore.account)
    router.replace('/tabs/discovery')
  } else {
    // アカウントなし → OnboardingPage
    router.replace('/onboarding')
  }

  // OnboardingPageでアカウントが作成・インポートされたときにも初期化
  // （初回セットアップ後の遅延BLE起動）
  watch(() => accountStore.account, async (newAcc) => {
    if (newAcc && initializedAccountPubkey !== newAcc.publicKey) {
      debugLogger.info('APP', 'Account became available after mount — initializing transports')
      await initializeWithAccount(newAcc)
      router.replace('/tabs/discovery')
    }
  })
})

// Apply saved settings at mount and after edits; no transport reinitialization
// is needed for notification policy, retention, or a relay-list change.
watch(() => settingsStore.settings.messagePendingHours,
  hours => conversationsStore.setPendingRetention(pendingRetentionMs(hours)), { immediate: true })
watch(() => settingsStore.settings.nostrRelays,
  relays => nostrService.setRelays(relays ?? []), { deep: true, immediate: true })
watch(() => settingsStore.settings.logRetentionDays,
  days => debugLogger.setRetentionDays(days ?? 30), { immediate: true })

// ── アカウント取得後の初期化処理（onMountedと遅延両方から呼ばれる） ──
async function initializeWithAccount(acc: any) {
    if (initializedAccountPubkey === acc.publicKey) return
    initializedAccountPubkey = acc.publicKey
    nostrService.setAccount(acc)
    nostrService.setRelays(settingsStore.settings.nostrRelays ?? [])
    for (const contact of conversationsStore.contacts.values()) {
      nostrService.setContactRelayHints(contact.publicKey, contact.relayHints)
    }

    // ── チャット画面のアクティブ状態を追跡 ──
    window.addEventListener('immunechat:opened', (e: any) => {
      activeChatPubkey.value = e.detail?.pubkey ?? null
      void markVisibleChatRead()
    })
    window.addEventListener('immunechat:closed', (e: any) => {
      if (activeChatPubkey.value === e.detail?.pubkey) activeChatPubkey.value = null
    })

    // アカウント情報をデバッグログに記録（どの端末がどのアカウントか追跡しやすくする）
    debugLogger.logAccountInfo(acc.publicKey, acc.displayName || acc.handle)

    // BLEメッセージングのセットアップ (v3: 表示名等は暗号化ペイロードへ移動)
    bleMessaging.setup(acc.publicKey)
    bleMessaging.attachToBleService()
    // BLE/WiFi Aware 共通E2EE層(NIP-44)の鍵設定 — 2026-07-18導入
    setTransportKeys(acc.publicKey, acc.privateKey)
    const syncLocal = () => accountStore.account?.publicKey !== acc.publicKey ? Promise.resolve() : configureNativeLocal(acc, [
      ...conversationsStore.contacts.keys(),
      ...conversationsStore.followList,
      ...Array.from(conversationsStore.conversations.values()).map(c => c.peerPublicKey ?? c.peerPubkey ?? ''),
    ], [...conversationsStore.blockList], nostrService.dmInboxRelays)
    watch(() => accountStore.account?.publicKey, key => { if (!key) void clearNativeLocal().catch(console.warn) })
    setNativeLocalSync(syncLocal)
    await syncLocal()
    watch(() => [
      [...conversationsStore.contacts.keys()], [...conversationsStore.followList],
      [...conversationsStore.blockList], [...conversationsStore.conversations.keys()],
      transportPolicy.mode.value, settingsStore.settings.nostrRelays,
    ], () => { void syncLocal().catch(e => debugLogger.error('TRANSPORT','native configuration failed',String(e))) }, {deep:true})
    await (WifiAware.addListener as any)('localText', handleBleMessage)
    await (WifiAware.addListener as any)('localAck', async (data: {peerId:string;mid:string}) => {
      await conversationsStore.handleAck(data.mid, data.peerId, acc.publicKey)
    })

    // 全トランスポート失敗時のハンドラ(モジュール単一スロット)。
    // ChatPage表示中はChatPage側が同等の登録で上書きするが動作は同一。
    setTransportFailureHandler((mid: string, dstPubkey: string) => {
      debugLogger.warn('APP', 'all transports failed — marking pending', `mid=${mid.slice(0,16)}`)
      conversationsStore.markSendFailed(mid, dstPubkey)
    })

    // ── BLE初期化・起動（アカウント確定後に一度だけ） ──
    // Note: bleService.initialize()内で権限チェック・リクエストを行う
    if (transportPolicy.isAllowed('ble')) try {
      await bleService.initialize(acc.publicKey, acc.handle, acc.displayName)
      await bleService.start()
      // バックグラウンド継続のためForeground Serviceを起動
      await bleService.startForeground()
    } catch (e: any) {
      debugLogger.error('BLE', 'BLE init failed', e?.message ?? String(e))
      console.warn('BLE init failed:', e)
    } else {
      debugLogger.info('POLICY', 'BLE initialization skipped', `mode=${transportPolicy.snapshot().mode}`)
      await bleService.stop().catch(() => {})
      await bleService.stopForeground().catch(() => {})
    }

    // BLE接続リクエスト受信
    bleMessaging.onConnectRequest = async (req: IncomingBleRequest) => {
      const createdAt = req.createdAt ?? Date.now()
      await handleIncomingRequest({ ...req, transport: 'ble', requestId: req.requestId ?? '',
        createdAt, expiresAt: req.expiresAt ?? createdAt + CONNECTION_TTL })
    }
    // BLE接続応答受信
    bleMessaging.onConnectResponse = handleConnectResponse
    // BLEチャット受信(復号済み)
    bleMessaging.onMessage = handleBleMessage
    // BLE暗号化ACK受信 (v3: ネイティブMSG_ACK廃止に伴う置き換え)
    bleMessaging.onAck = async (_fromPubkey: string, mid: string) => {
      await conversationsStore.handleAck(mid)
    }
    // BLEピア発見時フック（保留キュー + プロフィール同期）
    bleService.onPeerFound = (peer: NearbyBLEPeer) => { handleBlePeerFound(peer) }
    bleService.onPeerLost = (pubkey?: string, address?: string) => {
      if (pubkey && address) removePeerBle(pubkey, address)
    }
    // WebView reload前からネイティブ側でREADYだったピアはpeerFoundが再発火しない。
    // callback登録後にsnapshotを取り直し、保留送信と経路表を復元する。
    await bleService.refreshConnectedPeers()

    // ── 同一アカウント端末間のソーシャル同期 ──
    bleMessaging.onProfileMessage = async (fromPubkey: string, payload: string) => {
      if ((conversationsStore.blockList as Set<string>).has(fromPubkey)) return
      let parsed: unknown
      try { parsed = JSON.parse(payload) } catch { return }
      await handleLocalProfileControl(fromPubkey, parsed, 'ble')
    }
    bleMessaging.onSyncMessage = async (payload: string, fromPubkey: string) => {
      // 同期は同じアカウントの別端末からだけ受ける。復号できるのは「自分宛てに
      // 暗号化された」ことの証明でしかなく、他人もフォロー・ブロック一覧を送れてしまう。
      if (fromPubkey !== accountStore.account?.publicKey) {
        debugLogger.warn('APP', 'Social sync from another account discarded', fromPubkey.slice(0, 16))
        return
      }
      const applied = await conversationsStore.applySyncPayload(payload)
      if (applied) debugLogger.info('APP', 'Social sync received and applied')
    }
    // すべての復号・保存ハンドラを接続した後で、スワイプ終了中にネイティブ側へ
    // 退避された暗号化ペイロードを再配送する。
    await bleService.replayPendingMessages()

    // WiFi Aware診断ログ（WifiAwarePluginからのdiagnosticLogイベント）
    try {
      const { registerPlugin } = await import('@capacitor/core')
      const WifiAwareReg = registerPlugin<any>('WifiAware')
      await WifiAwareReg.addListener('diagnosticLog', (data: any) => {
        const level = data.level ?? 'info'
        const msg = data.msg ?? ''
        const detail = data.detail ?? ''
        if (level === 'error') debugLogger.error('WIFI', msg, detail)
        else if (level === 'warn') debugLogger.warn('WIFI', msg, detail)
        else if (level === 'success') debugLogger.success('WIFI', msg, detail)
        else debugLogger.info('WIFI', msg, detail)
      })
    } catch { /* WiFi Aware未対応端末では無視 */ }
    // WiFi Direct 接続確立時: 保留キューをフラッシュ
    // WiFi Direct無効化（WiFi Awareに移行）
    bleService.onWifiDirectPeerConnected = async (_pubkey: string, _isGroupOwner: boolean) => {}

    // WiFi Direct ファイル受信
    bleService.onFileReceived = async (transferId: string, fileName: string, mimeType: string, base64Data: string) => {
      debugLogger.success('APP', `WD file received: ${fileName} (${base64Data.length} chars base64)`)
      // 送信元pubkeyは現在接続中のピアから推定（将来的にはMETAに含める）
      const wdPeers = conversationsStore.contacts
      // activeChatPubkeyかフォロー中の接続ピアを使用
      const fromPubkey = activeChatPubkey.value ?? ''
      if (!fromPubkey) return
      const conv = conversationsStore.getOrCreateConversation(fromPubkey)
      const dataUri = `data:${mimeType};base64,${base64Data}`
      const fileObj = JSON.stringify({ id: transferId, name: fileName, mimeType, uri: dataUri, size: base64Data.length * 0.75 })
      const prefix = mimeType.startsWith('image/') ? '__IMG__' : '__FILE__'
      await conversationsStore.addMessage(conv.id, {
        id: `wdfile-${transferId}`,
        senderPubkey: fromPubkey,
        senderPublicKey: fromPubkey,
        recipientPubkey: accountStore.account?.publicKey ?? '',
        conversationId: conv.id,
        content: prefix + fileObj,
        attachments: [],
        read: activeChatPubkey.value === fromPubkey,
        status: 'delivered',
        transport: 'wifidirect' as any,
        createdAt: Date.now(),
      })
      if (activeChatPubkey.value !== fromPubkey) {
        await sendMessageNotification(fromPubkey, `📎 ${fileName}`)
      }
    }

    bleService.onFileSendProgress = (transferId: string, sent: number, total: number) => {
      debugLogger.info('APP', `WD file progress: ${transferId} ${Math.round(sent/total*100)}%`)
    }
    bleService.onWifiDirectMessage = (msg: any, fromPubkey: string) => {
      // WiFi Direct → WiFi Aware移行後もフォールバック受信は維持
      if (msg.payload) {
        handleBleMessage({ fromPubkey, content: msg.payload, ts: Date.now() })
      }
    }

    // ── WiFi Aware 初期化（対応機種のみ） ──
    const myPeerId = acc.publicKey

    if (transportPolicy.isAllowed('aware')) try {
      const myPeerId = acc.publicKey
      awareLifecycle?.stop()
      awareLifecycle = new WifiAwareLifecycleController({
        isAllowed: () => transportPolicy.isAllowed('aware'),
        isAvailable: async () => (await WifiAware.isAvailable()).available,
        startSessions: async () => {
          // セッションは待機後に張り直されるので、その時点の名前を使う。
          const current = accountStore.account?.publicKey === myPeerId ? accountStore.account : acc
          await WifiAware.startPublish({
            peerId: myPeerId,
            handle: current.handle,
            displayName: current.displayName,
          })
          await WifiAware.startSubscribe({ peerId: myPeerId })
        },
        onReady: () => {
          wifiAwareReady.value = true
          debugLogger.success('WIFI', 'WiFi Aware started: publish + subscribe')
        },
        onUnavailable: (reason) => {
          wifiAwareReady.value = false
          clearAllWifiAware()
          debugLogger.info('WIFI', `WiFi Aware unavailable: ${reason}`)
        },
        log: message => debugLogger.debug('WIFI', `aware lifecycle: ${message}`),
      })

      // ★ 2026-07-19構造変更: リスナー登録を可用性チェックの「前」に無条件で行う。
      // 以前はavailable分岐の内側だったため、起動直後にNANがunavailableを返すと
      // (実機Xiaomiで発生)、後からセッションを開始できてもイベントを受け取れなかった。
      {

        // ピア発見 → BLEと同じhandleBleMessage経路に流す
        await WifiAware.addListener('peerDiscovered', (data) => {
          if (!transportPolicy.isAllowed('aware')) return
          const peerId = data.peerId ?? ''
          if (!peerId || peerId.startsWith('peer_') || !/^[0-9a-f]{16,}/.test(peerId)) return
          debugLogger.success('WIFI', `peerDiscovered: ${peerId.slice(0,16)}`)
          // Capability マップ更新（WiFi Aware発見済みとして登録）
          updatePeerWifiAware(peerId, true)
          // BLEのpeerFoundと同様にhandleBlePeerFound経由でACKリトライ・プロフィール取得
          void handleBlePeerFound({
            pubkey: peerId,
            deviceAddress: '',
            handle: data.handle ?? '',
            displayName: data.displayName ?? '',
            rssi: 0,
            distanceMeters: 0,
            reachability: 'direct',
            discoveredAt: Date.now(),
            transport: 'wifiaware',  // WiFi Aware経由での発見
          })
          // 保留メッセージの送出はhandleBlePeerFound内のretryAckWaitingが行う
          // (以前はここでも直呼びしており全件が二重送信されていた)
        })
        await WifiAware.addListener('messageReceived', async (data) => {
          debugLogger.info('DIAG', 'bridge_received', JSON.stringify({ transport: 'aware', messageId: debugLogger.diagnosticId(data.mid) }))
          if (!transportPolicy.isAllowed('aware')) return
          if (!data.content) return

          // ── チャンクプロトコルv2 (2026-07-18全面書き換え) ──
          // 旧形式・平文は受理しない(後方互換なし)。v2形式以外はinvalidで破棄。
          const result = ingestAwarePacket(data.content, data.peerId ?? '')
          debugLogger.info('DIAG', 'aware_reassembly', JSON.stringify({ messageId: debugLogger.diagnosticId(result.mid), result: result.kind }))
          if (result.kind === 'partial') return   // チャンク待ち or 重複
          if (result.kind === 'invalid') {
            debugLogger.warn('WIFI', 'non-v2 aware packet — discarded (旧バージョンは非対応)')
            return
          }

          let peerId = data.peerId ?? ''
          const actual = result.content ?? ''
          const mid = result.mid
          // peer_xxx形式の場合はチャンク0のsrc申告値からpeerIdを解決する。
          //
          // 【2026-08-17】ネイティブは peer_1786937696316 のような一時IDを
          // 先に返し、pubkeyの解決は数ミリ秒あとの peerDiscovered で成立する。
          // その間に届いたメッセージはsが無いと解決できず捨てられていた。
          // sは先頭8hexのヒントなので、既知ピアとの前方一致で復元する。
          if (peerId.startsWith('peer_') || !/^[0-9a-f]{16,}/.test(peerId)) {
            const resolved = resolveSrcHint(result.src)
            if (resolved) {
              peerId = resolved
              debugLogger.info('WIFI', `messageReceived: peerId resolved from src → ${peerId.slice(0,16)}`)
            }
          }
          if (!peerId || peerId.startsWith('peer_') || !/^[0-9a-f]{16,}/.test(peerId)) {
            debugLogger.warn('WIFI', `unresolved peerId: ${data.peerId} — dropping message`)
            return
          }

          // ── E2EE復号必須(fail-closed) ──
          // 復号成功=会話鍵を持つ正当な相手であることの認証。src申告値は信じない。
          if (!isSealed(actual)) {
            debugLogger.warn('WIFI', `unsealed aware message from ${peerId.slice(0,16)} — discarded`)
            return
          }
          let plain: string
          try {
            const opened = await openFromPeer(peerId, actual)
            plain = opened.plaintext
            debugLogger.info('DIAG', 'message_decrypted', JSON.stringify({ transport: 'aware', messageId: debugLogger.diagnosticId(mid) }))
          } catch (e) {
            debugLogger.warn('WIFI', `decrypt failed from ${peerId.slice(0,16)} — discarding: ${e}`)
            return
          }

          debugLogger.info('WIFI', `messageReceived from ${peerId.slice(0,16)}`)
          handleBleMessage({ fromPubkey: peerId, content: plain, mid, ts: Date.now(), transport: 'wifiaware' })
        })
        // WiFi Aware TCP ファイル受信
        // ── WiFi Aware TCPファイル転送 (2026-07-18 全面実装) ──
        // fileOffer(file_meta)を受けたら自動承諾してDataPath受信を開始する。
        // ファイル本体は送信側JSがsealForPeerした文字列のバイト列なので、
        // 受信後に復号して通常のメッセージ受信経路(handleBleMessage)に合流する。
        await WifiAware.addListener('fileCancel', async data => {
          if (!transportPolicy.isAllowed('aware')) return
          const { peerId, gid, auth } = data
          if (!conversationsStore.getConversationByPeer(peerId) &&
              !(conversationsStore.followList as Set<string>).has(peerId)) return
          try {
            const key = await getAwareFileKey(peerId, gid)
            if (!await verifyAttachmentCancel(key, gid, peerId, auth)) {
              debugLogger.warn('WIFI_AWARE', `[cancel_auth_rejected] gid=${gid}`)
              return
            }
            const result = await WifiAware.cancelFile({
              gid, peerId, reason: 'cancelled_by_peer', notifyPeer: false,
            })
            debugLogger.info('WIFI_AWARE', `[cancel_received_verified] gid=${gid}`,
              JSON.stringify({ peer: peerId.slice(0, 16), status: result.status }))
            if (result.status === 'complete') return
            await attachmentOffers.cancel(peerId, gid)
            await conversationsStore.updateAttachmentTransfer(gid, {
              transferState: 'cancelled', error: undefined,
            }, 'failed')
          } catch (e: any) {
            debugLogger.warn('WIFI_AWARE', `[cancel_receive_failed] gid=${gid}`, String(e?.message ?? e))
          }
        })

        await WifiAware.addListener('fileNotificationOpened' as any, async (data: any) => {
          const peer = String(data.peerId ?? '')
          if (!/^[0-9a-f]{64}$/.test(peer)) return
          debugLogger.info('WIFI_AWARE', `[file_notification_routed] gid=${data.gid ?? ''}`)
          await router.push(`/chat/${peer}`)
        })
        await WifiAware.addListener('fileOffer' as any, async (data: any) => {
          if (!transportPolicy.isAllowed('aware')) return
          debugLogger.info('WIFI_AWARE', `[offer_ui_received] gid=${data.gid ?? ''}`, JSON.stringify({ expiresAt: data.expiresAt, visibility: document.visibilityState }))
          if (data.expiresAt && Date.now() >= data.expiresAt) { debugLogger.warn('WIFI_AWARE', `[offer_ui_expired] gid=${data.gid ?? ''}`); return }
          const peerId = data.peerId ?? ''
          const gid = data.gid ?? ''
          const messageId = data.messageId ?? `awf_${gid}`
          const size = Number(data.size ?? 0)
          // 受信側が黙ってreturnすると、送信側は永久にawaitし続ける。
          // どの条件で弾いたかを必ず残す。
          if (!gid || !peerId || peerId.startsWith('peer_') || !/^[0-9a-f]{16,}/.test(peerId)) {
            debugLogger.warn('WIFI', 'fileOffer rejected: 送信元を特定できません',
              `gid="${gid}" peerId="${peerId.slice(0, 20)}"`)
            return
          }
          if (size <= 0 || size > 20 * 1024 * 1024) {
            debugLogger.warn('WIFI', `fileOffer rejected: invalid size ${size}B`)
            await WifiAware.rejectFile({ peerId, gid, reason: 'invalid_offer' })
              .catch((e: any) => debugLogger.warn('WIFI', `file reject send failed: ${e?.message ?? e}`))
            return
          }
          if ((conversationsStore.blockList as Set<string>).has(peerId)) {
            debugLogger.warn('WIFI', `fileOffer from blocked ${peerId.slice(0,16)} — rejected`)
            await WifiAware.rejectFile({ peerId, gid, reason: 'blocked' })
              .catch((e: any) => debugLogger.warn('WIFI', `file reject send failed: ${e?.message ?? e}`))
            return
          }
          // テキストを受け入れて会話が成立済みなら、フォロー前でも添付を許可する。
          // 会話もフォローも無い完全な未知相手だけを拒否し、理由を即時返信する。
          const knownConversation = !!conversationsStore.getConversationByPeer(peerId)
          const followed = (conversationsStore.followList as Set<string>).has(peerId)
          if (!followed && !knownConversation) {
            debugLogger.warn('WIFI', `fileOffer from unknown ${peerId.slice(0,16)} — rejected`)
            await WifiAware.rejectFile({ peerId, gid, reason: 'not_followed' })
              .catch((e: any) => debugLogger.warn('WIFI', `file reject send failed: ${e?.message ?? e}`))
            return
          }
          const isAttachment = Number(data.protocolVersion ?? 1) === 2
          if (isAttachment && !attachmentOffers.begin(peerId, gid)) return
          try {
            const psk = await getAwarePsk(peerId)
            if (isAttachment && attachmentOffers.cancelled(peerId, gid)) return
            if (Number(data.protocolVersion ?? 1) === 2) {
              const sha256 = String(data.sha256 ?? '').toLowerCase()
              const fileName = String(data.fileName ?? 'attachment')
              const mimeType = String(data.mimeType ?? 'application/octet-stream')
              if (!/^[0-9a-f]{64}$/.test(sha256)) {
                await WifiAware.rejectFile({ peerId, gid, reason: 'invalid_offer' }).catch(() => {})
                return
              }
              if ((await WifiAware.getFileTransferStatus({ peerId })).busy) {
                await WifiAware.rejectFile({ peerId, gid, reason: 'peer_busy' }).catch(() => {})
                return
              }
              if (attachmentOffers.cancelled(peerId, gid)) return
              const sender = conversationsStore.contacts.get(peerId)
              const decision = await alertController.create({
                header: t('ui.receive_this_file'),
                subHeader: sender?.displayName ?? `@${sender?.handle ?? peerId.slice(0, 12)}`,
                message: `${fileName}\n${(size / 1024).toFixed(size >= 1024 * 1024 ? 0 : 1)} KB`,
                backdropDismiss: false,
                buttons: [
                  { text: t('ui.decline_589a7d'), role: 'cancel' },
                  { text: t('ui.receive'), role: 'confirm', handler: () => { debugLogger.info('WIFI_AWARE', `[offer_accept_clicked] gid=${gid}`) } },
                ],
              })
              debugLogger.info('WIFI_AWARE', `[offer_dialog_present_requested] gid=${gid}`,
                JSON.stringify({ peer: peerId.slice(0, 16), direction: 'incoming', total: size }))
              if (attachmentOffers.cancelled(peerId, gid)) return
              const dismissed = decision.onDidDismiss()
              await decision.present()
              await attachmentOffers.bind(peerId, gid, () => decision.dismiss(undefined, 'remote_cancel'))
              // The sender's handshake also expires. Never leave an orphaned confirmation open.
              const expiry = setTimeout(() => { void decision.dismiss(undefined, 'expired') }, Math.min(45_000, Math.max(0, (data.expiresAt ?? Date.now()+45_000)-Date.now())))
              debugLogger.info('WIFI_AWARE', `[offer_dialog_presented] gid=${gid}`)
              const result = await dismissed
              clearTimeout(expiry)
              attachmentOffers.unbind(peerId, gid)
              debugLogger.info('WIFI_AWARE', `[offer_dialog_dismissed] gid=${gid}`,
                JSON.stringify({ role: result.role ?? 'unknown' }))
              if (attachmentOffers.cancelled(peerId, gid) || result.role === 'remote_cancel') return
              if (result.role !== 'confirm') {
                await WifiAware.rejectFile({ peerId, gid, reason: result.role === 'expired' ? 'offer_expired' : 'user_rejected' }).catch(() => {})
                return
              }
              debugLogger.info('WIFI_AWARE', `[offer_accept_preparing] gid=${gid}`)
              const fileKey = await getAwareFileKey(peerId, gid)
              if (attachmentOffers.cancelled(peerId, gid)) return
              const conv = conversationsStore.getOrCreateConversation(peerId)
              await conversationsStore.addMessage(conv.id, {
                id: messageId,
                senderPubkey: peerId,
                senderPublicKey: peerId,
                recipientPubkey: accountStore.account?.publicKey ?? '',
                recipientPublicKey: accountStore.account?.publicKey ?? '',
                conversationId: conv.id,
                content: `📎 ${fileName}`,
                attachments: [{
                  id: `att_${gid}`, transferId: gid,
                  type: mimeType.startsWith('image/') ? 'image'
                    : mimeType.startsWith('video/') ? 'video' : 'file',
                  localPath: '', fileName, name: fileName, mimeType, size, sha256,
                  transferState: 'accepted', progress: 0,
                }],
                read: activeChatPubkey.value === peerId,
                status: 'sending',
                transport: 'wifiaware',
                createdAt: Date.now(),
              })
              if (attachmentOffers.cancelled(peerId, gid)) {
                await conversationsStore.updateAttachmentTransfer(gid, { transferState: 'cancelled', error: undefined }, 'failed')
                return
              }
              debugLogger.info('WIFI', `attachment accepted: gid=${gid} ${size}B from ${peerId.slice(0,16)}`)
              debugLogger.info('WIFI_AWARE', `[offer_accept_native_call] gid=${gid}`)
              await WifiAware.acceptFile({
                peerId, gid, messageId, psk, expectedSize: size,
                attachmentV2: true, fileName, mimeType, sha256, fileKey,
                srcPubkey: accountStore.account?.publicKey,
              })
              debugLogger.info('WIFI_AWARE', `[offer_accept_native_resolved] gid=${gid}`)
            } else {
              // 旧版の長文/TCPフォールバックは従来どおり自動承認する。
              debugLogger.info('WIFI', `legacy fileOffer accepted: gid=${gid} ${size}B from ${peerId.slice(0,16)}`)
              await WifiAware.acceptFile({ peerId, gid, messageId, psk, expectedSize: size })
            }
          } catch (e: any) {
            debugLogger.warn('WIFI_AWARE', `[offer_accept_failed] gid=${gid}`, String(e?.message ?? e))
            await conversationsStore.updateAttachmentTransfer(gid, {
              transferState: 'failed', error: e?.message ?? String(e),
            }, 'failed')
          } finally {
            if (isAttachment) attachmentOffers.unbind(peerId, gid)
          }
        })

        await WifiAware.addListener('fileReceived', async (data: any) => {
          if (!transportPolicy.isAllowed('aware')) return
          const peerId = data.peerId ?? ''
          const messageId = data.messageId ?? (data.gid ? `awf_${data.gid}` : undefined)
          // ── 入口ログ (2026-08-09 追加) ────────────────────────────
          // ネイティブが fileReceived を出しても、この直後のガードで
          // 黙って return していると「何も起きない」ようにしか見えない。
          // 到達したこと自体を必ず残す。
          debugLogger.debug('WIFI',
            `fileReceived受信 gid=${data.gid} size=${data.size}B peer=${String(peerId).slice(0, 16)}`)
          if (!peerId || peerId.startsWith('peer_') || !/^[0-9a-f]{16,}/.test(peerId)) {
            debugLogger.warn('WIFI',
              `fileReceived: 送信元を特定できず破棄 peerId="${String(peerId).slice(0, 20)}"`)
            return
          }
          debugLogger.success('WIFI', `fileReceived: gid=${data.gid} (${data.size}B) from ${peerId.slice(0,16)}`)
          if (Number(data.protocolVersion ?? 1) === 2) {
            const gid = String(data.gid ?? '')
            const fileName = String(data.fileName ?? 'attachment')
            const mimeType = String(data.mimeType ?? 'application/octet-stream')
            const localPath = String(data.localPath ?? '')
            const sha256 = String(data.sha256 ?? '').toLowerCase()
            if (!localPath || !/^[0-9a-f]{64}$/.test(sha256)) {
              debugLogger.warn('WIFI', `v2 attachment missing verified path/hash — discarded gid=${gid}`)
              return
            }
            const updated = await conversationsStore.updateAttachmentTransfer(gid, {
              localPath,
              contentUri: String(data.contentUri ?? ''),
              fileName,
              name: fileName,
              mimeType,
              size: Number(data.size ?? 0),
              sha256,
              transferState: 'complete',
              progress: 100,
              error: undefined,
            }, 'delivered')
            if (!updated) {
              const conv = conversationsStore.getOrCreateConversation(peerId)
              await conversationsStore.addMessage(conv.id, {
                id: messageId,
                senderPubkey: peerId,
                senderPublicKey: peerId,
                recipientPubkey: accountStore.account?.publicKey ?? '',
                recipientPublicKey: accountStore.account?.publicKey ?? '',
                conversationId: conv.id,
                content: `📎 ${fileName}`,
                attachments: [{
                  id: `att_${gid}`, transferId: gid,
                  type: mimeType.startsWith('image/') ? 'image'
                    : mimeType.startsWith('video/') ? 'video' : 'file',
                  localPath, contentUri: String(data.contentUri ?? ''),
                  fileName, name: fileName, mimeType, size: Number(data.size ?? 0), sha256,
                  transferState: 'complete', progress: 100,
                }],
                read: activeChatPubkey.value === peerId,
                status: 'delivered',
                transport: 'wifiaware',
                createdAt: Date.now(),
              })
            }
            if (activeChatPubkey.value !== peerId) {
              await sendMessageNotification(peerId, `📎 ${fileName}`)
            }
            await conversationsStore.reconcileReceivedFiles().catch(e => debugLogger.warn('APP', 'received_files_reconcile_failed', String(e)))
            debugLogger.success('WIFI', `v2 attachment verified and stored gid=${gid}`)
            return
          }
          // base64 → seal済み文字列 → 復号(fail-closed)
          let sealedStr = ''
          try {
            const binary = atob(String(data.data ?? ''))
            const bytes = new Uint8Array(binary.length)
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
            sealedStr = new TextDecoder().decode(bytes)
          } catch {
            debugLogger.warn('WIFI', 'fileReceived: base64 decode failed — discarded')
            return
          }
          if (!isSealed(sealedStr)) {
            debugLogger.warn('WIFI', 'fileReceived: unsealed payload — discarded')
            return
          }
          let plain: string
          try {
            plain = (await openFromPeer(peerId, sealedStr)).plaintext
          } catch (e) {
            debugLogger.warn('WIFI', `fileReceived: decrypt failed — discarded: ${e}`)
            return
          }
          // 復号結果は送信時のcontent(__IMG__/__FILE__添付 or 長文テキスト)そのもの
          await handleBleMessage({
            fromPubkey: peerId,
            content: plain,
            mid: messageId,
            ts: Date.now(),
            transport: 'wifiaware',
          })
          debugLogger.success('WIFI',
            `fileReceived: メッセージとして取り込み完了 gid=${data.gid} ${plain.length}chars`)
        })

        // WiFi Aware サイレント失敗を検出（ログのみ）
        // BLEリトライは useTransport.sendMessage() が WiFi Aware 失敗時に
        // _peerCapabilities の全BLEアドレスへ並列送信するため、ここでは二重送信にならないよう行わない
        await WifiAware.addListener('messageSendFailed' as any, async (data: any) => {
          const mid = data.mid ?? ''
          const peerId = data.peerId ?? ''
          if (!mid || !peerId) return
          // errorCode と reason をログに記録（Kotlin側が渡している場合）
          const errCode = data.errorCode != null ? `code=${data.errorCode}` : 'code=unknown'
          const errReason = data.reason ? ` reason="${data.reason}"` : ''
          const elapsed = data.elapsedMs != null ? ` elapsed=${data.elapsedMs}ms` : ''
          const session = data.session ? ` session=${data.session}` : ''
          const handles = data.peerHandleCount != null ? ` handles=${data.peerHandleCount}` : ''
          debugLogger.warn('WIFI',
            `messageSendFailed: ${mid.slice(0,16)} to ${peerId.slice(0,8)} ${errCode}${errReason}${elapsed}${session}${handles}`)
          // ── 2026-07-18 修正 ──
          // 以前は「BLE fallback handled by sendMessage()」とログを出すだけで、
          // 実際のフォールバック(useTransportのsetOnSendFailedコールバック)は
          // リスナー未登録のため一度も発火していなかった。モジュールレベルの
          // レジストリ経由で確実に通知する。チャンクID(abc#2)は元IDに復元する。
          const originalMid = mid.includes('#') ? mid.split('#')[0] : mid
          notifyAwareSendFailed(originalMid, peerId)
        })

        // ── ファイル転送の握手進捗 (2026-08-07 追加) ────────────────────
        // 実測で「fileOffer accepted は出るが fileReceived も
        // sent via WiFi Aware TCP も出ない」状態を確認したが、
        // 握手の途中を示すログが一切なく原因を特定できなかった。
        // 各段階をdebugLoggerへ流し、両端末のログを突き合わせられるようにする。
        // 正常時の遷移:
        //   [受信] accept_start → file_accept_sent → net_available
        //          → caps_waiting_port(数回) → datapath_up
        //   [送信] file_accept_received → responder_listening
        //          → responder_datapath_up → tcp_accepted
        await WifiAware.addListener('fileSent', async (data: any) => {
          if (Number(data?.protocolVersion ?? 1) !== 2) return
          debugLogger.info('WIFI_AWARE', `[file_sent_event_received] gid=${data.gid ?? ''}`,
            JSON.stringify({ peer: String(data.peerId ?? '').slice(0, 16), direction: 'outgoing', total: data.size }))
          await conversationsStore.updateAttachmentTransfer(String(data.gid ?? ''), {
            transferState: 'complete', progress: 100, error: undefined,
          }, 'sent')
        })

        await WifiAware.addListener('fileError', async (data: any) => {
          const gid = String(data?.gid ?? '')
          if (!gid) return
          debugLogger.info('WIFI_AWARE', `[file_error_event_received] gid=${gid}`,
            JSON.stringify({ peer: String(data.peerId ?? '').slice(0, 16) }))
          await conversationsStore.updateAttachmentTransfer(gid, {
            transferState: /cancel/i.test(String(data?.error ?? '')) ? 'cancelled' : 'failed',
            error: /cancel/i.test(String(data?.error ?? '')) ? undefined : String(data?.error ?? 'transfer failed'),
          }, 'failed')
        })

        // 計測専用イベント。fileProgressに混ぜると診断名がUI状態を変更してしまう。
        await WifiAware.addListener('fileDiagnostic', data => {
          debugLogger.info('WIFI_AWARE', `[${data.stage}] gid=${data.gid}`,
            JSON.stringify({ peer: data.peerId.slice(0, 16), direction: data.direction,
              nativeTs: data.nativeTs, nativeElapsedMs: data.nativeElapsedMs,
              detail: data.detail }))
        })

        await WifiAware.addListener('fileProgress', async (data: any) => {
          const gid = String(data?.gid ?? '')
          debugLogger.info('WIFI_AWARE', `[${data?.stage ?? '?'}] gid=${gid}`,
            `${data?.detail ?? ''} peer=${(data?.peerId ?? '').slice(0, 16)}` +
            ` transferred=${data?.transferred ?? 'unknown'} total=${data?.total ?? 'unknown'}`)
          const transferId = String(data?.gid ?? '')
          if (!transferId) return
          const stage = String(data?.stage ?? '')
          const total = Number(data?.total ?? 0)
          const transferred = Number(data?.transferred ?? 0)
          const progress = total > 0
            ? Math.max(0, Math.min(99, Math.round(transferred / total * 100)))
            : undefined
          const transferState = stage === 'transferring' ? 'transferring'
            : stage.includes('accept') || stage.includes('datapath') || stage.includes('tcp_')
              ? 'accepted' : undefined
          // Metadata callbacks may arrive after authenticated consent; never restore 'offered' here.
          if (transferState) {
            await conversationsStore.updateAttachmentTransfer(transferId, {
              transferState, ...(progress == null ? {} : { progress }),
            })
          }
        })

        // ── ピアのPeerHandleが尽きた (2026-08-07 追加) ──────────────────
        // ネイティブ側で送信先ハンドルが無くなった時に飛ぶ。
        // ここでcapabilityマップを落とさないと、JSは peerAware=true のまま
        // 毎回WiFi Awareを選び、ネイティブが即"Peer not found"を返す、という
        // 無駄な巡回(aware即失敗 → BLE失敗 → Nostr)を延々と繰り返す。
        await WifiAware.addListener('peerHandleLost', (data: any) => {
          const peerId = data?.peerId ?? ''
          if (!peerId) return
          debugLogger.warn('WIFI', `peerHandleLost: ${peerId.slice(0, 16)} — capabilityをリセット`)
          updatePeerWifiAware(peerId, false)
        })

        // Android公式仕様どおり、可用性変更時は既存Session/PeerHandleを
        // 無効として扱う。trueへ戻った通知を受けた時だけ、App.vueの
        // 単一状態機械がPublish+Subscribeを張り直す。
        await WifiAware.addListener('availabilityChanged', (data) => {
          debugLogger.info('WIFI', `availabilityChanged: ${data.available}`,
            data.reason ?? '')
          awareLifecycle?.availabilityChanged(data.available)
        })

        await WifiAware.addListener('sessionTerminated', () => {
          if (!transportPolicy.isAllowed('aware')) return
          debugLogger.warn('WIFI', 'session terminated — scheduling owned recovery')
          awareLifecycle?.sessionTerminated()
        })
      }

      // リスナー登録後に初回確認する。起動直後の一時的なunavailableは
      // 2→5→10→20→30秒（以後30秒）の単一タイマーで自動回復する。
      await awareLifecycle.start()

      // ── 再発見ウォッチドッグ: 無効化 (2026-08-08) ──────────────────
      // 2026-08-07に「片側だけアプリ再起動すると再会できない」問題の対策として
      // 45秒周期でsubscribeを張り直す処理を入れたが、実測(2026-08-08 08:33〜08:36)で
      // 明確に逆効果であることが判明したため撤去した。
      //
      // 【なぜ逆効果だったか】
      //  1. NANのサービス発見自体に数秒〜数十秒かかる。45秒周期で張り直すと
      //     発見が完了する前に次の再起動が来て、永久に完了しない。
      //  2. 両端末が独立したタイマーで動くためタイミングがずれる。
      //     片方がsubscribeした瞬間にもう片方が破棄する噛み合わせが続く。
      //
      // 実測:
      //   [Pixel]  08:34:39 (1/6) → 08:35:24 (2/6) → 08:36:09 (3/6)
      //   [Xiaomi] 08:33:28 (1/6) → 08:33:42 (2/6) → … → 08:35:57 (5/6)
      //   この3分間、両端末とも peerDiscovered が一度も出なかった。
      //   さらにWiFi Awareピアが0のままなのでNostrへフォールバックし続け、
      //   隣に置いた端末を見つけられない状態が続いた。
      //
      // 元々の症状(片側だけ再起動)は、放置しても通常のNAN発見で1〜2分あれば
      // 回復することが確認できている(2026-08-07テストA)。
      // 害が確実で効果が不確実な処理なので、入れない方がよい。
      //
      // 将来また必要になった場合の注意点:
      //  - 周期は最低でも5分以上空ける(発見の完了を待てる長さ)
      //  - 転送中(outgoingFiles/incomingFiles)はスキップする
      //  - 両端末のタイミングを揃える仕組みが無いと、非同期な張り直しは
      //    かえって発見を妨げる
    } catch (e: any) {
      debugLogger.warn('WIFI', 'WiFi Aware init failed', e?.message ?? String(e))
    } else {
      wifiAwareReady.value = false
      clearAllWifiAware()
      await WifiAware.stopSession().catch(() => {})
      debugLogger.info('POLICY', 'WiFi Aware initialization skipped', `mode=${transportPolicy.snapshot().mode}`)
    }

    await startLocalEventPump()

    // Nostr接続リクエスト受信
    nostrService.onConnectRequest = async (fromPubkey: string, payload: ConnectRequestPayload) => {
      if (!transportPolicy.isAllowed('nostr')) return
      const createdAt = payload.createdAt ?? Date.now()
      await handleIncomingRequest({
        fromPubkey,
        displayName: payload.displayName,
        handle: payload.handle,
        avatarUri: payload.avatarUri,
        transport: 'nostr',
        requestId: payload.requestId ?? '',
        createdAt,
        expiresAt: payload.expiresAt ?? createdAt + CONNECTION_TTL,
      })
    }
    // Nostr接続応答受信
    nostrService.onConnectResponse = handleConnectResponse
    await restoreConnectionRequest()

    // Nostr DM受信
    if (transportPolicy.isAllowed('nostr')) nostrService.subscribeDMs(
      Math.floor((Date.now() - 7 * 24 * 60 * 60 * 1000) / 1000),
      async (event, plaintext) => {
        if (!transportPolicy.isAllowed('nostr')) return
        // _mid が埋め込まれている場合は展開（BLE同時送信との重複排除）
        const logical = unpackNostrMessage(event, plaintext)
        const finalContent = logical.content
        const canonicalId = logical.id
        const isMedia = finalContent.startsWith('__IMG__') || finalContent.startsWith('__FILE__')
        debugLogger.success('NOSTR', `DM received from ${event.pubkey.slice(0,16)}`,
          `size=${finalContent.length}B media=${isMedia}`)
        // BLE/Awareと同じ入口へ合流させ、ブロック・重複排除・ACK・通知を
        // 全トランスポートで同じ順序にする。
        await handleBleMessage({
          fromPubkey: event.pubkey,
          content: finalContent,
          mid: canonicalId,
          ts: logical.createdAt,
          transport: 'nostr',
        })
      },
    )

    nostrRecoveryReady = true
    await readNetworkStatus()
    recoverNostrOutbox('startup', true)

    // プロフィールとNIP-17 Inboxリレーを再公開（失敗しても続行）
    if (transportPolicy.isAllowed('nostr')) {
      nostrService.publishProfile().catch(() => {})
      nostrService.publishDmRelayList().catch(() => {})
      void refreshContactProfiles('startup')
    }
}

</script>

<style scoped>
.request-info {
  display: flex; flex-direction: column; align-items: center;
  padding: 1rem 0 1.5rem; gap: 0.3rem; text-align: center;
}
.modal-body { --padding-bottom: calc(var(--ion-safe-area-bottom, 0px) + 16px); }
.request-avatar { width: 80px; height: 80px; margin-bottom: 0.5rem; }
.request-info h2 { margin: 0; font-size: 1.3rem; font-weight: 700; }
.request-info p { margin: 0; color: var(--ion-color-medium); }
.pub-key { font-size: 0.7rem; font-family: monospace; }
.request-desc { font-size: 0.85rem; margin-top: 0.5rem !important; }
.avatar-ph {
  width: 80px; height: 80px;
  display: flex; align-items: center; justify-content: center;
  background: var(--ion-color-primary); color: black;
  font-size: 2rem; font-weight: 700; border-radius: 50%;
}
.request-actions { display: flex; flex-direction: column; gap: 8px; }
</style>



