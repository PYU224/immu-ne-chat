/**
 * bleService.ts — DebugLogger統合版
 */
import { BleMesh } from '../../ble-mesh-plugin/src/index'
import type { DiscoveredPeer, MeshMessage, PendingMessageEntry } from '../../ble-mesh-plugin/src/definitions'
import { debugLogger } from './debugLogger'
import { transportPolicy } from './transportPolicy'

export type { DiscoveredPeer }

export interface NearbyBLEPeer {
  deviceAddress: string
  /** WiFi Direct MAC アドレス（P2P接続用） */
  wdAddress?: string
  pubkey?: string
  handle?: string
  displayName?: string
  avatar?: string        // BLE経由またはcontactsキャッシュからのアバターURI
  rssi: number
  distanceMeters: number
  reachability: 'direct' | 'relayed'
  discoveredAt: number
  transport?: string     // 'ble' | 'wifiaware' など（省略時はble扱い）
}

function rssiToDistance(rssi: number): number {
  const txPower = -59
  if (rssi === 0) return -1
  const ratio = rssi / txPower
  if (ratio < 1.0) return Math.pow(ratio, 10)
  return 0.89976 * Math.pow(ratio, 7.7095) + 0.111
}

export class BleService {
  private initialized = false
  private peerMap = new Map<string, NearbyBLEPeer>()

  onPeersChanged?: (peers: NearbyBLEPeer[]) => void
  onPeerLost?: (pubkey?: string, address?: string) => void
  onMessageReceived?: (msg: MeshMessage, fromAddress: string, hopCount: number) => void | Promise<void>
  onPeerFound?: (peer: NearbyBLEPeer) => void
  onWifiDirectMessage?: (msg: any, fromPubkey: string) => void
  onWifiDirectPeerConnected?: (pubkey: string, isGroupOwner: boolean) => void
  onWifiDirectPeerDisconnected?: (pubkey: string) => void

  ownWdAddress: string | null = null
  /** wd_invite送信デバウンス: 同一ピアへの再送を60秒間抑制 */
  private wdInviteSentAt = new Map<string, number>()
  /** discoverAndConnect デバウンス: 同一ピアへの再試行を30秒間抑制 */
  private wdConnectAttemptAt = new Map<string, number>()

  private _upsertPeer(p: DiscoveredPeer, source: 'event' | 'snapshot'): NearbyBLEPeer {
    const distance = rssiToDistance(p.rssi)
    const wasKnown = this.peerMap.has(p.deviceAddress)
    const peer: NearbyBLEPeer = {
      deviceAddress: p.deviceAddress,
      pubkey: p.pubkey,
      handle: p.handle,
      displayName: p.displayName,
      rssi: p.rssi,
      distanceMeters: distance,
      reachability: p.reachability as 'direct' | 'relayed',
      discoveredAt: p.discoveredAt,
    }
    this.peerMap.set(p.deviceAddress, peer)
    if (source === 'event' || !wasKnown) this.onPeerFound?.(peer)
    return peer
  }

  async startForeground(): Promise<void> {
    try {
      await BleMesh.startForegroundService()
      debugLogger.success('BLE', 'ForegroundService started')
    } catch (e) {
      debugLogger.warn('BLE', `ForegroundService start failed: ${e}`)
    }
  }

  async stopForeground(): Promise<void> {
    try {
      await BleMesh.stopForegroundService()
    } catch { /* ignore */ }
  }

  private identity?: { pubkey: string; maxHops: number }

  /**
   * Update the name in the BLE announce after a profile edit. The native side only
   * stores the identity fields here, so calling initialize again is safe while running.
   * Without this the announce kept the name from app start.
   */
  async updateIdentity(myPublicKey: string, myHandle: string, myDisplayName: string): Promise<void> {
    if (!this.initialized || this.identity?.pubkey !== myPublicKey) return
    try {
      await BleMesh.initialize({
        pubkey: myPublicKey, handle: myHandle, displayName: myDisplayName,
        announceInterval: 30_000, maxHops: this.identity.maxHops,
      })
      debugLogger.info('BLE', 'announce identity updated', `handle=${myHandle}`)
    } catch (e: any) {
      debugLogger.warn('BLE', 'announce identity update failed', e?.message)
    }
  }

