import { build } from 'esbuild'
await build({
  entryPoints: ['tests/transport-policy/entry.ts'],
  outfile: 'tests/transport-policy/bundle.mjs',
  bundle: true,
  format: 'esm',
  platform: 'node',
  alias: { '@': './src' },
})
