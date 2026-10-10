import * as esbuild from 'esbuild'
import path from 'node:path'
const root = process.cwd()
await esbuild.build({
  entryPoints: ['tests/nostr/entry.ts'], bundle: true, outfile: 'tests/nostr/bundle.mjs',
  format: 'esm', platform: 'node', packages: 'external',
  plugins: [{ name: 'logger', setup(build) { build.onResolve({ filter: /^\.\/debugLogger$/ }, () => ({ path: path.join(root, 'tests/social/stubs/empty.js') })) } }],
  alias: {
    '@capacitor/preferences': path.join(root, 'tests/social/stubs/preferences.js'),
    '@/services/debugLogger': path.join(root, 'tests/social/stubs/empty.js'),
  },
})
