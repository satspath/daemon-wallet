import { boardingDescriptor } from './descriptor.mjs'
import { DefaultContractHandler, getNetwork } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { schnorr } from '@noble/curves/secp256k1.js'
import { verifyOwner } from './ownership.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { defineAliasBip353, handleBip353Request } from './bip353-worker.mjs'
import { memoryPublisher, recordName } from './bip353-dns.mjs'
import { testWallet } from './fixtures/bip322-sign.mjs'
import { testOffer } from './fixtures/offer.mjs'
import { makeAuthenticator } from './fixtures/passkey.mjs'
import { paymentOwner, AliasV2, handleAliasV2, hasLightningV2 } from './v2-worker.mjs'
import { b64url, challengeFor } from './v2.mjs'

const ORIGIN = 'https://daemon.satspath.com'
const ALIAS = 'nuevo@daemon.satspath.com'
const V1 = 'truja@satspath.com'

/** Durable Object storage: enough of it for both classes. */
function storage() {
  const map = new Map()
  const api = {
    map,
    alarm: null,
    get: async (k) => structuredClone(map.get(k)),
    put: async (k, v) => void map.set(k, structuredClone(v)),
    delete: async (k) => map.delete(k),
    list: async ({ prefix }) => new Map([...map].filter(([k]) => k.startsWith(prefix)).sort()),
    getAlarm: async () => api.alarm,
    setAlarm: async (at) => void (api.alarm = at),
    transaction: (work) => work(api),
  }
  return api
}

function world(authority) {
  const publisher = memoryPublisher()
  const rows = { [V1]: { live: true, arkAddress: 'ark1truja' } }
  const slot = (_, name, domain) => ({ get: async () => rows[`${name}@${domain}`] })
  const paid = new Set()
  const chain = {
    used: async (a) => paid.has(a),
    payments: async (a) => (paid.has(a) ? [{ txid: a, sats: 1, height: 1 }] : []),
  }
  const verifyDns = async (alias) => {
    if (authority) return { ok: true, uri: authority.uri, ttl: 60 }
    const [row] = await publisher.getRecord(recordName(alias))
    return row ? { ok: true, uri: row.value, ttl: publisher.ttl } : { ok: false, code: 'missing' }
  }
  const AliasBip353 = defineAliasBip353({ slot, chain, publisher: authority ? undefined : publisher, verifyDns })
  const env = {
    ...(authority ? { DNS_PUBLISHER: 'authoritative', DNS_AUTHORITY: authority } : {}),
    BIP353: 'on',
    BIP353_KEY: btoa('k'.repeat(32)),
    ALIAS_V2_LIMIT: { limit: async () => ({ success: true }) },
  }
  const registry = storage()
  env.ALIAS_V2 = {
    idFromName: (n) => n,
    get: () => ({ fetch: (u, i) => new AliasV2({ storage: registry }, env).fetch(new Request(u, i)) }),
  }
  const objects = new Map()
  const object = (name) => {
    if (!objects.has(name)) objects.set(name, new AliasBip353({ storage: storage() }, env))
    return objects.get(name)
  }
  env.ALIAS_BIP353 = {
    idFromName: (n) => n,
    get: (n) => ({ fetch: (u, i) => object(n).fetch(new Request(u, i)) }),
  }
  const deps = {
    slot,
    isProtectedName: () => false,
    // Stands in for the Ark ownership check: the proof must cover these exact message bytes.
    verifyOwner: (address, proof, message) => proof.key === address && proof.signed === b64url.encode(message),
  }
  const send = async (path, body, init = {}) => {
    const request = new Request(ORIGIN + '/api/aliases/v2/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { origin: ORIGIN, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body && JSON.stringify(body),
      ...init,
    })
    const response = await (path.startsWith('bip353/') ? handleBip353Request : handleAliasV2)(request, env, deps)
    return { status: response.status, body: await response.json(), headers: response.headers }
  }
  const nonce = async () => (await send('challenge', {})).body.nonce
  return { env, rows, publisher, paid, object, objects, send, nonce, registry, deps }
}

