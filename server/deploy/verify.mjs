import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

const sha = process.argv[2]
assert.match(sha, /^[a-f0-9]{40}$/)
async function get(path, expectedStatus = 200) {
  const response = await fetch('https://daemon.satspath.com' + path, {
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
  })
  if (response.status === 403 && response.headers.get('cf-mitigated') === 'challenge') {
    console.warn('Cloudflare requires a browser for the public check')
    process.exit(78)
  }
  assert.equal(response.status, expectedStatus, path)
  return response
}
const release = await (await get('/release.json')).json()
assert.equal(release.commit, sha)
assert.match(release.entry, /^assets\/index-[\w-]+\.js$/)
// Neither check selects a real alias or creates an invoice.
const rails = await get('/api/aliases/rails', 400)
await rails.body.cancel()
const invoice = await get('/api/aliases/invoice', 405)
await invoice.body.cancel()
assert.equal(invoice.headers.get('allow'), 'POST')
assert.ok(rails.headers.get('cache-control')?.includes('no-store'))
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
console.log('Verified wallet, alias routes and mainnet bridge', sha)