  async initialize(
    myPublicKey: string,
    myHandle: string,
    myDisplayName: string,
    maxHops = 3,
  ): Promise<void> {
    if (!transportPolicy.guard('ble', 'ble_initialize')) return
    if (this.initialized) {
      debugLogger.debug('BLE', 'initialize() skipped — already initialized')
      return
    }

    debugLogger.info('BLE', 'initialize() start', `pubkey=${myPublicKey.slice(0,16)}... handle=${myHandle}`)

    // 権限チェック
    debugLogger.debug('PERM', 'checkPermissions()')
    let perms: any
    try {
      perms = await BleMesh.checkPermissions()
      debugLogger.info('PERM', `bluetooth=${perms.bluetooth} location=${perms.location} nearbyWifi=${perms.nearbyWifi ?? 'n/a'}`)
    } catch (e: any) {
      debugLogger.error('PERM', 'checkPermissions() threw', e?.message)
      return
    }

    // nearbyWifi は Android 13+ (API 33) で WiFi Direct に必須
    const needsNearbyWifi = perms.nearbyWifi !== undefined && perms.nearbyWifi !== 'granted'
    if (perms.bluetooth !== 'granted' || perms.location !== 'granted' || needsNearbyWifi) {
      debugLogger.warn('PERM', 'permissions not granted, requesting...')
      try {
        const granted = await BleMesh.requestPermissions() as any
        debugLogger.info('PERM', `after request: bluetooth=${granted.bluetooth} location=${granted.location} nearbyWifi=${granted.nearbyWifi ?? 'n/a'}`)
        if (granted.bluetooth !== 'granted' || granted.location !== 'granted') {
          debugLogger.error('PERM', 'BLE permission denied — scan/advertise will fail')
          return
        }
        if (granted.nearbyWifi !== undefined && granted.nearbyWifi !== 'granted') {
          // WiFi Direct は使えないが BLE は続行可能なので warn に留める
          debugLogger.warn('PERM', 'NEARBY_WIFI_DEVICES denied — WiFi Direct will be unavailable. Grant from Settings → Apps → ImmuneChat → Permissions → Nearby devices')
        }
      } catch (e: any) {
        debugLogger.error('PERM', 'requestPermissions() threw', e?.message)
        return
      }
    }

    // BLEメッシュ初期化
    this.identity = { pubkey: myPublicKey, maxHops }
    try {
      await BleMesh.initialize({
        pubkey: myPublicKey,
        handle: myHandle,
        displayName: myDisplayName,
        announceInterval: 30_000,
        maxHops,
      })
      debugLogger.success('BLE', 'BleMesh.initialize() OK')
    } catch (e: any) {
      debugLogger.error('BLE', 'BleMesh.initialize() threw', e?.message)
      return
    }

    // ── イベントリスナー登録 ──

    await BleMesh.addListener('peerFound', (event) => {
      const p = event.peer
      const distance = rssiToDistance(p.rssi)
      debugLogger.success('BLE', `peerFound: ${p.handle ?? p.deviceAddress}`,
        `pubkey=${p.pubkey?.slice(0,16) ?? 'none'} rssi=${p.rssi} dist=${distance.toFixed(1)}m reach=${p.reachability}`)
      this._upsertPeer(p, 'event')
      this.onPeersChanged?.(this._getSorted())
    })

    // ★ 追加: onScanFailedの可視化。今までネイティブ側のLog.eにしか出ておらず、
    // JS側のデバッグログ書き出しからは一切見えていなかった。
    ;(BleMesh as any).addListener?.('scanFailed', (event: any) => {
      debugLogger.error('BLE', `scanFailed code=${event.errorCode}`, event.reason ?? '')
    })

    // スキャン状態の定期記録。フィルタ付きLOW_POWERでは相手不在なら結果0件が
    // 正常なので、最終結果からの経過時間だけで異常判定や再起動はしない。
    // BLE接続チェーンの段階別デバッグイベント(2026-07-18追加)
    // scan→connect→mtu→services→announceReadのどこで死んでいるかを
    // デバッグログのエクスポートで特定できるようにする。
    ;(BleMesh as any).addListener?.('bleDebug', (event: any) => {
      const stage = event?.stage ?? '?'
      const detail = event?.detail ?? ''
      if (stage.endsWith('Fail') || stage === 'serviceMissing' || stage === 'connectGiveUp') {
        debugLogger.warn('BLE', `chain:${stage}`, detail)
      } else {
        debugLogger.debug('BLE', `chain:${stage}`, detail)
      }
    })

    ;(BleMesh as any).addListener?.('scanHeartbeat', (event: any) => {
      const sec = Math.round((event.msSinceLastResult ?? 0) / 1000)
      debugLogger.debug('BLE', `scanHeartbeat: ${sec}s since last scan result`, `total=${event.totalResultsSeen}`)
    })

    await BleMesh.addListener('peerLost', (event) => {
      // pubkeyが解決できている場合のみWARN（ImmuneChat相手）
      // pubkey=noneは他のBLEデバイスの接続切断なのでDEBUGに格下げ
      if (event.pubkey) {
        debugLogger.warn('BLE', `peerLost: ${event.deviceAddress}`,
          `pubkey=${event.pubkey.slice(0,16)}`)
      } else {
        debugLogger.debug('BLE', `peerLost: ${event.deviceAddress}`, 'pubkey=none')
      }
      this.peerMap.delete(event.deviceAddress)
      this.onPeerLost?.(event.pubkey, event.deviceAddress)
      this.onPeersChanged?.(this._getSorted())
    })

    // The native side stops sending peer changes while the app is suspended.
    ;(BleMesh as any).addListener?.('peersStale', () => { void this.resyncPeers() })

    await BleMesh.addListener('rssiUpdated', (event) => {
      debugLogger.debug('BLE', `rssiUpdated: ${event.deviceAddress}`,
        `rssi=${event.rssi} dist=${rssiToDistance(event.rssi).toFixed(1)}m`)
      const peer = this.peerMap.get(event.deviceAddress)
      if (peer) {
        peer.rssi = event.rssi
        peer.distanceMeters = rssiToDistance(event.rssi)
        this.onPeersChanged?.(this._getSorted())
      }
    })

    await BleMesh.addListener('messageReceived', (event) => {
      debugLogger.info('BLE', `messageReceived type=${event.message.type}`,
        `from=${event.fromAddress} hops=${event.hopCount}`)
      debugLogger.info('DIAG', 'bridge_received', JSON.stringify({ transport: 'ble', wireId: debugLogger.diagnosticId(event.message.msgId), handlerAttached: !!this.onMessageReceived }))
      void this._deliverAndAcknowledge(event.message, event.fromAddress, event.hopCount, event.message.msgId)
    })

    // WiFi Direct イベントリスナー
    await BleMesh.addListener('wifiDirectMessage', (event: any) => {
      this.onWifiDirectMessage?.(event.message, event.fromPubkey)
    })
    await BleMesh.addListener('fileSendProgress', (data) => {
      this.onFileSendProgress?.(data.transferId, data.sent, data.total)
    })
    await BleMesh.addListener('fileReceived', (data) => {
      this.onFileReceived?.(data.transferId, data.fileName, data.mimeType, data.data)
    })
    await BleMesh.addListener('wifiDirectAddressReady', (event) => {
      this.ownWdAddress = event.address
      debugLogger.success('BLE', `own WD address ready: ${event.address}`)
    })
    await BleMesh.addListener('wifiDirectPeerConnected', (event: any) => {
      this.onWifiDirectPeerConnected?.(event.pubkey, event.isGroupOwner)
    })
    await BleMesh.addListener('wifiDirectPeerDisconnected', (event: any) => {
      this.onWifiDirectPeerDisconnected?.(event.pubkey)
    })
    ;(BleMesh as any).addListener?.('wifiP2pStateChanged', (event: any) => {
      if (event.enabled) {
        debugLogger.success('BLE', 'WiFi P2P state: ENABLED')
      } else {
        debugLogger.error('BLE', 'WiFi P2P state: DISABLED — WiFi Direct will not work. Turn on Wi-Fi and check device settings.')
      }
    })
    ;(BleMesh as any).addListener?.('wifiDirectDiagnostic', (event: any) => {
      debugLogger.warn('WIFI', event.msg ?? '')
    })

    this.initialized = true
    debugLogger.success('BLE', 'listeners registered, ready to start()')
  }

