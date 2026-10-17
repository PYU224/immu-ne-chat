import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { boundaries } from './boundaries.mjs'
const require = createRequire(import.meta.url)
const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright')
const result = await build({stdin:{contents:`
  import {useSettingsStore} from './src/stores/settings';
  import {createPinia} from 'pinia';
  import {watchTheme} from './src/services/theme';
  import {DmRelayRecovery} from './src/services/dmRelayRecovery';
  (async()=>{
    const store=useSettingsStore(createPinia());await store.init();
    watchTheme(()=>store.settings.theme);
    Object.assign(window,{testStore:store,DmRelayRecovery,ready:true});
  })();`,resolveDir:process.cwd(),loader:'ts'},bundle:true,format:'iife',platform:'browser',write:false,plugins:[boundaries(true)]})
let css = await readFile('src/assets/theme/variables.css','utf8')
for (const file of ['src/pages/chat/ChatPage.vue','src/pages/TabsPage.vue']) {
  const source=await readFile(file,'utf8')
  css += [...source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map(m=>m[1]).join('\n')
}
const browser = await chromium.launch({headless:true})
try {
  const page = await browser.newPage({colorScheme:'dark'})
  const errors=[];page.on('pageerror',e=>errors.push(e.message))
  await page.route('https://settings.test/**', route=>route.fulfill({contentType:'text/html',body:`<!doctype html><style>${css}</style><div class="message-bubble me">message</div><div class="input-row">input</div><script>${result.outputFiles[0].text}</script>`}))
  await page.goto('https://settings.test/');await page.waitForFunction(()=>window.ready)
  assert.equal(await page.evaluate(()=>document.documentElement.classList.contains('ion-palette-dark')),true)
  await page.evaluate(()=>window.testStore.update({theme:'light'}))
  await page.reload();await page.waitForFunction(()=>window.ready)
  assert.equal(await page.evaluate(()=>document.documentElement.classList.contains('ion-palette-dark')),false,'saved light overrides a dark OS after reload')
  assert.equal(await page.evaluate(()=>getComputedStyle(document.documentElement).getPropertyValue('--ion-background-color').trim()),'#f5f5f5')
  assert.equal(await page.locator('.message-bubble').evaluate(el=>getComputedStyle(el).color),'rgb(33, 33, 33)')
  assert.equal(await page.locator('.input-row').evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(255, 255, 255)')
  await page.emulateMedia({colorScheme:'light'})
  await page.evaluate(()=>window.testStore.update({theme:'dark'}))
  await page.reload();await page.waitForFunction(()=>window.ready)
  assert.equal(await page.evaluate(()=>document.documentElement.classList.contains('ion-palette-dark')),true,'saved dark overrides a light OS after reload')
  assert.equal(await page.evaluate(()=>getComputedStyle(document.documentElement).getPropertyValue('--ion-background-color').trim()),'#121212')
  assert.equal(await page.locator('.message-bubble').evaluate(el=>getComputedStyle(el).color),'rgb(224, 224, 224)')
  assert.equal(await page.locator('.input-row').evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(30, 30, 30)')
  await page.evaluate(()=>window.testStore.update({theme:'system'}))
  await page.waitForFunction(()=>!document.documentElement.classList.contains('ion-palette-dark'))
  await page.emulateMedia({colorScheme:'dark'})
  await page.waitForFunction(()=>document.documentElement.classList.contains('ion-palette-dark'))
  // Exercise the actual browser timer receiver, not Node's permissive clearTimeout.
  const counts=await page.evaluate(async()=>{
    const opened=[]
    const recovery=new window.DmRelayRecovery(['relay'],(_r,hooks)=>{opened.push(hooks);return {close(){}}},()=>{})
    opened[0].closed('airplane on')
    await new Promise(resolve=>setTimeout(resolve,2100))
    const afterRetry=opened.length
    opened[1].closed('offline again')
    recovery.close() // Used to throw Illegal invocation when clearTimeout was a method.
    return {afterRetry}
  })
  assert.equal(counts.afterRetry,2)
  assert.deepEqual(errors,[])
  console.log('PASS Chromium: real retry/cancel timers, persisted light/dark overrides and live system-theme changes')
} finally { await browser.close() }
