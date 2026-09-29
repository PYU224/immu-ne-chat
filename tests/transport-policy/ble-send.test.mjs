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
      bleService: `export const bleService={getAllDeviceAddressesByPubkey:()=>['test'],sendToAddress:async()=>{globalThis.bleTest.writes++}}`,
      debugLogger: `export const debugLogger=new Proxy({}, {get:()=>()=>{}})`,
      transportCrypto: `export const sealForPeer=async()=> 'x'.repeat(globalThis.bleTest.bytes);export const openFromPeer=async()=>({});export const isSealed=()=>true`,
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
