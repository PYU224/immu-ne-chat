/** esbuild options for the Android background inbox (assets/public/native-nostr.js).
 * Shared by the build script and tests, so build.mjs never needs to detect
 * whether it is the entry point: that comparison failed on Windows paths. */
export const options = {
  entryPoints: ['native/nostr/inbox.js'], bundle: true, format: 'iife',
  globalName: 'Inbox', target: 'es2021', platform: 'browser', minify: true,
}
