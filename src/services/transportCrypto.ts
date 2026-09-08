/**
 * transportCrypto.ts
 * BLE / WiFi Aware 共通の E2EE 層（NIP-44 v2）
 *
 * 2026-07-18 導入の背景:
 *   - 従来 BLE は NIP-04 (AES-256-CBC, 認証タグなし=改竄検知不可・非推奨) を使用
 *   - WiFi Aware のテキストは**平文**で NAN follow-up に載っていた
 *   → 両トランスポートを NIP-44 v2 (secp256k1 ECDH + ChaCha20 + HMAC-SHA256 + padding)
 *     に統一する。Nostr DM (NIP-17 の seal) と同じ暗号方式になる。
 *
 * フォーマット:
 *   "ENCv2:"  + nip44暗号文(base64)                       … 平文 60,000バイト以下
 *   "ENCv2L:" + JSON{k,n,d}                               … 大容量ハイブリッド
 *       k = nip44(会話鍵, 使い捨て対称鍵(base64))
 *       n = secretbox nonce (base64)
 *       d = secretbox 暗号文 (base64)
 *     ※ nip44 は仕様上 65,535 バイトまでしか暗号化できないため、
 *       添付ファイル(base64 data URI)等は libsodium secretbox で本体を暗号化し、
 *       対称鍵だけを nip44 で包む。鍵の nip44 復号が成功する = 会話鍵を持つ
 *       正当な相手である、という認証は小容量時と同等に保たれる。
 *
 * fail-closed 方針:
 *   - 鍵未設定・暗号化失敗時に平文へフォールバックすることは**絶対にしない**。
 *     seal 系関数は例外を投げ、呼び出し側は送信自体を中止する。
 *   - 復号失敗(改竄・鍵不一致)も例外。呼び出し側はメッセージを破棄する。
 *
 * 互換性:
 *   - 受信側は旧形式(NIP-04 / 平文)も当面受理する(各呼び出し元で処理)。
 *     全端末が本バージョンに更新された後、旧形式の受理は削除すること
 *     (HANDOFF.md「移行メモ」参照)。
 */
import { encryptNip44, decryptNip44 } from './crypto'
import {
  generateSymmetricKey, encryptSecretBox, decryptSecretBox,
} from './crypto'
import { debugLogger } from './debugLogger'

export const ENC_PREFIX   = 'ENCv2:'
export const ENC_PREFIX_L = 'ENCv2L:'

/** nip44 の仕様上限は 65,535 バイト。マージンを取って 60,000 で切り替える */
const NIP44_MAX_PLAINTEXT_BYTES = 60_000

let _myPrivkey = ''
let _myPubkey  = ''

/** App.vue のアカウント初期化時(bleMessaging.setup と同じ場所)で呼ぶ */
export function setTransportKeys(pubkey: string, privkey: string): void {
  _myPubkey  = pubkey
  _myPrivkey = privkey
  debugLogger.info('E2EE', `transportCrypto keys set (pubkey=${pubkey.slice(0, 16)}…)`)
}

export function hasTransportKeys(): boolean {
  return _myPrivkey.length > 0 && _myPubkey.length > 0
}

export function getTransportPubkey(): string {
  return _myPubkey
}

/** WiFi Aware DataPath用のペア固有PSK(NIP-44会話鍵から導出) */
export async function getAwarePsk(peerPubkey: string): Promise<string> {
  if (!hasTransportKeys()) throw new Error('transport keys not set')
  const { deriveAwarePsk } = await import('./crypto')
  return deriveAwarePsk(_myPrivkey, peerPubkey)
}

/** WiFi Aware添付用の転送単位AES-256鍵(base64)。 */
export async function getAwareFileKey(peerPubkey: string, gid: string): Promise<string> {
  if (!hasTransportKeys()) throw new Error('transport keys not set')
  const { deriveAwareFileKey } = await import('./crypto')
  return deriveAwareFileKey(_myPrivkey, peerPubkey, gid)
}

/** データが本モジュールの暗号化形式かどうか */
export function isSealed(data: string): boolean {
  return data.startsWith(ENC_PREFIX) || data.startsWith(ENC_PREFIX_L)
}

