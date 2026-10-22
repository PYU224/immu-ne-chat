import assert from 'node:assert/strict'
import { RelayPublishGate, NostrService, Preferences, __reset } from './bundle.mjs'
let now=100000,state=null;const report=[]
const storage={load:async()=>state,save:async value=>{state=value}}
const clock={now:()=>now,wait:async ms=>{now+=ms}}
let gate=new RelayPublishGate(storage,(...x)=>report.push(x),clock)
let writes=0
await assert.rejects(gate.run('wss://bad.example',()=>true,async()=>{writes++;throw Error('rate-limited: secret')}),/rate-limited/)
await assert.rejects(gate.run('wss://bad.example/',()=>true,async()=>{writes++}),/COOLDOWN/)
assert.equal(writes,1)
assert.equal(await gate.run('wss://good.example',()=>true,async()=> 'OK'),'OK')
gate=new RelayPublishGate(storage,(...x)=>report.push(x),clock)
await assert.rejects(gate.run('wss://bad.example',()=>true,async()=>{writes++}),/COOLDOWN/)
now+=60000
await assert.rejects(gate.run('wss://bad.example',()=>true,async()=>{writes++;throw Error('banned: too many rate-limit violations, try again later')}),/banned/)
const until=JSON.parse(state)['wss://bad.example/'].until
assert.equal(until-now,30*60000)
now=until
await gate.run('wss://bad.example',()=>true,async()=> 'OK')
assert.equal(JSON.parse(state)['wss://bad.example/'],undefined)
assert(!JSON.stringify(report).includes('secret'))
// Concurrent messages/receipts share one lane; a refusal stops its queued writes.
let release;const first=gate.run('wss://race.example',()=>true,()=>new Promise((_r,reject)=>{release=reject}))
const second=gate.run('wss://race.example/',()=>true,async()=>{writes++})
const observed=Promise.allSettled([first,second]);await new Promise(setImmediate)
release(Error('banned: later'));const result=await observed
assert(result.every(r=>r.status==='rejected'));assert.match(result[1].reason.message,/COOLDOWN/)
// Rate pacing and cancellation after the wait.
let active=true;const starts=[]
gate=new RelayPublishGate({load:async()=>null,save:async()=>{}},()=>{}, {now:()=>now,wait:async ms=>{now+=ms;active=false}})
await gate.run('wss://pace.example',()=>active,async()=>starts.push(now))
await assert.rejects(gate.run('wss://pace.example',()=>active,async()=>starts.push(now)),/CANCELLED/)
assert.equal(starts.length,1)
// Service integration: all event kinds use the same gate, healthy relay still wins.
__reset();const service=new NostrService(['wss://bad.example','wss://good.example'])
const sent=[];service.pool={publish(relays,event){sent.push([relays[0],event.kind]);return [relays[0].includes('bad')?Promise.reject(Error('banned: later')):Promise.resolve('')]},destroy(){}}
service.publishGate=new RelayPublishGate(storage,()=>{},clock)
await service.publishAtLeastOne(['wss://bad.example','wss://good.example'],{kind:1059},'text')
await new Promise(setImmediate)
await service.publishAtLeastOne(['wss://bad.example','wss://good.example'],{kind:0},'profile')
await service.publishAtLeastOne(['wss://bad.example','wss://good.example'],{kind:10050},'inbox')
assert.equal(sent.filter(x=>x[0].includes('bad')).length,1)
assert.deepEqual(sent.filter(x=>x[0].includes('good')).map(x=>x[1]),[1059,0,10050])
service.destroy()
console.log('PASS publication cooldown: persistence, canonical URL, concurrent queue, pacing, session cancellation, all event kinds and healthy relay')
