import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve as resolveLnurl, toPayRequestUrl } from '@arkade-os/lnurl-client'
import { challengeFor, createAliasService, memoryStore, validateRoutes } from './v2.mjs'
import { authorizeWalletPayment, AliasV2, handleAliasV2, payAliasV2, reserveLegacy, takenInV2 } from './v2-worker.mjs'
import { createLightningResolver } from './lightning.mjs'
import { makeAuthenticator } from './fixtures/passkey.mjs'

const ORIGIN = 'https://daemon.satspath.com'
const RP_ID = 'daemon.satspath.com'
const testCode = crypto.randomUUID()
const ROUTES = { onchain: { addresses: ['bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu'] } }
const BOTH = { ...ROUTES, lightning: { address: 'truja@blink.sv' } }
const ARK = {
  address:
    'ark1qqcpq7yq3e8hhsx6ml3fud93m7827qggaurtzu3zwsr4a0qs0gf853a2905g6r4ca0xluklz2tc9mj6fx83jt0q9ym6ggt2excluwj3pjf7v5r',
}
const transferAmounts = [{ method: 'Ark', available: true }]

/** Blink-like provider. `down` lists users that do not answer; `asked` records every lookup. */
function makeProvider() {
  const provider = { down: new Set(), asked: [], beforeAnswer: undefined }
  provider.fetch = async (url) => {
    const user = url.split('/').pop()
    provider.asked.push(user)
    await provider.beforeAnswer?.()
    if (provider.down.has(user)) return Response.json({ status: 'ERROR', reason: 'x' })
    return Response.json(payOf(user))
  }
  return provider
}
const payOf = (user) => ({
  tag: 'payRequest',
  callback: `https://lnurl.blink.sv/lnurlp/${user}/invoice`,
  minSendable: 1000,
  maxSendable: 5000000,
  metadata: `[["text/plain","To ${user}"],["text/identifier","${user}@blink.sv"]]`,
})