const byPasskey = (w, passkey) => async (action, payload) => {
  const nonce = await w.nonce()
  return { nonce, assertion: await passkey.get(await challengeFor('bip353-' + action, nonce, payload)) }
}
const byWallet = (w, key) => async (action, payload) => {
  const nonce = await w.nonce()
  return { nonce, proof: { key, signed: b64url.encode(await challengeFor('bip353-' + action, nonce, payload)) } }
}

async function claim(w, passkey) {
  const nonce = await w.nonce()
  const input = {
    name: 'nuevo',
    domain: 'daemon.satspath.com',
    routes: { onchain: { addresses: [testWallet().address(0)] } },
  }
  const reply = await w.send('register', {
    ...input,
    nonce,
    ...passkey.create(await challengeFor('register', nonce, input)),
  })
  assert.equal(reply.status, 201)
}

async function enable(w, alias, sign, wallet = testWallet()) {
  const register = { alias, descriptor: wallet.descriptor }
  const step = await w.send('bip353/register', { ...register, ...(await sign('register', register)) })
  if (step.status !== 200) return step
  const { challenge, address, index, message } = step.body
  const activate = { alias, challenge, address }
  return w.send('bip353/activate', {
    ...activate,
    signature: wallet.sign(index, message),
    ...(await sign('activate', activate)),
  })
}

test('a passkey alias publishes, rotates on the alarm and turns off', async () => {
  const w = world()
  const passkey = await makeAuthenticator()
  await claim(w, passkey)
  const sign = byPasskey(w, passkey)
  const wallet = testWallet()
  const on = await enable(w, ALIAS, sign)
  assert.equal(on.status, 200, JSON.stringify(on.body))
  assert.equal(on.body.dns.status, 'published')
  assert.equal(on.headers.get('cache-control'), 'no-store')

  const object = w.object(ALIAS)
  assert.ok(object.storage.alarm > Date.now())
  w.paid.add(wallet.address(0))
  await object.alarm()
  const status = await w.send('bip353/status?alias=' + ALIAS)
  assert.equal(status.body.current_address, wallet.address(1))
  assert.ok(!JSON.stringify(status.body).includes('hash'))

  assert.equal(
    (await w.send('bip353/disable', { alias: ALIAS, ...(await sign('disable', { alias: ALIAS })) })).status,
    200,
  )
  assert.equal(w.publisher.rows.size, 0)
})

test('the wallet that claimed an alias controls it, and losing it withdraws the record', async () => {
  const w = world()
  const key = schnorr.utils.randomSecretKey()
  const server = schnorr.getPublicKey(schnorr.utils.randomSecretKey())
  const params = { pubKey: hex.encode(schnorr.getPublicKey(key)), serverPubKey: hex.encode(server), csvTimelock: '144' }
  w.rows[V1].arkAddress = DefaultContractHandler.createScript(params).address('ark', server).encode()
  w.deps.verifyOwner = verifyOwner
  const on = await enable(w, V1, async (action, payload) => {
    const nonce = await w.nonce()
    const message = await challengeFor('bip353-' + action, nonce, payload)
    return { nonce, proof: { type: 'default', params, signature: hex.encode(schnorr.sign(message, key)) } }
  })
  assert.equal(on.status, 200, JSON.stringify(on.body))
  assert.equal([...w.publisher.rows.values()][0].name, 'truja.user._bitcoin-payment.satspath.com')
  w.rows[V1] = { live: true, arkAddress: 'ark1new' }
  await w.object(V1).alarm()
  assert.equal(w.publisher.rows.size, 0)
})

test('nobody else can point an alias at their wallet', async () => {
  const w = world()
  const passkey = await makeAuthenticator()
  await claim(w, passkey)
  const attacker = await makeAuthenticator()
  const forbidden = async (promise) => assert.equal((await promise).status, 403)
  await forbidden(enable(w, ALIAS, byPasskey(w, attacker)))
  await forbidden(enable(w, V1, byPasskey(w, passkey)))
  await forbidden(enable(w, V1, byWallet(w, 'ark1attacker')))

  // An approval covers one action, one payload and one use.
  const sign = byPasskey(w, passkey)
  const off = { alias: ALIAS, ...(await sign('disable', { alias: ALIAS })) }
  assert.equal((await w.send('bip353/disable', off)).status, 200)
  await forbidden(w.send('bip353/disable', off))
  const other = testWallet('wpkh', 1).descriptor
  const approval = await sign('register', { alias: ALIAS, descriptor: testWallet().descriptor })
  await forbidden(w.send('bip353/register', { alias: ALIAS, descriptor: other, ...approval }))
  await forbidden(
    w.send('bip353/register', { alias: ALIAS, descriptor: other, ...(await sign('disable', { alias: ALIAS })) }),
  )
  assert.equal(
    (
      await w.send('bip353/disable', {
        alias: 'nadie@satspath.com',
        nonce: await w.nonce(),
        assertion: approval.assertion,
      })
    ).status,
    404,
  )
  assert.equal(w.publisher.rows.size, 0)
})

