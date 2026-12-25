import assert from 'node:assert/strict'
import test from 'node:test'
import {
  disabledMarker,
  hostedProfileHash,
  isHostedLightningEligible,
  publishHosted,
  railFqdn,
  useAuthority,
} from './authoritative.mjs'
import { isBlinkAddress } from './blink.mjs'
import { replaceDns } from './replace.mjs'

test('railFqdn consolidates both domains under ark.satspath.com', () => {
  assert.equal(railFqdn('alice', 'satspath.com', false, false), 'alice.user._bitcoin-payment.satspath.com')
  assert.equal(railFqdn('alice', 'satspath.com', true, false), 'alice.user._bitcoin-payment.btc.satspath.com')
  assert.equal(railFqdn('alice', 'satspath.com', false, true), 'alice.user._bitcoin-payment.ark.satspath.com')
  assert.equal(railFqdn('alice', 'daemon.satspath.com', false, false), 'alice.user._bitcoin-payment.daemon.satspath.com')
  assert.equal(
    railFqdn('alice', 'daemon.satspath.com', true, false),
    'alice.user._bitcoin-payment.btc.daemon.satspath.com',
  )
  assert.equal(
    railFqdn('alice', 'daemon.satspath.com', false, true),
    'alice.user._bitcoin-payment.daemon.ark.satspath.com',
  )
})

test('a misconfigured private publisher cannot fall back to public DNS', async () => {
  assert.equal(useAuthority({}), false)
  assert.equal(useAuthority({ DNS_PUBLISHER: 'cloudflare' }), false)
  for (const DNS_PUBLISHER of ['authoritative', 'typo']) {
    await assert.rejects(replaceDns({ DNS_PUBLISHER }, {}, {}, {}), /unavailable/)
  }
})

test('publication requires the expected signed destination and alias', async () => {
  const host = 'satspath.com',
    name = 'test',
    address = 'ark1' + '0'.repeat(110)
  const fqdn = 'test.user._bitcoin-payment.satspath.com'
  for (const receipt of [{ exists: false }, { address: 'different' }, { fqdn: 'other' }]) {
    const env = { DNS_AUTHORITY: { publish: async () => ({ status: 'ok', exists: true, fqdn, address, ...receipt }) } }
    await assert.rejects(publishHosted(env, name, host, address, false, false, false), /unavailable/)
  }
})

test('conflicting Bitcoin route stops replacement before either write', async () => {
  const calls = []
  const env = {
    DNS_PUBLISHER: 'authoritative',
    DNS_AUTHORITY: {
      publish: async (r) => {
        calls.push(r)
        return r.rail === 'ark'
          ? { status: 'ok', address: r.address, fqdn: 'test.user._bitcoin-payment.satspath.com', exists: true }
          : { status: 'conflict' }
      },
    },
  }
  const row = {
    name: 'test',
    domain: 'satspath.com',
    arkAddress: 'ark1' + '0'.repeat(110),
    onchainAddress: 'bc1p' + '0'.repeat(58),
  }
  await assert.rejects(replaceDns(env, row, { ...row, arkAddress: 'ark1' + '1'.repeat(110) }, {}), /conflict/)
  assert.deepEqual(
    calls.map((r) => r.checkOnly),
    [true, true],
  )
})

