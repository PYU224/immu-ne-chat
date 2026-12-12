/**
 * bleMessaging.ts — BLEメッシュ経由の接続リクエスト・メッセージ送受信 (プロトコルv3)
 *
 * 【2026-07-18 v3 全面書き換え】後方互換なし。全端末を同時に更新すること。
 *
 * MeshMessage.payload = JSON:
 *   { v: 3, t: 'msg'|'ack'|'cr'|'ca'|'cd'|'sync', c: <ENCv2 sealed>, mid?: string }
 *
 * 変更点:
 *   - 暗号化必須(fail-closed)。cが復号できないパケットは全type破棄。
 *     復号成功 = 会話鍵保持者であることの認証を兼ねる。
 *   - dn/h/av の平文送信を廃止(パッシブ盗聴へのメタデータ漏洩対策)。
 *     crの表示名等は c の暗号化ペイロード内 {dn,h,av} に移動。
 *   - ネイティブ自動ACK(MSG_ACK・平文msgId=偽装可能)を廃止し、
 *     JSレイヤーの暗号化ACK t:'ack', c=seal({mid}) に統一。
 *   - 旧NIP-04・平文受理・enc/encvフラグは全削除。
 */

import { canSendTextOverBle, isAttachmentContent, BLE_MAX_SEALED_TEXT_BYTES } from './localPayloadPolicy'
import type { ConnectionIdentity } from './connectionLedger'
import { bleService } from './bleService'
import { debugLogger } from './debugLogger'
import { sealForPeer, openFromPeer, isSealed } from './transportCrypto'
import type { MeshMessage } from '../../ble-mesh-plugin/src/definitions'
import { transportPolicy } from './transportPolicy'

export const BLE_PROTOCOL_VERSION = 3

/**
 * ネイティブが単発GATT書き込みで送れる上限(BleMeshService.writeMessageToGatt)。
 * これを1バイトでも超えるとチャンク経路に入る。
 *
 * 実測(2026-08-14): チャンク経路は一度も成功していない。
 * 単発に収まらない = 送れない、と等価。
 * 判定の目安 — 単発は4〜20msで完了する。900ms前後ならチャンク経路。
 */
export const BLE_SINGLE_PACKET_LIMIT = 509

/** MeshMessageとしてGATTに載る実バイト数を見積もる。
 *  ネイティブの MeshMessage.toJson() と同じ構造で計算する。 */
export function estimateWireBytes(payloadField: string, srcPubkey: string, dstPubkey: string): number {
  const envelope = JSON.stringify({
    msgId: '00000000-0000-0000-0000-000000000000',
    ttl: 3, type: 'message', srcPubkey, dstPubkey, payload: '',
  })
  return new TextEncoder().encode(envelope).length
    + new TextEncoder().encode(payloadField).length
}

export type BlePayloadType = 'msg' | 'ack' | 'cr' | 'ca' | 'cd' | 'sync' | 'prof'

export interface BlePayload {
  v: number          // プロトコルバージョン(3)
  t: BlePayloadType
  c: string          // ENCv2/ENCv2L sealed(必須)
  mid?: string       // message ID（重複排除・ACK対応付け用）
}

export interface IncomingBleRequest {
  fromPubkey: string
  fromDeviceAddress: string
  displayName: string
  handle: string
  avatarUri?: string
  transport: 'ble'
  requestId?: string
  createdAt?: number
  expiresAt?: number
}

export interface IncomingBleMessage {
  fromPubkey: string
  /** 受信時点のGATT送信元。ACK経路のヒントに使うが、READY確認なしでは送らない。 */
  fromDeviceAddress: string
  /** 復号済みコンテンツ */
  content: string
  transport: 'ble'
  ts: number
  mid?: string
}

export class BleMessagingService {
  onConnectRequest?: (req: IncomingBleRequest) => void | Promise<void>
  onConnectResponse?: (fromPubkey: string, accepted: boolean, payload?: { requestId?: string }) => void | Promise<void>
  /** 復号済みチャットメッセージ */
  onMessage?: (msg: IncomingBleMessage) => void | Promise<void>
  /** 暗号化ACK受信: 元メッセージmid */
  onAck?: (fromPubkey: string, mid: string) => void | Promise<void>
  /** 同一アカウント端末からの同期ペイロード(復号済み)。送信元の確認は受け手が行う。 */
  onSyncMessage?: (payload: string, fromPubkey: string) => void | Promise<void>
  /** 近くの連絡先からの署名付きプロフィール(復号済み) */
  onProfileMessage?: (fromPubkey: string, payload: string) => void | Promise<void>