  async start(): Promise<boolean> {
    if (!transportPolicy.guard('ble', 'ble_start')) return false
    debugLogger.info('BLE', 'start() called')
    try {
      const result = await BleMesh.start()
      if (result.success) {
        debugLogger.success('BLE', 'BleMesh.start() OK — advertising + scanning active')
      } else {
        debugLogger.error('BLE', 'BleMesh.start() returned success=false')
      }
      return result.success
    } catch (e: any) {
      debugLogger.error('BLE', 'BleMesh.start() threw', e?.message)
      return false
    }
  }

  async sendConnectionControl(peer: string, self: string, payload: string, replyAddress?: string): Promise<void> {
    if (!transportPolicy.guard('ble', 'connection_control', undefined, peer)) throw new Error('BLE disabled')
    await BleMesh.sendConnectionControl({ replyAddress,
      message: { msgId: crypto.randomUUID(), ttl: 3, type: 'message', srcPubkey: self, dstPubkey: peer, payload } })
  }

  async sendToAddress(deviceAddress: string, myPubkey: string, dstPubkey: string,
    payload: string, type: 'message' | 'wd_invite' = 'message', ttl = 3): Promise<void> {
    if (!transportPolicy.guard('ble', 'ble_send', undefined, dstPubkey)) {
      throw new Error('BLE_DISABLED_BY_TRANSPORT_POLICY')
    }
    const msg: MeshMessage = {
      msgId: crypto.randomUUID(), ttl, type, srcPubkey: myPubkey, dstPubkey, payload,
    }
    debugLogger.info('BLE', `sendToAddress → ${deviceAddress}`, `type=${type} ttl=${ttl}`)
    await BleMesh.send({ deviceAddress, message: msg })
  }

