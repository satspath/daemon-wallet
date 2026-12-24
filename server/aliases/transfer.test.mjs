import test from 'node:test'
import assert from 'node:assert/strict'
import { DefaultContractHandler, getNetwork } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { schnorr } from '@noble/curves/secp256k1.js'
import { transfer, transferMessage, beginTransfer, finishTransfer } from './transfer.mjs'
import { question } from './dns.mjs'
import { replaceDns } from './replace.mjs'
function wallet() {
  const key = schnorr.utils.randomSecretKey()
  const params = {
    pubKey: hex.encode(schnorr.getPublicKey(key)),
    serverPubKey: '8202bebddeb1f7442803897a85eaf3ce9254d07df0172fc3725ab5f0d097779c',
    csvTimelock: '144',
  }
  const script = DefaultContractHandler.createScript(params)
  return {
    arkAddress: script.address('ark', hex.decode(params.serverPubKey)).encode(),
    onchainAddress: script.onchainAddress(getNetwork('bitcoin')),
    sign: (m) => ({ type: 'default', params, signature: hex.encode(schnorr.sign(m, key)) }),
  }
}
test('dual approval, immutable routes, expiry, stale revision and retryable publication', async () => {
  const a = wallet(),
    b = wallet()
  const current = { live: true, btcPinned: true, domain: 'satspath.com', name: 'alice', arkAddress: a.arkAddress }
  const db = new Map([['routes', current]])
  const storage = {
    transaction: (fn) => fn(storage),
    put: (k, v) => db.set(k, v),
    get: (k) => db.get(k),
    delete: (k) => db.delete(k),
    setAlarm: () => {},
  }
  const deps = {
    slot: () => ({ get: () => current, beginTransfer: (...args) => beginTransfer(storage, ...args) }),
    readRoutes: (o) => o,
    arkKey: () => {},
    checkProviderBinding: () => {},
  }
  const o = {
    alias: 'alice@satspath.com',
    arkAddress: b.arkAddress,
    onchainAddress: b.onchainAddress,
    lnurl: 'test',
    expires: Date.now() + 60000,
  }
  o.receiver = o.boarding = b.sign(await transferMessage(o))
  const owner = a.sign(await transferMessage(o, a.arkAddress, 0))
  const post = async (offer, proof, revision = 0) => {
    const body = JSON.stringify({ offer, owner: proof, revision })
    return (
      await transfer(
        new Request('https://daemon.satspath.com/api/aliases/transfer', {
          method: 'POST',
          headers: {
            origin: 'https://daemon.satspath.com',
            'content-type': 'application/json',
            'content-length': String(body.length),
          },
          body,
        }),
        { TRANSFER_LIMIT: { limit: () => ({ success: true }) } },
        deps,
      )
    ).status
  }
  const bolt12 = 'lno1zcssy7d7vel0nh9m4326qc54e6rskpczn07dktww9rv4nu5ptvt0s9uc'
  assert.equal(await post({ ...o, bolt12 }, owner), 403)
  assert.equal(await post({ ...o, lightningAddress: 'alice@blink.sv' }, owner), 403)
  Object.assign(current, { onchainAddress: a.onchainAddress, lnurl: o.lnurl })
  const update = { ...o, arkAddress: a.arkAddress, onchainAddress: a.onchainAddress, bolt12 }
  update.receiver = update.boarding = a.sign(await transferMessage(update))
  assert.equal(await post(update, owner), 403)
  assert.equal(await post(update, a.sign(await transferMessage(update, a.arkAddress, 0))), 202)
  assert.equal(db.get('transfer').bolt12, bolt12)
  db.delete('transfer')
  current.bolt12 = bolt12
  assert.equal(await post(o), 200)
  assert.equal(await post({ ...o, expires: 1 }, owner), 400)
  assert.equal(await post({ ...o, lnurl: 'changed' }, owner), 403)
  assert.equal(await post({ ...o, onchainAddress: a.onchainAddress }, owner), 403)
  assert.equal(await post(o, o.receiver), 403)
  assert.equal(await post(o, owner, 1), 403)
  assert.equal(await post(o, owner), 202)
  assert.equal(db.get('transfer').bolt12, undefined)
  assert.equal(await post(o, owner), 409)
  await assert.rejects(
    finishTransfer(
      storage,
      async () => {
        throw Error('offline')
      },
      () => {},
    ),
  )
  assert.deepEqual(db.get('routes'), current)
  await finishTransfer(
    storage,
    () => {},
    () => {},
  )
  assert.equal(db.get('routes').revision, 1)
  assert.equal(db.get('routes').arkAddress, b.arkAddress)
  assert.equal(db.has('transfer'), false)
})
test('only the two previously pinned TXT records can be changed', async () => {
  const old = { domain: 'satspath.com', name: 'alice', arkAddress: 'old', onchainAddress: 'oldbtc' }
  const next = { ...old, arkAddress: 'new', onchainAddress: 'newbtc' }
  let writes = 0
  const deps = {
    isExact: (row, s) => row.content === s,
    listRecords: async (_, name) =>
      name.includes('.ark.')
        ? []
        : [{ id: 'a'.repeat(32), content: name.includes('.btc.') ? 'bitcoin:oldbtc' : 'bitcoin:?ark=old' }],
    request: async (_, init) => {
      const { patches } = JSON.parse(init.body)
      writes++
      assert.equal(patches.length, 2)
      return { res: { ok: true }, data: { success: true, result: { patches } } }
    },
  }
  await replaceDns({}, old, next, deps)
  await assert.rejects(replaceDns({}, { ...old, arkAddress: 'other' }, next, deps))
  assert.equal(writes, 1)
})
test('DNS relay accepts hosted TXT and root DNSKEY only within allowed query classes', () => {
  const packet = (name, type) =>
    new Uint8Array([
      0,
      0,
      1,
      32,
      0,
      1,
      0,
      0,
      0,
      0,
      0,
      0,
      ...(name ? name.split('.').flatMap((x) => [x.length, ...new TextEncoder().encode(x)]) : []),
      0,
      0,
      type,
      0,
      1,
    ])
  question(packet('alice.user._bitcoin-payment.satspath.com', 16))
  question(packet('', 48))
  for (const host of ['satspath.com', 'daemon.satspath.com']) {
    for (const rail of ['', 'btc.', 'ark.']) {
      const zone = 'user._bitcoin-payment.' + rail + host
      question(packet(zone, 43))
      question(packet(zone, 48))
      question(packet('demo.' + zone, 16))
      assert.throws(() => question(packet('demo.' + zone, 48)))
    }
  }
  assert.throws(() => question(packet('user._bitcoin-payment.other.satspath.com', 43)))
  assert.throws(() => question(packet('other.com', 16)))
  assert.throws(() => question(packet('satspath.com', 1)))
})

test('wire relay keeps providers distinct and never follows redirects', async (t) => {
  const { relayDns } = await import('./dns.mjs')
  const packet = new Uint8Array([0, 0, 1, 32, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 48, 0, 1])
  const urls = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    urls.push(url)
    assert.equal(init.redirect, 'manual')
    assert.ok(init.signal)
    return new Response(null, { status: 302 })
  })
  for (const provider of ['cloudflare', 'google']) {
    const response = await relayDns(
      new Request('https://daemon.satspath.com/api/aliases/dns', {
        method: 'POST',
        headers: {
          'x-dns-provider': provider,
          'content-length': String(packet.length),
          'content-type': 'application/dns-message',
          origin: 'https://daemon.satspath.com',
        },
        body: packet,
      }),
    )
    assert.equal(response.status, 502)
  }
  assert.deepEqual(urls, ['https://cloudflare-dns.com/dns-query', 'https://dns.google/dns-query'])
})