test('publishHosted validates profileHash payload and enforces symmetric marker receipts', async () => {
  const host = 'satspath.com'
  const name = 'alice'
  const address = 'ark1' + '0'.repeat(110)
  const btcAddress = 'bc1p' + '0'.repeat(58)
  const fqdn = 'alice.user._bitcoin-payment.satspath.com'
  const h1 = '1'.repeat(64)
  const h2 = '2'.repeat(64)
  const commit1 = 'bitcoin:?sp-profile-hash=' + h1
  const oldMarker = await disabledMarker('ark', address)

  let called = 0
  const spyEnv = {
    DNS_AUTHORITY: {
      publish: async () => {
        called++
        return { status: 'ok', exists: true, fqdn, address, enabled: false, marker: commit1 }
      },
    },
  }

  // Invalid profileHash / previousProfileHash combinations fail before RPC
  const invalidCalls = [
    [name, host, btcAddress, true, false, true, btcAddress, false, true, h1, null],
    [name, host, btcAddress, true, false, true, btcAddress, true, false, null, h1],
    [name, host, address, false, false, true, address, true, true, h1, null],
    [name, host, address, false, false, true, address, false, true, null, h1],
    [name, host, address, false, false, false, null, false, true, h1, null],
    [name, host, address, false, false, true, null, true, false, null, h1],
    [name, 'other.example', address, false, false, true, address, false, true, h1, null],
    ['Alice', host, address, false, false, true, address, false, true, h1, null],
    ['chello', host, address, false, false, true, address, false, true, h1, null],
    ['mutinynet-ark', host, address, false, false, true, address, false, true, h1, null],
    ['signet-onchain', host, address, false, false, true, address, false, true, h1, null],
    [name, host, address, false, false, true, address, false, true, 'A'.repeat(64), null],
    [name, host, address, false, false, true, address, true, false, null, 'bad'],
    // compat rejects profileHash and non-split targets
    [name, host, address, false, false, true, address, false, true, h1, null, true, undefined, undefined, true],
    [name, host, address, false, false, true, address, true, true, null, null, false, undefined, undefined, true],
  ]
  for (const args of invalidCalls) {
    await assert.rejects(publishHosted(spyEnv, ...args), /conflict/)
  }
  assert.equal(called, 0)

  // Valid profileHash call succeeds with exact marker receipt
  const receipt = await publishHosted(spyEnv, name, host, address, false, false, true, address, false, false, h1, h2)
  assert.deepEqual(receipt, { name: fqdn, created: false, exists: true })
  assert.equal(called, 1)

  // Split (non-compat) profile commitment is allowed on consolidated ark.satspath.com
  const splitFqdn = railFqdn(name, 'daemon.satspath.com', false, true)
  const splitEnv = {
    DNS_AUTHORITY: {
      publish: async (r) => {
        assert.equal(r.split, true)
        assert.equal(r.compat, undefined)
        assert.equal(r.profileHash, h1)
        return {
          status: 'ok',
          exists: true,
          standardChecked: true,
          fqdn: splitFqdn,
          address,
          enabled: false,
          marker: commit1,
        }
      },
    },
  }
  assert.deepEqual(
    await publishHosted(
      splitEnv, name, 'daemon.satspath.com', address, false, false, true, address, false, true, h1, null, true,
    ),
    { name: splitFqdn, created: false, exists: true },
  )

  // Rejects mismatched or unexpected receipts
  for (const bad of [
    { enabled: false, marker: oldMarker },
    { enabled: false, marker: 'bitcoin:?sp-profile-hash=' + h2 },
    { enabled: false, marker: commit1, profileHash: h2 },
    { marker: commit1 },
  ]) {
    const env = {
      DNS_AUTHORITY: { publish: async () => ({ status: 'ok', exists: true, fqdn, address, ...bad }) },
    }
    await assert.rejects(
      publishHosted(env, name, host, address, false, false, true, address, false, true, h1, null),
      /unavailable/,
    )
  }

  // Rejects unexpected marker or profileHash when enabling
  for (const bad of [{ marker: oldMarker }, { profileHash: h1 }]) {
    const env = {
      DNS_AUTHORITY: { publish: async () => ({ status: 'ok', exists: true, fqdn, address, ...bad }) },
    }
    await assert.rejects(
      publishHosted(env, name, host, address, false, false, true, address, true, false, null, h1),
      /unavailable/,
    )
  }
})