  async sendWifiDirectInvite(deviceAddress: string, myPubkey: string, dstPubkey: string, offer: string): Promise<void> {
    await this.sendToAddress(deviceAddress, myPubkey, dstPubkey, offer, 'wd_invite', 1)
  }

  async broadcast(myPubkey: string, payload: string, ttl = 3): Promise<void> {
    if (!transportPolicy.guard('ble', 'ble_broadcast')) {
      throw new Error('BLE_DISABLED_BY_TRANSPORT_POLICY')
    }
    debugLogger.info('BLE', `broadcast ttl=${ttl}`)
    const msg: MeshMessage = {
      msgId: crypto.randomUUID(), ttl, type: 'message', srcPubkey: myPubkey, dstPubkey: null, payload,
    }
    await BleMesh.broadcast({ message: msg })
  }

  getPeersSortedByDistance(): NearbyBLEPeer[] { return this._getSorted() }

  /**
   * WebViewの再生成前からネイティブ側でREADYだったピアをJSへ復元する。
   * peerFoundイベントは過去イベントなので再配信されないため、明示的snapshotが必要。
   */
  async refreshConnectedPeers(): Promise<NearbyBLEPeer[]> {
    if (!this.initialized || !transportPolicy.isAllowed('ble')) return this._getSorted()
    try {
      const { peers } = await BleMesh.getConnectedPeers()
      const liveAddresses = new Set(peers.map(peer => peer.deviceAddress))
      for (const address of this.peerMap.keys()) {
        if (!liveAddresses.has(address)) this.peerMap.delete(address)
      }
      for (const peer of peers) this._upsertPeer(peer, 'snapshot')
      const current = this._getSorted()
      this.onPeersChanged?.(current)
      debugLogger.info('BLE', 'Connected peer snapshot restored', `count=${current.length}`)
      return current
    } catch (e: any) {
      debugLogger.warn('BLE', 'Connected peer snapshot failed', e?.message ?? String(e))
      return this._getSorted()
    }
  }

  /** After a suspension: one snapshot replaces every peerFound/peerLost missed meanwhile. */
  async resyncPeers(): Promise<void> {
    const before = [...this.peerMap.values()]
    const known = new Set(before.map(peer => peer.deviceAddress))
    await this.refreshConnectedPeers()
    for (const peer of before) {
      if (!this.peerMap.has(peer.deviceAddress)) this.onPeerLost?.(peer.pubkey, peer.deviceAddress)
    }
    // refreshConnectedPeers reports the new addresses; the known ones may have
    // reconnected in between, and finding a peer also retries its pending messages.
    for (const peer of this.peerMap.values()) if (known.has(peer.deviceAddress)) this.onPeerFound?.(peer)
  }