  private myPubkey = ''

  setup(pubkey: string) {
    this.myPubkey = pubkey
  }

  /** bleServiceのmessageReceivedハンドラに登録 */
  attachToBleService() {
    bleService.onMessageReceived = (msg: MeshMessage, fromAddress: string, hopCount: number) => {
      return this.handleIncoming(msg, fromAddress, hopCount)
    }
    debugLogger.info('BLE', 'BleMessaging: attached to bleService.onMessageReceived (v3)')
  }

  private async handleIncoming(msg: MeshMessage, fromAddress: string, hopCount: number) {
    if (!msg.srcPubkey) return
    if (msg.type !== 'message') return  // announce等はネイティブ/別経路で処理
    if (!transportPolicy.guard('ble', 'ble_receive', undefined, msg.srcPubkey)) return

    let payload: BlePayload
    try {
      payload = JSON.parse(msg.payload)
    } catch {
      // 移行中に残っているv3 Base64(JSON)だけは受信互換を保つ。
      try {
        payload = JSON.parse(this._fromBase64(msg.payload))
        debugLogger.debug('BLE', 'BleMessaging: accepted legacy outer-base64 payload')
      } catch {
        debugLogger.warn('BLE', 'BleMessaging: unparsable payload — discarded')
        return
      }
    }

    debugLogger.info('DIAG', 'ble_payload_parsed', JSON.stringify({ wireId: debugLogger.diagnosticId(msg.msgId), messageId: debugLogger.diagnosticId(payload.mid), handlerAttached: !!this.onMessage }))

    // v3厳格検証: バージョン・暗号化必須
    if (payload.v !== BLE_PROTOCOL_VERSION || typeof payload.c !== 'string' || !isSealed(payload.c)) {
      debugLogger.warn('BLE',
        `BleMessaging: non-v3/unsealed packet from ${msg.srcPubkey.slice(0, 12)} — discarded (旧バージョンは非対応)`)
      return
    }

    // 復号 = 認証。失敗は改竄・なりすまし・鍵不一致とみなし破棄。
    let plain: string
    try {
      const opened = await openFromPeer(msg.srcPubkey, payload.c)
      if (!opened.encrypted) throw new Error('unsealed content')
      plain = opened.plaintext
      debugLogger.info('DIAG', 'message_decrypted', JSON.stringify({ transport: 'ble', wireId: debugLogger.diagnosticId(msg.msgId), messageId: debugLogger.diagnosticId(payload.mid) }))
    } catch (e: any) {
      debugLogger.warn('BLE', `BleMessaging: decrypt failed (t=${payload.t}) — discarded`, e?.message)
      return
    }

    debugLogger.info('BLE', `BleMessaging: received t=${payload.t}`,
      `from=${msg.srcPubkey.slice(0, 12)} hops=${hopCount}`)
    debugLogger.trace('INFO', {
      traceId: payload.mid ? `msg:${payload.mid}` : debugLogger.createTraceId('ble_rx'),
      operation: payload.t === 'cr' || payload.t === 'ca' || payload.t === 'cd'
        ? 'connection_request' : 'receive_message',
      stage: 'REMOTE_RECEIVED', transport: 'ble', peerPubkey: msg.srcPubkey,
      messageId: payload.mid, requestId: payload.t === 'cr' ? payload.mid : undefined,
    })

    switch (payload.t) {
      case 'msg':
        if (!this.onMessage) throw new Error('message handler unavailable')
        await this.onMessage({
          fromPubkey: msg.srcPubkey,
          fromDeviceAddress: fromAddress,
          content: plain,
          transport: 'ble',
          ts: Date.now(),
          mid: payload.mid,
        })
        break

      case 'ack': {
        // plain = JSON {mid}
        let ack: { mid?: string }
        try {
          ack = JSON.parse(plain)
        } catch {
          debugLogger.warn('BLE', 'BleMessaging: malformed ack — discarded')
          break
        }
        if (typeof ack.mid === 'string' && ack.mid) {
          if (!this.onAck) throw new Error('ack handler unavailable')
          await this.onAck(msg.srcPubkey, ack.mid)
        }
        break
      }

      case 'cr': {
        // plain = JSON {dn, h, av?}
        let meta: { dn: string; h: string; av?: string; requestId?: string; createdAt?: number; expiresAt?: number } = { dn: '', h: '' }
        try { meta = { ...meta, ...JSON.parse(plain) } } catch { /* メタなしでも受理 */ }
        if (!this.onConnectRequest) throw new Error('connect request handler unavailable')
        await this.onConnectRequest({
          fromPubkey: msg.srcPubkey,
          fromDeviceAddress: fromAddress,
          displayName: meta.dn,
          handle: meta.h,
          avatarUri: meta.av,
          transport: 'ble',
          requestId: meta.requestId ?? payload.mid,
          createdAt: meta.createdAt,
          expiresAt: meta.expiresAt,
        })
        break
      }

      case 'ca':
      case 'cd': {
        let response: { requestId?: string }
        try { response = JSON.parse(plain) } catch { break }
        // Correlation is inside authenticated ciphertext, never just the outer mid.
        if (!response?.requestId) { debugLogger.warn('BLE', 'Uncorrelated connection response discarded'); break }
        if (!this.onConnectResponse) throw new Error('connect response handler unavailable')
        await this.onConnectResponse(msg.srcPubkey, payload.t === 'ca', response)
        break
      }

      case 'sync':
        if (!this.onSyncMessage) throw new Error('sync handler unavailable')
        await this.onSyncMessage(plain, msg.srcPubkey)
        break

      case 'prof':
        // 't:msg'ではないのでネイティブの新着通知の対象にならない。
        if (this.onProfileMessage) await this.onProfileMessage(msg.srcPubkey, plain)
        break
    }
  }

