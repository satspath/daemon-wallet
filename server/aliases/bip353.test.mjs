import assert from 'node:assert/strict'
import test from 'node:test'
import { createBip353Service, createSealer, handleBip353, memoryAliasStore } from './bip353.mjs'
import { cloudflarePublisher, memoryPublisher, recordName } from './bip353-dns.mjs'
import { esploraChain } from './bitcoin-chain.mjs'
import { testWallet } from './fixtures/bip322-sign.mjs'
import { testOffer } from './fixtures/offer.mjs'

const ALIAS = 'truja@satspath.com'
const NAME = 'truja.user._bitcoin-payment.satspath.com'
const KEY = btoa('k'.repeat(32))
const MINUTE = 60_000

function setup(options = {}) {
  const store = options.store ?? memoryAliasStore()
  const publisher = options.publisher ?? memoryPublisher()
  const world = {
    now: 1_800_000_000_000,
    mode: 'on',
    owner: 'o1',
    payments: new Map(),
    dnsDown: false,
    stale: null,
    wakes: [],
  }
  const chain = {
    down: false,
    async used(address) {
      if (this.down) throw new Error('down')
      return !!world.payments.get(address)?.length
    },
    async payments(address) {
      if (this.down) throw new Error('down')
      return structuredClone(world.payments.get(address) ?? [])
    },
    tip: async () => 900_010,
  }
  const verifyDns = async () => {
    if (world.stale) return world.stale
    const rows = await publisher.getRecord(NAME)
    return rows.length === 1 ? { ok: true, uri: rows[0].value, ttl: 60 } : { ok: false, code: 'dnssec_invalid' }
  }
  const make = () =>
    createBip353Service({
      alias: ALIAS,
      store,
      publisher,
      verifyDns,
      chain,
      sealer: createSealer(KEY),
      mode: () => world.mode,
      ownerOf: async () => world.owner,
      schedule: (at) => void world.wakes.push(at),
      now: () => world.now,
      ...options.config,
    })
  return { store, publisher, world, chain, make, service: make() }
}

const txid = (n) => String(n).padStart(64, '0')
const pay = (world, address, height, id = txid(world.payments.size + 1)) =>
  world.payments.set(address, [{ txid: id, sats: 5000, height }])
const uris = (publisher) => [...publisher.rows.values()].map((r) => r.value)
const code = (promise) =>
  promise.then(
    () => 'ok',
    (e) => e.code ?? String(e),
  )

async function activate(env, wallet = testWallet(), owner = 'o1') {
  const step = await env.service.register(owner, wallet.descriptor)
  const signature = wallet.sign(step.index, step.message)
  return env.service.activate(owner, { ...step, signature })
}

