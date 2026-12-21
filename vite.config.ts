import { isolatedVerifier } from './plugins/satspath-verifier'
import path from 'path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import eslint from 'vite-plugin-eslint'
import basicSsl from '@vitejs/plugin-basic-ssl'
import tailwindcss from '@tailwindcss/vite'
import basicAuth from './plugins/vite-plugin-basic-auth'
import aliasMock from './plugins/vite-plugin-alias-mock'

// https://vitejs.dev/config/
export default defineConfig({
  resolve: {
    alias: [
      // File sits outside `@satspath/wasm`'s package exports map; alias it
      // with a regex so `?url` is preserved before Vite's asset plugin runs.
      {
        find: /^@satspath-wasm-bg(?=\/|\?|$)/,
        replacement: path.resolve(__dirname, './node_modules/@satspath/wasm/signed-profile/satspath_wasm_bg.wasm'),
      },
      { find: '@', replacement: path.resolve(__dirname, './src') },
    ],
  },
  plugins: [
    isolatedVerifier(),
    {
      name: 'satspath-dns-transport',
      enforce: 'pre' as const,
      transform(code: string, id: string) {
        if (!id.endsWith('/signed-profile/satspath_wasm.js')) return
        const original = 'arg0.fetch(arg1)'
        if (!code.includes(original)) throw new Error('Check SatsPath SDK DNS transport compatibility')
        return (
          "import {fetchWithDnsRelay} from '@/lib/aliasDnsTransport'\n" +
          code.replace(original, 'fetchWithDnsRelay(arg0,arg1)')
        )
      },
    },
    basicAuth(),
    aliasMock(),
    react(),
    tailwindcss(),
    eslint({
      include: ['src/**/*.ts', 'src/**/*.tsx'],
      exclude: ['src/test/**/*.ts', 'src/test/**/*.tsx'],
      cache: false,
    }),
    process.env.HTTPS === 'true' && basicSsl(),
  ].filter(Boolean),
  server: {
    port: 3002,
    host: true,
    allowedHosts: ['.trycloudflare.com'],
  },
  build: {
    emptyOutDir: true,
    sourcemap: true,
    assetsInlineLimit: (filePath) => (filePath.endsWith('.wasm') ? false : undefined),
    rollupOptions: {
      external: ['fs'],
      // Keep framework and protocol code cacheable across wallet UI releases.
      output: {
        manualChunks(id) {
          if (id.includes('/node_modules/@arkade-os/')) return 'arkade'
          if (/\/node_modules\/(react|react-dom|framer-motion)\//.test(id)) return 'react'
        },
      },
    },
  },
  worker: {
    format: 'es',
  },
})
