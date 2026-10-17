import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'
import { build } from 'esbuild'
const bundle='tests/settings/log-bundle.mjs'
try {
  await build({stdin:{contents:`export {debugLogger} from './src/services/debugLogger';export {files} from '@capacitor/filesystem';`,resolveDir:process.cwd(),loader:'ts'},bundle:true,format:'esm',platform:'node',outfile:bundle,
    plugins:[{name:'platform',setup(b){
      b.onResolve({filter:/^@capacitor\/(device|filesystem)$|ble-mesh-plugin\/src\/index$/},()=>({path:'platform',namespace:'test'}))
      b.onLoad({filter:/.*/,namespace:'test'},()=>({contents:`
        export const files = new Map();
        export const Filesystem = {
          async readdir(){return {files:[...files.keys()].map(name=>({name}))}},
          async readFile({path}){if(!files.has(path))throw Error('missing');return {data:files.get(path)}},
          async writeFile({path,data}){files.set(path,data)},
          async appendFile({path,data}){files.set(path,(files.get(path)||'')+data)},
          async deleteFile({path}){files.delete(path)},
        };
        export const Directory={Cache:'CACHE'}, Encoding={UTF8:'utf8'};
        export const Device={async getInfo(){return{}},async getBatteryInfo(){return{}}};
        export const BleMesh={async checkPermissions(){return{}},async getBackgroundDiagnostics(){return{events:[]}}};`,loader:'js'}))
    }}]})
  const {debugLogger,files}=await import('./log-bundle.mjs')
  const now=Date.now(),old=now-31*86400000
  const name=s=>`immunechat-debug-session-${old.toString(36)}-${s}.ndjson`
  const entry=(ts,msg)=>JSON.stringify({ts,msg,id:1,level:'INFO',tag:'APP'})+'\n'
  files.set(name('expired'),entry(old,'expired'))
  files.set(name('mixed'),entry(old,'expired')+entry(now,'recent in long session'))
  files.set('conversation.json','must not change')
  debugLogger.setRetentionDays(30)
  await new Promise(setImmediate)
  assert(!files.has(name('expired')))
  assert(!files.get(name('mixed')).includes('expired'))
  assert(files.get(name('mixed')).includes('recent in long session'))
  assert.equal(files.get('conversation.json'),'must not change')
  const data=JSON.parse(await debugLogger.exportFullJSON())
  assert(data.logs.some(e=>e.msg==='recent in long session'))
  assert(data.logs.every(e=>e.ts>=now-30*86400000))
  debugLogger.setRetentionDays(0)
  await new Promise(setImmediate)
  files.set(name('unlimited'),entry(old,'kept without expiry'))
  const all=JSON.parse(await debugLogger.exportFullJSON())
  assert(all.logs.some(e=>e.msg==='kept without expiry'))
  console.log('PASS diagnostic retention: expires old entries, preserves recent entries in old sessions, no-expiry option and conversation isolation')
} finally { await rm(bundle,{force:true}) }
