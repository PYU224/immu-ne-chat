import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { resolve } from 'path'
import { fileURLToPath } from 'url'

const __dirname = fileURLToPath(new URL('.', import.meta.url))

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
      '@ble-mesh': resolve(__dirname, '../ble-mesh-plugin/src'),
      // buffer npm パッケージを直接パス指定（Vite7の外部化を回避）
      buffer: resolve(__dirname, 'node_modules/buffer/index.js'),
      // libsodium-wrappers: ESM版(壊れている)ではなくCJS版を強制
      'libsodium-wrappers': resolve(
        __dirname,
        'node_modules/libsodium-wrappers/dist/modules/libsodium-wrappers.js'
      ),
    },
  },
  build: {
    target: 'es2021',
    commonjsOptions: {
      transformMixedEsModules: true,
    },
  },
  optimizeDeps: {
    include: ['buffer', 'libsodium-wrappers'],
  },
  define: {
    global: 'globalThis',
  },
})
