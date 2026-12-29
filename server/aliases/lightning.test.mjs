import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { createLightningResolver, lnurlpName, lnurlReply, selectDestinations } from './lightning.mjs'
import { isPublicIp, pinnedFetch, publicLookup } from './pinned-fetch.mjs'
import { AliasV2, payAliasV2, takenInV2 } from './v2-worker.mjs'

// Unusual spacing on purpose: the invoice commits to the SHA-256 of these exact characters.
const metadataFor = (address) => `[["text/plain",  "Pago a ${address} ⚡"], ["text/identifier","${address}"]]`
const payFor = (address, extra = {}) => ({
  callback: `https://lnurl.blink.sv/lnurlp/blink.sv/${address.split('@')[0]}/invoice`,
  maxSendable: 50000000000,
  minSendable: 1000,
  tag: 'payRequest',
  metadata: metadataFor(address),
  commentAllowed: 255,
  allowsNostr: true,
  nostrPubkey: 'a'.repeat(64),
  payerData: { name: { mandatory: false } },
  futureExtension: { nested: [1, 'x'] },
  ...extra,
})
const jsonResponse = (body, init) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    headers: { 'content-type': 'application/json; charset=utf-8' },
    ...init,
  })
const resolver = (fetchImpl, options = {}) =>
  createLightningResolver({ enabled: () => true, checkHost: async () => {}, fetchImpl, ...options })
const A = 'alice@blink.sv'
const B = 'bob@blink.sv'
const unavailable = { code: 'lightning_unavailable' }

test('requests only the LUD-16 endpoint of the provider and keeps every field', async () => {
  const calls = []
  const pay = await resolver(async (url, init) => {
    calls.push([url, init.redirect])
    return jsonResponse(payFor(A))
  }).resolveAddress(A)
  assert.deepEqual(calls, [['https://blink.sv/.well-known/lnurlp/alice', 'manual']])
  assert.deepEqual(pay, payFor(A))
  assert.equal(pay.metadata, metadataFor(A))
  const wire = await lnurlReply(pay).json()
  assert.equal(wire.metadata, metadataFor(A))
  assert.equal(
    createHash('sha256').update(wire.metadata, 'utf8').digest('hex'),
    createHash('sha256').update(metadataFor(A), 'utf8').digest('hex'),
  )
})

test('cancels upstream response bodies and aborts on rejected answers', async () => {
  for (const init of [
    { status: 503, headers: { 'content-type': 'application/json' } },
    { status: 200, headers: { 'content-type': 'text/html' } },
  ]) {
    let cancelled = false
    let aborted = false
    const body = new ReadableStream({
      cancel() {
        cancelled = true
      },
    })
    const r = resolver(async (_, { signal }) => {
      signal.addEventListener('abort', () => (aborted = true))
      return new Response(body, init)
    })
    await assert.rejects(r.resolveAddress(A), unavailable)
    assert.equal(cancelled, true)
    assert.equal(aborted, true)
  }
})

test('refuses unusable provider answers', async () => {
  const cases = {
    'invalid JSON': () => jsonResponse('{"tag":'),
    'not JSON type': () => new Response(JSON.stringify(payFor(A)), { headers: { 'content-type': 'text/html' } }),
    'provider error': () => jsonResponse({ status: 'ERROR', reason: 'no user' }),
    'http error': () => jsonResponse(payFor(A), { status: 500 }),
    'too large': () => jsonResponse(payFor(A, { pad: 'x'.repeat(20_000) })),
    'invalid UTF-8': () =>
      new Response(new Uint8Array([0x22, 0xff, 0x22]), { headers: { 'content-type': 'application/json' } }),
    'wrong tag': () => jsonResponse(payFor(A, { tag: 'withdrawRequest' })),
    'other receiver': () => jsonResponse(payFor(A, { metadata: metadataFor(B) })),
    'metadata not a string': () => jsonResponse(payFor(A, { metadata: [['text/plain', 'x']] })),
  }
  for (const [name, answer] of Object.entries(cases))
    await assert.rejects(resolver(async () => answer()).resolveAddress(A), unavailable, name)
})

test('refuses invalid callbacks and limits', async () => {
  for (const callback of [
    undefined,
    'http://lnurl.blink.sv/lnurlp/alice/invoice',
    'https://evil.example/lnurlp/alice/invoice',
    'https://lnurl.blink.sv.evil.example/lnurlp/alice',
    'https://lnurl.blink.sv@evil.example/lnurlp/alice',
    'https://127.0.0.1/lnurlp/alice',
    'https://lnurl.blink.sv:8443/lnurlp/alice',
    'https://lnurl.blink.sv/lnurlp/alice?amount=1',
    'javascript:alert(1)',
  ])
    await assert.rejects(resolver(async () => jsonResponse(payFor(A, { callback }))).resolveAddress(A), unavailable)
  for (const limits of [
    { minSendable: 0 },
    { minSendable: -1 },
    { minSendable: '1000' },
    { minSendable: 1.5 },
    { minSendable: 2000, maxSendable: 1000 },
    { maxSendable: null },
    { maxSendable: 2 ** 60 },
  ])
    await assert.rejects(resolver(async () => jsonResponse(payFor(A, limits))).resolveAddress(A), unavailable)
})

