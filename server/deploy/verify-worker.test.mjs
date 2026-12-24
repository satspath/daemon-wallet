import assert from 'node:assert/strict'
import test from 'node:test'
import handler from './release-probe.mjs'
import { verifyRelease } from './verify-release.mjs'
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

test('only a Cloudflare challenge invokes the authenticated verifier and requires the exact revision', async () => {
  const token = crypto.randomUUID()
  const blocked = () => new Response(null, { status: 403, headers: { 'cf-mitigated': 'challenge' } })
  const run = (reply, first = blocked) =>
    verifyRelease(
      'worker',
      sha,
      async (url, options) => {
        if (url.startsWith(origin + '/')) {
          assert.equal(options.headers.authorization, undefined)
          return first()
        }
        assert.equal(options.redirect, 'error')
        assert.equal(options.headers.authorization, 'Bearer ' + token)
        return reply()
      },
      token,
    )
  const pass = () => new Response(null, { status: 204, headers: { 'x-verified-revision': sha } })
  await run(pass)
  await assert.rejects(run(pass, () => new Response(null, { status: 403 })))
  await assert.rejects(run(pass, () => new Response(null, { status: 500 })))
  await assert.rejects(run(() => new Response(null, { status: 204 })))
  await assert.rejects(run(() => new Response(null, { status: 503 })))
})

test('probe accepts only fixed checks and never forwards credentials', async () => {
  const secret = crypto.randomUUID()
  let calls = 0
  const env = {
    RELEASE_CHECK_TOKEN: secret,
    WALLET: {
      fetch(url, options) {
        calls++
        assert.equal(options.headers?.authorization, undefined)
        return worker()(url, options)
      },
    },
  }
  const probe = (path, token = secret) =>
    handler.fetch(
      new Request('https://example.org/' + path, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token },
      }),
      env,
    )
  assert.equal((await probe('worker/' + sha, crypto.randomUUID())).status, 404)
  assert.equal((await probe('worker/' + sha + '?path=/')).status, 404)
  assert.equal((await probe('other/' + sha)).status, 404)
  assert.equal(calls, 0)
  assert.equal((await probe('worker/' + sha)).status, 204)
  assert.equal(calls, 2)
  assert.equal((await probe('worker/' + 'b'.repeat(40))).status, 503)
})
