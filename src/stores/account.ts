/**
 * stores/account.ts
 */
import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import type { Account } from '@/types'
import { generateKeyPair } from '@/services/crypto'
import { loadAccount, saveAccount, deleteAccount } from '@/services/storage'

function hexToBytes(hex: string): Uint8Array {
  const arr = new Uint8Array(hex.length / 2)
  for (let i = 0; i < hex.length; i += 2) arr[i / 2] = parseInt(hex.slice(i, i + 2), 16)
  return arr
}

export const useAccountStore = defineStore('account', () => {
  const account = ref<Account | null>(null)
  const isLoading = ref(false)

  const isLoggedIn = computed(() => account.value !== null)
  const publicKey = computed(() => account.value?.publicKey ?? '')
  const privateKey = computed(() => account.value?.privateKey ?? '')
  const handle = computed(() => account.value?.handle ?? '')
  const displayName = computed(() => account.value?.displayName ?? '')

  async function init(): Promise<void> {
    isLoading.value = true
    try { account.value = await loadAccount() }
    finally { isLoading.value = false }
  }

  /** App.vue 互換: ログイン済みなら true */
  async function loadAccount_(): Promise<boolean> {
    await init()
    return account.value !== null
  }

  /**
   * 新規アカウント作成
   * createAccount({ handle, displayName }) または createAccount(handle, displayName) に対応
   */
  async function createAccount(
    paramsOrHandle: { handle: string; displayName: string; avatar?: string; bio?: string } | string,
    displayNameArg?: string,
  ): Promise<void> {
    const params = typeof paramsOrHandle === 'string'
      ? { handle: paramsOrHandle, displayName: displayNameArg ?? paramsOrHandle }
      : paramsOrHandle
    const keys = generateKeyPair()
    const newAccount: Account = {
      privateKey: keys.privateKey,
      publicKey: keys.publicKey,
      handle: params.handle,
      displayName: params.displayName,
      avatar: params.avatar,
      avatarUri: params.avatar,  // 両フィールドを同期
      bio: params.bio,
      createdAt: Date.now(),
    }
    await saveAccount(newAccount)
    account.value = newAccount
  }

  async function updateProfile(
    paramsOrHandle: { handle?: string; displayName?: string; avatar?: string; bio?: string } | string,
    displayNameArg?: string,
    avatarArg?: string | null,
  ): Promise<void> {
    if (!account.value) return
    const params = typeof paramsOrHandle === 'string'
      ? { handle: paramsOrHandle, displayName: displayNameArg, avatar: avatarArg ?? undefined }
      : paramsOrHandle
    const updated: Account = { ...account.value, ...params }
    // avatar ↔ avatarUri を常に同期（どちらのフィールドで読んでも取れるように）
    if ('avatar' in params && params.avatar !== undefined) updated.avatarUri = params.avatar
    await saveAccount(updated)
    account.value = updated
  }

  function exportAccountData(): string {
    if (!account.value) throw new Error('No account')
    // avatarはbase64画像でQR上限(7KB)を超えるため除外
    // インポート後にNostr等から再取得する想定
    return JSON.stringify({
      version: 1,
      privateKey: account.value.privateKey,
      handle: account.value.handle,
      displayName: account.value.displayName,
      bio: account.value.bio,
      createdAt: account.value.createdAt,
    })
  }

  /** 公開鍵のみをQR用にエクスポート（コンタクト追加用） */
  function exportContactQR(): string {
    if (!account.value) throw new Error('No account')
    return JSON.stringify({
      type: 'contact',
      pubkey: account.value.publicKey,
      handle: account.value.handle,
      displayName: account.value.displayName,
    })
  }

  /**
   * importAccountData(jsonString) または
   * importAccount(privateKeyHex, handle, displayName) に対応
   */
  async function importAccountData(
    dataOrPrivkey: string,
    handleArg?: string,
    displayNameArg?: string,
  ): Promise<void> {
    let privateKeyHex: string
    let handle_: string
    let displayName_: string
    let avatar: string | undefined
    let bio: string | undefined
    let createdAt: number

    if (handleArg !== undefined) {
      // 3引数形式: importAccount(privateKeyHex, handle, displayName)
      privateKeyHex = dataOrPrivkey
      handle_ = handleArg
      displayName_ = displayNameArg ?? handleArg
      createdAt = Date.now()
    } else {
      // JSON形式
      const parsed = JSON.parse(dataOrPrivkey)
      if (parsed.version !== 1) throw new Error('Unsupported version')
      privateKeyHex = parsed.privateKey
      handle_ = parsed.handle
      displayName_ = parsed.displayName
      avatar = parsed.avatar
      bio = parsed.bio
      createdAt = parsed.createdAt
    }

    const { getPublicKey } = await import('nostr-tools')
    const publicKey_ = getPublicKey(hexToBytes(privateKeyHex))

    const imported: Account = {
      privateKey: privateKeyHex,
      publicKey: publicKey_,
      handle: handle_,
      displayName: displayName_,
      avatar,
      bio,
      createdAt,
    }
    await saveAccount(imported)
    account.value = imported
  }

  async function removeAccount(): Promise<void> {
    await deleteAccount()
    account.value = null
  }

  return {
    account, isLoading, isLoggedIn, publicKey, privateKey, handle, displayName,
    init,
    loadAccount: loadAccount_,
    createAccount,
    updateProfile,
    exportAccountData,
    exportContactQR,
    importAccountData,
    importAccount: importAccountData,  // エイリアス
    removeAccount,
    deleteAccount: removeAccount,      // エイリアス
  }
})