test('never follows a redirect, wherever it points', async () => {
  for (const location of ['https://blink.sv/other', 'http://169.254.169.254/latest/meta-data', 'https://127.0.0.1/']) {
    const calls = []
    const r = resolver(async (url) => {
      calls.push(url)
      return new Response(null, { status: 302, headers: { location } })
    })
    await assert.rejects(r.resolveAddress(A), unavailable)
    assert.equal(calls.length, 1)
  }
})

test('SSRF: only approved providers are ever contacted', async () => {
  let calls = 0
  const r = resolver(async () => (calls++, jsonResponse(payFor(A))), { checkHost: async () => void calls++ })
  for (const address of [
    'a@127.0.0.1',
    'a@169.254.169.254',
    'a@localhost',
    'a@metadata.google.internal',
    'a@example.com',
    'a@evil.blink.sv',
    'a@blink.sv.evil.com',
    'a@blink.sv:22',
    'a@blink.sv/x',
    'a/../x@blink.sv',
    '..@blink.sv',
    'a?x@blink.sv',
    'truja@satspath.com', // a cycle back to this service
    'truja@daemon.satspath.com',
    '',
    undefined,
  ])
    await assert.rejects(r.resolveAddress(address), { code: 'provider_not_allowed' }, String(address))
  assert.equal(calls, 0)
})

test('the address check runs before the request and stops it', async () => {
  let fetched = false
  const r = resolver(async () => (fetched = true), {
    checkHost: async () => {
      throw new Error('10.0.0.1')
    },
  })
  await assert.rejects(
    r.resolveAddress(A),
    (e) => e.code === 'lightning_unavailable' && !e.message.includes('10.0.0.1'),
  )
  assert.equal(fetched, false)
})

test('a provider that hangs, before or during the body, hits the timeout', async () => {
  let aborted = false
  const never = resolver(
    (_, { signal }) => new Promise(() => signal.addEventListener('abort', () => (aborted = true))),
    { timeoutMs: 30 },
  )
  await assert.rejects(never.resolveAddress(A), unavailable)
  assert.equal(aborted, true)
  const stalled = () => new Response(new ReadableStream(), { headers: { 'content-type': 'application/json' } })
  const slowBody = resolver(async () => stalled(), { timeoutMs: 30 })
  await assert.rejects(slowBody.resolveAddress(A), unavailable)
})

test('the fallback is tried only when the primary fails, and answers come from one provider', async () => {
  const run = async (down, route) => {
    const calls = []
    const r = resolver(async (url) => {
      const address = url.split('/').pop() + '@blink.sv'
      calls.push(address)
      return down.includes(address) ? jsonResponse({}, { status: 503 }) : jsonResponse(payFor(address))
    })
    const pay = await r.resolveRoute(route).catch((e) => e.code)
    return [calls, pay]
  }
  const route = { address: A, fallback: B }
  assert.deepEqual(await run([], route), [[A], payFor(A)])
  assert.deepEqual(await run([A], route), [[A, B], payFor(B)])
  assert.deepEqual(await run([A, B], route), [[A, B], 'lightning_unavailable'])
  assert.deepEqual(await run([A], { address: A }), [[A], 'lightning_unavailable'], 'no fallback without authorization')
  assert.deepEqual(await run([], { ...route, enabled: false }), [[], 'lightning_unavailable'])
  assert.deepEqual(selectDestinations(undefined), [])
})

test('the kill switch stops resolution without contacting the provider', async () => {
  let calls = 0
  const off = resolver(async () => calls++, { enabled: () => false })
  await assert.rejects(off.resolveAddress(A), { code: 'lightning_disabled' })
  assert.equal(calls, 0)
  assert.throws(() => createLightningResolver({}), TypeError)
})

test('a provider cannot add an Ark route to an alias without one', async () => {
  const payment = { transferAmounts: [{ method: 'Ark', available: true }] }
  const r = resolver(async () => jsonResponse(payFor(A, payment)))
  const url = 'https://satspath.com/.well-known/lnurlp/alice'
  const routes = { lightning: { address: A } }
  assert.deepEqual(await r.resolvePayment(new Request(url), routes), payFor(A))
  await assert.rejects(r.resolvePayment(new Request(url + '?method=ark'), routes), unavailable)
})

