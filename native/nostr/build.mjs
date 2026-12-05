import { build } from 'esbuild'
import { readFile } from 'node:fs/promises'
import { options } from './options.mjs'

// Run after `vite build`, which empties dist/. `npx cap sync android` copies
// dist/ into the APK, where NostrInbox loads public/native-nostr.js.
const outfile = 'dist/native-nostr.js'
await build({...options, outfile})
// Fail the build instead of shipping an APK whose background inbox cannot start.
const bundle = await readFile(outfile, 'utf8')
if (!bundle.includes('Inbox')) throw new Error(`${outfile} was not produced`)
console.log(`native Nostr inbox: ${outfile} (${(bundle.length / 1024).toFixed(1)} kB)`)
