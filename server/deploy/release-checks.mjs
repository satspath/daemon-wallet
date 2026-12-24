import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

const origin = 'https://daemon.satspath.com'

export async function verifyWorker(sha, request = fetch) {
  assert.match(sha, /^[a-f0-9]{40}$/)
  const options = { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15000) }
  // Exercise the new storage and the old router without claiming a name or creating an invoice.
  const challenge = await request(origin + '/api/aliases/v2/challenge', {
    ...options,
    method: 'POST',
    headers: { origin },
  })
  assert.equal(challenge.status, 200)
  assert.equal(challenge.headers.get('x-wallet-revision'), sha)
  assert.equal(challenge.headers.get('cache-control'), 'no-store')
  const data = await challenge.json()
  assert.ok(typeof data.nonce === 'string' && /^[A-Za-z0-9_-]{32}$/.test(data.nonce))
  assert.ok(data.expiresAt > Date.now())
  const invoice = await request(origin + '/api/aliases/invoice', options)
  await invoice.body?.cancel()
  assert.equal(invoice.status, 405)
  assert.equal(invoice.headers.get('allow'), 'POST')
}

export async function verifyWallet(sha, request = fetch) {
  assert.match(sha, /^[a-f0-9]{40}$/)
  async function get(path, expectedStatus = 200) {
    const response = await request(origin + path, {
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(15000),
    })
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
  assert.equal(
    createHash('sha256')
      .update(await js.bytes())
      .digest('hex'),
    release.sha256,
  )
  const compiler = await get('/satspath-compiler.js')
  assert.ok(compiler.headers.get('content-security-policy')?.includes("'wasm-unsafe-eval'"))
  const status = await (await get('/api/satspath/health')).json()
  assert.ok(status.ok && status.network === 'mainnet')
}
