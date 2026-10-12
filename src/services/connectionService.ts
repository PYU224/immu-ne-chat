import { connectionLedger, type ConnectionRequest } from './connectionLedger'
import { bleMessaging } from './bleMessaging'
import { nostrService } from './nostrService'
import { transportPolicy } from './transportPolicy'
import { debugLogger } from './debugLogger'
import type { Account } from '@/types'

const sending = new Map<string, Promise<'ble' | 'nostr'>>()
function active(account: Account) {
  if (nostrService.account?.publicKey !== account.publicKey) throw new Error('Account changed')
}
export function requestConnection(account: Account, peer: string): Promise<'ble' | 'nostr'> {
  const key = `${account.publicKey}:${peer}`
  const existing = sending.get(key)
  if (existing) return existing
  const task = (async () => {
    const request = await connectionLedger.begin(account.publicKey, peer)
    active(account)
    let route: 'ble' | 'nostr' | undefined
    if (transportPolicy.isAllowed('ble') && await bleMessaging.sendConnectRequest('', peer,
      account.displayName, account.handle, undefined, request)) route = 'ble'
    active(account)
    if (!route && transportPolicy.isAllowed('nostr')) {
      await nostrService.sendConnectionRequest(peer, request); route = 'nostr'
    }
    active(account)
    if (!route) throw new Error('No connection request route')
    await connectionLedger.markSent(account.publicKey, peer, request.requestId, route)
    debugLogger.info('APP', 'connection_request_waiting', `requestId=${request.requestId} route=${route} peer=${peer.slice(0,16)}`)
    return route
  })().finally(() => sending.delete(key))
  sending.set(key, task)
  return task
}

/** The user's saved decision is reused after failure. Every retry resolves current routes. */
export async function replyConnection(account: Account, req: ConnectionRequest, accepted: boolean) {
  active(account)
  let route: 'ble' | 'nostr' | undefined
  if (transportPolicy.isAllowed('ble')) {
    const ok = accepted
      ? await bleMessaging.sendConnectAccept(req.fromDeviceAddress ?? '', req.fromPubkey, req.requestId)
      : await bleMessaging.sendConnectDecline(req.fromDeviceAddress ?? '', req.fromPubkey, req.requestId)
    if (ok) route = 'ble'
  }
  active(account)
  if (!route && transportPolicy.isAllowed('nostr')) {
    await nostrService.sendConnectionResponse(req.fromPubkey, accepted, req.requestId); route = 'nostr'
  }
  active(account)
  if (!route) throw new Error('No connection reply route')
  debugLogger.info('APP', 'connection_response_sent', `requestId=${req.requestId} route=${route} accepted=${accepted}`)
  return route
}
