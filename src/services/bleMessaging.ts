/**
 * bleMessaging.ts — BLEメッシュ経由の接続リクエスト・メッセージ送受信 (プロトコルv3)
 *
 * 【2026-07-18 v3 全面書き換え】後方互換なし。全端末を同時に更新すること。
 *
 * MeshMessage.payload = Base64(JSON):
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

import { bleService } from './bleService'
import { debugLogger } from './debugLogger'
import { sealForPeer, openFromPeer, isSealed } from './transportCrypto'
import type { MeshMessage } from '../../ble-mesh-plugin/src/definitions'

export const BLE_PROTOCOL_VERSION = 3

/**
 * ネイティブが単発GATT書き込みで送れる上限(BleMeshService.writeMessageToGatt)。
 * これを1バイトでも超えるとチャンク経路に入る。
 *
 * ── なぜここが効くのか (2026-08-15 実測) ─────────────────────────────
 * 1パケット508Bのうち、実際のメッセージ本文は 30B = 全体の 5.9% しかない。
 *   実データ(平文)                       30B
 *   NIP-44の暗号化オーバーヘッド           69B
 *   sealedのbase64化 (+33%)              39B
 *   v3外装 {v,t,c,mid}                   59B
 *   MeshMessage外装(msgId36+src64+dst64) 244B  ← 最大
 * このため BLE では日本語10文字でチャンク経路に落ちていた。さらに
 * チャンク経路は実機で一度も成功していない(全て約900msの
 * リトライ梯子を回して失敗)。つまり「11文字以上はBLEで送れない」状態だった。
 *
 * 本コミットでは payload の二重base64(+67B)を除去して21文字まで伸ばした。
 * 外装244Bの削減とチャンク層の作り直しは別途(HANDOFF §8参照)。
 */
export const BLE_SINGLE_PACKET_LIMIT = 509

/** MeshMessage としてGATTに載る実バイト数を見積もる。
 *  ネイティブの MeshMessage.toJson() と同じ構造で計算する。 */
export function estimateWireBytes(payloadField: string, srcPubkey: string, dstPubkey: string): number {
  const envelope = JSON.stringify({
    msgId: '00000000-0000-0000-0000-000000000000',
    ttl: 3,
    type: 'message',
    srcPubkey,
    dstPubkey,
    payload: '',
  })
  return new TextEncoder().encode(envelope).length
    + new TextEncoder().encode(payloadField).length
}

export type BlePayloadType = 'msg' | 'ack' | 'cr' | 'ca' | 'cd' | 'sync'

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
}

export interface IncomingBleMessage {
  fromPubkey: string
  /** 復号済みコンテンツ */
  content: string
  transport: 'ble'
  ts: number
  mid?: string
}

export class BleMessagingService {
  onConnectRequest?: (req: IncomingBleRequest) => void
  onConnectResponse?: (fromPubkey: string, accepted: boolean) => void
  /** 復号済みチャットメッセージ */
  onMessage?: (msg: IncomingBleMessage) => void
  /** 暗号化ACK受信: 元メッセージmid */
  onAck?: (fromPubkey: string, mid: string) => void
  /** 同一アカウント端末からの同期ペイロード(復号済み) */
  onSyncMessage?: (payload: string) => void

  private myPubkey = ''

  setup(pubkey: string) {
    this.myPubkey = pubkey
  }

  /** bleServiceのmessageReceivedハンドラに登録 */
  attachToBleService() {
    bleService.onMessageReceived = (msg: MeshMessage, fromAddress: string, hopCount: number) => {
      void this.handleIncoming(msg, fromAddress, hopCount)
    }
    debugLogger.info('BLE', 'BleMessaging: attached to bleService.onMessageReceived (v3)')
  }

  private async handleIncoming(msg: MeshMessage, fromAddress: string, hopCount: number) {
    if (!msg.srcPubkey) return
    if (msg.type !== 'message') return  // announce等はネイティブ/別経路で処理

    let payload: BlePayload
    try {
      payload = JSON.parse(this._decodeField(msg.payload))
    } catch {
      debugLogger.warn('BLE', 'BleMessaging: unparsable payload — discarded')
      return
    }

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
    } catch (e: any) {
      debugLogger.warn('BLE', `BleMessaging: decrypt failed (t=${payload.t}) — discarded`, e?.message)
      return
    }

    debugLogger.info('BLE', `BleMessaging: received t=${payload.t}`,
      `from=${msg.srcPubkey.slice(0, 12)} hops=${hopCount}`)

