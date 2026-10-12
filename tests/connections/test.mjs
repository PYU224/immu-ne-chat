import assert from 'node:assert/strict'
import { readFile, rm } from 'node:fs/promises'
import { build } from 'esbuild'
import path from 'node:path'
const root = process.cwd(), bundle = path.join(root, 'tests/connections/.test-bundle.mjs')
// Run the actual App.vue connection handlers with storage, UI and radios at the boundary.
const app = await readFile('src/App.vue', 'utf8')
const handlers = app.slice(app.indexOf('type IncomingRequestState ='), app.indexOf('// peerFoundデバウンス:'))
  .replace("let initializedAccountPubkey = ''", '').replace('let awareLifecycle: WifiAwareLifecycleController | null = null', '')
try {
  await build({ stdin: { contents: `
    import { ref } from 'vue'; const watch = () => {}; 
    import { ConnectionLedger, CONNECTION_TTL, type ConnectionRequest } from './src/services/connectionLedger';
    export { ConnectionLedger, CONNECTION_TTL };
    export { requestConnection, replyConnection } from './src/services/connectionService';
    export function ui(env: any) {
      const { accountStore, conversationsStore, connectionLedger, replyConnection, toasts } = env;
      const settingsStore = { settings: { connectionNotificationsEnabled: true } };
      const debugLogger = new Proxy({}, { get: () => () => {} });
      const router = { push() {} }, t = (s: string) => s;
      const toastController = { create: async (v: any) => ({ present: async () => { toasts.push(v) } }) };
      const setTimeout = (fn: () => void) => { fn(); return 0 };
      ${handlers}
      return { handleIncomingRequest, acceptRequest, rejectRequest, retryConnectionReply, handleConnectResponse,
        connectionBusy, connectionError, showConnectDialog, incomingRequest, savedDecision, restoreConnectionRequest };
    }`, resolveDir: root, loader: 'ts' }, bundle: true, format: 'esm', platform: 'node', outfile: bundle,
    packages: 'external', alias: { '@capacitor/preferences': path.join(root, 'tests/social/stubs/preferences.js') },
    plugins: [{ name: 'boundaries', setup(b) {
      b.onResolve({ filter: /\/(bleMessaging|nostrService|transportPolicy|debugLogger)$/ }, args => ({ path: args.path.split('/').at(-1), namespace: 'mock' }))
      b.onLoad({ filter: /.*/, namespace: 'mock' }, ({ path: p }) => ({ loader: 'js', contents: {
        bleMessaging: `export const bleMessaging = new Proxy({}, {get: (_, method) => async (...args) => { globalThis.connectionTest.calls.push(['ble',method,...args]); return globalThis.connectionTest.ble }})`,
        nostrService: `export const nostrService = {get account() {return globalThis.connectionTest.account},
          async sendConnectionRequest(...args) { globalThis.connectionTest.calls.push(['nostr','request',...args]); if (!globalThis.connectionTest.nostr) throw Error('offline') },
          async sendConnectionResponse(...args) { globalThis.connectionTest.calls.push(['nostr','response',...args]); if (!globalThis.connectionTest.nostr) throw Error('offline') } }`,
        transportPolicy: `export const transportPolicy = {isAllowed: route => globalThis.connectionTest.allowed.includes(route)}`,
        debugLogger: `export const debugLogger = new Proxy({}, {get: () => () => {}})`,
      }[p] }))
    }}],
  })
  const { ConnectionLedger, CONNECTION_TTL, ui, requestConnection, replyConnection } = await import(bundle)
  const a = 'a'.repeat(64), b = 'b'.repeat(64), c = 'c'.repeat(64)
  let clock = 1000000, seq = 0
  const data = new Map()
  const storage = { get: async ({key}) => ({value: data.get(key) ?? null}), set: async ({key,value}) => { data.set(key,value) } }
  const fresh = () => new ConnectionLedger(storage, () => clock, () => `req_${++seq}`)
  const ledger = fresh()
  const one = await ledger.begin(a,b), again = await fresh().begin(a,b)
  assert.equal(one.requestId, again.requestId, 'request id survives restart and manual resend')
  assert(!await ledger.matches(a,c,one.requestId), 'response peer must match')
  assert(!await ledger.matches(c,b,one.requestId), 'account isolation')
  assert(!await ledger.matches(a,b,'wrong'), 'response id must match')
  await ledger.markSent(a,b,one.requestId,'ble')
  assert(await ledger.matches(a,b,one.requestId), 'Nostr reply may answer a BLE request')
  await ledger.finish(a,b,one.requestId,true)
  assert(!await ledger.matches(a,b,one.requestId), 'committed response cannot replay')
  const later = await ledger.begin(a,b)
  assert.notEqual(later.requestId,one.requestId)
  clock += CONNECTION_TTL + 1
  assert(!await ledger.matches(a,b,later.requestId), 'expired request cannot accept a reply')

  const req = {fromPubkey:a, requestId:'in_1', createdAt:clock, expiresAt:clock+CONNECTION_TTL, displayName:'A',handle:'a',transport:'ble',fromDeviceAddress:'return-address'}
  const contacts = new Map(), follows = new Set([a]), blocks = new Set(), toasts = []
  const accountStore = {account:{publicKey:b}}
  const conversationsStore = { contacts, followList:follows, blockList:blocks,
    saveContact: async p => contacts.set(p.publicKey,p),
    follow: async p => { const changed = !follows.has(p); follows.add(p); return changed }, getOrCreateConversation() {} }
  let failures = 3, replies = 0
  const env = { accountStore, conversationsStore, connectionLedger:ledger, toasts,
    replyConnection: async () => { replies++; if (failures-- > 0) throw Error('reverse GATT unavailable') } }
  const screen = ui(env)
  await screen.handleIncomingRequest(req)
  assert(screen.showConnectDialog.value, 'one-way QR follow must still show a new approval request')
  await screen.acceptRequest()
  assert.equal(replies,3, 'bounded retries')
  assert(screen.showConnectDialog.value, 'reply failure must not close the approval dialog')
  assert(screen.connectionError.value)
  const restarted = ui({...env, connectionLedger:fresh()})
  await restarted.restoreConnectionRequest()
  assert.equal(restarted.savedDecision.value,true, 'approval and retry survive restart')
  await restarted.retryConnectionReply()
  assert(!restarted.showConnectDialog.value)
  const sentReplies = replies
  for(let i=0;i<10;i++) await restarted.handleIncomingRequest(req)
  assert.equal(replies,sentReplies, 'replayed requests do not amplify response traffic')
  const declined = {...req,requestId:'decline'}
  await restarted.handleIncomingRequest(declined)
  await restarted.rejectRequest()
  assert.equal((await fresh().pendingIncoming(b)).length,0)
  const blocked = {...req,requestId:'blocked',fromPubkey:c}; blocks.add(c)
  await restarted.handleIncomingRequest(blocked)
  assert.equal((await ledger.pendingIncoming(b)).length,0,'blocked request not stored')
  const waiting = await ledger.begin(b,a)
  const beforeToast = toasts.length
  await Promise.all([restarted.handleConnectResponse(a,true,{requestId:waiting.requestId}), restarted.handleConnectResponse(a,true,{requestId:waiting.requestId})])
  assert.equal(toasts.length,beforeToast+1,'already-followed contact still gets one confirmation, duplicate response no UI replay')
  const removed = await ledger.begin(b,a)
  await ledger.cancelPeer(b,a); follows.delete(a)
  await restarted.handleConnectResponse(a,true,{requestId:removed.requestId})
  assert(!follows.has(a),'unfollow cancels delayed approval')
  await restarted.handleIncomingRequest(req)
  assert(!follows.has(a),'old accepted request cannot resurrect removed contact')
  const expired = {...req,requestId:'expired',expiresAt:clock-1}
  assert.equal(await ledger.receive(b,expired),null)
  console.log('PASS connection UI/state: unilateral follow, durable request/reply, retry budget, rejection, account/peer/ID/expiry checks, replay and removal')

  const account = {publicKey:a,displayName:'A',handle:'a'}
  globalThis.connectionTest = {account,calls:[],ble:false,nostr:true,allowed:['ble','nostr']}
  const radio = globalThis.connectionTest
  assert.equal(await requestConnection(account,b),'nostr')
  const firstId = radio.calls.find(x=>x[0]==='nostr')[3].requestId
  radio.calls=[]; radio.ble=true
  assert.equal(await requestConnection(account,b),'ble')
  assert.equal(radio.calls[0].at(-1).requestId,firstId,'route change/manual retry reuse the same request')
  assert(!radio.calls.some(x=>x[0]==='nostr'))
  radio.calls=[];radio.ble=false;radio.allowed=['ble']
  await assert.rejects(replyConnection(account,{...req,fromPubkey:b},true))
  assert(!radio.calls.some(x=>x[0]==='nostr'),'local-only never leaks a reply to Nostr')
  radio.calls=[];radio.allowed=['nostr']
  assert.equal(await replyConnection(account,{...req,fromPubkey:b},true),'nostr')
  assert(!radio.calls.some(x=>x[0]==='ble'),'Nostr-only never sends BLE')
  radio.account={publicKey:c}
  await assert.rejects(requestConnection(account,b),/Account changed/)
  console.log('PASS connection routes: BLE/Nostr fallback, same request ID, mode isolation, account cancellation')
} finally { await rm(bundle,{force:true}) }
