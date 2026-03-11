/**
 * bleEncryption.ts
 * BLE / WiFi Direct メッセージの E2EE 暗号化
 *
 * 方式: NIP-04 互換 (ECDH secp256k1 + AES-256-CBC)
 *   - nostr-tools の nip04.encrypt / nip04.decrypt をそのまま使用
 *   - BLE/WiFi Direct パケットを第三者が傍受しても復号不可
 */

import * as nip04 from 'nostr-tools/nip04'

function hexToBytes(hex: string): Uint8Array {
  const arr = new Uint8Array(hex.length / 2)
  for (let i = 0; i < arr.length; i++)
    arr[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return arr
}

export async function encryptBlePayload(
  myPrivkeyHex: string,
  theirPubkeyHex: string,
  plaintext: string
): Promise<string> {
  return nip04.encrypt(hexToBytes(myPrivkeyHex), theirPubkeyHex, plaintext)
}

export async function decryptBlePayload(
  myPrivkeyHex: string,
  senderPubkeyHex: string,
  encrypted: string
): Promise<string> {
  return nip04.decrypt(hexToBytes(myPrivkeyHex), senderPubkeyHex, encrypted)
}
