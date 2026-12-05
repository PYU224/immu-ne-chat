import { build } from 'esbuild'
export const options = {
  entryPoints: ['native/nostr/inbox.js'], bundle: true, format: 'iife',
  globalName: 'Inbox', target: 'es2021', platform: 'browser', minify: true,
}
if (process.argv[1] === new URL(import.meta.url).pathname) {
  await build({...options, outfile: 'dist/native-nostr.js'})
}