  async requestDiscovery(): Promise<void> {
    if (!this.initialized || !transportPolicy.isAllowed('ble')) return
    try {
      const { success } = await BleMesh.requestDiscovery()
      debugLogger.info('BLE', 'Manual discovery requested', `success=${success}`)
      await this.refreshConnectedPeers()
    } catch (e: any) {
      debugLogger.warn('BLE', 'Manual discovery failed', e?.message ?? String(e))
    }
  }

  /**
   * WebView停止中にネイティブSQLiteへ退避された暗号化メッセージを再配送する。
   * JSハンドラが正常完了した行だけ削除し、例外時は次回起動へ残す。
   */
  async replayPendingMessages(): Promise<number> {
    if (!this.onMessageReceived || !transportPolicy.isAllowed('ble')) return 0
    let entries: PendingMessageEntry[] = []
    try {
      entries = (await BleMesh.getPendingMessages()).messages ?? []
    } catch (e: any) {
      debugLogger.warn('BLE', 'Pending inbox read failed', e?.message ?? String(e))
      return 0
    }
    let completed = 0
    for (const entry of entries) {
      const ok = await this._deliverAndAcknowledge(
        entry.message, entry.fromAddress, entry.hopCount, entry.wireId
      )
      if (ok) completed++
    }
    debugLogger.info('DIAG', 'pending_inbox_replay_completed', JSON.stringify({ listed: entries.length, completed }))
    return completed
  }

  private async _deliverAndAcknowledge(
    message: MeshMessage, fromAddress: string, hopCount: number, wireId: string,
  ): Promise<boolean> {
    const handler = this.onMessageReceived
    if (!handler) return false
    try {
      await handler(message, fromAddress, hopCount)
      await BleMesh.acknowledgePendingMessage({ wireId })
      debugLogger.info('DIAG', 'pending_inbox_js_ack', JSON.stringify({ wireId: debugLogger.diagnosticId(wireId) }))
      return true
    } catch (e: any) {
      debugLogger.warn('BLE', 'Pending inbox delivery retained',
        `wireId=${debugLogger.diagnosticId(wireId)} error=${e?.message ?? String(e)}`)
      return false
    }
  }

  private _getSorted(): NearbyBLEPeer[] {
    return Array.from(this.peerMap.values()).sort((a, b) => {
      const distDiff = a.distanceMeters - b.distanceMeters
      if (Math.abs(distDiff) > 5) return distDiff
      if (a.reachability !== b.reachability) return a.reachability === 'direct' ? -1 : 1
      return 0
    })
  }


  /** pubkeyからデバイスアドレスを逆引き（BLE送信に使用） */
  getDeviceAddressByPubkey(pubkey: string): string | undefined {
    return this.getAllDeviceAddressesByPubkey(pubkey)[0]
  }

  /** pubkeyに対応する全デバイスアドレス一覧（新しく観測した順）。 */
  getAllDeviceAddressesByPubkey(pubkey: string): string[] {
    return [...this.peerMap.values()]
      .filter(peer => peer.pubkey === pubkey && !!peer.deviceAddress)
      .sort((a, b) => b.discoveredAt - a.discoveredAt)
      .map(peer => peer.deviceAddress)
  }

  // ── WiFi Direct ───────────────────────────────────────────────