test('alias names in the LUD-16 path', () => {
  assert.equal(lnurlpName('/.well-known/lnurlp/Truja'), 'truja')
  for (const path of [
    '/.well-known/lnurlp/',
    '/.well-known/lnurlp/a/b',
    '/.well-known/lnurlp/%2e%2e',
    '/.well-known/lnurlp/a@b',
  ])
    assert.equal(lnurlpName(path), undefined)
})

test('only public addresses are accepted', () => {
  for (const ip of ['1.1.1.1', '2606:4700::1111']) assert.equal(isPublicIp(ip), true, ip)
  for (const ip of [
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.168.1.1',
    '224.0.0.1',
    '::',
    '::1',
    'fc00::1',
    'fd00:ec2::254',
    'fe80::1',
    '::ffff:127.0.0.1',
    '64:ff9b::7f00:1',
    '2001:db8::1',
    'x',
  ])
    assert.equal(isPublicIp(ip), false, ip)
})

test('DNS rebinding: the socket uses the answer that was checked, resolved once', async () => {
  const answers = [[{ address: '1.1.1.1', family: 4 }], [{ address: '127.0.0.1', family: 4 }]]
  let lookups = 0
  const flip = (_host, _options, callback) => callback(null, answers[Math.min(lookups++, 1)])
  const ask = (options) =>
    new Promise((done, fail) => publicLookup(flip)('blink.sv', options, (e, address) => (e ? fail(e) : done(address))))
  assert.deepEqual(await ask({ all: true }), answers[0], 'the checked address is the one handed to the socket')
  await assert.rejects(ask({ all: true }), /address_not_public/, 'a later private answer is checked again')

  // One private address among public ones is enough to refuse, and no connection is made.
  const mixed = (_h, _o, callback) => callback(null, [...answers[0], { address: '::1', family: 6 }])
  await assert.rejects(pinnedFetch('https://blink.sv/', { lookup: mixed }), /address_not_public/)
  for (const url of ['https://127.0.0.1/', 'https://[::1]/', 'http://blink.sv/'])
    await assert.rejects(pinnedFetch(url), /url_not_allowed/)
})

// ---------------------------------------------------------------------------
// Worker adapter. Registration and updates through the Worker are covered in v2.test.mjs.

function makeEnv({ v1 = [], limit = async () => ({ success: true }) } = {}) {
  const data = new Map()
  const storage = { get: async (k) => structuredClone(data.get(k)) }
  const deps = {
    checkHost: async () => {},
    fetchImpl: async (url) => jsonResponse(payFor(url.split('/').pop() + '@blink.sv')),
    isProtectedName: (name) => name === 'chello',
    slot: (_env, name, domain) => ({
      get: async () => (v1.includes(`${name}@${domain}`) ? { live: true } : undefined),
    }),
  }
  const env = { LIGHTNING_DELEGATION: 'on', ALIAS_V2_LIMIT: { limit } }
  env.ALIAS_V2 = {
    idFromName: (name) => name,
    get: () => ({ fetch: (url, init) => new AliasV2({ storage }, env).fetch(new Request(url, init)) }),
  }
  const record = (alias, lightning) => data.set('alias:' + alias, { alias, routes: { lightning }, revision: 1 })
  const call = (url, init) => payAliasV2(new Request(url, init), env, deps)
  return { env, call, record, deps }
}

test('the Worker answers LUD-16 for v2 aliases on both domains, uncached and open to browsers', async () => {
  const { call, record } = makeEnv()
  record('truja@satspath.com', { address: A })
  record('truja@daemon.satspath.com', { address: B })
  const root = await call('https://satspath.com/.well-known/lnurlp/truja')
  assert.equal(root.status, 200)
  assert.equal(root.headers.get('cache-control'), 'no-store')
  assert.equal(root.headers.get('access-control-allow-origin'), '*')
  assert.deepEqual(await root.json(), payFor(A))
  assert.deepEqual(await (await call('https://daemon.satspath.com/.well-known/lnurlp/truja')).json(), payFor(B))
})

test('existing aliases, unknown names and other paths fall through to the current Worker', async () => {
  const { call, record, deps } = makeEnv({ v1: ['truja@satspath.com'] })
  for (const alias of ['truja@satspath.com', 'chello@satspath.com', 'ana@satspath.com']) record(alias, { address: A })
  assert.equal(await call('https://satspath.com/.well-known/lnurlp/truja'), null, 'v1 wins')
  assert.equal(await call('https://satspath.com/.well-known/lnurlp/chello'), null, 'protected')
  assert.equal(await call('https://satspath.com/.well-known/lnurlp/nobody'), null)
  assert.equal(await call('https://other.example/.well-known/lnurlp/ana'), null)
  assert.equal(await call('https://satspath.com/other'), null)
  assert.ok(await call('https://satspath.com/.well-known/lnurlp/ana'))
  deps.slot = () => {
    throw new Error('down')
  }
  assert.equal(await call('https://satspath.com/.well-known/lnurlp/ana'), null)
})