test('descriptor to signed DNS record: derives, proves control and publishes one address', async () => {
  const env = setup()
  const wallet = testWallet()
  const step = await env.service.register('o1', wallet.descriptor)
  assert.equal(step.address, 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu') // BIP-84 vector
  for (const part of [
    'domain=satspath.com',
    `alias=${ALIAS}`,
    'network=bitcoin-mainnet',
    'index=0',
    step.address,
    step.descriptor_hash,
    step.challenge,
    'action=authorize-onchain-destination',
    'expires=2027-',
  ])
    assert.ok(step.message.includes(part), part)
  assert.ok(!step.message.includes('\n'))
  assert.equal(env.publisher.rows.size, 0, 'nothing is published before the proof')

  const status = await env.service.activate('o1', { ...step, signature: wallet.sign(0, step.message) })
  assert.equal(status.dns.status, 'published')
  assert.deepEqual(
    [...env.publisher.rows.values()].map((r) => [r.name, r.value]),
    [[NAME, 'bitcoin:' + step.address]],
  )
  assert.equal(recordName(ALIAS), NAME)

  // Neither DNS, the public status nor the storage shows the descriptor.
  const xpub = /xpub\w+/.exec(wallet.descriptor)[0]
  const stored = JSON.stringify([...(await env.store.list(''))])
  for (const text of [stored, JSON.stringify(await env.service.status()), JSON.stringify(await env.service.history())])
    assert.ok(!text.includes(xpub.slice(0, 40)))
})

test('works for a taproot wallet and starts after the addresses it already used', async () => {
  const env = setup()
  const wallet = testWallet('tr')
  for (const i of [0, 3, 21]) pay(env.world, wallet.address(i), 900_000)
  const status = await activate(env, wallet)
  assert.equal(status.index, 22)
  assert.equal(status.current_address, wallet.address(22))
})

test('refuses descriptors it cannot rotate, secrets and unproven control', async () => {
  const env = setup()
  const wallet = testWallet()
  const xpub = /xpub\w+/.exec(wallet.descriptor)[0]
  assert.equal(await code(env.service.register('o1', `wpkh(${xpub}/1/*)`)), 'not_receive_branch')
  assert.equal(
    await code(
      env.service.register('o1', 'wpkh(02' + '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798)'),
    ),
    'not_receive_branch',
  )
  assert.equal(await code(env.service.register('o1', 'wpkh(xprvA1RpRA33e1JQ7/0/*)')), 'private_key')
  assert.equal(await code(env.service.register('o1', wallet.descriptor + '#00000000')), 'checksum')
  assert.equal(await code(env.service.register('o1', 'x'.repeat(501))), 'invalid_descriptor')

  const step = await env.service.register('o1', wallet.descriptor)
  const good = wallet.sign(0, step.message)
  const tries = [
    { signature: testWallet('wpkh', 1).sign(0, step.message) },
    { signature: wallet.sign(1, step.message) },
    { signature: wallet.sign(0, step.message.replace('truja@', 'chelo@')) },
    { signature: '' },
  ]
  for (const attempt of tries)
    assert.equal(await code(env.service.activate('o1', { ...step, ...attempt })), 'proof_invalid')
  assert.equal(await code(env.service.activate('o2', { ...step, signature: good })), 'proof_expired')
  assert.equal(
    await code(env.service.activate('o1', { ...step, address: wallet.address(1), signature: good })),
    'proof_expired',
  )
  assert.equal(env.publisher.rows.size, 0)
  // The fifth bad signature ends the challenge, even for a good one afterwards.
  assert.equal(await code(env.service.activate('o1', { ...step, signature: 'smpAA==' })), 'proof_invalid')
  assert.equal(await code(env.service.activate('o1', { ...step, signature: good })), 'proof_expired')
})

test('a proof works once, for its own challenge, and expires', async () => {
  const env = setup()
  const wallet = testWallet()
  const step = await env.service.register('o1', wallet.descriptor)
  const signature = wallet.sign(0, step.message)
  assert.equal(await code(env.service.activate('o1', { ...step, signature })), 'ok')
  assert.equal(await code(env.service.activate('o1', { ...step, signature })), 'proof_expired')
  const again = await env.service.register('o1', wallet.descriptor)
  assert.equal(await code(env.service.activate('o1', { ...again, signature })), 'proof_invalid')
  env.world.now += 16 * MINUTE
  assert.equal(
    await code(env.service.activate('o1', { ...again, signature: wallet.sign(0, again.message) })),
    'proof_expired',
  )
})

test('rotates once per confirmed payment, keeps the history and sees late payments', async () => {
  const env = setup()
  const wallet = testWallet()
  await activate(env, wallet)
  pay(env.world, wallet.address(0), null, txid(1))
  assert.equal((await env.service.tick()).current_address, wallet.address(0), 'unconfirmed does not rotate')
  pay(env.world, wallet.address(0), 900_000, txid(1))
  pay(env.world, wallet.address(1), 900_000) // handed out by the wallet itself
  const status = await env.service.tick()
  assert.equal(status.current_address, wallet.address(2))
  assert.deepEqual(uris(env.publisher), ['bitcoin:' + wallet.address(2)])
  assert.equal((await env.service.tick()).current_address, wallet.address(2))

  env.world.payments.get(wallet.address(0)).push({ txid: txid(9), sats: 700, height: null })
  env.world.now += 61 * MINUTE
  await env.service.tick()
  const { addresses, events } = await env.service.history()
  assert.deepEqual(
    addresses.map((a) => a.index),
    [0, 2],
  )
  assert.equal(addresses[0].payments.length, 2)
  assert.ok(addresses[0].retiredAt && addresses[1].retiredAt === null)
  assert.ok(events.some((e) => e.action === 'payment_pending' && e.late && e.txid === txid(9)))
})

test('waits for the configured confirmations, and a reorganization never brings an address back', async () => {
  const env = setup({ config: { confirmations: 3 } })
  const wallet = testWallet()
  await activate(env, wallet)
  pay(env.world, wallet.address(0), 900_009, txid(1)) // 2 confirmations at tip 900010
  assert.equal((await env.service.tick()).current_address, wallet.address(0))
  pay(env.world, wallet.address(0), 900_008, txid(1))
  assert.equal((await env.service.tick()).current_address, wallet.address(1))
  pay(env.world, wallet.address(0), null, txid(1))
  env.world.now += 61 * MINUTE
  assert.equal((await env.service.tick()).current_address, wallet.address(1))
  assert.ok((await env.service.history()).events.some((e) => e.action === 'payment_reverted'))
})

test('a provider failure is retried with backoff and never publishes twice', async () => {
  const publisher = memoryPublisher()
  const real = publisher.createRecord
  let failures = 3
  publisher.createRecord = async (...args) => {
    if (failures-- > 0) throw new Error('secret provider message')
    return real(...args)
  }
  const env = setup({ publisher })
  const wallet = testWallet()
  const first = await activate(env, wallet)
  assert.equal(first.dns.status, 'retrying')
  assert.equal(first.dns.error, 'dns_unavailable')
  const waits = []
  for (let i = 0; i < 3; i += 1) {
    waits.push(env.world.wakes.at(-1) - env.world.now)
    env.world.now = env.world.wakes.at(-1)
    await env.make().tick() // a new instance each time: only storage survives
  }
  assert.ok(waits[1] > waits[0] && waits[2] > waits[1])
  assert.deepEqual(uris(publisher), ['bitcoin:' + wallet.address(0)])
})

test('a crash after writing DNS is repaired without a second record or a skipped index', async () => {
  const publisher = memoryPublisher()
  const real = publisher.createRecord
  publisher.createRecord = async (...args) => {
    await real(...args)
    throw new Error('connection lost after the provider applied it')
  }
  const env = setup({ publisher })
  const wallet = testWallet()
  assert.equal((await activate(env, wallet)).dns.status, 'retrying')
  const status = await env.make().tick()
  assert.equal(status.dns.status, 'published')
  assert.deepEqual(uris(publisher), ['bitcoin:' + wallet.address(0)])
})

test('concurrent calls run in order and allocate one address', async () => {
  const env = setup()
  const wallet = testWallet()
  await activate(env, wallet)
  pay(env.world, wallet.address(0), 900_000)
  await Promise.all(Array.from({ length: 8 }, () => env.service.tick()))
  assert.equal((await env.service.status()).current_address, wallet.address(1))
  assert.equal((await env.service.history()).events.filter((e) => e.action === 'rotate').length, 1)
})

test('chain servers being down keeps the current address and blocks new destinations', async () => {
  const env = setup()
  const wallet = testWallet()
  await activate(env, wallet)
  env.chain.down = true
  assert.equal((await env.service.tick()).current_address, wallet.address(0))
  assert.equal(await code(env.service.register('o1', wallet.descriptor)), 'chain_unavailable')
})

test('never edits a record it did not create, and leaves the name invalid rather than hijackable', async () => {
  const env = setup()
  const wallet = testWallet()
  env.publisher.rows.set('ark', { id: 'ark', name: NAME, value: 'bitcoin:?ark=ark1q', ours: false })
  assert.equal(await code(env.service.register('o1', wallet.descriptor)), 'dns_busy')
  env.publisher.rows.delete('ark')
  await activate(env, wallet)
  env.publisher.rows.set('x', { id: 'x', name: NAME, value: 'bitcoin:bc1qother', ours: false })
  const status = await env.service.tick()
  assert.equal(status.dns.error, 'dns_busy')
  assert.equal(env.publisher.rows.size, 2)
  env.publisher.rows.delete('x')
  assert.equal((await env.service.tick()).dns.status, 'published')
})

test('an unexpected DNS change is restored and recorded', async () => {
  const env = setup()
  const wallet = testWallet()
  await activate(env, wallet)
  const [row] = env.publisher.rows.values()
  row.value = 'bitcoin:' + testWallet('wpkh', 1).address(0)
  await env.service.tick()
  assert.deepEqual(uris(env.publisher), ['bitcoin:' + wallet.address(0)])
  const event = (await env.service.history()).events.find((e) => e.action === 'dns_restored')
  assert.equal(event.found, 'bitcoin:' + testWallet('wpkh', 1).address(0))
})

test('says published only when DNSSEC answers with the expected URI', async () => {
  const env = setup()
  env.world.stale = { ok: true, uri: 'bitcoin:old', ttl: 60 }
  assert.equal((await activate(env)).dns.status, 'propagating')
  env.world.now += 4 * MINUTE
  let status = await env.service.tick()
  assert.deepEqual([status.dns.status, status.dns.error], ['unverified', 'dns_mismatch'])
  env.world.stale = { ok: false, code: 'dnssec_invalid' }
  env.world.now += MINUTE
  assert.equal((await env.service.tick()).dns.error, 'dnssec_invalid')
  env.world.stale = null
  assert.equal((await env.service.tick()).dns.status, 'published')
})

test('changing wallet keeps the old destination until the new one is proven', async () => {
  const env = setup()
  const [old, next] = [testWallet(), testWallet('tr')]
  await activate(env, old)
  const step = await env.service.register('o1', next.descriptor)
  assert.deepEqual(uris(env.publisher), ['bitcoin:' + old.address(0)])
  await env.service.activate('o1', { ...step, signature: next.sign(0, step.message) })
  assert.deepEqual(uris(env.publisher), ['bitcoin:' + next.address(0)])
  assert.equal(env.publisher.rows.size, 1)
  assert.equal((await env.service.status()).alias, ALIAS)
})

test('turning it off removes the record. The unpaid address is used again, so no gap grows', async () => {
  const env = setup()
  const wallet = testWallet()
  await activate(env, wallet)
  const off = await env.service.disable()
  assert.deepEqual([off.enabled, off.dns.status, env.publisher.rows.size], [false, 'off', 0])
  assert.equal((await activate(env, wallet)).index, 0)
})

test('kill switch: off freezes, withdraw removes the record, on resumes past used addresses', async () => {
  const env = setup()
  const wallet = testWallet()
  await activate(env, wallet)
  pay(env.world, wallet.address(0), 900_000)
  env.world.mode = 'off'
  await env.service.tick()
  assert.deepEqual(uris(env.publisher), ['bitcoin:' + wallet.address(0)])
  assert.equal(await code(env.service.register('o1', wallet.descriptor)), 'bip353_disabled')
  env.world.mode = 'withdraw'
  assert.equal((await env.service.tick()).dns.status, 'withdrawn')
  assert.equal(env.publisher.rows.size, 0)
  env.world.mode = 'on'
  await env.service.tick()
  assert.deepEqual(uris(env.publisher), ['bitcoin:' + wallet.address(1)])
})

test('an alias that changes hands stops pointing at the previous owner', async () => {
  const env = setup()
  await activate(env)
  env.world.owner = 'o2'
  const status = await env.service.tick()
  assert.equal(status.enabled, false)
  assert.equal(env.publisher.rows.size, 0)
})

test('sealed descriptors are bound to their alias', async () => {
  const sealer = createSealer(KEY)
  const sealed = await sealer.seal(ALIAS, 'secret')
  assert.equal(await sealer.open(ALIAS, sealed), 'secret')
  await assert.rejects(sealer.open('chelo@satspath.com', sealed))
  assert.throws(() => createSealer('c2hvcnQ='))
  assert.throws(() => createSealer(undefined))
})

test('Cloudflare publisher: exact name, own records only, short TTL and no leaked errors', async () => {
  const calls = []
  let reply = { success: true, result: [] }
  const publisher = cloudflarePublisher({
    zoneId: 'zone',
    token: 'secret-token',
    ttl: 5,
    fetchImpl: async (url, init) => {
      calls.push({ url, ...init })
      return Response.json(reply)
    },
  })
  assert.equal(publisher.ttl, 60)
  const disabledMarker = 'satspath-rail-disabled=v1;rail=ark;sha256=' + 'a'.repeat(64)
  reply.result = [
    { id: '1', type: 'TXT', name: NAME, content: '"bitcoin:bc1q" "abc"', comment: 'satspath-bip353' },
    { id: '2', type: 'TXT', name: NAME, content: '"BITCOIN:?ark=x"', comment: null },
    { id: '3', type: 'TXT', name: NAME, content: '"v=spf1"' },
    { id: '4', type: 'TXT', name: 'other.' + NAME, content: '"bitcoin:x"' },
    { id: '5', type: 'CNAME', name: NAME, content: 'elsewhere.example' },
    { id: '6', type: 'TXT', name: NAME, content: `"${disabledMarker}"`, comment: null },
  ]
  assert.deepEqual(await publisher.getRecord(NAME), [
    { id: '1', value: 'bitcoin:bc1qabc', ours: true },
    { id: '2', value: 'BITCOIN:?ark=x', ours: false },
    { id: '5', value: 'elsewhere.example', ours: false },
    { id: '6', value: disabledMarker, ours: false },
  ])
  reply = { success: true, result: { id: '9' } }
  assert.equal(await publisher.createRecord(NAME, 'bitcoin:bc1q'), '9')
  assert.deepEqual(JSON.parse(calls.at(-1).body), {
    name: NAME,
    type: 'TXT',
    content: '"bitcoin:bc1q"',
    ttl: 60,
    comment: 'satspath-bip353',
  })
  await assert.rejects(publisher.createRecord(NAME, 'bitcoin:"x'), { code: 'invalid_value' })
  reply = { success: false, errors: [{ message: 'secret-token rejected' }] }
  await assert.rejects(publisher.getRecord(NAME), { message: 'dns_unavailable' })
})

test('Esplora reader: another server on failure, and an outage is never an unused address', async () => {
  const address = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu'
  let cancelled = 0
  const answers = {
    [`https://b/address/${address}`]: { chain_stats: { tx_count: 1 }, mempool_stats: { tx_count: 0 } },
    [`https://a/address/${address}/txs`]: [
      { txid: 'bad', status: { confirmed: true }, vout: [{ scriptpubkey_address: address, value: 7 }] },
    ],
    [`https://b/address/${address}/txs`]: [
      {
        txid: 'a',
        status: { confirmed: true, block_height: 5 },
        vout: [{ scriptpubkey_address: address, value: 7 }, { value: 1 }],
      },
      { txid: 'b', status: { confirmed: false }, vout: [{ scriptpubkey_address: 'change', value: 7 }] },
    ],
  }
  const chain = esploraChain({
    urls: ['https://a', 'https://b'],
    fetchImpl: async (url) => {
      if (answers[url]) return Response.json(answers[url])
      return new Response(new ReadableStream({ cancel: () => void cancelled++ }), { status: 500 })
    },
  })
  assert.equal(await chain.used(address), true)
  assert.equal(cancelled, 1)
  assert.deepEqual(await chain.payments(address), [{ txid: 'a', sats: 7, height: 5 }])
  await assert.rejects(chain.tip(), { message: 'chain_unavailable' })
  assert.equal(cancelled, 3)

  const malformed = esploraChain({
    urls: ['https://a'],
    fetchImpl: async () =>
      Response.json([
        { txid: 'bad', status: { confirmed: true }, vout: [{ scriptpubkey_address: address, value: 7 }] },
      ]),
  })
  await assert.rejects(malformed.payments(address), { message: 'chain_unavailable' })
})

test('HTTP: every change is authorized over exactly what it does, and errors stay generic', async () => {
  const seen = []
  const deps = {
    authorize: async (action, payload) => (seen.push([action, payload]), 'o1'),
    run: async (alias, operation, args) => ({ alias, operation, args }),
  }
  const [status, reply] = await handleBip353(
    { method: 'POST', route: 'register', body: { alias: ALIAS, descriptor: 'd', extra: 1 } },
    deps,
  )
  assert.equal(status, 200)
  assert.deepEqual(seen[0], ['bip353-register', { alias: ALIAS, descriptor: 'd' }])
  assert.deepEqual(reply.args, ['o1', 'd'])
  assert.equal((await handleBip353({ method: 'POST', route: 'status', body: { alias: ALIAS } }, deps))[0], 404)
  assert.equal((await handleBip353({ method: 'POST', route: 'constructor', body: { alias: ALIAS } }, deps))[0], 404)
  const broken = {
    ...deps,
    run: async () => {
      throw new Error('token abc')
    },
  }
  assert.deepEqual(await handleBip353({ method: 'POST', route: 'disable', body: { alias: ALIAS } }, broken), [
    503,
    { error: 'unavailable' },
  ])
})

const OFFER = testOffer({ description: 'x'.repeat(150) }) // Longer than one character-string.
const DAY = 24 * 60 * MINUTE

test('a rotation keeps the offer, and a new offer keeps the address', async () => {
  const env = setup()
  const wallet = testWallet()
  await activate(env, wallet)
  const both = await env.service.offer('o1', 'lightning:' + OFFER.toUpperCase())
  assert.equal(both.dns.status, 'published')
  assert.equal(both.bolt12, OFFER)
  assert.deepEqual(uris(env.publisher), [`bitcoin:${wallet.address(0)}?lno=${OFFER}`])

  pay(env.world, wallet.address(0), 900_000)
  await env.make().tick()
  assert.deepEqual(uris(env.publisher), [`bitcoin:${wallet.address(1)}?lno=${OFFER}`])

  const next = testOffer({ description: 'new node' })
  await env.service.offer('o1', next)
  assert.deepEqual(uris(env.publisher), [`bitcoin:${wallet.address(1)}?lno=${next}`])
  await env.service.offer('o1', null)
  assert.deepEqual(uris(env.publisher), [`bitcoin:${wallet.address(1)}`])
  const { addresses, events } = await env.service.history()
  assert.deepEqual(
    addresses.map((a) => a.index),
    [0, 1],
  )
  assert.deepEqual(
    events.filter((e) => e.action.startsWith('offer')).map((e) => [e.action, e.offer]),
    [
      ['offer_authorized', OFFER],
      ['offer_authorized', next],
      ['offer_removed', null],
    ],
  )
})

test('an offer works alone, and each instruction turns off by itself', async () => {
  const env = setup()
  const wallet = testWallet()
  const alone = await env.service.offer('o1', OFFER)
  assert.deepEqual([alone.enabled, alone.current_address, alone.dns.status], [false, null, 'published'])
  assert.deepEqual(uris(env.publisher), ['bitcoin:?lno=' + OFFER])
  assert.equal(env.world.wakes.at(-1) - env.world.now, 10 * MINUTE, 'only DNS to watch')
  await activate(env, wallet)
  assert.deepEqual(uris(env.publisher), [`bitcoin:${wallet.address(0)}?lno=${OFFER}`])
  await env.service.disable()
  assert.deepEqual(uris(env.publisher), ['bitcoin:?lno=' + OFFER])
  await env.service.offer('o1', null)
  assert.deepEqual(uris(env.publisher), [])
  assert.equal((await env.service.status()).dns.status, 'off')
})

test('refuses offers that cannot stay in DNS, and removes one before it expires', async () => {
  const env = setup()
  const wallet = testWallet()
  await activate(env, wallet)
  const at = (ms) => Math.floor((env.world.now + ms) / 1000)
  const bad = {
    invalid_offer: ['lnurl1dp68gurn8ghj7', 'truja@satspath.com', 'lno1qqqq', 42],
    unsupported_network: [testOffer({ chain: '01'.repeat(32) })],
    offer_expired: [testOffer({ expiry: at(-1000) }), testOffer({ expiry: at(DAY / 2) })],
    offer_not_reusable: [testOffer({ amount: 5000, description: 'fixed' })],
    uri_too_long: [testOffer({ description: 'x'.repeat(1200) })],
  }
  for (const [expected, offers] of Object.entries(bad))
    for (const offer of offers) assert.equal(await code(env.service.offer('o1', offer)), expected)
  assert.deepEqual(uris(env.publisher), ['bitcoin:' + wallet.address(0)])

  const offer = testOffer({ expiry: at(3 * DAY) })
  assert.equal((await env.service.offer('o1', offer)).bolt12_expires_at, at(3 * DAY) * 1000)
  env.world.now += 3 * DAY - 3 * 60 * MINUTE
  await env.service.tick()
  assert.ok(uris(env.publisher)[0].endsWith(offer))
  env.world.now += 61 * MINUTE
  await env.service.tick()
  assert.deepEqual(uris(env.publisher), ['bitcoin:' + wallet.address(0)])
  assert.ok((await env.service.history()).events.some((e) => e.action === 'offer_expired'))
})

test('an offer already expired after a long pause does not block other changes', async () => {
  const env = setup()
  const wallet = testWallet()
  await env.service.offer('o1', testOffer({ expiry: Math.floor((env.world.now + 2 * DAY) / 1000) }))
  env.world.now += 5 * DAY
  assert.equal((await activate(env, wallet)).bolt12, null)
  assert.deepEqual(uris(env.publisher), ['bitcoin:' + wallet.address(0)])
})

test('an offer obeys the same limits as the address: conflicts, owner, pause and withdrawal', async () => {
  const env = setup()
  env.publisher.rows.set('ark', { id: 'ark', name: NAME, value: 'bitcoin:?ark=ark1x', ours: false })
  assert.equal(await code(env.service.offer('o1', OFFER)), 'dns_busy')
  assert.deepEqual(uris(env.publisher), ['bitcoin:?ark=ark1x'])
  env.publisher.rows.clear()

  await activate(env)
  await env.service.offer('o1', OFFER)
  env.world.mode = 'withdraw'
  await env.service.tick()
  assert.deepEqual(uris(env.publisher), [])
  assert.equal(await code(env.service.offer('o1', testOffer())), 'bip353_disabled')
  env.world.mode = 'on'
  await env.service.tick()
  assert.ok(uris(env.publisher)[0].endsWith('?lno=' + OFFER))
  env.world.owner = 'o2'
  const status = await env.service.tick()
  assert.deepEqual([status.enabled, status.bolt12], [false, null])
  assert.deepEqual(uris(env.publisher), [])
})

test('says published only for the exact URI and TTL', async () => {
  const env = setup()
  const wallet = testWallet()
  await activate(env, wallet)
  for (const stale of [
    { ok: true, uri: 'bitcoin:' + wallet.address(0), ttl: 60 }, // without the offer
    { ok: true, uri: `bitcoin:${wallet.address(0)}?lno=${OFFER}`, ttl: 86_400 },
    { ok: true, uri: `bitcoin:${wallet.address(0)}?lno=${OFFER}`, ttl: undefined },
    { ok: false, code: 'dnssec_invalid' },
  ]) {
    await env.service.offer('o1', null)
    env.world.stale = stale
    assert.equal((await env.service.offer('o1', OFFER)).dns.status, 'propagating')
    env.world.now += 5 * MINUTE
    assert.equal((await env.service.tick()).dns.status, 'unverified')
    env.world.stale = null
  }
})

test('changes at the same time end in one record with both instructions', async () => {
  const env = setup()
  const wallet = testWallet()
  await activate(env, wallet)
  pay(env.world, wallet.address(0), 900_000)
  await Promise.all([env.service.tick(), env.service.offer('o1', OFFER), env.service.tick()])
  assert.deepEqual(uris(env.publisher), [`bitcoin:${wallet.address(1)}?lno=${OFFER}`])
})

test('a long URI is one TXT record made of several character-strings', async () => {
  const calls = []
  const value = `bitcoin:bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu?lno=${OFFER}`
  let content
  const publisher = cloudflarePublisher({
    zoneId: 'z',
    token: 't',
    fetchImpl: async (url, { method, body }) => {
      calls.push(method)
      if (body) content = JSON.parse(body).content
      const row = { id: '1', name: NAME, type: 'TXT', content, comment: 'satspath-bip353' }
      return Response.json({ success: true, result: method === 'GET' ? [row] : row })
    },
  })
  await publisher.createRecord(NAME, value)
  assert.deepEqual(calls, ['POST'])
  const strings = [...content.matchAll(/"([^"]*)"/g)].map((m) => m[1])
  assert.ok(strings.length > 1 && strings.every((s) => s.length <= 255))
  assert.equal(strings.join(''), value)
  assert.equal((await publisher.getRecord(NAME))[0].value, value)
})

test('Esplora rejects incomplete counts and confirmations before rotating addresses', async () => {
  const reader = (data) => esploraChain({ urls: ['https://a'], fetchImpl: async () => Response.json(data) })
  const unavailable = { message: 'chain_unavailable' }
  for (const count of [null, -1]) {
    const chain = reader({ chain_stats: { tx_count: count }, mempool_stats: { tx_count: 0 } })
    await assert.rejects(chain.used('address'), unavailable)
  }
  for (const status of [{ confirmed: true }, { confirmed: 'false', block_height: 1 }, {}]) {
    const tx = { status, vout: [{ scriptpubkey_address: 'address', value: 7 }] }
    await assert.rejects(reader([tx]).payments('address'), unavailable)
  }
})

test('Esplora reader: a slow server is not waited for, and rests while another one answers', async () => {
  const asked = []
  let aborted = 0
  const stats = { chain_stats: { tx_count: 0 }, mempool_stats: { tx_count: 0 } }
  const chain = esploraChain({
    urls: ['https://slow', 'https://quick'],
    hedgeMs: 20,
    fetchImpl: (url, { signal }) => {
      asked.push(new URL(url).hostname)
      if (url.startsWith('https://quick')) return Promise.resolve(Response.json(stats))
      return new Promise((_, reject) =>
        signal.addEventListener('abort', () => {
          aborted += 1
          reject(new Error('aborted'))
        }),
      )
    },
  })
  assert.equal(await chain.used('address'), false)
  assert.deepEqual(asked, ['slow', 'quick'])
  assert.equal(aborted, 1, 'the slow request is closed')
  assert.equal(await chain.used('address'), false)
  assert.deepEqual(asked, ['slow', 'quick', 'quick'])
  // With no server answering, the caller gets an error within the limit, never "unused".
  const silent = esploraChain({
    urls: ['https://a', 'https://b'],
    hedgeMs: 5,
    timeoutMs: 20,
    fetchImpl: (_, { signal }) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
  })
  await assert.rejects(silent.used('address'), { message: 'chain_unavailable' })
})

test('an interrupted scan continues where it stopped, and activation checks the address again', async () => {
  const env = setup()
  const wallet = testWallet()
  const lookups = []
  let failAt = 12
  const { used } = env.chain
  env.chain.used = async (address) => {
    if (lookups.length >= failAt) throw new Error('busy')
    lookups.push(address)
    return used.call(env.chain, address)
  }
  assert.equal(await code(env.service.register('o1', wallet.descriptor)), 'chain_unavailable')
  failAt = Infinity
  const step = await env.service.register('o1', wallet.descriptor)
  assert.equal(step.index, 0)
  assert.equal(lookups.length, 21, '20 addresses once, and the chosen one again')
  assert.deepEqual([new Set(lookups).size, lookups.at(-1)], [20, wallet.address(0)])
  // Paid between the two steps: the remembered answer must not publish a used address.
  pay(env.world, wallet.address(0), 900_000)
  const signature = wallet.sign(step.index, step.message)
  assert.equal((await env.service.activate('o1', { ...step, signature })).current_address, wallet.address(1))
})

test('a remembered unused address is asked again after a while, and a slow scan stops with a reason', async () => {
  const env = setup()
  const wallet = testWallet()
  assert.equal((await env.service.register('o1', wallet.descriptor)).index, 0)
  pay(env.world, wallet.address(0), 900_000)
  env.world.now += 15 * MINUTE
  assert.equal((await env.service.register('o1', wallet.descriptor)).index, 1)
  const slow = setup()
  slow.chain.used = async () => {
    slow.world.now += 3000
    return false
  }
  assert.equal(await code(slow.service.register('o1', wallet.descriptor)), 'chain_unavailable')
})

test('a payment that vanishes does not leave a gap, and payments since the last scan are all skipped', async () => {
  const env = setup()
  const wallet = testWallet()
  pay(env.world, wallet.address(19), null)
  assert.equal((await env.service.register('o1', wallet.descriptor)).index, 20)
  env.world.payments.clear()
  assert.equal((await env.service.register('o1', wallet.descriptor)).index, 0)
  for (let i = 0; i < 20; i += 1) pay(env.world, wallet.address(i), 900_000)
  assert.equal((await env.service.register('o1', wallet.descriptor)).index, 20)
})

test('payments and the tip come from the first server while it answers, even if it is slow', async () => {
  const asked = []
  const chain = esploraChain({
    urls: ['https://first', 'https://second'],
    hedgeMs: 5,
    fetchImpl: async (url) => {
      asked.push(new URL(url).hostname)
      if (url.startsWith('https://first')) await new Promise((resolve) => setTimeout(resolve, 30))
      return Response.json(url.endsWith('/txs') ? [] : 900_000)
    },
  })
  await chain.payments('address')
  assert.equal(await chain.tip(), 900_000)
  assert.deepEqual(asked, ['first', 'first'])
})

test('registration enrolls the owner before its first DNS read', async () => {
  const publisher = memoryPublisher()
  let enrolled = false
  publisher.enroll = async () => {
    enrolled = true
  }
  publisher.getRecord = async () => {
    assert.ok(enrolled)
    return []
  }
  await setup({ publisher }).service.register('o1', testWallet().descriptor)
})

test('expiry withdraws even during a registry outage and blocks a stale challenge', async () => {
  let down = false
  const env = setup({
    config: {
      needsOffer: async () => {
        if (down) throw Error('offline')
        return true
      },
    },
  })
  const wallet = testWallet()
  await env.service.offer('o1', testOffer({ expiry: (env.world.now + 3 * DAY) / 1000 }))
  await activate(env, wallet)
  env.world.now += 3 * DAY
  assert.equal(await code(env.service.register('o1', wallet.descriptor)), 'offer_required')
  down = true
  assert.equal((await env.service.tick()).dns.status, 'retrying')
  assert.deepEqual(uris(env.publisher), [])
})
