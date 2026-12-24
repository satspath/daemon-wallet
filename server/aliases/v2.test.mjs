import { test } from 'node:test'
import assert from 'node:assert/strict'
import { b64url, challengeFor, createAliasService, memoryStore, validateRoutes } from './v2.mjs'
import { createLightningResolver } from './lightning.mjs'

const ORIGIN = 'https://daemon.satspath.com'
const RP_ID = 'daemon.satspath.com'
const enc = new TextEncoder()
const sha = async (b) => new Uint8Array(await crypto.subtle.digest('SHA-256', b))
const cat = (...p) => {
  const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0))
  let i = 0
  for (const x of p) (o.set(x, i), (i += x.length))
  return o
}

const ROUTES = { onchain: { addresses: ['bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu'] } }
const BOTH = { ...ROUTES, lightning: { address: 'truja@blink.sv' } }

/** Raw r||s → DER, as real authenticators sign. */
function rawToDer(raw) {
  const int = (b) => {
    let i = 0
    while (i < b.length - 1 && b[i] === 0) i++
    b = b.slice(i)
    if (b[0] & 0x80) b = cat(new Uint8Array([0]), b)
    return cat(new Uint8Array([0x02, b.length]), b)
  }
  const body = cat(int(raw.slice(0, 32)), int(raw.slice(32)))
  return cat(new Uint8Array([0x30, body.length]), body)
}

/** A minimal software passkey. */
async function makeAuthenticator({ rpId = RP_ID, origin = ORIGIN } = {}) {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const credId = crypto.getRandomValues(new Uint8Array(16))
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', keys.publicKey))
  let counter = 0
  const rpHash = await sha(enc.encode(rpId))
  const clientData = (type, challenge) =>
    enc.encode(JSON.stringify({ type, challenge: b64url.encode(challenge), origin, crossOrigin: false }))
  const count = () => {
    counter += 1
    const c = new Uint8Array(4)
    new DataView(c.buffer).setUint32(0, counter)
    return c
  }
  return {
    id: b64url.encode(credId),
    create(challenge) {
      const authData = cat(rpHash, new Uint8Array([0x45]), count(), new Uint8Array(16), new Uint8Array([0, 16]), credId)
      return {
        credential: { id: b64url.encode(credId), publicKey: b64url.encode(spki), alg: -7 },
        clientDataJSON: b64url.encode(clientData('webauthn.create', challenge)),
        authenticatorData: b64url.encode(authData),
      }
    },
    async get(challenge, { flags = 0x05 } = {}) {
      const cd = clientData('webauthn.get', challenge)
      const authData = cat(rpHash, new Uint8Array([flags]), count())
      const raw = new Uint8Array(
        await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, cat(authData, await sha(cd))),
      )
      return {
        credentialId: b64url.encode(credId),
        clientDataJSON: b64url.encode(cd),
        authenticatorData: b64url.encode(authData),
        signature: b64url.encode(rawToDer(raw)),
      }
    },
  }
}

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

function setup() {
  const provider = makeProvider()
  const store = memoryStore()
  const service = createAliasService({
    store,
    origins: [ORIGIN],
    rpId: RP_ID,
    foundersCode: 'sesame',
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
  assert.equal((await s.register(auth, { domain: 'satspath.com' })).status, 401)
  assert.equal((await s.register(auth, { domain: 'satspath.com', foundersCode: 'sesame' })).status, 201)
})

test('a registration bound to other routes is rejected', async () => {
  const s = setup()
  const auth = await makeAuthenticator()
  const n = await s.nonce()
  const att = auth.create(await challengeFor('register', n, { name: 'truja', domain: 'daemon.satspath.com', routes: ROUTES }))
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
  assert.equal((await s.call('POST', '/api/aliases/v2/register', { ...body, name: 'other' })).body.error, 'expired_challenge')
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

test('a signature over different routes does not authorize the update', async () => {
  const s = setup()
  const owner = await makeAuthenticator()
  await s.register(owner)
  const alias = 'truja@daemon.satspath.com'
  const n = await s.nonce()
  const assertion = await owner.get(await challengeFor('update', n, { alias, routes: BOTH, revision: 1 }))
  const res = await s.call('POST', '/api/aliases/v2/update', { alias, routes: ROUTES, revision: 1, nonce: n, assertion })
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
  assert.equal(validateRoutes(ROUTES), true)
  assert.equal(validateRoutes({ lightning: { address: 'truja@blink.sv' } }), true)
  assert.equal(validateRoutes({ lightning: { address: 'me@satspath.com' } }), false, 'no self-reference')
  assert.equal(validateRoutes({ lightning: { address: 'a@b.sv', lnurl: 'LNURL1X' } }), false)
  assert.equal(validateRoutes({ onchain: { addresses: [] } }), false)
  assert.equal(validateRoutes({ onchain: { addresses: ['tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'] } }), false)
  assert.equal(validateRoutes({ onchain: { addresses: ROUTES.onchain.addresses, descriptor: 'x' } }), false, 'no extra fields')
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
  assert.deepEqual((await probe('one@blink.sv')).body, { address: 'one@blink.sv', minSendable: 1000, maxSendable: 5000000 })
  assert.equal((await probe('gone@blink.sv')).status, 503)
  assert.equal((await probe('a@169.254.169.254')).status, 400)
  assert.equal((await probe('truja@satspath.com')).status, 400)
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
  const fast = await s.update(owner, ALIAS, { onchain: { addresses: ['bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr'] } }, 1)
  assert.equal(fast.status, 200)
  release()
  assert.equal((await slow).body.error, 'stale_revision')
})
