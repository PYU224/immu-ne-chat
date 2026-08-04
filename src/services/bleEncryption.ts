/**
 * bleEncryption.ts
 * BLE / WiFi Direct メッセージの E2EE 暗号化
 *
 * 2026-07-18: 送信は NIP-44 v2 (transportCrypto.ts) に移行済み。
 *   本ファイルに残る NIP-04 (ECDH secp256k1 + AES-256-CBC) は
 *   **旧バージョンからの受信互換のためだけ**に残している。
 *   NIP-04 は認証タグを持たず改竄検知ができない非推奨方式のため、
 *   新規の暗号化に使ってはならない(encryptBlePayload は削除済み)。
 *   全端末の移行完了後、このファイルごと削除すること。
 */

import * as nip04 from 'nostr-tools/nip04'

function hexToBytes(hex: string): Uint8Array {
  const arr = new Uint8Array(hex.length / 2)
  for (let i = 0; i < arr.length; i++)
    arr[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return arr
}

/** 旧バージョン(NIP-04)からの受信メッセージ復号専用 */
export async function decryptLegacyNip04Payload(
  myPrivkeyHex: string,
  senderPubkeyHex: string,
  encrypted: string
): Promise<string> {
  return nip04.decrypt(hexToBytes(myPrivkeyHex), senderPubkeyHex, encrypted)
}
