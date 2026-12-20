import { build } from 'vite'
import { resolve } from 'node:path'
import { writeFile } from 'node:fs/promises'

const dir = process.argv[2]
if (!dir) throw Error('Pass the edge worker directory')
const result = await build({
  configFile: false,
  publicDir: false,
  build: {
    write: false,
    target: 'es2022',
    lib: { entry: 'server/aliases/validators.ts', formats: ['es'] },
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
})
const bundle = Array.isArray(result) ? result[0] : result
if (bundle.output.length !== 1 || bundle.output[0].imports.length) throw Error('Expected a standalone validator')
await writeFile(resolve(dir, 'bolt12.mjs'), bundle.output[0].code)