test('hosted Lightning eligibility permits native and canonical @blink.sv only', () => {
  const hash = 'a'.repeat(64)
  const base = {
    name: 'alice',
    domain: 'daemon.satspath.com',
    publicRegistration: true,
    live: true,
    btcPinned: true,
    lnurl: 'https://ark.example/lnurlp/alice',
    rails: { ark: false, lightning: true, onchain: false },
    lnProfile: { hash, signed: '{}' },
  }

  assert.equal(isHostedLightningEligible(base), true)
  assert.equal(hostedProfileHash(base, false), hash)
  assert.equal(hostedProfileHash(base, true), null)

  for (const addr of ['alice@blink.sv', 'a.b_c+d-e@blink.sv', '_@blink.sv']) {
    const blinkRow = { ...base, lightningAddress: addr }
    assert.equal(isBlinkAddress(addr), true, addr)
    assert.equal(isHostedLightningEligible(blinkRow), true, addr)
    assert.equal(hostedProfileHash(blinkRow, false), hash, addr)
  }

  const badAddresses = [
    null,
    '',
    'alice@example.com',
    'alice@sub.blink.sv',
    'alice@blink.sv.evil.com',
    'alice@BLINK.SV',
    'Alice@blink.sv',
    ' alice@blink.sv',
    'alice@blink.sv ',
    '@blink.sv',
    '.@blink.sv',
    '..@blink.sv',
    'a@b@blink.sv',
    'a'.repeat(65) + '@blink.sv',
  ]
  for (const addr of badAddresses) {
    const row = { ...base, lightningAddress: addr }
    assert.equal(isBlinkAddress(addr), false, String(addr))
    assert.equal(isHostedLightningEligible(row), false, String(addr))
    assert.equal(hostedProfileHash(row, false), null, String(addr))
  }

  for (const rejected of [
    { ...base, bolt12: 'lno1test' },
    { ...base, bolt12: '' },
    { ...base, bolt12: null },
    { ...base, lightningAddress: 'alice@blink.sv', bolt12: 'lno1test' },
    { ...base, lightningAddress: 'alice@blink.sv', name: 'chello' },
    { ...base, lightningAddress: 'alice@blink.sv', name: 'mutinynet-ark' },
    { ...base, lightningAddress: 'alice@blink.sv', name: 'signet-onchain' },
    { ...base, lightningAddress: 'alice@blink.sv', publicRegistration: false },
    { ...base, lightningAddress: 'alice@blink.sv', rails: { ark: true, lightning: true, onchain: false } },
    { ...base, lightningAddress: 'alice@blink.sv', rails: { ark: false, lightning: false, onchain: true } },
    { ...base, lightningAddress: 'alice@blink.sv', live: false },
    { ...base, lightningAddress: 'alice@blink.sv', btcPinned: false },
    { ...base, lightningAddress: 'alice@blink.sv', lnurl: '' },
  ]) {
    assert.equal(isHostedLightningEligible(rejected), false)
    assert.equal(hostedProfileHash(rejected, false), null)
  }
})

test('private rotation and withdrawal bind the entire previous unified URI and transition ark. copy', async () => {
  const old = {
    name: 'test',
    domain: 'satspath.com',
    unifiedDns: true,
    lnurl: 'fixture',
    bolt12: 'lno1example',
    arkAddress: 'ark1' + 'a'.repeat(110),
    onchainAddress: 'bc1p' + 'c'.repeat(58),
  }
  const previous = `bitcoin:${old.onchainAddress}?lno=${old.bolt12}&ark=${old.arkAddress}`
  for (const enabled of [true, false]) {
    const next = { ...old, arkAddress: 'ark1' + 'b'.repeat(110), rails: { ark: enabled, lightning: true, onchain: true } }
    const calls = []
    const env = {
      DNS_PUBLISHER: 'authoritative',
      DNS_AUTHORITY: {
        async publish(r) {
          calls.push(r)
          const fqdn = railFqdn(r.name, r.host, r.rail === 'btc', r.split === true)
          return {
            status: 'ok',
            exists: true,
            fqdn,
            address: r.address,
            unified: r.unified,
            ...(r.split ? { standardChecked: true } : {}),
            ...(r.enabled === false ? { enabled: false, marker: await disabledMarker(r.rail, r.address) } : {}),
          }
        },
      },
    }
    await replaceDns(env, old, next, {})
    assert.equal(calls.length, 6)
    const writes = calls.filter((r) => !r.checkOnly)
    assert.equal(writes.length, 3)
    const standardWriteIdx = writes.findIndex((r) => r.rail === 'ark' && !r.split)
    const compatWriteIdx = writes.findIndex((r) => r.compat === true)
    assert.equal(standardWriteIdx, 0)
    // compat and btc run concurrently after standard; when disabling Ark, compat awaits disabledMarker first.
    assert.ok(compatWriteIdx > standardWriteIdx)
    for (const r of calls) {
      const isStandard = r.rail === 'ark' && !r.split
      assert.equal(r.previousUnified, isStandard ? previous : undefined)
      assert.equal(
        r.unified,
        isStandard
          ? enabled
            ? previous.replace(old.arkAddress, next.arkAddress)
            : `bitcoin:${old.onchainAddress}?lno=${old.bolt12}`
          : undefined,
      )
      assert.equal(r.split, r.compat === true ? true : undefined)
      if (isStandard) assert.equal(r.enabled, undefined)
    }
    await assert.rejects(replaceDns({}, old, next, {}), /unavailable/)
  }
})

