import test from 'node:test'
import assert from 'node:assert/strict'
import { disabledMarker } from './authoritative.mjs'
import { replaceDns, splitArkDns } from './replace.mjs'

const BASE = 'alice.user._bitcoin-payment.satspath.com'
const ARK = 'alice.user._bitcoin-payment.ark.satspath.com'
const BTC = 'alice.user._bitcoin-payment.btc.satspath.com'
const ark = (c) => 'ark1' + c.repeat(110)
const row = {
  name: 'alice',
  domain: 'satspath.com',
  arkAddress: ark('a'),
  onchainAddress: 'bc1p' + 'b'.repeat(58),
  rails: { ark: true, lightning: true, onchain: true },
}
const on = { ARK_DNS_SPLIT: 'on' }

// In-memory zone. A batch applies completely or not at all, like the Cloudflare endpoint.
function zone(initial = {}) {
  let id = 0
  const records = new Map()
  const add = (name, content) => {
    const key = (++id).toString(16).padStart(32, '0')
    records.set(key, { id: key, name, type: 'TXT', content })
  }
  for (const [name, value] of Object.entries(initial)) add(name, JSON.stringify(value))
  const z = {
    batches: [],
    fail: false,
    add: (name, value) => add(name, JSON.stringify(value)),
    view: () => Object.fromEntries([...records.values()].map((r) => [r.name, JSON.parse(r.content)])),
    isExact: (r, raw, quoted) => r.type === 'TXT' && (r.content === raw || r.content === quoted),
    listRecords: async (_, name) => [...records.values()].filter((r) => r.name === name),
    request: async (url, init) => {
      assert.match(url, /\/dns_records\/batch$/)
      const batch = JSON.parse(init.body)
      z.batches.push(batch)
      if (z.fail) return { res: { ok: false }, data: { success: false } }
      for (const d of batch.deletes ?? []) assert.ok(records.delete(d.id))
      for (const p of batch.patches ?? []) records.set(p.id, { ...records.get(p.id), ...p })
      for (const p of batch.posts ?? []) add(p.name, p.content)
      return { res: { ok: true }, data: { success: true, result: batch } }
    },
  }
  return z
}
const legacy = () => zone({ [BASE]: 'bitcoin:?ark=' + row.arkAddress, [BTC]: 'bitcoin:' + row.onchainAddress })

// Phoenix SendManager.resolveBip353Offer: no record continues with LNURL, a record needs an offer.
const phoenix = (view) =>
  view[BASE] === undefined ? 'lnurl' : /[?&]lno=/.test(view[BASE]) ? 'offer' : 'Bip353InvalidOffer'

test('the flag is off by default and accepts exact aliases for a staged rollout', () => {
  assert.equal(splitArkDns({}, row), false)
  assert.equal(splitArkDns({ ARK_DNS_SPLIT: 'off' }, row), false)
  assert.equal(splitArkDns({ ARK_DNS_SPLIT: 'true' }, row), false)
  assert.equal(splitArkDns(on, row), true)
  assert.equal(splitArkDns({ ARK_DNS_SPLIT: 'bob@satspath.com, alice@satspath.com' }, row), true)
  assert.equal(splitArkDns({ ARK_DNS_SPLIT: 'alice@daemon.satspath.com' }, row), false)
})

test('moves the Ark record in one batch, unblocks Phoenix and is idempotent', async () => {
  const z = legacy()
  assert.equal(phoenix(z.view()), 'Bip353InvalidOffer')
  await replaceDns({}, row, row, z)
  assert.equal(z.batches.length, 0)

  await replaceDns(on, row, row, z)
  assert.equal(z.batches.length, 1)
  assert.deepEqual(Object.keys(z.batches[0]).sort(), ['deletes', 'posts'])
  assert.deepEqual(z.view(), { [ARK]: 'bitcoin:?ark=' + row.arkAddress, [BTC]: 'bitcoin:' + row.onchainAddress })
  assert.equal(phoenix(z.view()), 'lnurl')

  await replaceDns(on, row, row, z)
  assert.equal(z.batches.length, 1)
})

test('updates, disabled markers and profile commitments stay off the BIP-353 name', async () => {
  const z = legacy()
  const moved = { ...row, arkAddress: ark('c'), onchainAddress: 'bc1p' + 'd'.repeat(58) }
  await replaceDns(on, row, moved, z)
  assert.deepEqual(z.view(), { [ARK]: 'bitcoin:?ark=' + ark('c'), [BTC]: 'bitcoin:' + moved.onchainAddress })

  const off = { ...moved, rails: { ark: false, lightning: false, onchain: true } }
  await replaceDns(on, moved, off, z)
  assert.equal(z.view()[ARK], await disabledMarker('ark', ark('c')))
  assert.equal(phoenix(z.view()), 'lnurl')

  const hash = '1'.repeat(64)
  const profile = {
    ...moved,
    live: true,
    btcPinned: true,
    lnurl: 'https://example.com/lnurl',
    rails: { ark: false, lightning: true, onchain: true },
    lnProfile: { hash },
  }
  await replaceDns(on, off, profile, z)
  assert.equal(z.view()[ARK], 'bitcoin:?sp-profile-hash=' + hash)
  assert.equal(phoenix(z.view()), 'lnurl')
})