test('off by default, same origin only, and no internal route is reachable', async () => {
  const w = world()
  w.env.BIP353 = undefined
  assert.deepEqual((await w.send('bip353/status?alias=' + V1)).body, { error: 'bip353_disabled' })
  w.env.BIP353 = 'on'
  const evil = { headers: { origin: 'https://evil.example', 'content-type': 'application/json' } }
  assert.equal((await w.send('bip353/disable', { alias: V1 }, evil)).status, 403)
  assert.equal((await w.send('bip353/status?alias=bad')).status, 400)
  assert.equal((await w.send('bip353/tick', { alias: V1 })).status, 404)
  assert.equal((await w.send('authorize', { alias: V1 })).status, 404)
  assert.equal((await w.send('bip353/disable', { alias: V1, pad: 'x'.repeat(17_000) })).status, 413)
})

test('an offer needs its own approval, and other routes of the alias do not touch it', async () => {
  const w = world()
  const passkey = await makeAuthenticator()
  await claim(w, passkey)
  const sign = byPasskey(w, passkey)
  const bolt12 = testOffer()
  const body = { alias: ALIAS, offer: bolt12 }
  const approval = await sign('offer', body)
  assert.equal(
    (await w.send('bip353/offer', { ...body, offer: testOffer({ issuer: 'evil' }), ...approval })).status,
    403,
  )
  const stranger = byPasskey(w, await makeAuthenticator())
  assert.equal((await w.send('bip353/offer', { ...body, ...(await stranger('offer', body)) })).status, 403)
  assert.equal(w.publisher.rows.size, 0)

  const set = await w.send('bip353/offer', { ...body, ...(await sign('offer', body)) })
  assert.equal(set.status, 200, JSON.stringify(set.body))
  assert.equal(set.body.dns.uri, 'bitcoin:?lno=' + bolt12)
  assert.ok(w.object(ALIAS).storage.alarm > Date.now())
  await w.object(ALIAS).alarm()
  assert.equal((await enable(w, ALIAS, sign)).status, 200)
  const uri = [...w.publisher.rows.values()][0].value
  assert.equal(uri, `bitcoin:${testWallet().address(0)}?lno=${bolt12}`)

  const routes = { onchain: { addresses: [testWallet('wpkh', 1).address(0)] } }
  const nonce = await w.nonce()
  const input = { alias: ALIAS, routes, revision: 1 }
  const changed = await w.send('update', {
    ...input,
    nonce,
    assertion: await passkey.get(await challengeFor('update', nonce, input)),
  })
  assert.equal(changed.status, 200, JSON.stringify(changed.body))
  assert.equal([...w.publisher.rows.values()][0].value, uri)

  const none = { alias: ALIAS, offer: null }
  assert.equal((await w.send('bip353/offer', { ...none, ...(await sign('offer', none)) })).body.bolt12, null)
  const bad = { alias: ALIAS, offer: 'lnurl1dp68gurn8ghj7' }
  const refused = await w.send('bip353/offer', { ...bad, ...(await sign('offer', bad)) })
  assert.deepEqual([refused.status, refused.body.error], [422, 'invalid_offer'])
})

test('awaits async verifyOwner strictly and refuses POST queries', async () => {
  const w = world()
  const wallet = testWallet()
  w.deps.verifyOwner = async (address, proof, message) =>
    proof.key === address && proof.signed === b64url.encode(message)
  assert.equal((await w.send('bip353/disable?x=1', { alias: V1 })).status, 400)
  assert.equal((await enable(w, V1, byWallet(w, 'ark1other'), wallet)).status, 403)
  assert.equal((await enable(w, V1, byWallet(w, 'ark1truja'), wallet)).status, 200)
  w.deps.verifyOwner = async () => 'yes'
  assert.equal(
    (await w.send('bip353/disable', { alias: V1, ...(await byWallet(w, 'ark1truja')('disable', { alias: V1 })) }))
      .status,
    403,
  )
})