test('unifiedUri encodes enabled methods independently and orders btc enable before standard and compat', async () => {
  const { unifiedUri } = await import('./authoritative.mjs')
  const base = {
    name: 'alice',
    domain: 'satspath.com',
    unifiedDns: true,
    lnurl: 'fixture',
    bolt12: 'lno1example',
    arkAddress: 'ark1' + 'a'.repeat(110),
    onchainAddress: 'bc1p' + 'c'.repeat(58),
  }
  assert.equal(
    unifiedUri({ ...base, rails: { ark: true, lightning: true, onchain: false } }),
    `bitcoin:?lno=${base.bolt12}&ark=${base.arkAddress}`,
  )
  assert.equal(
    unifiedUri({ ...base, rails: { ark: false, lightning: true, onchain: true } }),
    `bitcoin:${base.onchainAddress}?lno=${base.bolt12}`,
  )
  assert.equal(
    unifiedUri({ ...base, rails: { ark: true, lightning: false, onchain: true } }),
    `bitcoin:${base.onchainAddress}?ark=${base.arkAddress}`,
  )
  assert.equal(
    unifiedUri({ ...base, rails: { ark: false, lightning: true, onchain: false } }),
    `bitcoin:?lno=${base.bolt12}`,
  )
  assert.equal(
    unifiedUri({ ...base, rails: { ark: false, lightning: false, onchain: true } }),
    `bitcoin:${base.onchainAddress}`,
  )
  assert.equal(unifiedUri({ ...base, rails: { ark: true, lightning: false, onchain: false } }), undefined)

  // Re-enabling BTC runs btc before standard, and compat immediately after standard.
  const calls = []
  const env = {
    DNS_PUBLISHER: 'authoritative',
    DNS_AUTHORITY: {
      async publish(r) {
        calls.push(r)
        return {
          status: 'ok',
          exists: true,
          fqdn: railFqdn(r.name, r.host, r.rail === 'btc', r.split === true),
          address: r.address,
          unified: r.unified,
          ...(r.split ? { standardChecked: true } : {}),
          ...(r.enabled === false ? { enabled: false, marker: await disabledMarker(r.rail, r.address) } : {}),
        }
      },
    },
  }
  await replaceDns(
    env,
    { ...base, rails: { ark: true, lightning: true, onchain: false } },
    { ...base, rails: { ark: true, lightning: true, onchain: true } },
    {},
  )
  assert.deepEqual(
    calls.filter((r) => !r.checkOnly).map((r) => [r.rail, Boolean(r.split), Boolean(r.compat)]),
    [
      ['btc', false, false],
      ['ark', false, false],
      ['ark', true, true],
    ],
  )
})

