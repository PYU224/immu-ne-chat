<template>
  <ion-app>
    <ion-router-outlet />

    <!-- 接続リクエスト受信ダイアログ（Nostr/BLE共通） -->
    <ion-modal
      :is-open="showConnectDialog"
      :initial-breakpoint="0.72"
      :breakpoints="[0, 0.72]"
      handle-behavior="cycle"
      @didDismiss="showConnectDialog = false"
    >
      <ion-header>
        <ion-toolbar>
          <ion-title>接続リクエスト</ion-title>
        </ion-toolbar>
      </ion-header>
      <ion-content class="ion-padding modal-body" v-if="incomingRequest">
        <div class="request-info">
          <ion-avatar class="request-avatar">
            <img v-if="incomingRequest.avatarUri" :src="incomingRequest.avatarUri" />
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
            <ion-label>{{ incomingRequest.transport === 'ble' ? 'BLE経由' : 'Nostr経由' }}</ion-label>
          </ion-chip>
          <p class="request-desc">この人からの接続リクエストです。承認するとメッセージのやり取りができます。</p>
        </div>
        <div class="request-actions">
          <ion-button expand="block" color="success" @click="acceptRequest">承認する</ion-button>
          <ion-button expand="block" fill="outline" color="danger" @click="rejectRequest">拒否する</ion-button>
          <!-- ナビゲーションバー分の余白（safe-area対応） -->
          <div style="height: env(safe-area-inset-bottom, 16px); min-height: 16px;"></div>
        </div>
      </ion-content>
    </ion-modal>
  </ion-app>
</template>

<script setup lang="ts">
import {
  IonApp, IonRouterOutlet, IonModal, IonHeader, IonToolbar, IonTitle,
  IonContent, IonAvatar, IonButton, IonChip, IonIcon, IonLabel,
  toastController,
} from '@ionic/vue'
import { bluetoothOutline, globeOutline } from 'ionicons/icons'
import { onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useAccountStore } from '@/stores/account'
import { useSettingsStore } from '@/stores/settings'
import { useConversationsStore } from '@/stores/conversations'
import { nostrService, type ConnectRequestPayload } from '@/services/nostrService'
import { LocalNotifications } from '@capacitor/local-notifications'
import { bleService, type NearbyBLEPeer } from '@/services/bleService'
import { bleMessaging, type IncomingBleRequest } from '@/services/bleMessaging'
import { debugLogger } from '@/services/debugLogger'
import { WifiAware } from '@/plugins/WifiAware'
import { updatePeerWifiAware, updatePeerBle, removePeerBle, clearAllWifiAware } from '@/composables/useTransport'

const router = useRouter()
const accountStore = useAccountStore()
const settingsStore = useSettingsStore()
const conversationsStore = useConversationsStore()

interface IncomingRequestState {
  fromPubkey: string
  fromDeviceAddress?: string   // BLEの場合のみ
  displayName: string
  handle: string
  avatarUri?: string
  transport: 'nostr' | 'ble'
}

const showConnectDialog = ref(false)
const activeChatPubkey = ref<string | null>(null)
const incomingRequest = ref<IncomingRequestState | null>(null)

// ── 承認 ──
async function acceptRequest() {
  if (!incomingRequest.value) return
  try {
    const req = incomingRequest.value
    if (req.transport === 'ble' && req.fromDeviceAddress) {
      // BLE経由で承認を返す
      await bleMessaging.sendConnectAccept(req.fromDeviceAddress, req.fromPubkey)
      // BLEアドレスをpeerCapabilitiesに登録（承認後すぐに送信できるようにする）
      updatePeerBle(req.fromPubkey, req.fromDeviceAddress)
      debugLogger.success('APP', `BLE accept sent to ${req.handle}`)
    } else {
      // Nostr経由
      await nostrService.sendConnectionResponse(req.fromPubkey, true)
    }
    await conversationsStore.saveContact({
      publicKey: req.fromPubkey,
      handle: req.handle,
      displayName: req.displayName,
      avatarUri: req.avatarUri,
      following: true,
      blocked: false,
    })
    await conversationsStore.follow(req.fromPubkey)
    // フォロー成立 → 会話を自動作成（チャットルーム即時開設）
    conversationsStore.getOrCreateConversation(req.fromPubkey)
    showConnectDialog.value = false
    debugLogger.success('APP', `acceptRequest: conversation created, navigating to chat with ${req.handle}`)
    router.push(`/chat/${req.fromPubkey}`)
    ;(await toastController.create({
      message: `${req.displayName} と繋がりました！チャットを始めましょう`,
      duration: 3000, color: 'success', position: 'top',
    })).present()
  } catch (e: any) {
    debugLogger.error('APP', 'acceptRequest failed', e?.message)
    showConnectDialog.value = false
  }
}

