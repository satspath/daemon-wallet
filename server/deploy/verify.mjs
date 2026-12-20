import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

const sha = process.argv[2]
assert.match(sha, /^[a-f0-9]{40}$/)
async function get(path) {
  const response = await fetch('https://daemon.satspath.com' + path, {
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
  })
  assert.equal(response.status, 200, path)
  return response
}
const release = await (await get('/release.json')).json()
assert.equal(release.commit, sha)
assert.match(release.entry, /^assets\/index-[\w-]+\.js$/)
const home = await get('/')
assert.ok(home.headers.get('content-security-policy')?.includes('sha256-'))
assert.ok(!home.headers.get('content-security-policy').includes('unsafe-eval'))
assert.ok((await home.text()).includes('"/' + release.entry + '"'))
const js = await get('/' + release.entry)
assert.equal(createHash('sha256').update(await js.bytes()).digest('hex'), release.sha256)
const compiler = await get('/satspath-compiler.js')
assert.ok(compiler.headers.get('content-security-policy')?.includes("'wasm-unsafe-eval'"))
const status = await (await get('/api/satspath/health')).json()
assert.ok(status.ok && status.network === 'mainnet')
console.log('Verified wallet and mainnet bridge', sha)