  // ── 送信API ─────────────────────────────────────────────────────
  // 全て fail-closed: 暗号化できなければ送らない(falseを返す)。

  /** チャットメッセージ送信(同一pubkeyの全端末へ) */
  async sendMessage(deviceAddress: string, dstPubkey: string, content: string, msgId?: string): Promise<boolean> {
    return this._sealAndSend(deviceAddress, dstPubkey, 'msg', content, msgId, true)
  }

  /** 暗号化ACK送信(配達確認。偽装にはNIP-44会話鍵が必要) */
  async sendAck(deviceAddress: string, dstPubkey: string, originalMid: string): Promise<boolean> {
    return this._sealAndSend(deviceAddress, dstPubkey, 'ack', JSON.stringify({ mid: originalMid }), undefined, true)
  }

  /** 接続リクエスト(表示名等は暗号化ペイロード内) */
  async sendConnectRequest(deviceAddress: string, dstPubkey: string,
                           dn: string, h: string, av?: string, request?: ConnectionIdentity): Promise<boolean> {
    return this._sealAndSend(deviceAddress, dstPubkey, 'cr',
      JSON.stringify({ dn, h, ...(av ? { av } : {}), ...request }), request?.requestId, false)
  }

  /** 接続承認(全既知アドレスへ) */
  async sendConnectAccept(deviceAddress: string, dstPubkey: string, requestId?: string): Promise<boolean> {
    return this._sealAndSend(deviceAddress, dstPubkey, 'ca', JSON.stringify({ requestId }), requestId, true)
  }

  /** 接続拒否 */
  async sendConnectDecline(deviceAddress: string, dstPubkey: string, requestId?: string): Promise<boolean> {
    return this._sealAndSend(deviceAddress, dstPubkey, 'cd', JSON.stringify({ requestId }), requestId, true)
  }

  /** 近くの連絡先へ署名付きプロフィールを送る */
  async sendProfile(deviceAddress: string, dstPubkey: string, payload: string): Promise<boolean> {
    return this._sealAndSend(deviceAddress, dstPubkey, 'prof', payload, undefined, true)
  }

  /** 同一アカウント端末への同期ペイロード送信 */
  async sendRawMessage(deviceAddress: string, dstPubkey: string, payload: string): Promise<boolean> {
    return this._sealAndSend(deviceAddress, dstPubkey, 'sync', payload, undefined, true)
  }

  // ── 内部 ────────────────────────────────────────────────────────