    switch (payload.t) {
      case 'msg':
        this.onMessage?.({
          fromPubkey: msg.srcPubkey,
          content: plain,
          transport: 'ble',
          ts: Date.now(),
          mid: payload.mid,
        })
        break

      case 'ack': {
        // plain = JSON {mid}
        try {
          const ack = JSON.parse(plain)
          if (typeof ack.mid === 'string' && ack.mid) {
            this.onAck?.(msg.srcPubkey, ack.mid)
          }
        } catch {
          debugLogger.warn('BLE', 'BleMessaging: malformed ack — discarded')
        }
        break
      }

      case 'cr': {
        // plain = JSON {dn, h, av?}
        let meta = { dn: '', h: '', av: undefined as string | undefined }
        try { meta = { ...meta, ...JSON.parse(plain) } } catch { /* メタなしでも受理 */ }
        this.onConnectRequest?.({
          fromPubkey: msg.srcPubkey,
          fromDeviceAddress: fromAddress,
          displayName: meta.dn,
          handle: meta.h,
          avatarUri: meta.av,
          transport: 'ble',
        })
        break
      }

      case 'ca':
        debugLogger.success('BLE', `connect_accept from ${msg.srcPubkey.slice(0, 12)}`)
        this.onConnectResponse?.(msg.srcPubkey, true)
        break

      case 'cd':
        debugLogger.info('BLE', `connect_decline from ${msg.srcPubkey.slice(0, 12)}`)
        this.onConnectResponse?.(msg.srcPubkey, false)
        break

      case 'sync':
        this.onSyncMessage?.(plain)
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

  /** 接続リクエスト(表示名等は暗号化ペイロード内)
   *
   * ── toAllDevices を false → true に変更 (2026-08-15) ──────────────
   * crだけが「呼び出し元が渡した1アドレス」にしか送っていなかった。
   * 他の全type(msg/ack/ca/cd/sync)は既にpubkey→全既知アドレスへ送っている。
   * AndroidのランダムMACローテーションで同一pubkeyが複数アドレスを持つ状況では、
   * 1アドレスに賭ける理由がない(実機ログ2026-08-14: 3アドレス保持中に
   * 死んだ1本を選び続けて5回連続で失敗)。 */
  async sendConnectRequest(deviceAddress: string, dstPubkey: string,
                           dn: string, h: string, av?: string): Promise<boolean> {
    return this._sealAndSend(deviceAddress, dstPubkey, 'cr',
      JSON.stringify({ dn, h, ...(av ? { av } : {}) }), undefined, true)
  }

  /** 接続承認(全既知アドレスへ) */
  async sendConnectAccept(deviceAddress: string, dstPubkey: string): Promise<boolean> {
    return this._sealAndSend(deviceAddress, dstPubkey, 'ca', '{}', undefined, true)
  }

  /** 接続拒否 */
  async sendConnectDecline(deviceAddress: string, dstPubkey: string): Promise<boolean> {
    return this._sealAndSend(deviceAddress, dstPubkey, 'cd', '{}', undefined, true)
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
    let sealed: string
    try {
      sealed = await sealForPeer(dstPubkey, plain)
    } catch (e: any) {
      debugLogger.error('BLE', `E2EE encrypt failed (t=${t}) — send aborted (fail-closed)`, e?.message)
      return false
    }
    const payload: BlePayload = { v: BLE_PROTOCOL_VERSION, t, c: sealed, ...(mid ? { mid } : {}) }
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
      // 送信サイズを必ず残す。実機ログ(2026-08-14)では「送信失敗」しか出ず、
      // 単発経路とチャンク経路のどちらに入ったのかログから判別できなかった。
      // BLE_SINGLE_PACKET_LIMIT を超えていれば、その時点でチャンク経路である。
      const wire = estimateWireBytes(field, this.myPubkey, dstPubkey)
      const oversize = wire > BLE_SINGLE_PACKET_LIMIT
      if (oversize) {
        debugLogger.warn('BLE',
          `BleMessaging: ${wire}B > ${BLE_SINGLE_PACKET_LIMIT}B — チャンク経路 (t=${payload.t})`,
          `to=${deviceAddress} dst=${dstPubkey.slice(0, 12)}`)
      }
      await bleService.sendToAddress(deviceAddress, this.myPubkey, dstPubkey, field, 'message', 3)
      debugLogger.success('BLE', `BleMessaging: sent t=${payload.t}`,
        `to=${deviceAddress} dst=${dstPubkey.slice(0, 12)} wire=${wire}B${oversize ? ' CHUNKED' : ''}`)
      return true
    } catch (e: any) {
      debugLogger.error('BLE', `BleMessaging: send failed t=${payload.t}`, e?.message)
      return false
    }
  }

  /**
   * MeshMessage.payload を BlePayload の JSON 文字列に戻す。
   *
   * 新形式(2026-08-15〜)は JSON をそのまま入れるので '{' で始まる。
   * 旧形式は同じ JSON を Base64 したものだった。Base64 のアルファベットに
   * '{' は含まれないので、先頭1文字で確実に判別できる。
   *
   * 旧形式の受理を残しているのは、この変更が「両端末を同時に更新しないと
   * 一切通信できない」類の変更にならないようにするため。送信は常に新形式。
   */
  private _decodeField(field: string): string {
    if (field.startsWith('{')) return field
    const binary = atob(field)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return new TextDecoder().decode(bytes)
  }
}

export const bleMessaging = new BleMessagingService()
