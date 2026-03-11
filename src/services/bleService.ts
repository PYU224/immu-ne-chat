/**
 * bleService.ts — DebugLogger統合版
 */
import { BleMesh } from '../../ble-mesh-plugin/src/index'
import type { DiscoveredPeer, MeshMessage } from '../../ble-mesh-plugin/src/definitions'
import { debugLogger } from './debugLogger'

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
  onMessageReceived?: (msg: MeshMessage, fromAddress: string, hopCount: number) => void
  onPeerFound?: (peer: NearbyBLEPeer) => void
  onWifiDirectMessage?: (msg: any, fromPubkey: string) => void
  onWifiDirectPeerConnected?: (pubkey: string, isGroupOwner: boolean) => void
  onWifiDirectPeerDisconnected?: (pubkey: string) => void

  ownWdAddress: string | null = null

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

  async initialize(
    myPublicKey: string,
    myHandle: string,
    myDisplayName: string,
    maxHops = 3,
  ): Promise<void> {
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
      this.peerMap.set(p.deviceAddress, {
        deviceAddress: p.deviceAddress,
        pubkey: p.pubkey,
        handle: p.handle,
        displayName: p.displayName,
        rssi: p.rssi,
        distanceMeters: distance,
        reachability: p.reachability as 'direct' | 'relayed',
        discoveredAt: p.discoveredAt,
      })
      const foundPeer = this.peerMap.get(p.deviceAddress)
      if (foundPeer) this.onPeerFound?.(foundPeer)
      this.onPeersChanged?.(this._getSorted())
    })

    await BleMesh.addListener('peerLost', (event) => {
      debugLogger.warn('BLE', `peerLost: ${event.deviceAddress}`,
        `pubkey=${event.pubkey?.slice(0,16) ?? 'none'}`)
      this.peerMap.delete(event.deviceAddress)
      this.onPeerLost?.(event.pubkey, event.deviceAddress)
      this.onPeersChanged?.(this._getSorted())
    })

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
      this.onMessageReceived?.(event.message, event.fromAddress, event.hopCount)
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

    this.initialized = true
    debugLogger.success('BLE', 'listeners registered, ready to start()')
  }

  async start(): Promise<boolean> {
    debugLogger.info('BLE', 'start() called')
    try {
      const result = await BleMesh.start()
      if (result.success) {
        debugLogger.success('BLE', 'BleMesh.start() OK — advertising + scanning active')
        // wifiDirectAddressReady が発火しない端末の対策:
        // Kotlin 側が discoverPeers → requestDeviceInfo のリトライを実行中のため、
        // JS 側でも定期ポーリングしてアドレスが取れたら停止する。
        const WD_POLL_MAX = 20 // 3s + 19×5s ≒ 98秒
        let wdPollCount = 0
        const pollWdAddress = async () => {
          if (this.ownWdAddress) return
          wdPollCount++
          debugLogger.warn('BLE', `WD address polling (${wdPollCount}/${WD_POLL_MAX})`)
          try {
            const res = await (BleMesh as any).getWifiDirectAddress?.()
            if (res?.address) {
              this.ownWdAddress = res.address
              debugLogger.success('BLE', `own WD address (polled): ${res.address}`)
            } else {
              if (wdPollCount < WD_POLL_MAX) setTimeout(pollWdAddress, 5000)
              else debugLogger.warn('BLE', 'WD address polling gave up — WiFi Direct may not be supported on this device')
            }
          } catch (e: any) {
            debugLogger.warn('BLE', `getWifiDirectAddress() failed (${wdPollCount}): ${e?.message}`)
            if (wdPollCount < WD_POLL_MAX) setTimeout(pollWdAddress, 5000)
          }
        }
        setTimeout(pollWdAddress, 3000)
      } else {
        debugLogger.error('BLE', 'BleMesh.start() returned success=false')
      }
      return result.success
    } catch (e: any) {
      debugLogger.error('BLE', 'BleMesh.start() threw', e?.message)
      return false
    }
  }

  async sendToAddress(deviceAddress: string, myPubkey: string, dstPubkey: string,
    payload: string, type: 'message' | 'wd_invite' = 'message', ttl = 3): Promise<void> {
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
    debugLogger.info('BLE', `broadcast ttl=${ttl}`)
    const msg: MeshMessage = {
      msgId: crypto.randomUUID(), ttl, type: 'message', srcPubkey: myPubkey, dstPubkey: null, payload,
    }
    await BleMesh.broadcast({ message: msg })
  }

  getPeersSortedByDistance(): NearbyBLEPeer[] { return this._getSorted() }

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
    for (const peer of this.peerMap.values()) {
      if (peer.pubkey === pubkey) return peer.deviceAddress
    }
    return undefined
  }

  // ── WiFi Direct ───────────────────────────────────────────────

  /** 相手にBLE経由でWiFi Direct招待を送る */
  async sendWdInvite(deviceAddress: string, myPubkey: string, peerPubkey: string): Promise<void> {
    if (!this.ownWdAddress) {
      debugLogger.warn('BLE', 'sendWdInvite: own WD address not ready — wifiDirectAddressReady has not fired. Check plugin WiFi Direct initialization.')
      return
    }
    await this.sendToAddress(deviceAddress, myPubkey, peerPubkey, this.ownWdAddress, 'wd_invite', 1)
    debugLogger.info('BLE', `wd_invite sent to ${peerPubkey.slice(0,16)}`, `wdAddr=${this.ownWdAddress}`)
  }

  /** BLE wd_invite で受け取った wdAddress で WiFi Direct P2P 接続 */
  async connectWifiDirect(wdAddress: string, peerPubkey: string): Promise<void> {
    await BleMesh.wifiDirectConnect({ wdAddress, peerPubkey })
    debugLogger.info('BLE', `wifiDirectConnect → ${peerPubkey.slice(0,16)}`, `wdAddr=${wdAddress}`)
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
    if (!this.initialized) return
    debugLogger.info('BLE', 'stop()')
    await BleMesh.stop()
    await BleMesh.removeAllListeners()
    this.peerMap.clear()
    this.initialized = false
  }
}

export const bleService = new BleService()