test('turning the flag off restores the previous layout', async () => {
  const z = legacy()
  const before = z.view()
  await replaceDns(on, row, row, z)
  await replaceDns({}, row, row, z)
  assert.deepEqual(z.view(), before)
  assert.equal(z.batches.length, 2)
})

test('never touches unrelated, duplicated or missing records', async () => {
  const unrelated = zone({ [BASE]: 'bitcoin:?ark=' + ark('z'), [BTC]: 'bitcoin:' + row.onchainAddress })
  await assert.rejects(replaceDns(on, row, row, unrelated), /unrelated DNS/)

  const both = legacy()
  both.add(ARK, 'bitcoin:?ark=' + row.arkAddress)
  await assert.rejects(replaceDns(on, row, row, both), /ambiguous DNS/)
  await assert.rejects(replaceDns({}, row, row, both), /ambiguous DNS/)

  const missing = zone({ [BTC]: 'bitcoin:' + row.onchainAddress })
  await assert.rejects(replaceDns(on, row, row, missing), /ambiguous DNS/)
  await assert.rejects(replaceDns({}, row, row, missing), /ambiguous DNS/)
  for (const z of [unrelated, both, missing]) assert.equal(z.batches.length, 0)
})

test('a rejected batch leaves DNS intact and can be retried', async () => {
  const z = legacy()
  const before = z.view()
  z.fail = true
  await assert.rejects(replaceDns(on, row, row, z), /batch incomplete/)
  assert.deepEqual(z.view(), before)
  z.fail = false
  await replaceDns(on, row, row, z)
  assert.equal(phoenix(z.view()), 'lnurl')
})

test('refuses the split layout on the authoritative publisher before writing', async () => {
  let calls = 0
  const env = { ...on, DNS_PUBLISHER: 'authoritative', DNS_AUTHORITY: { publish: async () => void calls++ } }
  await assert.rejects(replaceDns(env, row, row, {}), /unavailable/)
  assert.equal(calls, 0)
})

test('with the split layout the owner can publish a BIP-353 address without blocking Ark updates', async () => {
  const z = legacy()
  await replaceDns(on, row, row, z)
  z.add(BASE, 'bitcoin:bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu')
  const next = { ...row, arkAddress: ark('c') }
  await replaceDns(on, row, next, z)
  assert.equal(z.view()[ARK], 'bitcoin:?ark=' + next.arkAddress)
  assert.equal(z.view()[BASE], 'bitcoin:bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu')
  // Going back to the old layout would need that name: refuse instead of overwriting it.
  const before = z.view()
  await assert.rejects(replaceDns({}, next, next, z), /ambiguous DNS/)
  assert.deepEqual(z.view(), before)
})

test('migrates legacy ark.daemon.satspath.com records in one batch and rejects ambiguous layouts', async () => {
  const daemonRow = { ...row, domain: 'daemon.satspath.com' }
  const daemonStd = 'alice.user._bitcoin-payment.daemon.satspath.com'
  const daemonLegacy = 'alice.user._bitcoin-payment.ark.daemon.satspath.com'
  const daemonNew = 'alice.user._bitcoin-payment.daemon.ark.satspath.com'
  const daemonBtc = 'alice.user._bitcoin-payment.btc.daemon.satspath.com'

  const z = zone({ [daemonLegacy]: 'bitcoin:?ark=' + daemonRow.arkAddress, [daemonBtc]: 'bitcoin:' + daemonRow.onchainAddress })
  await replaceDns(on, daemonRow, daemonRow, z)
  assert.equal(z.batches.length, 1)
  assert.deepEqual(z.view(), { [daemonNew]: 'bitcoin:?ark=' + daemonRow.arkAddress, [daemonBtc]: 'bitcoin:' + daemonRow.onchainAddress })

  const zBack = zone({ [daemonLegacy]: 'bitcoin:?ark=' + daemonRow.arkAddress, [daemonBtc]: 'bitcoin:' + daemonRow.onchainAddress })
  await replaceDns({}, daemonRow, daemonRow, zBack)
  assert.deepEqual(zBack.view(), { [daemonStd]: 'bitcoin:?ark=' + daemonRow.arkAddress, [daemonBtc]: 'bitcoin:' + daemonRow.onchainAddress })

  const ambiguous = zone({
    [daemonLegacy]: 'bitcoin:?ark=' + daemonRow.arkAddress,
    [daemonNew]: 'bitcoin:?ark=' + daemonRow.arkAddress,
    [daemonBtc]: 'bitcoin:' + daemonRow.onchainAddress,
  })
  await assert.rejects(replaceDns(on, daemonRow, daemonRow, ambiguous), /ambiguous DNS/)
  assert.equal(ambiguous.batches.length, 0)
})