test('native descriptor needs both contracts and follows the live boarding rail', async () => {
  const w = world()
  const key = schnorr.utils.randomSecretKey()
  const server = schnorr.getPublicKey(schnorr.utils.randomSecretKey())
  const params = { pubKey: hex.encode(schnorr.getPublicKey(key)), serverPubKey: hex.encode(server), csvTimelock: '144' }
  const boarding = { ...params, csvTimelock: '432' }
  const address = DefaultContractHandler.createScript(boarding).onchainAddress(getNetwork('bitcoin'))
  const arkAddress = DefaultContractHandler.createScript(params).address('ark', server).encode()
  w.rows[V1] = { live: true, arkAddress, onchainAddress: address, rails: { onchain: true } }
  w.deps.verifyOwner = verifyOwner
  const payload = { alias: V1, address, descriptor: boardingDescriptor(address) }
  const request = async () => {
    const nonce = await w.nonce()
    const message = await challengeFor('bip353-boarding', nonce, payload)
    const proof = { type: 'default', params, signature: hex.encode(schnorr.sign(message, key)) }
    return { ...payload, nonce, proof, boarding: { ...proof, params: boarding } }
  }
  const post = (body) => w.send('bip353/boarding', body)
  const bad = await request()
  assert.equal((await post({ ...bad, boarding: bad.proof })).status, 403)
  assert.equal((await post({ ...bad, descriptor: 'addr(other)' })).status, 403)
  assert.equal(w.publisher.rows.size, 0)
  const body = await request()
  const result = await post(body)
  assert.equal(result.status, 200)
  assert.equal(result.body.fixed, true)
  assert.equal(result.body.dns.uri, 'bitcoin:' + address)
  assert.equal((await post(body)).status, 403)
  assert.equal(result.body.onchain_off, false)
  const nonce = await w.nonce()
  const off = await challengeFor('bip353-disable', nonce, { alias: V1 })
  const proof = { type: 'default', params, signature: hex.encode(schnorr.sign(off, key)) }
  const disabled = await w.send('bip353/disable', { alias: V1, nonce, proof })
  assert.deepEqual([disabled.body.enabled, disabled.body.onchain_off], [false, true])
  assert.equal((await w.send('bip353/status?alias=' + V1)).body.onchain_off, true)
  assert.equal((await post(await request())).body.onchain_off, false)
  w.paid.add(address)
  await w.object(V1).alarm()
  assert.equal([...w.publisher.rows.values()][0].value, 'bitcoin:' + address)
  w.rows[V1].rails.onchain = false
  await w.object(V1).alarm()
  assert.equal(w.publisher.rows.size, 0)
  // Following the rail is not the owner's own switch.
  assert.equal((await w.send('bip353/status?alias=' + V1)).body.onchain_off, false)
  assert.equal((await post(await request())).status, 403)
})

test('the owner-record publisher cannot fall back to Cloudflare in authority mode', () => {
  const Alias = defineAliasBip353({})
  const instance = new Alias({ storage: storage() }, { DNS_PUBLISHER: 'authoritative' })
  assert.throws(() => instance.service(ALIAS), /unsupported DNS publisher/)
})

test('authority mode withdraws only tagged legacy records and refuses new registrations', async (t) => {
  const store = storage()
  const Alias = defineAliasBip353({})
  const instance = new Alias(
    { storage: store },
    {
      DNS_PUBLISHER: 'authoritative',
      BIP353: 'withdraw',
      BIP353_KEY: btoa('k'.repeat(32)),
      DNS_ZONE_ID: 'example',
      DNS_TOKEN: 'fixture',
    },
  )
  await store.put('alias', ALIAS)
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push([init.method, new URL(url).pathname.split('/').pop()])
    const result = ['owned', 'foreign'].map((id) => ({
      id,
      name: recordName(ALIAS),
      type: 'TXT',
      content: 'bitcoin:bc1test',
      comment: id === 'owned' ? 'satspath-bip353' : '',
    }))
    return Response.json({ success: true, result })
  })
  await instance.alarm()
  assert.deepEqual(requests, [
    ['GET', 'dns_records'],
    ['DELETE', 'owned'],
  ])
  assert.throws(() => instance.service(ALIAS), /unsupported DNS publisher/)
  await store.put('bip353-authority:' + ALIAS, { current: null })
  await assert.rejects(instance.alarm(), /dns_unavailable/)
  assert.equal(requests.length, 2)
})

