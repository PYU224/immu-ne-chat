import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'
import { build } from 'esbuild'
import { boundaries } from './boundaries.mjs'
const bundle = 'tests/settings/bundle.mjs'
try {
  await build({ stdin:{contents:`
    export {useSettingsStore} from './src/stores/settings';
    export {createPinia} from 'pinia';
    export {loadSettings, saveSettings, DEFAULT_SETTINGS} from './src/services/storage';
    export {normalizeSettings, pendingRetentionMs} from './src/services/settingsRules';
    export {expiredLogFile, logCutoff} from './src/services/logRetention';
    export {state} from '@capacitor/preferences';`, resolveDir:process.cwd(),loader:'ts'},
    bundle:true,format:'esm',platform:'node',outfile:bundle,plugins:[boundaries()] })
  const {useSettingsStore,createPinia,loadSettings,saveSettings,DEFAULT_SETTINGS,normalizeSettings,pendingRetentionMs,expiredLogFile,logCutoff,state}=await import('./bundle.mjs')
  const values = {...DEFAULT_SETTINGS,theme:'dark',language:'ja',discoveryRangeKm:35,nostrRelays:['wss://custom.example'],
    torEnabled:true,torSocksHost:'127.0.0.1',torSocksPort:9050,messageRetractHours:6,deviceSyncInterval:'6h',
    connectionNotificationsEnabled:false,messageNotificationsEnabled:false,logRetentionDays:90,
    ogpAutoPreview:false,messagePendingHours:null,transportMode:'nostr-only'}
  await saveSettings(values)
  assert.deepEqual(await loadSettings(),values,'all settings survive storage round trip, including false and null')
  assert.equal(normalizeSettings({...values,darkMode:false}).theme,'light')
  assert(!('darkMode' in normalizeSettings({...values,darkMode:true})))
  assert.equal(normalizeSettings({...values,discoveryRangeKm:0.15}).discoveryRangeKm,5)
  assert.equal(pendingRetentionMs(null),Number.MAX_SAFE_INTEGER)
  assert.equal(pendingRetentionMs(0),0)
  assert.equal(pendingRetentionMs(6),21600000)
  const store=useSettingsStore(createPinia()), gets=state.gets
  await Promise.all([store.init(),store.init(),store.load()])
  assert.equal(state.gets,gets+1,'main and App share one initialization')
  store.settings.theme='light'
  await store.load()
  assert.equal(store.settings.theme,'light','second load cannot clobber an unsaved user edit')
  state.hold=true
  const before=state.puts.length
  const first=store.save()
  await new Promise(setImmediate)
  store.settings.theme='dark'
  const second=store.save()
  await new Promise(setImmediate)
  assert.equal(state.puts.length,before+1,'second write waits for the first')
  state.hold=false;state.release()
  await Promise.all([first,second])
  assert.equal(JSON.parse(state.puts[before]).theme,'light','first write kept its own snapshot')
  assert.equal(JSON.parse(state.value).theme,'dark','latest choice wins')
  state.fail=true
  await assert.rejects(store.update({theme:'light'}),/disk unavailable/)
  await store.update({theme:'system'})
  assert.equal(JSON.parse(state.value).theme,'system','failed write does not poison future saves')
  const restart=useSettingsStore(createPinia());await restart.init()
  assert.equal(restart.settings.theme,'system')
  assert.equal(restart.settings.messageNotificationsEnabled,false)
  const now=1800000000000,old=now-31*86400000
  assert(expiredLogFile(`immunechat-debug-session-${old.toString(36)}-test.ndjson`,logCutoff(30,now)))
  assert(!expiredLogFile(`immunechat-debug-session-${old.toString(36)}-test.ndjson`,logCutoff(0,now)))
  assert(!expiredLogFile('conversation.json',logCutoff(30,now)))
  console.log('PASS settings: full round trip, migration, one-time init, serialized snapshots, save failure recovery, reload and diagnostic retention boundaries')
} finally { await rm(bundle,{force:true}) }