test('splitDns rotations keep both records on consolidated ark.satspath.com and reject layout changes', async () => {
  const old = {
    name: 'alice',
    domain: 'daemon.satspath.com',
    splitDns: true,
    arkAddress: 'ark1' + 'a'.repeat(110),
    onchainAddress: 'bc1p' + 'c'.repeat(58),
  }
  const next = { ...old, arkAddress: 'ark1' + 'b'.repeat(110) }
  const calls = []
  const env = {
    DNS_PUBLISHER: 'authoritative',
    DNS_AUTHORITY: {
      async publish(r) {
        calls.push(r)
        return {
          status: 'ok',
          exists: true,
          fqdn: railFqdn(r.name, r.host, r.rail === 'btc', r.split === true),
          address: r.address,
          ...(r.split ? { standardChecked: true } : {}),
        }
      },
    },
  }
  await replaceDns(env, old, next, {})
  assert.equal(calls.length, 4)
  assert.deepEqual(
    calls.map((r) => [r.checkOnly, r.rail, Boolean(r.split), r.compat]),
    [
      [true, 'ark', true, undefined],
      [true, 'btc', false, undefined],
      [false, 'ark', true, undefined],
      [false, 'btc', false, undefined],
    ],
  )
  await assert.rejects(replaceDns(env, old, { ...next, splitDns: undefined }, {}), /conflict/)
  await assert.rejects(replaceDns({}, old, next, {}), /unavailable/)
})

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function waitFor(condition) {
  for (let i = 0; i < 200 && !condition(); i++) {
    await new Promise((r) => setTimeout(r, 1))
  }
  assert.ok(condition())
}

test('replaceHosted runs preflight in parallel and overlaps compat and btc after standard on unified layouts', async () => {
  const old = {
    name: 'alice',
    domain: 'satspath.com',
    unifiedDns: true,
    lnurl: 'fixture',
    bolt12: 'lno1example',
    arkAddress: 'ark1' + 'a'.repeat(110),
    onchainAddress: 'bc1p' + 'c'.repeat(58),
  }
  const next = { ...old, arkAddress: 'ark1' + 'b'.repeat(110), rails: { ark: true, lightning: true, onchain: true } }
  const preflightGates = new Map()
  const preflightStarted = []
  const writeGates = new Map()
  const writeStarted = []
  const label = (r) => (r.rail === 'btc' ? 'btc' : r.compat ? 'compat' : 'standard')
  const makeReceipt = async (r) => ({
    status: 'ok',
    exists: true,
    fqdn: railFqdn(r.name, r.host, r.rail === 'btc', r.split === true),
    address: r.address,
    unified: r.unified,
    ...(r.split ? { standardChecked: true } : {}),
    ...(r.enabled === false ? { enabled: false, marker: await disabledMarker(r.rail, r.address) } : {}),
  })

  const env = {
    DNS_PUBLISHER: 'authoritative',
    DNS_AUTHORITY: {
      async publish(r) {
        const key = label(r)
        if (r.checkOnly) {
          preflightStarted.push(key)
          await preflightGates.get(key).promise
          return makeReceipt(r)
        }
        writeStarted.push(key)
        await writeGates.get(key).promise
        return makeReceipt(r)
      },
    },
  }
  for (const key of ['standard', 'compat', 'btc']) {
    preflightGates.set(key, deferred())
    writeGates.set(key, deferred())
  }

  const run = replaceDns(env, old, next, {})
  // All three preflight checks must be in flight before any resolves.
  await Promise.resolve()
  assert.deepEqual(preflightStarted, ['standard', 'compat', 'btc'])
  assert.deepEqual(writeStarted, [])
  for (const gate of preflightGates.values()) gate.resolve()

  // Wait until standard write begins; compat and btc must not start yet.
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(writeStarted, ['standard'])
  writeGates.get('standard').resolve()

  // Once standard finishes, compat and btc must both start concurrently.
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(writeStarted, ['standard', 'compat', 'btc'])
  writeGates.get('compat').resolve()
  writeGates.get('btc').resolve()
  await run

  // Re-enabling BTC keeps strict sequential btc -> standard -> compat order.
  const seqStarted = []
  const seqGates = new Map(['btc', 'standard', 'compat'].map((k) => [k, deferred()]))
  const seqEnv = {
    DNS_PUBLISHER: 'authoritative',
    DNS_AUTHORITY: {
      async publish(r) {
        const key = label(r)
        if (!r.checkOnly) {
          seqStarted.push(key)
          await seqGates.get(key).promise
        }
        return makeReceipt(r)
      },
    },
  }
  const seqRun = replaceDns(
    seqEnv,
    { ...old, rails: { ark: true, lightning: true, onchain: false } },
    { ...old, rails: { ark: true, lightning: true, onchain: true } },
    {},
  )
  await waitFor(() => seqStarted.length >= 1)
  assert.deepEqual(seqStarted, ['btc'])
  seqGates.get('btc').resolve()
  await waitFor(() => seqStarted.length >= 2)
  assert.deepEqual(seqStarted, ['btc', 'standard'])
  seqGates.get('standard').resolve()
  await waitFor(() => seqStarted.length >= 3)
  assert.deepEqual(seqStarted, ['btc', 'standard', 'compat'])
  seqGates.get('compat').resolve()
  await seqRun
})

