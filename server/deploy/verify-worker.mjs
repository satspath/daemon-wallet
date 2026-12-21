import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      await verifyWorker(process.argv[2])
      console.log('Verified Cloudflare Worker revision and alias routes')
      break
    } catch {
      if (attempt === 6) throw new Error('Worker revision or alias route check failed')
      await delay(5000)
    }
  }
}
