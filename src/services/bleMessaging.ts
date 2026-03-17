/**
 * bleMessaging.ts
 * BLE メッシュ経由での接続リクエスト・チャットメッセージ送受信
 *
 * プロトコル: MeshMessage.payload = Base64(JSON)
 * {
 *   t: 'cr' | 'ca' | 'cd' | 'msg'   // connect_request/accept/decline/message
 *   dn: string   // displayName
 *   h:  string   // handle
 *   c:  string   // content (msgの場合)
 *   av?: string  // avatarUri
 * }
 */

import { bleService } from './bleService'
import { debugLogger } from './debugLogger'
import { encryptBlePayload, decryptBlePayload } from './bleEncryption'
import type { MeshMessage } from '../../ble-mesh-plugin/src/definitions'

export type BlePayloadType = 'cr' | 'ca' | 'cd' | 'msg'

export interface BlePayload {
  t: BlePayloadType
  dn: string     // displayName
  h: string      // handle
  c?: string     // content（msg時、平文 or 暗号化済み）
  av?: string    // avatarUri
  enc?: boolean  // trueのとき c は暗号化済み (E2EE)
  mid?: string   // message ID（BLE↔Nostr重複排除用）
}

export interface IncomingBleRequest {
  fromPubkey: string
  fromDeviceAddress: string
  displayName: string
  handle: string
  avatarUri?: string
  transport: 'ble'
}

export interface IncomingBleMessage {
  fromPubkey: string
  content: string
  transport: 'ble'
  ts: number
  mid?: string   // message ID（重複排除用）
  type?: string  // 'msg_ack' など特殊パケット種別
}

export class BleMessagingService {
  onConnectRequest?: (req: IncomingBleRequest) => void
  onConnectResponse?: (fromPubkey: string, accepted: boolean) => void
  onMessage?: (msg: IncomingBleMessage) => void
  /** WiFi Direct 招待受信コールバック (type='wd_invite', payload=WD MACアドレス) */
  onWdInvite?: (fromPubkey: string, wdAddress: string) => void
  /** 同一アカウント端末間のソーシャル同期受信コールバック */
  onSyncMessage?: (payload: string) => void

  private myPubkey = ''
  private myPrivkey = ''   // E2EE暗号化に使用（hex）
  private myDisplayName = ''
  private myHandle = ''

  setup(pubkey: string, displayName: string, handle: string, privkey = '') {
    this.myPubkey = pubkey
    this.myPrivkey = privkey
    this.myDisplayName = displayName
    this.myHandle = handle
  }

  /** bleServiceのmessageReceivedハンドラに登録 */
  attachToBleService() {
    bleService.onMessageReceived = (msg: MeshMessage, fromAddress: string, hopCount: number) => {
      void this.handleIncoming(msg, fromAddress, hopCount)
    }
    debugLogger.info('BLE', 'BleMessaging: attached to bleService.onMessageReceived')
  }

  private async handleIncoming(msg: MeshMessage, fromAddress: string, hopCount: number) {
    if (!msg.srcPubkey) return

    // wd_invite: payload はWiFi Direct MACアドレス（base64 JSONではない）
    // bleService.sendToAddress(..., 'wd_invite') で送られてくる
    // MSG_ACK: BleMeshService から JS に渡された ACK パケット
    // payload に元メッセージの msgId が入っている
    if ((msg.type as string) === 'msg_ack') {
      debugLogger.success('BLE', `BleMessaging: ACK received for ${msg.payload.slice(0,16)}`)
      this.onMessage?.({
        fromPubkey: msg.srcPubkey,
        content: msg.payload,   // original msgId
        transport: 'ble',
        ts: Date.now(),
        type: 'msg_ack',
      })
      return
    }

    if (msg.type === 'wd_invite') {
      // 自分が送ったwd_inviteがメッシュでエコーバックされてくるケースを除外
      if (msg.srcPubkey === this.myPubkey) return
      const wdAddress = msg.payload?.trim() ?? ''
      if (wdAddress) {
        debugLogger.info('BLE', `BleMessaging: wd_invite from ${msg.srcPubkey.slice(0, 16)}`,
          `wdAddr=${wdAddress}`)
        this.onWdInvite?.(msg.srcPubkey, wdAddress)
      } else {
        debugLogger.warn('BLE', 'BleMessaging: wd_invite received but payload empty')
      }
      return
    }

    if (msg.type !== 'message') return

    let payload: BlePayload
    try {
      const json = this._fromBase64(msg.payload)
      payload = JSON.parse(json)
    } catch {
      debugLogger.warn('BLE', 'BleMessaging: failed to parse payload', msg.payload?.slice(0, 50))
      return
    }

    // E2EE復号: enc=true のメッセージは暗号化済みコンテンツを復号
    if (payload.enc && payload.c && this.myPrivkey && msg.srcPubkey) {
      try {
        payload.c = await decryptBlePayload(this.myPrivkey, msg.srcPubkey, payload.c)
      } catch (e: any) {
        debugLogger.warn('BLE', 'BleMessaging: E2EE decrypt failed', e?.message)
        return  // 復号失敗は握り潰し（改竄・盗聴防止）
      }
    }

    debugLogger.info('BLE', `BleMessaging: received type=${payload.t}`,
      `from=${payload.h} hops=${hopCount}`)

    switch (payload.t) {
      case 'cr': // connect_request
        this.onConnectRequest?.({
          fromPubkey: msg.srcPubkey,
          fromDeviceAddress: fromAddress,
          displayName: payload.dn,
          handle: payload.h,
          avatarUri: payload.av,
          transport: 'ble',
        })
        break

      case 'ca': // connect_accept
        debugLogger.success('BLE', `connect_accept from ${payload.h}`)
        this.onConnectResponse?.(msg.srcPubkey, true)
        break

      case 'cd': // connect_decline
        debugLogger.info('BLE', `connect_decline from ${payload.h}`)
        this.onConnectResponse?.(msg.srcPubkey, false)
        break

      case 'msg': // chat message
        if (payload.c) {
          // ソーシャル同期メッセージを横取り
          if (typeof payload.c === 'string' && payload.c.startsWith('{"type":"immunechat_social_sync"')) {
            this.onSyncMessage?.(payload.c)
            break
          }
          this.onMessage?.({
            fromPubkey: msg.srcPubkey,
            content: payload.c,
            transport: 'ble',
            ts: Date.now(),
            mid: payload.mid,
          })
        }
        break
    }
  }