  private async _sealAndSend(
    fallbackAddress: string, dstPubkey: string, t: BlePayloadType,
    plain: string, mid: string | undefined, toAllDevices: boolean,
  ): Promise<boolean> {
    if (t === 'msg' && isAttachmentContent(plain)) {
      debugLogger.warn('BLE', 'Attachment body rejected: Wi-Fi Aware transfer required')
      return false
    }
    const wireMid = mid ?? `${t}_${crypto.randomUUID()}`
    if (!transportPolicy.guard('ble', `ble_${t}`, `msg:${wireMid}`, dstPubkey)) return false
    let sealed: string
    try {
      sealed = await sealForPeer(dstPubkey, plain)
    } catch (e: any) {
      debugLogger.error('BLE', `E2EE encrypt failed (t=${t}) — send aborted (fail-closed)`, e?.message)
      return false
    }
    if (t === 'msg' && !canSendTextOverBle(plain, new TextEncoder().encode(sealed).length)) {
      debugLogger.warn('BLE', `Text exceeds encrypted BLE limit (${BLE_MAX_SEALED_TEXT_BYTES}B); deferred`)
      return false
    }
    const payload: BlePayload = { v: BLE_PROTOCOL_VERSION, t, c: sealed, mid: wireMid }
    if (t === 'cr' || t === 'ca' || t === 'cd') {
      try {
        await bleService.sendConnectionControl(dstPubkey, this.myPubkey, JSON.stringify(payload), fallbackAddress || undefined)
        debugLogger.info('BLE', 'connection_control_queued', `type=${t} requestId=${wireMid} peer=${dstPubkey.slice(0,16)}`)
        return true
      } catch (e) { debugLogger.warn('BLE', 'connection_control_failed', String(e)); return false }
    }
    return toAllDevices
      ? this._sendToAllDevices(fallbackAddress, dstPubkey, payload)
      : this._send(fallbackAddress, dstPubkey, payload)
  }

  /** 同一pubkeyの全デバイスアドレスに送信。1台でも成功したらtrue。
   * アドレス未登録時はfallbackAddressに送る。
   * (Androidのランダム化MACでcr送信元MACと送信可能アドレスが一致しない
   *  ことがあるため、pubkey→全既知アドレスを試す) */
  private async _sendToAllDevices(
    fallbackAddress: string, dstPubkey: string, payload: BlePayload,
  ): Promise<boolean> {
    const addresses = bleService.getAllDeviceAddressesByPubkey(dstPubkey)
    const targets = addresses.length > 0 ? addresses : [fallbackAddress]
    if (targets.length === 0 || !targets[0]) return false
    const results = await Promise.all(targets.map(addr => this._send(addr, dstPubkey, payload)))
    return results.some(Boolean)
  }

  private async _send(deviceAddress: string, dstPubkey: string, payload: BlePayload): Promise<boolean> {
    if (!deviceAddress) return false
    try {
      const field = JSON.stringify(payload)
      // 送信サイズを必ず残す。単発経路とチャンク経路のどちらに入ったかは
      // ログからしか判別できず、実機の受け入れ確認(HANDOFF §6.2)で使う。
      const wire = estimateWireBytes(field, this.myPubkey, dstPubkey)
      const oversize = wire > BLE_SINGLE_PACKET_LIMIT
      if (oversize) {
        debugLogger.warn('BLE',
          `BleMessaging: ${wire}B > ${BLE_SINGLE_PACKET_LIMIT}B — チャンク経路 (t=${payload.t})`,
          `to=${deviceAddress} dst=${dstPubkey.slice(0, 12)}`)
      }
      await bleService.sendToAddress(
        deviceAddress, this.myPubkey, dstPubkey, field, 'message', 3,
      )
      debugLogger.success('BLE', `BleMessaging: sent t=${payload.t}`,
        `to=${deviceAddress} dst=${dstPubkey.slice(0, 12)} wire=${wire}B${oversize ? ' CHUNKED' : ''}`)
      debugLogger.trace('SUCCESS', {
        traceId: `msg:${payload.mid}`,
        operation: payload.t === 'cr' || payload.t === 'ca' || payload.t === 'cd'
          ? 'connection_request' : 'send_message',
        stage: 'TRANSPORT_ACCEPTED', transport: 'ble', peerPubkey: dstPubkey,
        messageId: payload.mid, requestId: payload.t === 'cr' ? payload.mid : undefined,
        outcome: 'success',
      })
      return true
    } catch (e: any) {
      debugLogger.error('BLE', `BleMessaging: send failed t=${payload.t}`, e?.message)
      return false
    }
  }

  // ── Unicode対応 Base64 ──
  private _fromBase64(b64: string): string {
    const binary = atob(b64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return new TextDecoder().decode(bytes)
  }
}

export const bleMessaging = new BleMessagingService()

