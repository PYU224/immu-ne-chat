/**
 * tests/social のテスト用バンドルを生成する。
 *
 * 実物の src/stores/conversations.ts を、Capacitor など Node で動かない
 * 依存だけスタブに差し替えてバンドルする。vue / pinia は external にして
 * **本物のリアクティビティ**をそのまま使う（computed のキャッシュ挙動を
 * 検証対象にしているため、ここを自作シムに置き換えてはいけない）。
 *
 * 実行: node tests/social/build.mjs   （どのディレクトリからでも可）
 */
import * as esbuild from 'esbuild'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

// Windows では new URL().pathname が "/C:/..." を返して解決に失敗するため、
// 必ず fileURLToPath を通す。
const here = path.dirname(fileURLToPath(import.meta.url))
const stub  = path.join(here, 'stubs', 'empty.js')
const prefs = path.join(here, 'stubs', 'preferences.js')

await esbuild.build({
  entryPoints: [path.join(here, 'entry.ts')],
  bundle: true,
  outfile: path.join(here, 'bundle.mjs'),
  format: 'esm',
  platform: 'node',
  external: ['vue', 'pinia'],
  alias: {
    '@capacitor/preferences': prefs,
    '@capacitor/filesystem': stub,
    'marked': stub,
    '@/services/nostrService': stub,
    '@/services/transportPolicy': stub,
    '@/services/bleService': stub,
    '@/services/storage': stub,
    '@/services/nativeLocal': stub,
    '@/services/receivedFiles': stub,
    '@/services/debugLogger': stub,
    '@/composables/useTransport': stub,
    '@/stores/settings': stub,
  },
  loader: { '.ts': 'ts' },
})
console.log('built')

