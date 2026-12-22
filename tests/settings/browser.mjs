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
  import {followChatBottom} from './src/pages/chat/chatScroll';
  import {sanitizeMessageHtml,avatarSource} from './src/services/messageHtml';
  import {marked} from 'marked';
  import {DmRelayRecovery} from './src/services/dmRelayRecovery';
  (async()=>{
    const store=useSettingsStore(createPinia());await store.init();
    watchTheme(()=>store.settings.theme);
    Object.assign(window,{testStore:store,DmRelayRecovery,followChatBottom,avatarSource,render:(m:string)=>sanitizeMessageHtml(marked.parse(m) as string),ready:true});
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
  // Cold entry starts with empty history, followed by a late attachment resize.
  // Scroll anchoring stays enabled, as in ion-content.
  await page.evaluate(async () => {
    const viewport = document.createElement('div')
    viewport.style.cssText = 'height:180px;overflow:auto'
    const history = document.createElement('div')
    viewport.append(history)
    document.body.append(viewport)
    const follower = window.followChatBottom(viewport, history, () => {})
    const paint = () => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
    const gap = () => viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight
    for (const height of [1200, 1800]) {
      history.style.height = height + 'px'
      await paint()
      if (viewport.scrollTop !== height - 180) throw new Error('lost bottom after history resize')
    }
    // The reader scrolls up with real input; late media must not move them.
    viewport.dispatchEvent(new WheelEvent('wheel'))
    viewport.scrollTop = 300
    await paint()
    history.style.height = '2400px'
    await paint()
    if (viewport.scrollTop !== 300) throw new Error('moved reader during late media load')
    follower.stop()
    const reopened = window.followChatBottom(viewport, history, () => {})
    if (viewport.scrollTop !== 2220) throw new Error('cached view failed to reopen at bottom')
    reopened.stop()
    viewport.remove()

    // A row above the viewport moves to the end (re-sort). Anchoring lowers
    // scrollTop without user input; that used to stop following one row early.
    const list = document.createElement('div')
    const rows = document.createElement('div')
    list.style.cssText = 'height:300px;overflow:auto'
    list.append(rows)
    document.body.append(list)
    for (let i = 0; i < 30; i++) {
      const row = document.createElement('div')
      row.style.height = '60px'
      row.textContent = 'm' + i
      rows.append(row)
    }
    let following = true
    const chat = window.followChatBottom(list, rows, value => { following = value })
    await paint()
    rows.append(rows.children[25])
    await paint(); await paint()
    if (!following || gap() > 2) throw new Error('anchoring re-sort stopped following: gap=' + gap())
    // A row growing after the latest also stays visible.
    rows.lastElementChild.style.height = '200px'
    await paint()
    if (!following || gap() > 2) throw new Error('late growth of the latest row lost bottom')
    // jumpToLatest resumes after the reader scrolled away.
    list.dispatchEvent(new TouchEvent('touchstart'))
    list.scrollTop = 0
    list.dispatchEvent(new TouchEvent('touchend'))
    await paint()
    if (following) throw new Error('touch scroll did not stop following')
    chat.jumpToLatest()
    const added = document.createElement('div')
    added.style.height = '120px'
    rows.append(added)
    await paint()
    if (!following || gap() > 2) throw new Error('jumpToLatest did not resume following')
    chat.stop()
    list.remove()
  })
  // Showing a received message must not contact any server chosen by the sender.
  const fetched=[]
  await page.route('https://sender.test/**',route=>{fetched.push(route.request().url());return route.abort()})
  const show=text=>page.evaluate(async text=>{
    const box=document.createElement('div');document.body.append(box)
    box.innerHTML=window.render(text)
    await new Promise(resolve=>setTimeout(resolve,150))
    const html=box.innerHTML;box.remove();return html
  },text)
  const u='https://sender.test/x.png'
  for (const text of [`![](${u})`,`<img src="${u}">`,`<img src="data:image/png;base64,AA==" srcset="${u} 2x">`,`[![a](${u})](https://example.org)`,
    `<img src="//sender.test/y.png">`,`<video src="${u}" autoplay></video>`,`<video poster="${u}"></video>`,`<audio src="${u}" autoplay></audio>`,
    `<picture><source srcset="${u}"><img src="${u}"></picture>`,`<table background="${u}"><tr><td background="${u}">x</td></tr></table>`,
    `<div style="background:url(${u})">x</div>`,`<svg><image href="${u}"/></svg>`,`<input type="image" src="${u}">`,`<link rel="stylesheet" href="${u}">`]) await show(text)
  assert.deepEqual(fetched,[],'remote media in a message loaded without a tap')
  assert.match(await show(`![cat](${u})`),/<a href="https:\/\/sender\.test\/x\.png"[^>]*>[^<]*cat<\/a>/,'a remote image stays reachable as a link')
  assert.match(await show('![](data:image/png;base64,AA==)'),/<img src="data:image\/png/,'embedded images are still shown')
  assert.match(await show('**bold** <a href="https://example.org">l</a>'),/<strong>bold<\/strong> <a href/)
  assert.deepEqual(await page.evaluate(u=>[window.avatarSource(u,false)??null,window.avatarSource(u,true),window.avatarSource('data:image/png;base64,AA==',false)],u),[null,u,'data:image/png;base64,AA=='])
  // An img rendered unfiltered would be caught by the route above.
  await page.evaluate(u=>{const i=document.createElement('img');i.src=u;document.body.append(i)},u)
  await page.waitForTimeout(150);assert.equal(fetched.length,1,'the request detector works')
  assert.deepEqual(errors,[])
  console.log('PASS Chromium: real retry/cancel timers, persisted light/dark overrides and live system-theme changes; no remote media in messages')
} finally { await browser.close() }
