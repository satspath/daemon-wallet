import assert from 'node:assert/strict'
import test from 'node:test'
import { walletAsset } from './wallet-assets.mjs'

const makeRequest = path => new Request('https://daemon.satspath.com' + path, {
  headers: { cookie: 'private', authorization: 'private' },
})
const env = {
  ORIGIN_KEY: 'fixture',
  ASSETS: {
    fetch: req => new Response(req.method === 'HEAD' ? null : 'fallback', {
      headers: { 'content-security-policy': new URL(req.url).pathname === '/satspath-compiler.js' ? 'compiler' : 'page' },
    }),
  },
}

test('origin only receives the static path and dedicated origin header, policy stays on the edge', async () => {
  for (const [path, policy] of [['/index.html', 'page'], ['/satspath-compiler.js', 'compiler']]) {
    const res = await walletAsset(makeRequest(path + '?private=1'), env, async (url, init) => {
      assert.equal(url, 'https://daemon-origin.satspath.com/_wallet' + (path === '/index.html' ? '/' : path))
      assert.deepEqual(init.headers, { 'x-origin-key': 'fixture' })
      assert.equal(init.redirect, 'manual')
      return new Response('active', { headers: { 'set-cookie': 'drop', 'content-security-policy': 'drop' } })
    })
    assert.equal(await res.text(), 'active')
    assert.equal(res.headers.get('content-security-policy'), policy)
    assert.equal(res.headers.has('set-cookie'), false)
  }
})

test('serves the previous immutable chunk and falls back to bundled assets on errors', async () => {
  const res = await walletAsset(makeRequest('/assets/index-old.js'), env, async url =>
    url.endsWith('/_previous/assets/index-old.js') ? new Response('old') : new Response(null, { status: 404 }))
  assert.equal(await res.text(), 'old')
  for (const path of ['/index.html', '/malformed%2fasset.js', '/api/private.json', '/x.js.map']) {
    let calls = 0
    const response = await walletAsset(makeRequest(path), env, async () => {
      calls++
      throw new Error('offline')
    })
    assert.equal(await response.text(), 'fallback')
    assert.equal(calls, path === '/index.html' ? 1 : 0)
  }
})