// ── 拒否 ──
async function rejectRequest() {
  if (!incomingRequest.value) return
  try {
    const req = incomingRequest.value
    if (req.transport === 'ble' && req.fromDeviceAddress) {
      await bleMessaging.sendConnectDecline(req.fromDeviceAddress, req.fromPubkey)
    } else {
      await nostrService.sendConnectionResponse(req.fromPubkey, false)
    }
  } catch { }
  showConnectDialog.value = false
}

// ── 接続リクエスト受信ハンドラ（共通） ──
function handleIncomingRequest(req: IncomingRequestState) {
  if (settingsStore.settings.connectionNotificationsEnabled === false) return
  incomingRequest.value = req
  showConnectDialog.value = true
  debugLogger.info('APP', `Incoming connect request from ${req.handle}`, `transport=${req.transport}`)
}

// ── 接続応答受信ハンドラ（共通） ──
async function handleConnectResponse(fromPubkey: string, accepted: boolean) {
  const contact = conversationsStore.contacts.get(fromPubkey)
  const name = contact?.displayName ?? fromPubkey.slice(0, 12)
  ;(await toastController.create({
    message: accepted
      ? `${name} があなたの接続リクエストを承認しました`
      : `${name} があなたの接続リクエストを拒否しました`,
    duration: 3000, color: accepted ? 'success' : 'medium', position: 'top',
  })).present()
  if (accepted) {
    await conversationsStore.follow(fromPubkey)
    // 承認された → 会話を自動作成（チャットルーム即時開設）
    conversationsStore.getOrCreateConversation(fromPubkey)
    debugLogger.success('APP', `handleConnectResponse: conversation created, navigating to chat ${fromPubkey.slice(0,16)}`)
    router.push(`/chat/${fromPubkey}`)
  }
}

// peerFoundデバウンス: 同一ピアは10秒以内の再発火を無視（GATT輻輳防止）
const peerFoundDebounce = new Map<string, number>()
const PEER_FOUND_DEBOUNCE_MS = 10_000

// ── BLEピア発見時: 保留キューをフラッシュ + プロフィール同期 ──
// 最後に同期した時刻（pubkey→ts）
const lastSyncSent = new Map<string, number>()