test('a failed tick preserves service backoff and supplies a fallback only if absent', async () => {
  const Alias = defineAliasBip353({})
  for (const delay of [0, 10_000, 3_600_000]) {
    const store = storage()
    await store.put('alias', ALIAS)
    const instance = new Alias({ storage: store }, {})
    const start = Date.now()
    instance.service = () => ({
      async tick() {
        if (delay) await store.setAlarm(start + delay)
        throw Error('offline')
      },
    })
    await assert.rejects(instance.alarm(), /offline/)
    if (delay) assert.equal(store.alarm, start + delay)
    else assert.ok(store.alarm >= start + 60_000 && store.alarm <= Date.now() + 60_000)
  }
})

test('enrolled owner status checks the original signed record and cannot enroll an empty object', async () => {
  const { createHash } = await import('node:crypto')
  const uri = 'bitcoin:bc1p' + 'a'.repeat(58)
  const store = storage()
  const Alias = defineAliasBip353({})
  const env = {
    DNS_PUBLISHER: 'authoritative',
    BIP353: 'on',
    BIP353_KEY: btoa('k'.repeat(32)),
    BIP353_OWNER_PINS: JSON.stringify({ [V1]: createHash('sha256').update(uri).digest('hex') }),
    DNS_AUTHORITY: {
      async publish(data) {
        assert.equal(data.checkOnly, true)
        return { status: 'ok', fqdn: recordName(V1), uri }
      },
    },
  }
  const obj = new Alias({ storage: store }, env)
  await assert.rejects(obj.service(V1).status(), /dns_busy/)
  await store.put('state', { alias: V1, dns: { uri, status: 'published' } })
  assert.equal((await obj.service(V1).status()).dns.uri, uri)
  await store.put('alias', V1)
  env.DNS_CUTOVER_FREEZE = 'on'
  await obj.alarm()
  assert.ok(store.alarm > Date.now())
})

test('freeze blocks direct owner mutations before invoking the service', async () => {
  const Alias = defineAliasBip353({})
  const obj = new Alias({ storage: storage() }, { DNS_CUTOVER_FREEZE: 'on' })
  for (const operation of ['disable', 'offer', 'boarding', 'activate', 'register']) {
    const response = await obj.fetch({ json: async () => ({ alias: ALIAS, operation, args: [] }) })
    assert.equal(response.status, 503)
  }
})

