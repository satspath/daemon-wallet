import { build, type Plugin } from 'vite'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

// WebKit also applies document CSP when instantiating a precompiled module.
// Keep the existing compiler URL and policy. The second mode has no network
// access and only instantiates the release's hash-pinned SDK.
export function isolatedVerifier(): Plugin {
  return {
    name: 'isolated-satspath-verifier',
    apply: 'build',
    async writeBundle(options) {
      if (!options.dir) return
      const file = path.resolve(options.dir, 'satspath-compiler.js')
      const original = await readFile(path.resolve(__dirname, '..', 'public/satspath-compiler.js'), 'utf8')
      const bytes = await readFile(
        path.resolve(__dirname, '..', 'node_modules/@satspath/wasm/signed-profile/satspath_wasm_bg.wasm'),
      )
      const digest = createHash('sha256').update(bytes).digest('hex')
      const output = await build({
        configFile: false,
        publicDir: false,
        logLevel: 'error',
        define: { __VERIFIER_SHA256__: JSON.stringify(digest) },
        plugins: [
          {
            name: 'sdk-worker-transport',
            enforce: 'pre',
            transform(code, id) {
              if (!id.endsWith('/signed-profile/satspath_wasm.js')) return
              if (!code.includes('arg0 instanceof Window') || !code.includes('arg0.fetch(arg1)'))
                throw Error('Review SDK worker bindings')
              return code
                .replace('arg0 instanceof Window', 'arg0 === globalThis')
                .replace('arg0.fetch(arg1)', 'globalThis.dnsPacket(arg1)')
            },
          },
        ],
        build: {
          write: false,
          target: 'es2022',
          lib: {
            entry: path.resolve(__dirname, '..', 'src/satspathVerifier.worker.ts'),
            formats: ['iife'],
            name: 'Verifier',
          },
          rollupOptions: { output: { inlineDynamicImports: true } },
        },
      })
      const bundle = Array.isArray(output) ? output[0] : output
      if (!('output' in bundle)) throw Error('Verifier build must produce a static bundle')
      const chunk = bundle.output[0]
      await writeFile(file, "if(self.name==='satspath-verifier-v1'){\n" + chunk.code + '\n}else{\n' + original + '\n}')
    },
  }
}
