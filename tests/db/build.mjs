/** Bundles the real src/services/db.ts against an in-memory NativeDb. */
import * as esbuild from 'esbuild'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const stub = path.join(here, 'stubs', 'empty.mjs')
await esbuild.build({
  entryPoints: [path.join(here, '..', '..', 'src', 'services', 'db.ts')],
  bundle: true,
  outfile: path.join(here, 'bundle.mjs'),
  format: 'esm',
  platform: 'node',
  alias: {
    '@capacitor/core': stub,
    '@capacitor/preferences': stub,
  },
  plugins: [{
    name: 'stubs',
    setup(build) {
      // Shared with test.mjs, so the test sees the rows the bundle wrote.
      build.onResolve({ filter: /^@\/plugins\/NativeDb$/ }, () => ({ path: './stubs/nativeDb.mjs', external: true }))
      build.onResolve({ filter: /^\.\/debugLogger$/ }, () => ({ path: stub }))
    },
  }],
  logLevel: 'warning',
})