for (const alias of ['chelo@satspath.com', 'chelo@daemon.satspath.com']) {
  test('signed claim without owner pins and LNURL fallback for ' + alias, async () => {
    const { createHash } = await import('node:crypto')
    const authority = {
      uri: null,
      calls: 0,
      async publish(data) {
        this.calls++
        assert.deepEqual([data.rail, data.automatic, data.name + '@' + data.host], ['owner', true, alias])
        if (!data.checkOnly) {
          assert.equal(data.previous, this.uri && createHash('sha256').update(this.uri).digest('hex'))
          this.uri = data.uri
        }
        return { status: 'ok', fqdn: recordName(alias), uri: this.uri }
      },
    }
    const w = world(authority)
    w.deps.verifyOwner = verifyOwner
    const key = schnorr.utils.randomSecretKey()
    const server = schnorr.getPublicKey(schnorr.utils.randomSecretKey())
    const params = {
      pubKey: hex.encode(schnorr.getPublicKey(key)),
      serverPubKey: hex.encode(server),
      csvTimelock: '144',
    }
    const boarding = { ...params, csvTimelock: '432' }
    const address = DefaultContractHandler.createScript(boarding).onchainAddress(getNetwork('bitcoin'))
    const arkAddress = DefaultContractHandler.createScript(params).address('ark', server).encode()

    w.rows[alias] = {
      live: true,
      arkAddress,
      onchainAddress: address,
      lnurl: 'fixture',
      rails: { onchain: true, lightning: true, ark: true },
    }
    const send = async (action, fields) => {
      const payload = { alias, ...fields }
      const nonce = await w.nonce()
      const message = await challengeFor('bip353-' + action, nonce, payload)
      const proof = { type: 'default', params, signature: hex.encode(schnorr.sign(message, key)) }
      const body = { ...payload, nonce, proof }
      if (action === 'boarding') body.boarding = { ...proof, params: boarding }
      return w.send('bip353/' + action, body)
    }
    const claim = () => send('boarding', { address, descriptor: boardingDescriptor(address) })
    assert.equal((await w.send('bip353/status?alias=' + alias)).status, 200)
    w.rows[alias].unifiedDns = true
    assert.equal((await claim()).body.error, 'dns_busy')
    assert.equal(authority.calls, 0)
    delete w.rows[alias].unifiedDns
    if (alias === 'chelo@satspath.com') w.env.ARK_DNS_SPLIT = alias
    else w.rows[alias].splitDns = true
    const before = structuredClone(w.rows[alias])
    assert.equal((await claim()).body.error, 'offer_required')
    assert.equal(authority.uri, null)
    const offer = testOffer()
    assert.equal((await send('offer', { offer })).status, 200)
    const live = await claim()
    assert.equal(live.body.dns.status, 'published')
    assert.equal(authority.uri, 'bitcoin:' + address + '?lno=' + offer)
    const withdrawn = await send('offer', { offer: null })
    assert.equal(withdrawn.body.dns.uri, null)
    assert.equal(authority.uri, null)
    await w.object(alias).alarm()
    assert.equal(authority.uri, null)
    assert.deepEqual(w.rows[alias], before)
  })
}

test('automatic passkey claim requires the registered credential and a signed descriptor', async () => {
  const authority = {
    uri: null,
    async publish(data) {
      assert.equal(data.automatic, true)
      if (!data.checkOnly) this.uri = data.uri
      return { status: 'ok', fqdn: recordName(ALIAS), uri: this.uri }
    },
  }
  const w = world(authority)
  const passkey = await makeAuthenticator()
  await claim(w, passkey)
  assert.equal((await enable(w, ALIAS, byPasskey(w, await makeAuthenticator()))).status, 403)
  assert.equal(authority.uri, null)
  const result = await enable(w, ALIAS, byPasskey(w, passkey))
  assert.equal(result.body.dns.status, 'published')
  assert.equal(authority.uri, 'bitcoin:' + result.body.current_address)
})

test('legacy unpinned destinations retain maintenance only with a live binding', async () => {
  const w = world({ publish: async () => assert.fail() })
  const obj = w.object(ALIAS)
  await obj.storage.put('state', { alias: ALIAS, dns: { uri: 'bitcoin:legacy' } })
  assert.equal((await obj.selectService(ALIAS, true)).automatic, false)
  await assert.rejects(obj.selectService(ALIAS, false), /dns_busy/)
})
test('registry Lightning detection respects disabled routes', async () => {
  const w = world()
  for (const lightning of [null, { enabled: false }, { enabled: true }, {}]) {
    await w.registry.put('alias:' + ALIAS, { routes: { lightning } })
    assert.equal(await hasLightningV2(w.env, ALIAS), !!lightning && lightning.enabled !== false)
  }
})

test('queued passkey maintenance cannot modify a successor even at the same Ark address', async () => {
  const w = world()
  const delegatedOwner = await paymentOwner(w.rows[V1])
  for (const row of [
    { live: true, arkAddress: 'ark1other' },
    { live: true, arkAddress: 'ark1truja', paymentTerm: crypto.randomUUID() },
  ]) {
    w.rows[V1] = row
    for (const operation of ['disable', 'offer']) {
      const response = await w
        .object(V1)
        .fetch(
          new Request('https://bip353.internal/', {
            method: 'POST',
            body: JSON.stringify({
              alias: V1,
              operation,
              args: operation === 'disable' ? [] : ['wallet:ark1truja', null],
              delegatedOwner,
            }),
          }),
        )
      assert.equal(response.status, 422)
      assert.deepEqual(await response.json(), { error: 'forbidden' })
    }
  }
})