test('the v1 registration can see v2 names', async () => {
  const { env, record } = makeEnv()
  record('ana@satspath.com', { address: A })
  assert.equal(await takenInV2(env, 'ana', 'satspath.com'), true)
  assert.equal(await takenInV2(env, 'eva', 'satspath.com'), false)
})

test('switching the flag off restores the current Worker at once', async () => {
  const { env, call, record } = makeEnv()
  record('truja@satspath.com', { address: A })
  assert.ok(await call('https://satspath.com/.well-known/lnurlp/truja'))
  env.LIGHTNING_DELEGATION = 'off'
  assert.equal(await call('https://satspath.com/.well-known/lnurlp/truja'), null)
})

test('payment lookups are rate limited by client', async () => {
  const keys = []
  const { call, record } = makeEnv({ limit: async ({ key }) => (keys.push(key), { success: false }) })
  record('truja@satspath.com', { address: A })
  const headers = { 'cf-connecting-ip': '203.0.113.7' }
  assert.equal((await call('https://satspath.com/.well-known/lnurlp/truja', { headers })).status, 429)
  assert.deepEqual(keys, ['pay:203.0.113.7'])
  const broken = makeEnv({
    limit: async () => {
      throw new Error('no binding')
    },
  })
  broken.record('truja@satspath.com', { address: A })
  assert.equal((await (await broken.call('https://satspath.com/.well-known/lnurlp/truja')).json()).status, 'ERROR')
})

test('the Worker DNS check refuses private, mixed and missing answers', async (t) => {
  // Same layout as the private Worker: external.mjs beside the generated bolt12.mjs bundle.
  const dir = mkdtempSync(join(tmpdir(), 'alias-edge-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  execFileSync(process.execPath, ['scripts/build-offer-validator.mjs', dir], {
    cwd: resolve(import.meta.dirname, '../..'),
    stdio: 'pipe',
  })
  copyFileSync(new URL('./external.mjs', import.meta.url), join(dir, 'external.mjs'))
  const { checkPublic } = await import(pathToFileURL(join(dir, 'external.mjs')).href)
  const dns =
    (a = [], aaaa = []) =>
    async (url) => {
      const params = new URL(url).searchParams
      const type = params.get('type') === 'A' ? 1 : 28
      return {
        Status: 0,
        Question: [{ name: params.get('name'), type }],
        Answer: (type === 1 ? a : aaaa).map((data) => ({ type, data })),
      }
    }
  await checkPublic('blink.sv', dns(['1.1.1.1'], ['2606:4700::1111']))
  for (const answers of [
    [['127.0.0.1']],
    [['1.1.1.1', '10.0.0.1']],
    [['1.1.1.1'], ['fd00::1']],
    [['169.254.169.254']],
    [],
  ])
    await assert.rejects(checkPublic('blink.sv', dns(...answers)))
})

test('Arkade binds the callback and metadata to the exact Lightning Address', async () => {
  const address = 'alice@arkade.money'
  const callback = 'https://arkade.money/.well-known/lnurlp/alice/callback'
  const pay = { tag: 'payRequest', minSendable: 1000, maxSendable: 5000000, metadata: metadataFor(address), callback }
  const response = (extra) =>
    resolver(async (url, options) => {
      assert.equal(url, 'https://arkade.money/.well-known/lnurlp/alice')
      assert.equal(options.redirect, 'manual')
      return jsonResponse({ ...pay, ...extra })
    }).resolveAddress(address)
  assert.deepEqual(await response({}), pay)
  const lightning = { id: 'lightning', type: 'lightning' }
  const ark = { id: 'arkade', type: 'arkade' }
  assert.deepEqual(await response({ paymentOptions: [lightning, ark] }), pay)
  for (const extra of [
    { callback: callback.replace('alice', 'bob') },
    { callback: callback.replace('arkade.money', 'arkade.money.example.org') },
    { callback: callback.replace('https:', 'http:') },
    { callback: callback + '?amount=1000' },
    { callback: 'https://arkade.money/lnurl/other/callback' },
    { metadata: metadataFor('bob@arkade.money') },
    { metadata: '[]' },
    { metadata: 'bad JSON' },
    { status: 'ERROR' },
    { minSendable: 0 },
    { maxSendable: 999 },
    { payerData: { name: { mandatory: true } } },
    { paymentOptions: [ark] },
    { paymentOptions: [{ ...lightning, available: false }, ark] },
  ])
    await assert.rejects(response(extra), unavailable)
  await assert.rejects(resolver(assert.fail).resolveAddress('alice@sub.arkade.money'), { code: 'provider_not_allowed' })
})
