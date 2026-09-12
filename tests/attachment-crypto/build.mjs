import { build } from 'esbuild'
import { resolve } from 'node:path'

await build({
  entryPoints: ['tests/attachment-crypto/entry.ts'],
  outfile: 'tests/attachment-crypto/bundle.mjs',
  bundle: true,
  format: 'esm',
  platform: 'node',
  alias: {
    'libsodium-wrappers': resolve('node_modules/libsodium-wrappers/dist/modules/libsodium-wrappers.js'),
  },
})