  /** WiFi Direct接続をDNS-SD経由で開始する（Android 10+ MAC匿名化対策）
   *  自分のMACアドレスは不要。相手のpubkeyでサービス検索してMACを得る。
   */
  async sendWdInvite(deviceAddress: string, myPubkey: string, peerPubkey: string): Promise<void> {
    // 60秒以内に同じピアへ送信済みならスキップ（ループ抑制）
    const lastSent = this.wdInviteSentAt.get(peerPubkey) ?? 0
    if (Date.now() - lastSent < 60_000) return
    this.wdInviteSentAt.set(peerPubkey, Date.now())

    debugLogger.info('BLE', `WD接続開始 (DNS-SD) → ${peerPubkey.slice(0,16)}`)
    // BLE招待を先に送ってから自分もDNS-SD検索開始（順序が重要）
    try {
      await this.sendToAddress(deviceAddress, myPubkey, peerPubkey, 'dns-sd', 'wd_invite', 1)
      debugLogger.info('BLE', `wd_invite (DNS-SD trigger) sent → ${peerPubkey.slice(0,16)}`)
    } catch (e: any) {
      debugLogger.warn('BLE', `wd_invite send failed: ${e?.message} — 3秒後リトライ`)
      // peerFound直後はGATT未確立で失敗する。3秒後にリトライ
      setTimeout(async () => {
        try {
          await this.sendToAddress(deviceAddress, myPubkey, peerPubkey, 'dns-sd', 'wd_invite', 1)
          debugLogger.info('BLE', `wd_invite retry OK → ${peerPubkey.slice(0,16)}`)
        } catch { /* 失敗してもDNS-SD側で対応 */ }
      }, 3000)
    }
    try {
      await (BleMesh as any).discoverAndConnectWifiDirect?.({ peerPubkey })
      debugLogger.info('BLE', 'discoverAndConnectWifiDirect 開始')
    } catch (e: any) {
      debugLogger.warn('BLE', `discoverAndConnectWifiDirect error: ${e?.message}`)
    }
  }

  /** BLE wd_invite 受信時: 送信者のpubkeyでDNS-SD検索して接続 */
  async connectWifiDirect(wdAddress: string, peerPubkey: string): Promise<void> {
    // 30秒以内に同じピアへ試行済みならスキップ（ループ抑制）
    const lastAttempt = this.wdConnectAttemptAt.get(peerPubkey) ?? 0
    if (Date.now() - lastAttempt < 30_000) return
    this.wdConnectAttemptAt.set(peerPubkey, Date.now())

    debugLogger.info('BLE', `wd_invite受信 → DNS-SD接続開始 peer=${peerPubkey.slice(0,16)}`)
    try {
      await (BleMesh as any).discoverAndConnectWifiDirect?.({ peerPubkey })
    } catch (e: any) {
      debugLogger.warn('BLE', `connectWifiDirect DNS-SD error: ${e?.message}`)
    }
  }

  /** WiFi Direct 経由でメッセージ送信 */
  async sendViaWifiDirect(dstPubkey: string, msg: any): Promise<void> {
    await BleMesh.wifiDirectSend({ dstPubkey, message: msg })
    debugLogger.success('BLE', `wifiDirectSend → ${dstPubkey.slice(0,16)}`)
  }

  /** WiFi Direct 接続を切断 */
  async disconnectWifiDirect(peerPubkey: string): Promise<void> {
    await BleMesh.wifiDirectDisconnect({ peerPubkey })
  }

  /** WiFi Direct で繋がっているか確認 */
  onFileSendProgress: ((transferId: string, sent: number, total: number) => void) | null = null
  onFileReceived: ((transferId: string, fileName: string, mimeType: string, data: string) => void) | null = null

  async sendFileViaWifiDirect(dstPubkey: string, transferId: string, fileName: string, mimeType: string, base64Data: string): Promise<boolean> {
    try {
      await BleMesh.sendFileViaWifiDirect({ dstPubkey, transferId, fileName, mimeType, data: base64Data })
      return true
    } catch (e) {
      debugLogger.warn('BLE', `sendFileViaWifiDirect failed: ${e}`)
      return false
    }
  }

  async isWifiDirectConnected(peerPubkey: string): Promise<boolean> {
    const result = await BleMesh.isWifiDirectConnected({ peerPubkey })
    return result.connected
  }

  /** BLEで見えているピアのpubkey一覧 */
  getVisiblePubkeys(): string[] {
    return Array.from(this.peerMap.values())
      .filter(p => !!p.pubkey)
      .map(p => p.pubkey!)
  }

  isReady(): boolean { return this.initialized }

  async stop(): Promise<void> {
    // WebView reload後はJS側 initialized=false に戻る一方、Capacitorの
    // ネイティブBLEは生き続ける。ここで早期returnすると古いGATT server・
    // scan・advertiseが残り、次のstart()で多重登録になる。
    debugLogger.info('BLE', 'stop()', `jsInitialized=${this.initialized}`)
    try {
      await BleMesh.stop()
    } finally {
      await BleMesh.removeAllListeners().catch(() => {})
      this.peerMap.clear()
      this.initialized = false
    }
  }
}

export const bleService = new BleService()

