// Writes the BIP-353 modules for the private Cloudflare Worker:
//   node scripts/build-bip353-worker.mjs <edge worker directory>
//
// bip353-worker.mjs is standalone except for v2.mjs and v2-worker.mjs, which sit next to it already.
// bip353-sdk/ holds the DNSSEC validator, unmodified, from the same package the wallet uses.
import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { build } from 'vite'

const dir = process.argv[2]
if (!dir) throw Error('Pass the edge worker directory')
const root = fileURLToPath(new URL('..', import.meta.url))
const result = await build({
  configFile: false,
  publicDir: false,
  root,
  build: {
    write: false,
    target: 'es2022',
    lib: { entry: resolve(root, 'server/aliases/bip353-worker.mjs'), formats: ['es'] },
    rollupOptions: {
      external: [/[\\/]v2(-worker)?\.mjs$/],
      output: { inlineDynamicImports: true, paths: (id) => './' + id.split(/[\\/]/).pop() },
    },
  },
})
const bundle = Array.isArray(result) ? result[0] : result
const [chunk] = bundle.output
const allowed = ['v2.mjs', 'v2-worker.mjs']
if (bundle.output.length !== 1 || chunk.imports.some((id) => !allowed.includes(id.split(/[\\/]/).pop())))
  throw Error('Expected one module that only imports the alias registry')
await writeFile(resolve(dir, 'bip353-worker.mjs'), chunk.code)
await copyFile(resolve(root, 'server/aliases/dnssec-sdk.mjs'), resolve(dir, 'dnssec-sdk.mjs'))
const sdk = resolve(root, 'node_modules/@satspath/wasm/signed-profile')
await mkdir(resolve(dir, 'bip353-sdk'), { recursive: true })
for (const file of ['satspath_wasm.js', 'satspath_wasm_bg.wasm'])
  await copyFile(resolve(sdk, file), resolve(dir, 'bip353-sdk', file))
