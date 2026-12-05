import { maySendMessage } from './sendLifecycle'
import { Capacitor, registerPlugin } from '@capacitor/core'
import { nip44 } from 'nostr-tools'
import { transportPolicy } from './transportPolicy'

interface NativeLocalPlugin {
  cancelLocalText(options: { peerId: string; mid: string }): Promise<void>
  claimNostrNotification(options: {account: string; peer: string; mid: string; content: string}): Promise<{claimed: boolean}>
  configureLocal(options: object): Promise<void>
  sendLocalText(options: { peerId: string; content: string; mid: string }): Promise<{route: 'ble'|'aware'}>
}
export const NativeLocal = registerPlugin<NativeLocalPlugin>('WifiAware')
let sync: (() => Promise<void>) | undefined
export function setNativeLocalSync(callback: () => Promise<void>) { sync = callback }
export async function sendNativeText(peerId: string, content: string, mid: string) {
  if (!sync) throw new Error('native local delivery not configured')
  await sync()
  if (!maySendMessage(peerId, mid)) throw new Error('MESSAGE_CANCELLED')
  return NativeLocal.sendLocalText({peerId,content,mid})
}
/** Conversation keys by account and peer. Each is an ECDH, and this runs before every
 * native send; recomputing every contact's key there delayed each message. */
const conversationKeys = new Map<string, string>()
/** The configuration the native runtime last accepted, to skip identical updates. */
let lastConfiguration = ''
export async function configureNativeLocal(account: {publicKey:string;privateKey:string}, peers: string[], blocked: string[], inboxRelays: string[]) {
  if (Capacitor.getPlatform() !== 'android') return
  let secret: Uint8Array | undefined
  const keys: Record<string,string> = {}
  for (const peer of new Set(peers)) {
    if (!/^[0-9a-f]{64}$/i.test(peer) || blocked.includes(peer)) continue
    const id = `${account.publicKey}:${peer}`
    let key = conversationKeys.get(id)
    if (key === undefined) {
      secret ??= Uint8Array.from(account.privateKey.match(/.{2}/g) ?? [], b => parseInt(b,16))
      try { key = btoa(String.fromCharCode(...nip44.v2.utils.getConversationKey(secret,peer))) } catch { continue /* invalid public point */ }
      conversationKeys.set(id, key)
    }
    keys[peer] = key
  }
  const options = { pubkey:account.publicKey,keys,blocked,inboxRelays,enabled:transportPolicy.snapshot().enabled }
  const configuration = JSON.stringify(options)
  if (configuration === lastConfiguration) return
  await NativeLocal.configureLocal(options)
  lastConfiguration = configuration
}

export async function clearNativeLocal() {
  sync = undefined
  conversationKeys.clear()
  lastConfiguration = ''
  if (Capacitor.getPlatform() === 'android') await NativeLocal.configureLocal({pubkey:'',keys:{},blocked:[],enabled:{ble:false,aware:false,nostr:false}})
}


export async function cancelNativeText(peerId: string, mid: string): Promise<void> {
  if (Capacitor.getPlatform() === 'android') await NativeLocal.cancelLocalText({ peerId, mid })
}
