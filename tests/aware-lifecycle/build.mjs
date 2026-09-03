import { build } from 'esbuild'

await build({
  entryPoints: ['tests/aware-lifecycle/entry.ts'],
  outfile: 'tests/aware-lifecycle/bundle.mjs',
  bundle: true,
  format: 'esm',
  platform: 'node',
})
