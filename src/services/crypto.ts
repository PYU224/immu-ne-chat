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
async function getSodium(): Promise<typeof import('libsodium-wrappers')> {
  if (!_sodium) {
    // 2026-07-18: libsodium-wrappers の ESM dist は default export のみ
    // (named export なし)。名前空間を直接使うと環境によって
    // sodium.ready / randombytes_buf が undefined になるため、
    // default があればそちらを使う(両形状に対応する防御的interop)。
    const mod: any = await import('libsodium-wrappers')
    const sodium = mod?.default ?? mod
    await sodium.ready
    _sodium = sodium as typeof import('libsodium-wrappers')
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

/**
 * WiFi Aware DataPath用のペア固有PSKを導出する(2026-07-18)。
 * 以前は全端末共通の固定文字列がKotlinにハードコードされていた。
 * NIP-44会話鍵(ECDH由来・両者で同一)にドメイン分離タグを混ぜてSHA-256し、
 * 先頭32文字(hex)をWPA3 SAEパスフレーズとして使う(有効長8-63の範囲内)。
 */
export async function deriveAwarePsk(myPrivkeyHex: string, peerPubkeyHex: string): Promise<string> {
  const sk = hexToBytes(myPrivkeyHex)
  const conversationKey = nip44.v2.utils.getConversationKey(sk, peerPubkeyHex)
  const tag = new TextEncoder().encode('immunechat-aware-psk-v1')
  const material = new Uint8Array(conversationKey.length + tag.length)
  material.set(conversationKey, 0)
  material.set(tag, conversationKey.length)
  const digest = await crypto.subtle.digest('SHA-256', material)
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32)
}

/**
 * Phase 2添付用の転送単位AES-256鍵。
 * NIP-44会話鍵を基点に、DataPath用PSKとは別ドメインかつgidごとに導出する。
 * 秘密鍵そのものはNativeへ渡さず、この使い捨て鍵だけを両端のNativeへ渡す。
 */
export async function deriveAwareFileKey(
  myPrivkeyHex: string,
  peerPubkeyHex: string,
  gid: string,
): Promise<string> {
  if (!/^[A-Za-z0-9_.:-]{1,48}$/.test(gid)) throw new Error('invalid attachment gid')
  const sk = hexToBytes(myPrivkeyHex)
  const conversationKey = nip44.v2.utils.getConversationKey(sk, peerPubkeyHex)
  const context = new TextEncoder().encode(`immunechat-aware-file-v2:${gid}`)
  const material = new Uint8Array(conversationKey.length + context.length)
  material.set(conversationKey, 0)
  material.set(context, conversationKey.length)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', material))
  let binary = ''
  for (const value of digest) binary += String.fromCharCode(value)
  return btoa(binary)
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
