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
export async function configureNativeLocal(account: {publicKey:string;privateKey:string}, peers: string[], blocked: string[], inboxRelays: string[]) {
  if (Capacitor.getPlatform() !== 'android') return
  const secret = Uint8Array.from(account.privateKey.match(/.{2}/g) ?? [], b => parseInt(b,16))
  const keys: Record<string,string> = {}
  for (const peer of new Set(peers)) {
    if (!/^[0-9a-f]{64}$/i.test(peer) || blocked.includes(peer)) continue
    try { keys[peer] = btoa(String.fromCharCode(...nip44.v2.utils.getConversationKey(secret,peer))) } catch { /* invalid public point */ }
  }
  await NativeLocal.configureLocal({ pubkey:account.publicKey,keys,blocked,inboxRelays,enabled:transportPolicy.snapshot().enabled })
}

export async function clearNativeLocal() {
  sync = undefined
  if (Capacitor.getPlatform() === 'android') await NativeLocal.configureLocal({pubkey:'',keys:{},blocked:[],enabled:{ble:false,aware:false,nostr:false}})
}


export async function cancelNativeText(peerId: string, mid: string): Promise<void> {
  if (Capacitor.getPlatform() === 'android') await NativeLocal.cancelLocalText({ peerId, mid })
}
