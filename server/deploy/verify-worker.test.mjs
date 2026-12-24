import assert from 'node:assert/strict'
import test from 'node:test'
import { verifyWorker } from './verify-worker.mjs'

const sha = 'a'.repeat(40)
const origin = 'https://daemon.satspath.com'

function worker({ revision = sha, expired = false, legacy = 405 } = {}) {
  return async (url, options) => {
    assert.equal(options.redirect, 'error')
    assert.equal(options.cache, 'no-store')
    if (url === origin + '/api/aliases/v2/challenge') {
      assert.equal(options.method, 'POST')
      assert.equal(options.headers.origin, origin)
      return Response.json(
        { nonce: 'n'.repeat(32), expiresAt: expired ? 0 : Date.now() + 300000 },
        { headers: { 'x-wallet-revision': revision, 'cache-control': 'no-store' } },
      )
    }
    assert.equal(url, origin + '/api/aliases/invoice')
    assert.equal(options.method ?? 'GET', 'GET')
    return new Response(null, { status: legacy, headers: { allow: 'POST' } })
  }
}

test('release checks a live challenge for the tested revision and preserves the legacy invoice route', async () => {
  await verifyWorker(sha, worker())
  await assert.rejects(verifyWorker(sha, worker({ revision: 'b'.repeat(40) })))
  await assert.rejects(verifyWorker(sha, worker({ expired: true })))
  await assert.rejects(verifyWorker(sha, worker({ legacy: 404 })))
  await assert.rejects(verifyWorker(sha, async () => new Response('Challenge', { status: 403 })))
})