// ── base64 ヘルパー (Uint8Array ↔ base64) ─────────────────────
function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(binary)
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/**
 * 相手向けに暗号化する。失敗時は例外(fail-closed)。
 * 呼び出し側は catch したら送信を中止し、平文で送ってはならない。
 */
export async function sealForPeer(peerPubkey: string, plaintext: string): Promise<string> {
  if (!hasTransportKeys()) {
    throw new Error('transportCrypto: keys not set — refusing to send unencrypted')
  }
  if (!peerPubkey || !/^[0-9a-f]{64}$/i.test(peerPubkey)) {
    throw new Error(`transportCrypto: invalid peer pubkey "${peerPubkey?.slice(0, 16)}"`)
  }

  const byteLen = new TextEncoder().encode(plaintext).length

  if (byteLen <= NIP44_MAX_PLAINTEXT_BYTES) {
    return ENC_PREFIX + encryptNip44(plaintext, _myPrivkey, peerPubkey)
  }

  // 大容量: secretbox 本体暗号化 + 鍵を nip44 でラップ
  const symKey = await generateSymmetricKey()
  const { ciphertext, nonce } = await encryptSecretBox(
    new TextEncoder().encode(plaintext), symKey)
  const wrappedKey = encryptNip44(bytesToBase64(symKey), _myPrivkey, peerPubkey)
  return ENC_PREFIX_L + JSON.stringify({
    k: wrappedKey,
    n: bytesToBase64(nonce),
    d: bytesToBase64(ciphertext),
  })
}

export interface OpenResult {
  plaintext: string
  /** false = 旧バージョンからの平文(明示的にopt-inした場合のみ返る) */
  encrypted: boolean
}

export interface OpenOptions {
  /**
   * true にすると、暗号化されていないデータを平文として受理し
   * { encrypted: false } を返す(旧バージョンとの移行期用)。
   *
   * 既定は false = fail-closed。呼び出し側が明示的に「平文でもよい」と
   * 宣言しない限り例外を投げる。
   */
  allowLegacyPlaintext?: boolean
}

/**
 * 受信データを復号する。
 * - ENCv2 / ENCv2L 形式 → 復号(失敗は例外=破棄)
 * - それ以外 → **既定では例外**。opts.allowLegacyPlaintext:true の時だけ
 *   平文として返す。
 *
 * 2026-08-06 変更の背景:
 *   従来は未暗号化データを黙って { encrypted:false } で返していた。
 *   現在の呼び出し元(bleMessaging / App.vue の messageReceived / fileReceived)は
 *   いずれも呼ぶ前に isSealed() で弾いているため実害は無かったが、
 *   「呼び出し側が忘れたら平文が通る」という形は
 *   ダウングレード攻撃に対して脆い既定値である。
 *   sealForPeer が fail-closed なのだから、対になる open も fail-closed に揃える。
 *   新しい受信経路を追加した開発者が isSealed() を書き忘れても、
 *   平文が素通りするのではなく例外で落ちる。
 */
export async function openFromPeer(
  senderPubkey: string,
  data: string,
  opts: OpenOptions = {},
): Promise<OpenResult> {
  if (data.startsWith(ENC_PREFIX)) {
    if (!hasTransportKeys()) throw new Error('transportCrypto: keys not set')
    const plaintext = decryptNip44(data.slice(ENC_PREFIX.length), _myPrivkey, senderPubkey)
    return { plaintext, encrypted: true }
  }
  if (data.startsWith(ENC_PREFIX_L)) {
    if (!hasTransportKeys()) throw new Error('transportCrypto: keys not set')
    const env = JSON.parse(data.slice(ENC_PREFIX_L.length)) as { k: string; n: string; d: string }
    const symKeyB64 = decryptNip44(env.k, _myPrivkey, senderPubkey)
    const plainBytes = await decryptSecretBox(
      base64ToBytes(env.d), base64ToBytes(env.n), base64ToBytes(symKeyB64))
    return { plaintext: new TextDecoder().decode(plainBytes), encrypted: true }
  }
  // 旧形式(平文)。既定では拒否する。
  if (!opts.allowLegacyPlaintext) {
    debugLogger.warn('E2EE',
      `openFromPeer: unsealed data from ${senderPubkey.slice(0, 16)}… — rejected (fail-closed)`)
    throw new Error('transportCrypto: unsealed payload rejected')
  }
  return { plaintext: data, encrypted: false }
}