test('replaceHosted runs splitDns rotation writes concurrently and keeps enabling before disabling', async () => {
  const old = {
    name: 'alice',
    domain: 'daemon.satspath.com',
    splitDns: true,
    arkAddress: 'ark1' + 'a'.repeat(110),
    onchainAddress: 'bc1p' + 'c'.repeat(58),
  }
  const makeReceipt = async (r) => ({
    status: 'ok',
    exists: true,
    fqdn: railFqdn(r.name, r.host, r.rail === 'btc', r.split === true),
    address: r.address,
    ...(r.split ? { standardChecked: true } : {}),
    ...(r.enabled === false ? { enabled: false, marker: await disabledMarker(r.rail, r.address) } : {}),
  })

  // Normal rotation: preflight runs in parallel, then ark + btc writes run in parallel.
  const preflightStarted = []
  const preflightGates = new Map(['ark', 'btc'].map((k) => [k, deferred()]))
  const writeStarted = []
  const writeGates = new Map(['ark', 'btc'].map((k) => [k, deferred()]))
  const env = {
    DNS_PUBLISHER: 'authoritative',
    DNS_AUTHORITY: {
      async publish(r) {
        if (r.checkOnly) {
          preflightStarted.push(r.rail)
          await preflightGates.get(r.rail).promise
          return makeReceipt(r)
        }
        writeStarted.push(r.rail)
        await writeGates.get(r.rail).promise
        return makeReceipt(r)
      },
    },
  }
  const rotRun = replaceDns(env, old, { ...old, arkAddress: 'ark1' + 'b'.repeat(110) }, {})
  await Promise.resolve()
  assert.deepEqual(preflightStarted, ['ark', 'btc'])
  assert.deepEqual(writeStarted, [])
  preflightGates.get('ark').resolve()
  preflightGates.get('btc').resolve()
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(writeStarted, ['ark', 'btc'])
  writeGates.get('ark').resolve()
  writeGates.get('btc').resolve()
  await rotRun

  // Enabling btc while disabling ark: btc finishes before ark write starts.
  const toggleStarted = []
  const toggleGates = new Map(['ark', 'btc'].map((k) => [k, deferred()]))
  const toggleEnv = {
    DNS_PUBLISHER: 'authoritative',
    DNS_AUTHORITY: {
      async publish(r) {
        if (!r.checkOnly) {
          toggleStarted.push(r.rail)
          await toggleGates.get(r.rail).promise
        }
        return makeReceipt(r)
      },
    },
  }
  const toggleRun = replaceDns(
    toggleEnv,
    { ...old, rails: { ark: true, lightning: true, onchain: false } },
    { ...old, rails: { ark: false, lightning: true, onchain: true } },
    {},
  )
  await waitFor(() => toggleStarted.length >= 1)
  assert.deepEqual(toggleStarted, ['btc'])
  toggleGates.get('btc').resolve()
  await waitFor(() => toggleStarted.length >= 2)
  assert.deepEqual(toggleStarted, ['btc', 'ark'])
  toggleGates.get('ark').resolve()
  await toggleRun
})
