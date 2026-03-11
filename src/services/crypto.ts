/**
 * crypto.ts
 * Nostr鍵ペア生成・管理 + libsodiumによるE2E暗号化ユーティリティ
 */
import { generateSecretKey, getPublicKey, nip44 } from 'nostr-tools'
// @noble/hashes/utils の代わりにインライン実装
function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('')
}
function hexToBytes(hex: string): Uint8Array {
  const arr = new Uint8Array(hex.length / 2)
  for (let i = 0; i < hex.length; i += 2) arr[i / 2] = parseInt(hex.slice(i, i + 2), 16)
  return arr
}

// libsodiumは遅延ロード
let _sodium: typeof import('libsodium-wrappers') | null = null
async function getSodium() {
  if (!_sodium) {
    const sodium = await import('libsodium-wrappers')
    await sodium.ready
    _sodium = sodium
  }
  return _sodium
}

// ============================================================
// 鍵ペア
// ============================================================

export interface KeyPair {
  privateKey: string // hex
  publicKey: string  // hex
}

/** 新しいNostr鍵ペアを生成 */
export function generateKeyPair(): KeyPair {
  const sk = generateSecretKey()
  const pk = getPublicKey(sk)
  return {
    privateKey: bytesToHex(sk),
    publicKey: pk,
  }
}

// ============================================================
// NIP-44 暗号化（Nostr DM用）
// ============================================================

/**
 * NIP-44でメッセージを暗号化
 * @param plaintext 平文
 * @param senderPrivkey 送信者秘密鍵（hex）
 * @param recipientPubkey 受信者公開鍵（hex）
 */
export function encryptNip44(
  plaintext: string,
  senderPrivkey: string,
  recipientPubkey: string
): string {
  const sk = hexToBytes(senderPrivkey)
  const conversationKey = nip44.v2.utils.getConversationKey(sk, recipientPubkey)
  return nip44.v2.encrypt(plaintext, conversationKey)
}

/**
 * NIP-44でメッセージを復号
 */
export function decryptNip44(
  ciphertext: string,
  recipientPrivkey: string,
  senderPubkey: string
): string {
  const sk = hexToBytes(recipientPrivkey)
  const conversationKey = nip44.v2.utils.getConversationKey(sk, senderPubkey)
  return nip44.v2.decrypt(ciphertext, conversationKey)
}

// ============================================================
// ローカルストレージ暗号化（libsodium secretbox）
// WiFi Directで送受信するデータのバイナリ暗号化
// ============================================================

/**
 * ランダムな対称鍵を生成（WiFi Direct用）
 */
export async function generateSymmetricKey(): Promise<Uint8Array> {
  const sodium = await getSodium()
  return sodium.randombytes_buf(sodium.crypto_secretbox_KEYBYTES)
}

/**
 * secretboxで暗号化
 */
export async function encryptSecretBox(
  data: Uint8Array,
  key: Uint8Array
): Promise<{ ciphertext: Uint8Array; nonce: Uint8Array }> {
  const sodium = await getSodium()
  const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES)
  const ciphertext = sodium.crypto_secretbox_easy(data, nonce, key)
  return { ciphertext, nonce }
}

/**
 * secretboxで復号
 */
export async function decryptSecretBox(
  ciphertext: Uint8Array,
  nonce: Uint8Array,
  key: Uint8Array
): Promise<Uint8Array> {
  const sodium = await getSodium()
  const result = sodium.crypto_secretbox_open_easy(ciphertext, nonce, key)
  if (!result) throw new Error('Decryption failed')
  return result
}
