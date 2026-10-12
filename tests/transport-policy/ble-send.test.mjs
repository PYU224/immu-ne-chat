import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

// Exercise the real sender with the radio/crypto boundary replaced.
globalThis.bleTest = { writes: 0, bytes: 4096 }
await build({
  entryPoints: ['src/services/bleMessaging.ts'], bundle: true, format: 'esm', platform: 'node',
  outfile: 'tests/transport-policy/ble-send-bundle.mjs',
  plugins: [{ name: 'radio-boundary', setup(b) {
    b.onResolve({ filter: /\/(bleService|debugLogger|transportCrypto|transportPolicy)$/ }, args =>
      ({ path: args.path.split('/').at(-1), namespace: 'mock' }))
    b.onLoad({ filter: /.*/, namespace: 'mock' }, args => ({ contents: ({
      bleService: `export const bleService={sendConnectionControl:async(...args)=>{globalThis.bleTest.control=args;if(globalThis.bleTest.failControl)throw Error('no route')},getAllDeviceAddressesByPubkey:()=>['test'],sendToAddress:async()=>{globalThis.bleTest.writes++}}`,
      debugLogger: `export const debugLogger=new Proxy({}, {get:()=>()=>{}})`,
      transportCrypto: `export const sealForPeer=async(_peer,plain)=>{globalThis.bleTest.plain=plain;return 'x'.repeat(globalThis.bleTest.bytes)};export const openFromPeer=async()=>({encrypted:true,plaintext:globalThis.bleTest.incoming});export const isSealed=()=>true`,
      transportPolicy: `export const transportPolicy={guard:()=>true}`,
    })[args.path], loader: 'js' }))
  } }],
})
const { BleMessagingService } = await import(pathToFileURL(`${process.cwd()}/tests/transport-policy/ble-send-bundle.mjs`))
const sender = new BleMessagingService()
sender.setup('a'.repeat(64))
for (const content of ['__FILE__{}', '__IMG__{}']) {
  assert.equal(await sender.sendMessage('test', 'b'.repeat(64), content, 'mid'), false)
}
assert.equal(globalThis.bleTest.writes, 0)
assert.equal(await sender.sendMessage('test', 'b'.repeat(64), 'text', 'mid'), true)
assert.equal(globalThis.bleTest.writes, 1)
globalThis.bleTest.bytes = 4097
assert.equal(await sender.sendMessage('test', 'b'.repeat(64), 'text', 'mid'), false)
assert.equal(globalThis.bleTest.writes, 1)
globalThis.bleTest.bytes = 128
assert.equal(await sender.sendAck('test', 'b'.repeat(64), 'mid'), true)
assert.equal(globalThis.bleTest.writes, 2)
console.log('BLE sender: attachments rejected, encrypted text bounded, ACK preserved')


const identity = {requestId:'cr_correlated',createdAt:Date.now(),expiresAt:Date.now()+10000}
assert(await sender.sendConnectRequest('', 'b'.repeat(64), 'B', 'b', undefined, identity))
assert.equal(JSON.parse(globalThis.bleTest.plain).requestId, identity.requestId)
assert.equal(globalThis.bleTest.control[0], 'b'.repeat(64), 'sender resolves public key natively without a JS address')
assert(await sender.sendConnectAccept('server-address', 'b'.repeat(64), identity.requestId))
assert.equal(globalThis.bleTest.control[3], 'server-address', 'authenticated incoming connection passed as reply hint')
assert.equal(JSON.parse(globalThis.bleTest.plain).requestId,identity.requestId)
let response
sender.onConnectResponse=async(peer,accepted,payload)=>{response={peer,accepted,payload}}
globalThis.bleTest.incoming=JSON.stringify({requestId:identity.requestId})
await sender.handleIncoming({srcPubkey:'b'.repeat(64),type:'message',payload:JSON.stringify({v:3,t:'ca',c:'sealed',mid:'tampered_outer_id'})},'server-address',0)
assert.equal(response.payload.requestId,identity.requestId,'correlation comes from authenticated plaintext')
response=undefined;globalThis.bleTest.incoming='{}'
await sender.handleIncoming({srcPubkey:'b'.repeat(64),type:'message',payload:JSON.stringify({v:3,t:'ca',c:'sealed',mid:identity.requestId})},'server-address',0)
assert.equal(response,undefined,'outer ID alone cannot authorize an old response')
globalThis.bleTest.failControl=true
assert.equal(await sender.sendConnectDecline('old-address','b'.repeat(64),identity.requestId),false)
console.log('PASS BLE connection controls: public-key routing, reverse reply hint, authenticated request ID, failure propagation')