function setup(handler, provider = makeProvider()) {
  const store = memoryStore()
  const service =
    handler ??
    createAliasService({
      store,
      origins: [ORIGIN],
      rpId: RP_ID,
      foundersCode: testCode,
      lightning: createLightningResolver({ enabled: () => true, checkHost: async () => {}, fetchImpl: provider.fetch }),
    })
  const call = async (method, path, body) => {
    const res = await service.handle(
      new Request('https://daemon.satspath.com' + path, {
        method,
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    )
    return { status: res.status, body: await res.json() }
  }
  const nonce = async () => (await call('POST', '/api/aliases/v2/challenge')).body.nonce
  const register = async (auth, { name = 'truja', domain = 'daemon.satspath.com', routes = ROUTES, ...extra } = {}) => {
    const n = await nonce()
    const att = auth.create(await challengeFor('register', n, { name, domain, routes }))
    return call('POST', '/api/aliases/v2/register', { name, domain, routes, nonce: n, ...att, ...extra })
  }
  const update = async (auth, alias, routes, revision, opts) => {
    const n = await nonce()
    const assertion = await auth.get(await challengeFor('update', n, { alias, routes, revision }), opts)
    return call('POST', '/api/aliases/v2/update', { alias, routes, revision, nonce: n, assertion })
  }
  /** What a payer's wallet receives. Null when the alias is not held here. */
  const pay = async (name, host = 'daemon.satspath.com') => {
    const res = await service.handle(new Request(`https://${host}/.well-known/lnurlp/${name}`))
    return res && res.json()
  }
  return { call, nonce, register, update, service, provider, store, pay }
}

test('registers an alias with only an on-chain route, then reports it taken', async () => {
  const s = setup()
  const auth = await makeAuthenticator()
  const res = await s.register(auth)
  assert.equal(res.status, 201)
  assert.deepEqual(res.body.routes, ROUTES)
  assert.equal(res.body.alias, 'truja@daemon.satspath.com')
  assert.equal(res.body.credential, undefined, 'public record never exposes the control key')
  const avail = await s.call('GET', '/api/aliases/v2/available?alias=truja@daemon.satspath.com')
  assert.equal(avail.body.available, false)
  assert.equal((await s.register(await makeAuthenticator())).status, 409)
})

test('the founders domain requires the code', async () => {
  const s = setup()
  const auth = await makeAuthenticator()
  assert.equal((await s.register(auth, { domain: ['satspath.com'] })).body.error, 'invalid_alias')
  assert.equal((await s.register(auth, { domain: 'satspath.com' })).status, 401)
  assert.equal((await s.register(auth, { domain: 'satspath.com', foundersCode: testCode })).status, 201)
})

test('a registration bound to other routes is rejected', async () => {
  const s = setup()
  const auth = await makeAuthenticator()
  const n = await s.nonce()
  const att = auth.create(
    await challengeFor('register', n, { name: 'truja', domain: 'daemon.satspath.com', routes: ROUTES }),
  )
  const res = await s.call('POST', '/api/aliases/v2/register', {
    name: 'truja',
    domain: 'daemon.satspath.com',
    routes: { onchain: { addresses: ['bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr'] } },
    nonce: n,
    ...att,
  })
  assert.equal(res.status, 400)
})

test('nonces are single use', async () => {
  const s = setup()
  const auth = await makeAuthenticator()
  const n = await s.nonce()
  const body = {
    name: 'truja',
    domain: 'daemon.satspath.com',
    routes: ROUTES,
    nonce: n,
    ...auth.create(await challengeFor('register', n, { name: 'truja', domain: 'daemon.satspath.com', routes: ROUTES })),
  }
  assert.equal((await s.call('POST', '/api/aliases/v2/register', body)).status, 201)
  assert.equal(
    (await s.call('POST', '/api/aliases/v2/register', { ...body, name: 'other' })).body.error,
    'expired_challenge',
  )
})

test('the owner passkey updates routes; others and replays cannot', async () => {
  const s = setup()
  const owner = await makeAuthenticator()
  await s.register(owner)
  const alias = 'truja@daemon.satspath.com'

  const ok = await s.update(owner, alias, BOTH, 1)
  assert.equal(ok.status, 200)
  assert.equal(ok.body.revision, 2)
  assert.deepEqual(ok.body.routes, BOTH)

  assert.equal((await s.update(owner, alias, ROUTES, 1)).body.error, 'stale_revision')
  assert.equal((await s.update(await makeAuthenticator(), alias, ROUTES, 2)).status, 403)
  // Present but not verified (no biometrics / PIN): refused.
  assert.equal((await s.update(owner, alias, ROUTES, 2, { flags: 0x01 })).status, 403)
})

test('an older editor cannot drop Ark and the removal flag must be signed', async () => {
  const s = setup()
  const owner = await makeAuthenticator()
  const alias = 'truja@daemon.satspath.com'
  const routes = { ...ROUTES, ark: ARK }
  await s.register(owner, { routes })
  assert.equal((await s.update(owner, alias, BOTH, 1)).body.error, 'invalid_routes')

  const payload = { alias, routes: BOTH, revision: 1 }
  const remove = async (signed) => {
    const nonce = await s.nonce()
    const assertion = await owner.get(await challengeFor('update', nonce, signed))
    return s.call('POST', '/api/aliases/v2/update', { ...payload, removeArk: true, nonce, assertion })
  }
  assert.equal((await remove(payload)).status, 403)
  assert.deepEqual((await s.store.get('alias:' + alias)).routes, routes)
  const result = await remove({ ...payload, removeArk: true })
  assert.equal(result.status, 200)
  assert.deepEqual(result.body.routes, BOTH)
})

test('a signature over different routes does not authorize the update', async () => {
  const s = setup()
  const owner = await makeAuthenticator()
  await s.register(owner)
  const alias = 'truja@daemon.satspath.com'
  const n = await s.nonce()
  const assertion = await owner.get(await challengeFor('update', n, { alias, routes: BOTH, revision: 1 }))
  const res = await s.call('POST', '/api/aliases/v2/update', {
    alias,
    routes: ROUTES,
    revision: 1,
    nonce: n,
    assertion,
  })
  assert.equal(res.status, 403)
})

test('a passkey from another site is refused', async () => {
  const s = setup()
  const foreign = await makeAuthenticator({ rpId: 'evil.example', origin: 'https://evil.example' })
  assert.equal((await s.register(foreign)).status, 400)
})

test('login with the passkey returns the alias', async () => {
  const s = setup()
  const owner = await makeAuthenticator()
  await s.register(owner)
  const n = await s.nonce()
  const assertion = await owner.get(await challengeFor('login', n, {}))
  const res = await s.call('POST', '/api/aliases/v2/login', { nonce: n, assertion })
  assert.equal(res.status, 200)
  assert.equal(res.body.alias, 'truja@daemon.satspath.com')
})

test('route validation', () => {
  assert.equal(validateRoutes({}), false)
  assert.equal(validateRoutes({ ark: ARK }), true)
  for (const address of ['t' + ARK.address, ARK.address.slice(0, -1) + 's', 'ark1' + 'a'.repeat(60)])
    assert.equal(validateRoutes({ ark: { address } }), false)
  assert.equal(validateRoutes(ROUTES), true)
  assert.equal(validateRoutes({ lightning: { address: 'truja@blink.sv' } }), true)
  assert.equal(validateRoutes({ lightning: { address: 'me@satspath.com' } }), false, 'no self-reference')
  assert.equal(validateRoutes({ lightning: { address: 'a@b.sv', lnurl: 'LNURL1X' } }), false)
  assert.equal(validateRoutes({ onchain: { addresses: [] } }), false)
  assert.equal(validateRoutes({ onchain: { addresses: ['tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'] } }), false)
  assert.equal(
    validateRoutes({ onchain: { addresses: ROUTES.onchain.addresses, descriptor: 'x' } }),
    false,
    'no extra fields',
  )
  assert.equal(validateRoutes({ keys: 'nsec1...' }), false)
})

test('lightning route validation: backup and off switch', () => {
  const ln = (lightning) => validateRoutes({ lightning })
  const address = 'a@blink.sv'
  assert.equal(ln({ address, fallback: 'b@blink.sv' }), true)
  assert.equal(ln({ address, enabled: false }), true)
  assert.equal(ln({ address, enabled: true }), false, 'one canonical form')
  assert.equal(ln({ address, fallback: address }), false)
  assert.equal(ln({ fallback: address }), false)
  assert.equal(ln({ address, fallback: 'me@daemon.satspath.com' }), false, 'no cycles through the backup')
  assert.equal(ln({ address: 'me@pay.satspath.com' }), false)
  assert.equal(ln({ address: 'a@blink.sv"},"x":{"' }), false)
  assert.equal(ln({ address, callback: 'https://evil.example' }), false)
})

const ALIAS = 'truja@daemon.satspath.com'
const LN = (address, extra = {}) => ({ lightning: { address, ...extra } })

test('the alias keeps answering at the same place while its owner changes wallets', async () => {
  const s = setup()
  const owner = await makeAuthenticator()
  assert.equal((await s.register(owner, { routes: LN('one@blink.sv') })).status, 201)
  assert.deepEqual(await s.pay('truja'), payOf('one'))
  assert.equal((await s.update(owner, ALIAS, LN('two@blink.sv', { fallback: 'one@blink.sv' }), 1)).status, 200)
  assert.deepEqual(await s.pay('truja'), payOf('two'))
  s.provider.down.add('two')
  assert.deepEqual(await s.pay('truja'), payOf('one'), 'authorized backup')
  assert.equal(await s.pay('nobody'), null)
  assert.equal(await s.pay('truja', 'satspath.com'), null, 'the other domain is another alias')
})

test('no Lightning route, or a disabled one, is an LNURL error without contacting a provider', async () => {
  const s = setup()
  const owner = await makeAuthenticator()
  await s.register(owner)
  const error = { status: 'ERROR', reason: 'Lightning address unavailable' }
  assert.deepEqual(await s.pay('truja'), error)
  await s.update(owner, ALIAS, LN('one@blink.sv'), 1)
  // Turning it off must work while the provider is down.
  s.provider.down.add('one')
  assert.equal((await s.update(owner, ALIAS, LN('one@blink.sv', { enabled: false }), 2)).status, 200)
  s.provider.asked.length = 0
  assert.deepEqual(await s.pay('truja'), error)
  assert.deepEqual(s.provider.asked, [])
})

test('a destination that does not answer or is not approved cannot be added', async () => {
  const s = setup()
  const owner = await makeAuthenticator()
  s.provider.down.add('gone')
  assert.equal((await s.register(owner, { routes: LN('gone@blink.sv') })).body.error, 'lightning_unavailable')
  await s.register(owner)
  for (const [routes, error] of [
    [LN('gone@blink.sv'), 'lightning_unavailable'],
    [LN('one@blink.sv', { fallback: 'gone@blink.sv' }), 'lightning_unavailable'],
    [LN('a@example.com'), 'provider_not_allowed'],
    [{ lightning: { lnurl: 'LNURL1' + 'Q'.repeat(30) } }, 'provider_not_allowed'],
  ])
    assert.equal((await s.update(owner, ALIAS, routes, 1)).body.error, error)
  const probe = (address) => s.call('GET', '/api/aliases/v2/lightning?address=' + encodeURIComponent(address))
  assert.deepEqual((await probe('one@blink.sv')).body, {
    address: 'one@blink.sv',
    minSendable: 1000,
    maxSendable: 5000000,
  })
  assert.equal((await probe('gone@blink.sv')).status, 503)
  assert.equal((await probe('a@169.254.169.254')).status, 400)
  assert.equal((await probe('truja@satspath.com')).status, 400)
})

test('an existing published LNURL can be kept during unrelated route updates', async () => {
  const s = setup()
  const owner = await makeAuthenticator()
  await s.register(owner)
  const lnurl = 'LNURL1' + 'Q'.repeat(30)
  const stored = await s.store.get('alias:' + ALIAS)
  stored.routes = { ...stored.routes, lightning: { lnurl } }
  await s.store.put('alias:' + ALIAS, stored)
  const updatedOnchain = { addresses: ['bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr'] }
  assert.equal((await s.update(owner, ALIAS, { onchain: updatedOnchain, lightning: { lnurl } }, 1)).status, 200)
  assert.equal(
    (await s.update(owner, ALIAS, { onchain: updatedOnchain, lightning: { lnurl: 'LNURL1' + 'P'.repeat(30) } }, 2)).body
      .error,
    'provider_not_allowed',
  )
})

test('another passkey cannot redirect payments, and the public record hides inactive routes', async () => {
  const s = setup()
  const owner = await makeAuthenticator()
  await s.register(owner, { routes: LN('one@blink.sv', { fallback: 'two@blink.sv' }) })
  assert.equal((await s.update(await makeAuthenticator(), ALIAS, LN('thief@blink.sv'), 1)).status, 403)
  assert.deepEqual(await s.pay('truja'), payOf('one'))
  const lookup = async () => (await s.call('GET', '/api/aliases/v2/alias/' + ALIAS)).body.routes
  assert.deepEqual(await lookup(), LN('one@blink.sv'))
  await s.update(owner, ALIAS, LN('one@blink.sv', { enabled: false }), 1)
  assert.deepEqual(await lookup(), {})
})

test('every change leaves an audit entry; refused ones do not', async () => {
  const s = setup()
  const owner = await makeAuthenticator()
  await s.register(owner)
  await s.update(await makeAuthenticator(), ALIAS, LN('thief@blink.sv'), 1)
  await s.update(owner, ALIAS, LN('one@blink.sv'), 1)
  const entry = (n) => s.store.get(`audit:${ALIAS}:0000000${n}`)
  assert.deepEqual([(await entry(1)).action, (await entry(1)).after], ['register', ROUTES])
  const { at, ...second } = await entry(2)
  assert.ok(at > 0)
  assert.deepEqual(second, { action: 'update', alias: ALIAS, revision: 2, before: ROUTES, after: LN('one@blink.sv') })
  assert.equal(await entry(3), undefined)
})

test('two changes in flight: only one wins', async () => {
  const s = setup()
  const owner = await makeAuthenticator()
  await s.register(owner)
  let release
  s.provider.beforeAnswer = () => new Promise((done) => (release = done))
  const slow = s.update(owner, ALIAS, LN('one@blink.sv'), 1)
  while (!release) await new Promise((done) => setTimeout(done, 1))
  // Same passkey, second tab: on-chain only, so it does not wait for the provider.
  const fast = await s.update(
    owner,
    ALIAS,
    { onchain: { addresses: ['bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr'] } },
    1,
  )
  assert.equal(fast.status, 200)
  release()
  assert.equal((await slow).body.error, 'stale_revision')
})

// Construct a fresh object on every dispatch. Only the transaction store survives.
function worker() {
  let rows = new Map()
  let alarm = null
  let inTransaction = 0
  const provider = makeProvider()
  provider.beforeAnswer = async () => assert.equal(inTransaction, 0, 'no provider calls inside a transaction')
  const storage = {
    failWritesTo: null,
    get: (key) => structuredClone(rows.get(key)),
    async transaction(run) {
      const pending = structuredClone(rows)
      inTransaction++
      const result = await run({
        get: (key) => pending.get(key),
        put: (key, value) => {
          if (key === storage.failWritesTo) throw new Error('write failed')
          pending.set(key, value)
        },
        delete: (keys) => [keys].flat().forEach((key) => pending.delete(key)),
        getAlarm: () => alarm,
        setAlarm: (time) => {
          alarm = time
        },
        list: ({ prefix, limit }) =>
          [...pending]
            .filter(([key]) => key.startsWith(prefix))
            .sort()
            .slice(0, limit),
      }).finally(() => inTransaction--)
      rows = pending
      return result
    },
  }
  const env = {
    FOUNDERS_CODE: crypto.randomUUID(),
    LIGHTNING_DELEGATION: 'on',
    ALIAS_V2_LIMIT: { limit: () => ({ success: true }) },
    ALIAS_V2: {
      idFromName: (name) => name,
      get: (id) => {
        assert.equal(id, 'registry')
        return { fetch: (url, init) => new AliasV2({ storage }, env).fetch(new Request(url, init)) }
      },
    },
  }
  const legacy = {
    slot: (_, name) => ({ get: () => (name === 'existing' ? { live: true } : null) }),
    isProtectedName: (name) => name === 'chello',
    checkHost: async () => {},
    fetchImpl: provider.fetch,
  }
  const handle = (request) =>
    new URL(request.url).pathname.startsWith('/.well-known/')
      ? payAliasV2(request, env, legacy)
      : handleAliasV2(request, env, legacy)
  return { ...setup({ handle }, provider), env, legacy, storage, alarm: () => alarm, rows: () => rows }
}

test('Worker persists passkey control and only accepts the bound founders secret', async () => {
  const s = worker()
  const owner = await makeAuthenticator()
  const domain = 'satspath.com'
  const alias = 'truja@' + domain
  const foundersCode = s.env.FOUNDERS_CODE
  delete s.env.FOUNDERS_CODE
  assert.equal((await s.register(owner, { domain, foundersCode })).status, 401)
  s.env.FOUNDERS_CODE = foundersCode
  assert.equal((await s.register(owner, { domain, foundersCode: crypto.randomUUID() })).status, 401)
  assert.equal((await s.register(owner, { domain, foundersCode })).status, 201)
  assert.equal((await s.update(owner, alias, BOTH, 1)).status, 200)
  const nonce = await s.nonce()
  const assertion = await owner.get(await challengeFor('login', nonce, {}))
  const login = () => s.call('POST', '/api/aliases/v2/login', { nonce, assertion })
  assert.deepEqual((await login()).body.routes, BOTH)
  assert.equal((await login()).body.error, 'expired_challenge')
  const lookup = await s.call('GET', '/api/aliases/v2/alias/' + alias)
  assert.equal(lookup.body.revision, 2)
  assert.equal(lookup.body.credential, undefined)
  assert.ok(!JSON.stringify([...s.rows()]).includes(foundersCode))
})

test('A failed credential index write rolls back the alias claim', async () => {
  const s = worker()
  const auth = await makeAuthenticator()
  s.storage.failWritesTo = 'cred:' + auth.id
  assert.equal((await s.register(auth)).status, 503)
  assert.equal(s.rows().has('alias:truja@' + RP_ID), false)
  s.storage.failWritesTo = null
  assert.equal((await s.register(auth)).status, 201)
})

test('Worker checks the passkey RP ID and origin independently of the HTTP origin', async () => {
  const s = worker()
  assert.equal((await s.register(await makeAuthenticator({ rpId: 'satspath.com' }))).status, 400)
  assert.equal((await s.register(await makeAuthenticator({ origin: 'https://satspath.com' }))).status, 400)
})

test('Worker denies protected or existing aliases and fails closed if the directory is down', async () => {
  const s = worker()
  for (const name of ['chello', 'existing']) {
    const check = await s.call('GET', '/api/aliases/v2/available?alias=' + name + '@' + RP_ID)
    assert.equal(check.body.available, false)
    assert.equal((await s.register(await makeAuthenticator(), { name })).status, 409)
  }
  s.legacy.slot = () => {
    throw new Error('offline')
  }
  assert.equal((await s.register(await makeAuthenticator())).status, 503)
})

test('Worker checks host, POST origin, body size and rate before touching storage', async () => {
  const s = worker()
  const challenge = (host, origin) =>
    s.service.handle(new Request(host + '/api/aliases/v2/challenge', { method: 'POST', headers: { origin } }))
  assert.equal((await challenge('https://satspath.com', ORIGIN)).status, 404)
  assert.equal((await challenge(ORIGIN, 'https://satspath.com')).status, 403)
  assert.equal((await s.call('POST', '/api/aliases/v2/update', { data: 'x'.repeat(16384) })).status, 413)
  s.env.ALIAS_V2_LIMIT.limit = () => ({ success: false })
  assert.equal((await challenge(ORIGIN, ORIGIN)).status, 429)
  delete s.env.ALIAS_V2
  s.env.ALIAS_V2_LIMIT.limit = () => ({ success: true })
  assert.equal((await challenge(ORIGIN, ORIGIN)).status, 503)
  assert.equal(s.rows().size, 0)
})

test('Worker alarm removes expired challenges and schedules the next live one', async () => {
  const s = worker()
  const nonce = await s.nonce()
  const expiresAt = s.rows().get('nonce:' + nonce).expiresAt
  assert.equal(s.alarm(), expiresAt)
  const past = Date.now() - 1000
  s.rows().set('nonce:old', { expiresAt: past })
  s.rows().set('expiry:' + past + ':nonce:old', 'nonce:old')
  await new AliasV2({ storage: s.storage }, s.env).alarm()
  assert.equal(s.rows().size, 2)
  assert.ok(s.rows().has('nonce:' + nonce))
  assert.equal(s.alarm(), expiresAt)
})

test('Worker applies the same JSON policy to service responses and edge errors', async () => {
  const s = worker()
  const post = (path) =>
    s.service.handle(
      new Request(ORIGIN + '/api/aliases/v2/' + path, {
        method: 'POST',
        headers: { origin: ORIGIN },
      }),
    )
  s.env.WALLET_REVISION = 'a'.repeat(40)
  for (const [path, status] of [
    ['challenge', 200],
    ['challenge?extra=1', 400],
  ]) {
    const response = await post(path)
    assert.equal(response.status, status)
    if (status === 200) assert.equal(response.headers.get('x-wallet-revision'), s.env.WALLET_REVISION)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin')
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
    assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'none'")
    assert.equal(response.headers.has('access-control-allow-origin'), false)
  }
})

test('Worker resolves payments, checks new destinations outside the transaction and honours the kill switch', async () => {
  const s = worker()
  const owner = await makeAuthenticator()
  s.provider.down.add('gone')
  assert.equal((await s.register(owner, { routes: LN('gone@blink.sv') })).body.error, 'lightning_unavailable')
  assert.equal((await s.register(owner, { routes: LN('a@example.com') })).body.error, 'provider_not_allowed')
  assert.equal((await s.register(owner, { routes: LN('one@blink.sv', { fallback: 'two@blink.sv' }) })).status, 201)
  assert.deepEqual(await s.pay('truja'), payOf('one'))
  s.provider.down.add('one')
  assert.deepEqual(await s.pay('truja'), payOf('two'), 'authorized backup')
  // An offline destination the owner already had does not block turning the route off.
  const off = LN('one@blink.sv', { fallback: 'two@blink.sv', enabled: false })
  assert.equal((await s.update(owner, ALIAS, off, 1)).status, 200)
  assert.equal((await s.pay('truja')).status, 'ERROR')
  s.provider.down.clear()
  assert.equal((await s.update(owner, ALIAS, LN('one@blink.sv'), 2)).status, 200)

  const probe = () => s.call('GET', '/api/aliases/v2/lightning?address=three@blink.sv')
  assert.equal((await probe()).status, 200)
  for (const name of ['nobody', 'chello', 'existing']) assert.equal(await s.pay(name), null)
  assert.equal(await s.pay('truja', 'satspath.com'), null)

  s.env.LIGHTNING_DELEGATION = 'off'
  assert.equal(await s.pay('truja'), null)
  assert.equal((await probe()).body.error, 'lightning_disabled')
  assert.equal((await s.update(owner, ALIAS, LN('three@blink.sv'), 3)).body.error, 'lightning_disabled')
  assert.equal((await s.update(owner, ALIAS, ROUTES, 3)).status, 200, 'other routes stay editable')
  s.env.LIGHTNING_DELEGATION = 'on'
  delete s.legacy.checkHost
  assert.equal(await s.pay('truja'), null, 'never resolves without the address check')
})

test('A client cannot supply its own destination checks or read the private route', async () => {
  const s = worker()
  const owner = await makeAuthenticator()
  await s.register(owner, { routes: LN('one@blink.sv', { fallback: 'two@blink.sv' }) })
  s.provider.down.add('gone')
  const nonce = await s.nonce()
  const routes = LN('gone@blink.sv')
  const assertion = await owner.get(await challengeFor('update', nonce, { alias: ALIAS, routes, revision: 1 }))
  const response = await s.service.handle(
    new Request(ORIGIN + '/api/aliases/v2/update', {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        'content-type': 'application/json',
        'x-lightning-checks': encodeURIComponent('{"gone@blink.sv":"ok"}'),
      },
      body: JSON.stringify({ alias: ALIAS, routes, revision: 1, nonce, assertion }),
    }),
  )
  assert.equal((await response.json()).error, 'lightning_unavailable')
  const direct = await s.service.handle(new Request('https://registry.internal/lightning/' + ALIAS))
  assert.equal(direct.status, 404)
})

test('V1 can win during the V2 provider lookup, without letting either registry overwrite the other', async () => {
  const s = worker()
  const reserve = () => reserveLegacy(s.env, 'truja', RP_ID)
  s.provider.beforeAnswer = async () => assert.equal(await reserve(), true)
  const auth = await makeAuthenticator()
  assert.equal((await s.register(auth, { routes: BOTH })).status, 409)
  assert.equal(await reserve(), true, 'V1 can retry publication')
  assert.equal((await s.call('GET', '/api/aliases/v2/available?alias=' + ALIAS)).body.available, false)
  assert.equal(await takenInV2(s.env, 'truja', RP_ID), false)
  const domain = 'satspath.com'
  s.provider.beforeAnswer = undefined
  assert.equal((await s.register(auth, { domain, foundersCode: s.env.FOUNDERS_CODE, routes: BOTH })).status, 201)
  assert.equal(await reserveLegacy(s.env, 'truja', domain), false)
  assert.equal(await takenInV2(s.env, 'truja', domain), true)
  assert.deepEqual(await s.pay('truja', domain), payOf('truja'))
  assert.equal(await s.pay('truja'), null)
})

test('failed V1 reservation fails closed and the retired Founders alias stays unavailable', async () => {
  const s = worker()
  s.legacy.isProtectedName = (name, host) => name === 'retired' && host === 'satspath.com'
  s.storage.failWritesTo = 'legacy:' + ALIAS
  await assert.rejects(reserveLegacy(s.env, 'truja', RP_ID))
  assert.equal((await s.call('GET', '/api/aliases/v2/available?alias=retired@satspath.com')).body.available, false)
  assert.equal((await s.call('POST', '/api/aliases/v2/reserve-legacy', { name: 'x', domain: RP_ID })).status, 404)
})

for (const domain of [RP_ID, 'satspath.com']) {
  test('wallet passkey is scoped to the live owner, with no V2 claims or route changes on ' + domain, async () => {
    const s = worker()
    const alias = 'truja@' + domain
    const row = {
      name: 'truja',
      domain,
      arkAddress: 'owner-a',
      live: true,
      rails: { ark: true, onchain: false, lightning: true },
    }
    s.legacy.slot = (_, name, host) => ({ get: () => (name === row.name && host === row.domain ? row : null) })
    const auth = await makeAuthenticator()
    const path = '/api/aliases/v2/wallet-access'
    let authorized
    s.legacy.verifyOwner = async (address, proof, message) =>
      address === row.arkAddress && proof.valid === true && Buffer.from(message).equals(Buffer.from(authorized))
    const sign = async (operation, owner = auth, version) => {
      const nonce = await s.nonce()
      const att = operation === 'link' ? owner.create(await challengeFor('wallet-link', nonce, { alias })) : {}
      authorized = await challengeFor(
        'wallet-access-' + operation,
        nonce,
        operation === 'link' ? { alias, credential: att.credential } : version ? { alias, version } : { alias },
      )
      return { nonce, alias, operation, version, proof: { valid: true }, ...att }
    }
    const call = (body) => s.call('POST', path, body)
    const login = async () => {
      const nonce = await s.nonce()
      return s.call('POST', '/api/aliases/v2/login', {
        nonce,
        assertion: await auth.get(await challengeFor('login', nonce, {})),
      })
    }
    assert.deepEqual((await call(await sign('status'))).body, { linked: false })
    const link = await sign('link')
    assert.equal((await call({ ...link, proof: { valid: false } })).status, 403)
    assert.equal((await call({ ...link, credential: { ...link.credential, id: 'changed' } })).status, 403)
    assert.equal((await call(link)).status, 201)
    assert.equal((await call(link)).body.error, 'expired_challenge')
    assert.equal((await call(await sign('link', await makeAuthenticator()))).status, 409)
    const access = (await call(await sign('status'))).body
    assert.equal(access.linked, true)
    assert.equal(access.canEdit, false)
    assert.deepEqual((await login()).body, { alias, walletRails: row.rails })
    const payload = {
      alias,
      revision: 1,
      rails: row.rails,
      expires: Date.now() + 60000,
      lightningAddress: 'sample@blink.sv',
    }
    const approve = async (version, action = 'wallet-rails') => {
      const nonce = await s.nonce()
      return { nonce, assertion: await auth.get(await challengeFor(action + ':' + version, nonce, payload)) }
    }
    const check = (approval, data = payload, action = 'wallet-rails') =>
      authorizeWalletPayment(s.env, row, action, data, approval)
    assert.equal(await check(await approve(access.version)), false)
    const grant = await sign('grant', auth, access.version)
    assert.equal((await call({ ...grant, version: 'other' })).status, 403)
    const granted = (await call(grant)).body
    assert.equal(granted.canEdit, true)
    assert.equal((await login()).body.paymentGrant, granted.version)
    assert.equal(await check(await approve(granted.version), { ...payload, lightningAddress: null }), false)
    const signature = await approve(granted.version)
    assert.equal(await check(signature), true)
    assert.equal(await check(signature), false)
    for (const action of ['bip353-register', 'bip353-boarding', 'bip353-history', 'transfer', 'update']) {
      assert.equal(await check(await approve(granted.version, action), payload, action), action === 'bip353-register')
    }
    assert.equal(
      await authorizeWalletPayment(
        s.env,
        { ...row, arkAddress: 'other' },
        'wallet-rails',
        payload,
        await approve(granted.version),
      ),
      false,
    )
    const old = await approve(granted.version)
    const revoked = (await call(await sign('revoke', auth, granted.version))).body
    assert.equal(revoked.canEdit, false)
    assert.equal(await check(await approve(granted.version)), false)
    assert.equal((await call(await sign('grant', auth, access.version))).status, 403)
    assert.equal((await call(await sign('grant', auth, revoked.version))).body.canEdit, true)
    assert.equal(await check(old), false)
    assert.equal(await takenInV2(s.env, 'truja', domain), false)
    assert.equal(await s.pay('truja', domain), null)
    assert.notEqual((await s.update(auth, alias, BOTH, 1)).status, 200)
    assert.equal((await s.call('GET', '/api/aliases/v2/alias/' + alias)).status, 404)
    row.arkAddress = 'owner-b'
    assert.equal((await login()).status, 403)
    assert.deepEqual((await call(await sign('status'))).body, { linked: false })
    row.arkAddress = 'owner-a'
    row.paymentTerm = crypto.randomUUID()
    assert.equal((await login()).status, 403)
    assert.deepEqual((await call(await sign('status'))).body, { linked: false })
    assert.equal(await check(await approve((await s.rows().get('wallet-access:' + alias)).version)), false)
    delete row.paymentTerm // restore fixture for unlink coverage
    const unlink = await sign('unlink')
    assert.equal((await call({ ...unlink, operation: 'status' })).status, 403)
    assert.deepEqual((await call(unlink)).body, { linked: false })
    assert.equal((await login()).status, 404)
    assert.equal(s.rows().has('cred:' + auth.id), false)
  })
}

test('one wallet identity, multiple passkeys and independently revocable alias permissions', async () => {
  const s = worker()
  const a = 'truja@satspath.com',
    b = 'truja@daemon.satspath.com'
  const rows = Object.fromEntries(
    [a, b].map((alias) => [alias, { name: 'truja', domain: alias.split('@')[1], arkAddress: 'wallet', live: true }]),
  )
  s.legacy.slot = (_, name, host) => ({ get: () => rows[name + '@' + host] })
  const phone = await makeAuthenticator(),
    laptop = await makeAuthenticator()
  const manage = async (alias, change, auth = phone) => {
    const nonce = await s.nonce()
    const att =
      change.op === 'add' ? auth.create(await challengeFor('identity-add', nonce, { alias, label: change.label })) : {}
    const signed = await challengeFor('identity-devices', nonce, {
      alias,
      change,
      ...(att.credential ? { credential: att.credential } : {}),
    })
    s.legacy.verifyOwner = async (address, proof, message) =>
      address === 'wallet' && Buffer.from(message).equals(Buffer.from(signed))
    return s.call('POST', '/api/aliases/v2/wallet-access', {
      alias,
      change,
      operation: 'devices',
      nonce,
      proof: {},
      ...att,
    })
  }
  const login = async (auth) => {
    const nonce = await s.nonce()
    return s.call('POST', '/api/aliases/v2/login', {
      nonce,
      assertion: await auth.get(await challengeFor('login', nonce, {})),
    })
  }
  const first = (await manage(a, { op: 'add', label: 'phone' })).body.devices[0]
  const second = (await manage(b, { op: 'add', label: 'laptop' }, laptop)).body.devices[1]
  assert.equal(second.mode, 'view')
  const modify = (alias, op, { id, version }) => manage(alias, { op, id, version })
  assert.equal((await modify(b, 'edit', first)).status, 403)
  const shared = (await modify(b, 'view', first)).body.devices[0]
  const editing = (await modify(b, 'edit', shared)).body.devices[0]
  assert.equal((await modify(b, 'view', shared)).status, 403)
  const aliases = (await login(phone)).body.aliases
  assert.deepEqual(
    aliases.map((r) => [r.alias, !!r.paymentGrant]),
    [
      [a, false],
      [b, true],
    ],
  )
  const payload = { alias: b, revision: 2 }
  const approve = async (auth) => {
    const nonce = await s.nonce()
    const assertion = await auth.get(await challengeFor('wallet-rails:' + aliases[1].paymentGrant, nonce, payload))
    return authorizeWalletPayment(s.env, rows[b], 'wallet-rails', payload, { nonce, assertion })
  }
  assert.equal(await approve(phone), true)
  assert.equal(await approve(laptop), false)
  const revoked = (await modify(b, 'view', editing)).body.devices[0]
  assert.equal(await approve(phone), false)
  const slot = s.legacy.slot
  s.legacy.slot = (_, name, host) => ({
    get: () => {
      if (host === 'satspath.com') throw Error('unavailable')
      return rows[name + '@' + host]
    },
  })
  assert.deepEqual(
    (await login(phone)).body.aliases.map((r) => r.alias),
    [b],
  )
  s.legacy.slot = () => ({
    get: () => {
      throw Error('unavailable')
    },
  })
  assert.equal((await login(phone)).status, 503)
  s.legacy.slot = slot
  assert.equal((await manage(b, { op: 'add', label: 'phone' })).body.error, 'device_label')
  let current = revoked
  for (let n = 0; n < 11; n++) {
    const name = 'sample' + n,
      alias = name + '@satspath.com'
    rows[alias] = { name, domain: 'satspath.com', arkAddress: 'wallet', live: true }
    if (n < 10) current = (await modify(alias, 'view', current)).body.devices[0]
  }
  const extra = 'sample10@satspath.com'
  assert.equal((await modify(extra, 'view', current)).body.error, 'scope_limit')
  rows[a].paymentTerm = crypto.randomUUID()
  current = (await modify(extra, 'view', current)).body.devices[0]
  const live = (await login(phone)).body.aliases.map((r) => r.alias)
  assert.equal(live.length, 12)
  assert.ok(!live.includes(a) && live.includes(b) && live.includes(extra))
  assert.equal((await modify(b, 'remove', current)).status, 200)
  assert.equal((await login(phone)).status, 404)
  assert.equal((await login(laptop)).status, 200)
  rows[b].arkAddress = 'other'
  assert.equal((await login(laptop)).status, 403)
})

test('an owner can add independent Ark and Arkade Lightning destinations to an existing alias', async () => {
  const address = 'alice@arkade.money'
  const endpoint = 'https://arkade.money/.well-known/lnurlp/alice'
  const pay = {
    tag: 'payRequest',
    callback: endpoint + '/callback',
    minSendable: 1000,
    maxSendable: 5000000,
    metadata: JSON.stringify([
      ['text/plain', 'Payment'],
      ['text/identifier', address],
    ]),
  }
  const s = setup(undefined, {
    fetch: async (url) => {
      assert.equal(url, endpoint)
      return Response.json(pay)
    },
  })
  const owner = await makeAuthenticator()
  assert.equal((await s.register(owner)).status, 201)
  const routes = {
    ...ROUTES,
    ark: ARK,
    lightning: { address },
  }
  const probe = await s.call('GET', '/api/aliases/v2/lightning?address=' + encodeURIComponent(address))
  assert.equal(probe.status, 200)
  assert.equal((await s.update(await makeAuthenticator(), ALIAS, routes, 1)).status, 403)
  assert.equal((await s.update(owner, ALIAS, routes, 1)).status, 200)
  assert.deepEqual((await s.call('GET', '/api/aliases/v2/alias/' + ALIAS)).body.routes, routes)
  assert.deepEqual(await s.pay('truja'), { ...pay, transferAmounts })
  assert.deepEqual(await s.pay('truja?method=ark'), ARK)
})

for (const domain of [RP_ID, 'satspath.com']) {
  test('Arkade discovers only the signed Ark route through the Worker on ' + domain, async () => {
    const s = worker()
    const owner = await makeAuthenticator()
    const alias = 'truja@' + domain
    const pay = (query = '') => s.pay('truja' + query, domain)
    const routes = { ...BOTH, ark: ARK }
    const opts = domain === RP_ID ? {} : { foundersCode: s.env.FOUNDERS_CODE }
    assert.equal((await s.register(owner, { domain, routes, ...opts })).status, 201)
    const offer = await resolveLnurl(alias, (url) => s.service.handle(new Request(url)))
    assert.deepEqual(offer.transferAmounts, transferAmounts)
    assert.equal(offer.callback, payOf('truja').callback)
    s.provider.asked.length = 0
    const url = new URL(toPayRequestUrl(alias).url)
    url.searchParams.set('method', 'ark')
    const response = await s.service.handle(new Request(url))
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('access-control-allow-origin'), '*')
    assert.deepEqual(await response.json(), ARK)
    for (const query of ['?method=ark&method=ln', '?method=ark&x=1', '?method=other'])
      assert.equal((await pay(query)).status, 'ERROR')
    assert.deepEqual(s.provider.asked, [])
    const disabled = { ...routes, lightning: { ...routes.lightning, enabled: false } }
    assert.equal((await s.update(owner, alias, disabled, 1)).status, 200)
    assert.equal((await pay('?method=ark')).status, 'ERROR')
    assert.equal((await pay()).status, 'ERROR')
    s.env.LIGHTNING_DELEGATION = 'off'
    assert.equal(await pay('?method=ark'), null)
  })
}