  /** BLE経由で接続リクエスト送信 */
  async sendConnectRequest(deviceAddress: string, dstPubkey: string): Promise<boolean> {
    return this._send(deviceAddress, dstPubkey, { t: 'cr', dn: this.myDisplayName, h: this.myHandle })
  }

  /** BLE経由で接続承認 */
  async sendConnectAccept(deviceAddress: string, dstPubkey: string): Promise<boolean> {
    return this._send(deviceAddress, dstPubkey, { t: 'ca', dn: this.myDisplayName, h: this.myHandle })
  }

  /** BLE経由で接続拒否 */
  async sendConnectDecline(deviceAddress: string, dstPubkey: string): Promise<boolean> {
    return this._send(deviceAddress, dstPubkey, { t: 'cd', dn: this.myDisplayName, h: this.myHandle })
  }

  /** BLE経由でチャットメッセージ送信（E2EE暗号化） */
  async sendMessage(deviceAddress: string, dstPubkey: string, content: string, msgId?: string): Promise<boolean> {
    let encContent = content
    let isEncrypted = false
    if (this.myPrivkey && dstPubkey) {
      try {
        encContent = await encryptBlePayload(this.myPrivkey, dstPubkey, content)
        isEncrypted = true
      } catch (e: any) {
        debugLogger.warn('BLE', 'E2EE encrypt failed, sending plaintext', e?.message)
      }
    }
    return this._send(deviceAddress, dstPubkey, {
      t: 'msg', dn: this.myDisplayName, h: this.myHandle,
      c: encContent, enc: isEncrypted, mid: msgId,
    })
  }

  /** ソーシャル同期などの内部payloadをBLE経由で送信（暗号化なし） */
  async sendRawMessage(deviceAddress: string, dstPubkey: string, payload: string): Promise<boolean> {
    return this._send(deviceAddress, dstPubkey, {
      t: 'msg', dn: this.myDisplayName, h: this.myHandle,
      c: payload, enc: false, mid: `sync-${Date.now()}`,
    })
  }

  // ── Unicode対応 Base64 ──
  private _toBase64(str: string): string {
    const bytes = new TextEncoder().encode(str)
    let binary = ''
    bytes.forEach(b => binary += String.fromCharCode(b))
    return btoa(binary)
  }

  private _fromBase64(b64: string): string {
    const binary = atob(b64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return new TextDecoder().decode(bytes)
  }

  private async _send(deviceAddress: string, dstPubkey: string, payload: BlePayload): Promise<boolean> {
    try {
      const json = JSON.stringify(payload)
      const b64 = this._toBase64(json)  // Unicode対応
      await bleService.sendToAddress(deviceAddress, this.myPubkey, dstPubkey, b64, 'message', 3)
      debugLogger.success('BLE', `BleMessaging: sent type=${payload.t}`,
        `to=${deviceAddress} dst=${dstPubkey.slice(0,16)}`)
      return true
    } catch (e: any) {
      debugLogger.error('BLE', `BleMessaging: send failed type=${payload.t}`, e?.message)
      return false
    }
  }
}

export const bleMessaging = new BleMessagingService()