async function handleBlePeerFound(peer: NearbyBLEPeer) {
  if (!peer.pubkey) return
  // デバウンス: 同一ピアを10秒以内に複数回発火してもACKリトライは1回だけ実行
  const now = Date.now()
  const lastSeen = peerFoundDebounce.get(peer.pubkey) ?? 0
  if (now - lastSeen < PEER_FOUND_DEBOUNCE_MS) return
  peerFoundDebounce.set(peer.pubkey, now)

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
  // プロフィール更新（BLEビーコンに含まれる情報で上書き）
  if (peer.displayName || peer.handle) {
    const existing = conversationsStore.contacts.get(peer.pubkey)
    await conversationsStore.saveContact({
      publicKey: peer.pubkey,
      handle: peer.handle ?? existing?.handle ?? '',
      displayName: peer.displayName ?? existing?.displayName ?? peer.pubkey.slice(0, 12),
      avatarUri: peer.avatar ?? existing?.avatarUri,
      following: existing?.following ?? false,
      blocked: existing?.blocked ?? false,
    })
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
  // Capability マップ更新（BLEアドレスを登録）
  if (peer.deviceAddress) updatePeerBle(peer.pubkey, peer.deviceAddress)
  // 保留キューにこの相手へのメッセージがあれば送信
  await conversationsStore.flushPendingQueue(peer.pubkey)
  await conversationsStore.retryAckWaiting(peer.pubkey)
}

// WiFi Aware用ACK送信ヘルパー。BLEはネイティブ側(BleMeshService.kt sendAck)が
// 自動でACKを返すが、WiFi Awareには同等のネイティブ機構が無いため、JS側で
// 同じ役割(受信確認をチャンネルパケット形式で送り返す)を担う。
async function sendWifiAwareAck(peerId: string, originalMsgId: string) {
  try {
    const ackMid = crypto.randomUUID()
    const ackEnvelope = {
      _mid: ackMid, _via: 'aware', _src: accountStore.account?.publicKey ?? '',
      _i: 0, _t: 1,
      content: JSON.stringify({ type: 'wifiaware_ack', mid: originalMsgId }),
    }
    await WifiAware.sendMessage({ peerId, data: JSON.stringify(ackEnvelope), mid: ackMid })
    debugLogger.debug('WIFI', `wifiaware_ack sent for ${originalMsgId.slice(0,16)}`)
  } catch (e) {
    debugLogger.warn('WIFI', `sendWifiAwareAck failed: ${e}`)
  }
}

// ── BLE経由チャットメッセージ受信 ──
async function handleBleMessage(msg: { fromPubkey: string; content: string; ts: number; mid?: string; type?: string; transport?: string }) {
  debugLogger.info('APP', `BLE chat message from ${msg.fromPubkey.slice(0,16)}`)
  // MSG_ACK: BLE配達確認
  if (msg.type === 'msg_ack') {
    await conversationsStore.handleAck(msg.content)  // contentにoriginal msgIdが入っている
    return
  }
  // ※ wd_invite は bleMessaging.onWdInvite で処理済み。ここには届かない。
  // 取り消し通知 / WiFi Aware ACK の処理
  if (msg.content.startsWith('{')) {
    try {
      const parsed = JSON.parse(msg.content)
      // WiFi Aware用ACK: BLEはネイティブ側でsendAckするが、WiFi Awareには
      // 同等のネイティブ機構が無いためJS側で同じ役割を担う
      if (parsed.type === 'wifiaware_ack' && parsed.mid) {
        await conversationsStore.handleAck(parsed.mid)
        return
      }
      if (parsed.type === 'immunechat_retract' && parsed.msgId) {
        const conv = conversationsStore.getOrCreateConversation(msg.fromPubkey)
        const msgs = conversationsStore.getMessages(conv.id)
        const target = msgs.find((m: any) => m.id === parsed.msgId)
        if (target) {
          target.content = '(このメッセージは取り消されました)'
          target.status = 'retracted' as any
          // 直接上書き保存（addMessageは重複チェックでスキップされる可能性があるため）
          await conversationsStore.markRetracted(conv.id, parsed.msgId)
          debugLogger.info('APP', `retract applied: ${parsed.msgId}`)
        }
        return
      }
    } catch { /* 通常メッセージ */ }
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
  // 重複メッセージ（既存）の場合は通知しない
  if (!isNew) return
  // WiFi Aware経由の新規メッセージにはこちらからACKを返す(BLEはネイティブ側が自動送信)
  if (msg.transport === 'wifiaware') {
    void sendWifiAwareAck(msg.fromPubkey, bleMessageId)
  }
  // アクティブチャット時: 既読にして通知しない
  if (activeChatPubkey.value === msg.fromPubkey) {
    await conversationsStore.markAsRead(conv.id)
  } else {
    await sendMessageNotification(msg.fromPubkey, msg.content)
  }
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

// ── ローカル通知送信 ──
async function sendMessageNotification(fromPubkey: string, content: string) {
  if (settingsStore.settings.messageNotificationsEnabled === false) return
  // 現在そのユーザーのチャット画面を開いているなら通知しない
  if (activeChatPubkey.value === fromPubkey) return
  try {
    const perm = await LocalNotifications.checkPermissions()
    if (perm.display !== 'granted') {
      const req = await LocalNotifications.requestPermissions()
      if (req.display !== 'granted') {
        debugLogger.warn('APP', 'sendMessageNotification: permission not granted, skip', `from=${fromPubkey.slice(0,16)}`)
        return
      }
    }
    const contact = conversationsStore.contacts.get(fromPubkey)
    const name = contact?.displayName ?? fromPubkey.slice(0, 12)
    const preview = content.length > 50 ? content.slice(0, 50) + '…' : content
    await LocalNotifications.schedule({
      notifications: [{
        id: notificationIdFor(fromPubkey),
        title: name,
        body: preview,
        channelId: 'messages',
        extra: { pubkey: fromPubkey },
      }]
    })
    debugLogger.success('APP', `sendMessageNotification: scheduled for ${name}`, `id=${notificationIdFor(fromPubkey)}`)
  } catch (e: any) {
    // ここで失敗を握りつぶすと「通知が来ない」問題の原因究明ができなくなるため必ずログに残す
    debugLogger.error('APP', 'sendMessageNotification failed', e?.message ?? String(e))
  }
}

onMounted(async () => {
  // 機種情報・権限状態をログ先頭に記録（ファイル名スラッグも生成）
  await debugLogger.collectEnvInfo()
  await settingsStore.load()
  // Android通知チャンネル作成
  try {
    await LocalNotifications.createChannel({
      id: 'messages', name: 'メッセージ', importance: 4, sound: 'default',
    })
    await LocalNotifications.createChannel({
      id: 'requests', name: '接続リクエスト', importance: 5, sound: 'default',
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
    if (newAcc && !bleService.isReady()) {
      debugLogger.info('APP', 'Account became available after mount — initializing BLE')
      await initializeWithAccount(newAcc)
      router.replace('/tabs/discovery')
    }
  })
})

// ── アカウント取得後の初期化処理（onMountedと遅延両方から呼ばれる） ──
async function initializeWithAccount(acc: any) {
    nostrService.setAccount(acc)
    nostrService.setRelays(settingsStore.settings.nostrRelays ?? [])

    // ── チャット画面のアクティブ状態を追跡 ──
    window.addEventListener('immunechat:opened', (e: any) => {
      activeChatPubkey.value = e.detail?.pubkey ?? null
    })
    window.addEventListener('immunechat:closed', (e: any) => {
      if (activeChatPubkey.value === e.detail?.pubkey) activeChatPubkey.value = null
    })

    // アカウント情報をデバッグログに記録（どの端末がどのアカウントか追跡しやすくする）
    debugLogger.logAccountInfo(acc.publicKey, acc.displayName || acc.handle)

    // BLEメッセージングのセットアップ
    bleMessaging.setup(acc.publicKey, acc.displayName, acc.handle, acc.privateKey)
    bleMessaging.attachToBleService()

    // ── BLE初期化・起動（アカウント確定後に一度だけ） ──
    // Note: bleService.initialize()内で権限チェック・リクエストを行う
    try {
      await bleService.initialize(acc.publicKey, acc.handle, acc.displayName)
      await bleService.start()
      // バックグラウンド継続のためForeground Serviceを起動
      await bleService.startForeground()
    } catch (e: any) {
      debugLogger.error('BLE', 'BLE init failed', e?.message ?? String(e))
      console.warn('BLE init failed:', e)
    }

    // BLE接続リクエスト受信
    bleMessaging.onConnectRequest = (req: IncomingBleRequest) => {
      handleIncomingRequest({ ...req, transport: 'ble' })
    }
    // BLE接続応答受信
    bleMessaging.onConnectResponse = handleConnectResponse
    // BLEチャット受信
    bleMessaging.onMessage = handleBleMessage
    // WiFi Direct 招待受信: BLE経由でWDアドレスを受け取りP2P接続を開始
    // WiFi Direct無効化（WiFi Awareに移行済み）
    bleMessaging.onWdInvite = () => {}
    // BLEピア発見時フック（保留キュー + プロフィール同期）
    bleService.onPeerFound = (peer: NearbyBLEPeer) => { handleBlePeerFound(peer) }
    bleService.onPeerLost = (pubkey?: string, address?: string) => {
      if (pubkey && address) removePeerBle(pubkey, address)
    }

    // ── 同一アカウント端末間のソーシャル同期 ──
    bleMessaging.onSyncMessage = async (payload: string) => {
      const applied = await conversationsStore.applySyncPayload(payload)
      if (applied) debugLogger.info('APP', 'Social sync received and applied')
    }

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

    // 保留メッセージの保持時間を設定値から適用する。
    // 以前はWiFi Aware初期化ブロックの中にあり、WiFi Aware非対応機や
    // 初期化に失敗した場合に設定が一切反映されないバグがあったため、ここに移動して
    // トランスポートの対応状況に関わらず必ず適用されるようにする。
    // また、messagePendingHours === null (「無期限」) は仕様上「ずっと保持する」の意味だが、
    // 以前のコードは誤って 0ms (「保留しない」) に変換してしまっていたため修正した。
    // Infinityを使うとPreferencesへの保存時にJSON.stringifyでnullになり期限切れ扱いされて
    // しまうため、JSONに安全な大きな有限値(Number.MAX_SAFE_INTEGER)を「実質無期限」として使う。
    const pendingH = settingsStore.settings.messagePendingHours
    const pendingMs = pendingH === null ? Number.MAX_SAFE_INTEGER : (pendingH ?? 24) * 3600000
    conversationsStore.setPendingRetention(pendingMs)

    try {
      const awaResult = await WifiAware.isAvailable()
      if (awaResult.available) {
        const myPeerId = acc.publicKey
        // Publish（他のSubscriberが自分を発見できる）
        await WifiAware.startPublish({ peerId: myPeerId })
        // Subscribe（他のPublisherを自分が発見する）
        await WifiAware.startSubscribe({ peerId: myPeerId })
        debugLogger.success('WIFI', 'WiFi Aware started: publish + subscribe')

        // ピア発見 → BLEと同じhandleBleMessage経路に流す
        await WifiAware.addListener('peerDiscovered', (data) => {
          const peerId = data.peerId ?? ''
          if (!peerId || peerId.startsWith('peer_') || !/^[0-9a-f]{16,}/.test(peerId)) return
          debugLogger.success('WIFI', `peerDiscovered: ${peerId.slice(0,16)}`)
          // Capability マップ更新（WiFi Aware発見済みとして登録）
          updatePeerWifiAware(peerId, true)
          // BLEのpeerFoundと同様にhandleBlePeerFound経由でACKリトライ・プロフィール取得
          handleBlePeerFound({
            pubkey: peerId,
            deviceAddress: '',
            handle: '',
            displayName: '',
            rssi: 0,
            distanceMeters: 0,
            reachability: 'direct',
            discoveredAt: Date.now(),
            transport: 'wifiaware',  // WiFi Aware経由での発見
          })
          // WiFi Aware接続確立 → 保留メッセージを即送信
          conversationsStore.flushPendingQueue(peerId)
        })
        await WifiAware.addListener('messageReceived', (data) => {
          let peerId = data.peerId ?? ''
          if (!data.content) return

          // ChunkPacketのJSONをパースして実際のcontentを取り出す
          let actualContent = data.content
          let mid: string | undefined
          try {
            const pkt = JSON.parse(data.content)
            // _mid/_i/_t/_via があればChunkPacket形式
            if (pkt && '_mid' in pkt && 'content' in pkt) {
              actualContent = pkt.content  // 実際のメッセージ本文
              mid = pkt._mid               // midを取り出して重複排除に使う

              // peer_xxx形式の場合は_srcからpeerIdを解決
              if (peerId.startsWith('peer_') || !/^[0-9a-f]{16,}/.test(peerId)) {
                const src = pkt._src ?? ''
                if (src && /^[0-9a-f]{16,}/.test(src)) {
                  peerId = src
                  debugLogger.info('WIFI', `messageReceived: peerId resolved from _src → ${peerId.slice(0,16)}`)
                } else {
                  debugLogger.warn('WIFI', `unresolved peerId: ${data.peerId} — dropping message`)
                  return
                }
              }
            }
          } catch {
            // JSONでなければそのまま使う（後方互換）
          }

          // peerIdが未解決のままなら破棄
          if (!peerId || peerId.startsWith('peer_') || !/^[0-9a-f]{16,}/.test(peerId)) {
            debugLogger.warn('WIFI', `unresolved peerId: ${data.peerId} — dropping message`)
            return
          }

          debugLogger.info('WIFI', `messageReceived from ${peerId.slice(0,16)}`)
          handleBleMessage({ fromPubkey: peerId, content: actualContent, mid, ts: Date.now(), transport: 'wifiaware' })
        })
        // WiFi Aware TCP ファイル受信
        await WifiAware.addListener('fileReceived', async (data: any) => {
          const peerId = data.peerId ?? ''
          if (!peerId || peerId.startsWith('peer_') || !/^[0-9a-f]{16,}/.test(peerId)) return
          debugLogger.success('WIFI', `fileReceived: ${data.fileName} (${data.size}B) from ${peerId.slice(0,16)}`)
          // 画像・ファイルとして通常のメッセージ受信と同様に処理
          const isImage = data.mimeType?.startsWith('image/')
          const prefix = isImage ? '__IMG__' : '__FILE__'
          const att = JSON.stringify({
            id: `att_${Date.now()}`,
            name: data.fileName,
            mimeType: data.mimeType,
            uri: data.data,
            size: data.size,
          })
          await handleBleMessage({
            fromPubkey: peerId,
            content: prefix + att,
            ts: Date.now(),
            transport: 'wifiaware',
          })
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
            `messageSendFailed: ${mid.slice(0,16)} to ${peerId.slice(0,8)} ${errCode}${errReason}${elapsed}${session}${handles}`,
            'BLE fallback handled by sendMessage()')
        })

        await WifiAware.addListener('sessionTerminated', async () => {
          debugLogger.warn('WIFI', 'session terminated — restarting Publish...')
          // Capability マップのWiFi Awareフラグをリセット（PeerHandleが無効化されるため）
          clearAllWifiAware()
          // Publish側を再起動（Kotlin側でSubscribeは自動再起動済み）
          try {
            await WifiAware.startPublish({ peerId: myPeerId })
            debugLogger.success('WIFI', 'Publish restarted after termination')
          } catch (e: any) {
            debugLogger.warn('WIFI', 'Publish restart failed', e?.message)
          }
        })
      } else {
        debugLogger.info('WIFI', `WiFi Aware unavailable: ${awaResult.reason ?? 'unknown'}`)
      }
    } catch (e: any) {
      debugLogger.warn('WIFI', 'WiFi Aware init failed', e?.message ?? String(e))
    }

    // Nostr接続リクエスト受信
    nostrService.onConnectRequest = async (fromPubkey: string, payload: ConnectRequestPayload) => {
      handleIncomingRequest({
        fromPubkey,
        displayName: payload.displayName,
        handle: payload.handle,
        avatarUri: payload.avatarUri,
        transport: 'nostr',
      })
    }
    // Nostr接続応答受信
    nostrService.onConnectResponse = handleConnectResponse

    // Nostr DM受信
    nostrService.subscribeDMs(
      Math.floor((Date.now() - 7 * 24 * 60 * 60 * 1000) / 1000),
      async (event, plaintext) => {
        const conv = conversationsStore.getOrCreateConversation(event.pubkey)
        // Nostr経由の取り消し通知
        if (plaintext.startsWith('{')) {
          try {
            const parsed = JSON.parse(plaintext)
            if (parsed.type === 'immunechat_retract' && parsed.msgId) {
              const msgs = conversationsStore.getMessages(conv.id)
              const target = msgs.find((m: any) => m.id === parsed.msgId)
              if (target) {
                await conversationsStore.markRetracted(conv.id, parsed.msgId)
                debugLogger.info('NOSTR', `retract applied: ${parsed.msgId}`)
              }
              return
            }
          } catch { /* 通常DM */ }
        }
        // _mid が埋め込まれている場合は展開（BLE同時送信との重複排除）
        let finalContent = plaintext
        let canonicalId = event.id
        if (plaintext.startsWith('{"_mid":')) {
          try {
            const wrapped = JSON.parse(plaintext)
            if (wrapped._mid && wrapped.c !== undefined) {
              canonicalId = wrapped._mid  // BLE受信と同じIDを使用
              finalContent = wrapped.c
            }
          } catch { /* パース失敗時はそのまま */ }
        }
        const isMedia = finalContent.startsWith('__IMG__') || finalContent.startsWith('__FILE__')
        debugLogger.success('NOSTR', `DM received from ${event.pubkey.slice(0,16)}`,
          `size=${finalContent.length}B media=${isMedia}`)
        const isNewNostr = await conversationsStore.addMessage(conv.id, {
          id: canonicalId,
          senderPubkey: event.pubkey,
          senderPublicKey: event.pubkey,
          recipientPubkey: '',
          conversationId: conv.id,
          content: finalContent,
          attachments: [],
          read: false,
          status: 'delivered',
          transport: 'nostr',
          createdAt: event.created_at * 1000,
        })
        // 重複メッセージは通知しない
        if (!isNewNostr) return
        // アクティブチャット時: 既読にして通知しない
        if (activeChatPubkey.value === event.pubkey) {
          await conversationsStore.markAsRead(conv.id)
        } else {
          await sendMessageNotification(event.pubkey, isMedia ? '📎 画像' : plaintext.slice(0, 40))
        }
      },
    )

    // プロフィール再公開（失敗しても続行）
    nostrService.publishProfile().catch(() => {})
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