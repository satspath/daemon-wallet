import test from 'node:test'
import assert from 'node:assert/strict'
import { DefaultContractHandler, getNetwork } from '@arkade-os/sdk'
import { bech32, hex } from '@scure/base'
import { schnorr } from '@noble/curves/secp256k1.js'
import { handleRails, railsMessage, beginTransfer, finishTransfer, transfer, transferMessage } from './transfer.mjs'
import { replaceDns } from './replace.mjs'
import { disabledMarker, publishHosted, replaceHosted } from './authoritative.mjs'

const DOMAIN = 'daemon.satspath.com'
const ORIGIN = 'https://' + DOMAIN
const OPERATOR = '8202bebddeb1f7442803897a85eaf3ce9254d07df0172fc3725ab5f0d097779c'
const SESSION = 'https://arkade.money/lnurl/' + 'a'.repeat(32)
const LNURL = bech32.encode('lnurl', bech32.toWords(new TextEncoder().encode(SESSION)), 200).toUpperCase()

function wallet() {
  const key = schnorr.utils.randomSecretKey()
  const params = {
    pubKey: hex.encode(schnorr.getPublicKey(key)),
    serverPubKey: OPERATOR,
    csvTimelock: '144',
  }
  const script = DefaultContractHandler.createScript(params)
  return {
    arkAddress: script.address('ark', hex.decode(OPERATOR)).encode(),
    onchainAddress: script.onchainAddress(getNetwork('bitcoin')),
    sign: (m) => ({ type: 'default', params, signature: hex.encode(schnorr.sign(m, key)) }),
  }
}

async function sha256(value) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('')
}

function makeStore(initial) {
  const db = new Map([['routes', structuredClone(initial)]])
  const storage = {
    transaction: (fn) => fn(storage),
    get: (k) => structuredClone(db.get(k)),
    put: (k, v) => db.set(k, structuredClone(v)),
    delete: (k) => db.delete(k),
    setAlarm: (v) => db.set('alarm', v),
  }
  const handle = {
    get: () => storage.get('routes'),
    railsSnapshot: () =>
      storage.transaction(async (tx) => ({
        row: await tx.get('routes'),
        pending: Boolean(await tx.get('transfer')),
      })),
    beginTransfer: (...args) => beginTransfer(storage, ...args),
  }
  return { db, storage, handle }
}

function makeEnv(limit = () => ({ success: true })) {
  return { TRANSFER_LIMIT: { limit } }
}

function makeDeps(stores, extra = {}) {
  return {
    slot: (_, name, host = DOMAIN) => stores.get(name + '@' + host).handle,
    readRoutes: (row) => row,
    arkKey: () => {},
    checkProviderBinding: () => {},
    ...extra,
  }
}

function getReq(alias, headers = {}) {
  return new Request(ORIGIN + '/api/aliases/rails?alias=' + encodeURIComponent(alias), {
    method: 'GET',
    headers,
  })
}

function postReq(payload, headers = {}) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload)
  return new Request(ORIGIN + '/api/aliases/rails', {
    method: 'POST',
    headers: {
      origin: ORIGIN,
      'content-type': 'application/json',
      'content-length': String(new TextEncoder().encode(body).length),
      ...headers,
    },
    body,
  })
}

test('GET/POST contract, validation, signatures, replay, pending state, and alias isolation', async () => {
  const aliceW = wallet()
  const bobW = wallet()
  const alice = makeStore({
    live: true,
    btcPinned: true,
    publicRegistration: true,
    domain: DOMAIN,
    name: 'alice',
    arkAddress: aliceW.arkAddress,
    onchainAddress: aliceW.onchainAddress,
    lnurl: LNURL,
  })
  const bob = makeStore({
    live: true,
    btcPinned: true,
    domain: 'satspath.com',
    name: 'bob',
    arkAddress: bobW.arkAddress,
    onchainAddress: bobW.onchainAddress,
    lnurl: LNURL,
  })
  const privateAlias = makeStore({
    live: true,
    btcPinned: true,
    publicRegistration: false,
    domain: DOMAIN,
    name: 'priv',
    arkAddress: aliceW.arkAddress,
    onchainAddress: aliceW.onchainAddress,
    lnurl: LNURL,
  })
  const arkOnly = makeStore({
    live: true,
    btcPinned: false,
    arkOnly: true,
    publicRegistration: true,
    domain: DOMAIN,
    name: 'legacy',
    arkAddress: aliceW.arkAddress,
  })
  const stores = new Map([
    ['alice@' + DOMAIN, alice],
    ['bob@satspath.com', bob],
    ['priv@' + DOMAIN, privateAlias],
    ['legacy@' + DOMAIN, arkOnly],
  ])
  let bindingChecks = 0
  let bindingError = null
  const env = makeEnv()
  const deps = makeDeps(stores, {
    checkProviderBinding: async () => {
      bindingChecks++
      if (bindingError) throw bindingError
    },
  })

  // GET eligible alias
  const initialGet = await handleRails(getReq('alice@' + DOMAIN), env, deps)
  assert.equal(initialGet.status, 200)
  assert.equal(initialGet.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await initialGet.json(), {
    alias: 'alice@' + DOMAIN,
    digest: await sha256(aliceW.arkAddress),
    revision: 0,
    rails: { ark: true, lightning: true, onchain: true },
    pending: false,
  })

  // GET rejects bad origin, bad query, bad alias, ineligible aliases
  assert.equal(
    (await handleRails(getReq('alice@' + DOMAIN, { origin: 'https://evil.example' }), env, deps)).status,
    403,
  )
  assert.equal(
    (await handleRails(new Request(ORIGIN + '/api/aliases/rails?alias=alice@' + DOMAIN + '&extra=1'), env, deps))
      .status,
    400,
  )
  assert.equal((await handleRails(getReq('chello@' + DOMAIN), env, deps)).status, 400)
  assert.equal((await handleRails(getReq('alice@example.com'), env, deps)).status, 400)
  const offline = { ...deps, slot: () => { throw Error('unavailable') } }
  assert.equal((await handleRails(getReq('alice@' + DOMAIN), env, offline)).status, 503)
  assert.equal((await handleRails(getReq('priv@' + DOMAIN), env, deps)).status, 404)
  assert.equal((await handleRails(getReq('legacy@' + DOMAIN), env, deps)).status, 404)
  assert.equal(
    (await handleRails(new Request(ORIGIN + '/api/aliases/rails', { method: 'DELETE' }), env, deps)).status,
    405,
  )

  const signPayload = async (w, alias, arkAddress, revision, rails, expires = Date.now() + 300000) => {
    const msg = await railsMessage(alias, arkAddress, revision, rails, expires)
    return { alias, revision, rails, expires, owner: w.sign(msg) }
  }

  // Exact message vector matches specification
  const sampleExpires = Date.now() + 300000
  const sampleRails = { ark: false, lightning: false, onchain: true }
  const expectedMsg = new Uint8Array(
    await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(
        JSON.stringify([
          'SatsPath/daemon.satspath.com/mainnet/rails/v1',
          'alice@' + DOMAIN,
          aliceW.arkAddress,
          0,
          false,
          false,
          true,
          sampleExpires,
        ]),
      ),
    ),
  )
  assert.deepEqual(await railsMessage('alice@' + DOMAIN, aliceW.arkAddress, 0, sampleRails, sampleExpires), expectedMsg)

  // POST checks: origin, content-type, content-length, oversized body, rate limit, bad payload
  const valid = await signPayload(aliceW, 'alice@' + DOMAIN, aliceW.arkAddress, 0, sampleRails)
  assert.equal((await handleRails(postReq(valid, { origin: 'https://satspath.com' }), env, deps)).status, 400)
  assert.equal((await handleRails(postReq(valid, { 'content-type': 'text/plain' }), env, deps)).status, 400)
  assert.equal((await handleRails(postReq(valid, { 'content-length': '9000' }), env, deps)).status, 400)
  assert.equal((await handleRails(postReq(valid, { 'content-length': 'notanumber' }), env, deps)).status, 400)
  const huge = JSON.stringify({ ...valid, extra: 'x'.repeat(9000) })
  assert.equal((await handleRails(postReq(huge, { 'content-length': '10' }), env, deps)).status, 400)
  assert.equal(
    (
      await handleRails(
        postReq(valid),
        makeEnv(() => ({ success: false })),
        deps,
      )
    ).status,
    429,
  )
  assert.equal((await handleRails(postReq({ ...valid, extra: 1 }), env, deps)).status, 400)
  assert.equal(
    (await handleRails(postReq({ ...valid, rails: { ark: false, lightning: false, onchain: false } }), env, deps))
      .status,
    400,
  )
  assert.equal(
    (await handleRails(postReq({ ...valid, rails: { ark: 1, lightning: false, onchain: true } }), env, deps)).status,
    400,
  )
  assert.equal((await handleRails(postReq({ ...valid, expires: Date.now() - 1000 }), env, deps)).status, 400)
  assert.equal((await handleRails(postReq({ ...valid, expires: Date.now() + 360000 }), env, deps)).status, 400)
  const tooFarSigned = await signPayload(
    aliceW,
    'alice@' + DOMAIN,
    aliceW.arkAddress,
    0,
    sampleRails,
    Date.now() + 360000,
  )
  assert.equal((await handleRails(postReq(tooFarSigned), env, deps)).status, 400)
  assert.equal((await handleRails(postReq({ ...valid, alias: 'priv@' + DOMAIN }), env, deps)).status, 409)
  assert.equal((await handleRails(postReq({ ...valid, alias: 'legacy@' + DOMAIN }), env, deps)).status, 409)

  // Signature / tampering -> 403; stale revision -> 409
  assert.equal(
    (await handleRails(postReq({ ...valid, rails: { ark: true, lightning: false, onchain: true } }), env, deps)).status,
    403,
  )
  assert.equal((await handleRails(postReq({ ...valid, expires: valid.expires + 1 }), env, deps)).status, 403)
  assert.equal((await handleRails(postReq({ ...valid, revision: 1 }), env, deps)).status, 409)
  assert.equal((await handleRails(postReq({ ...valid, owner: bobW.sign(expectedMsg) }), env, deps)).status, 403)

  // Disable Ark + LN (disabling LN must NOT call provider binding check)
  const accepted = await handleRails(postReq(valid), env, deps)
  assert.equal(accepted.status, 202)
  assert.deepEqual(await accepted.json(), { status: 'accepted', alias: 'alice@' + DOMAIN, revision: 1 })
  assert.equal(bindingChecks, 0)

  // GET returns active state + pending: true until published
  const pendingGet = await (await handleRails(getReq('alice@' + DOMAIN), env, deps)).json()
  assert.deepEqual(pendingGet, {
    alias: 'alice@' + DOMAIN,
    digest: await sha256(aliceW.arkAddress),
    revision: 0,
    rails: { ark: true, lightning: true, onchain: true },
    pending: true,
  })

  // Replay while pending returns 409
  assert.equal((await handleRails(postReq(valid), env, deps)).status, 409)

  // Bob is completely unaffected
  const bobGet = await (await handleRails(getReq('bob@satspath.com'), env, deps)).json()
  assert.deepEqual(bobGet.rails, { ark: true, lightning: true, onchain: true })
  assert.equal(bobGet.pending, false)

  // Finish publication
  await finishTransfer(
    alice.storage,
    () => {},
    () => {},
  )
  const afterGet = await (await handleRails(getReq('alice@' + DOMAIN), env, deps)).json()
  assert.deepEqual(afterGet, {
    alias: 'alice@' + DOMAIN,
    digest: await sha256(aliceW.arkAddress),
    revision: 1,
    rails: { ark: false, lightning: false, onchain: true },
    pending: false,
  })

  // Replay after completion returns 409 (stale revision)
  assert.equal((await handleRails(postReq(valid), env, deps)).status, 409)

  // Reactivating LN must revalidate provider binding
  const enableLn = await signPayload(aliceW, 'alice@' + DOMAIN, aliceW.arkAddress, 1, {
    ark: false,
    lightning: true,
    onchain: true,
  })
  bindingError = Error('provider_timeout')
  assert.equal((await handleRails(postReq(enableLn), env, deps)).status, 503)
  assert.equal((await alice.handle.railsSnapshot()).pending, false)
  bindingError = Error('conflict')
  assert.equal((await handleRails(postReq(enableLn), env, deps)).status, 409)
  assert.equal((await alice.handle.railsSnapshot()).pending, false)
  bindingError = null
  const okEnable = await handleRails(postReq(enableLn), env, deps)
  assert.equal(okEnable.status, 202)
  assert.equal(bindingChecks, 3)
  assert.deepEqual(await okEnable.json(), { status: 'accepted', alias: 'alice@' + DOMAIN, revision: 2 })
  await finishTransfer(
    alice.storage,
    () => {},
    () => {},
  )

  // Wallet transfer preserves rails and increments revision
  const offer = {
    alias: 'alice@' + DOMAIN,
    arkAddress: bobW.arkAddress,
    onchainAddress: bobW.onchainAddress,
    lnurl: LNURL,
    expires: Date.now() + 300000,
  }
  offer.receiver = offer.boarding = bobW.sign(await transferMessage(offer))
  const ownerProof = aliceW.sign(await transferMessage(offer, aliceW.arkAddress, 2))
  const xferRes = await transfer(
    new Request(ORIGIN + '/api/aliases/transfer', {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        'content-type': 'application/json',
        'content-length': String(JSON.stringify({ offer, owner: ownerProof, revision: 2 }).length),
      },
      body: JSON.stringify({ offer, owner: ownerProof, revision: 2 }),
    }),
    env,
    deps,
  )
  assert.equal(xferRes.status, 202)
  await finishTransfer(
    alice.storage,
    () => {},
    () => {},
  )
  const afterTransfer = await (await handleRails(getReq('alice@' + DOMAIN), env, deps)).json()
  assert.deepEqual(afterTransfer, {
    alias: 'alice@' + DOMAIN,
    digest: await sha256(bobW.arkAddress),
    revision: 3,
    rails: { ark: false, lightning: true, onchain: true },
    pending: false,
  })
})

test('Cloudflare replaceDns uses deterministic non-payable markers, supports retry and reactivation, rejects unrelated TXT', async () => {
  const arkAddr = 'ark1' + 'a'.repeat(110)
  const btcAddr = 'bc1p' + 'b'.repeat(58)
  const arkMarker = await disabledMarker('ark', arkAddr)
  const btcMarker = await disabledMarker('btc', btcAddr)
  assert.ok(!arkMarker.startsWith('bitcoin:'))
  assert.ok(!btcMarker.startsWith('bitcoin:'))
  assert.equal(arkMarker, 'satspath-rail-disabled=v1;rail=ark;sha256=' + (await sha256(arkAddr)))
  assert.equal(btcMarker, 'satspath-rail-disabled=v1;rail=btc;sha256=' + (await sha256(btcAddr)))

  const records = new Map([
    [
      'alice.user._bitcoin-payment.satspath.com',
      { id: '1'.repeat(32), type: 'TXT', content: '"bitcoin:?ark=' + arkAddr + '"' },
    ],
    [
      'alice.user._bitcoin-payment.btc.satspath.com',
      { id: '2'.repeat(32), type: 'TXT', content: '"bitcoin:' + btcAddr + '"' },
    ],
  ])
  let batches = 0
  const cf = {
    isExact: (row, raw, quoted) => row.type === 'TXT' && (row.content === raw || row.content === quoted),
    listRecords: async (_, name) => (records.has(name) ? [records.get(name)] : []),
    request: async (_, init) => {
      batches++
      const { patches } = JSON.parse(init.body)
      for (const p of patches) records.set(p.name, { id: p.id, type: 'TXT', content: p.content })
      return { res: { ok: true }, data: { success: true, result: { patches } } }
    },
  }
  const base = {
    name: 'alice',
    domain: 'satspath.com',
    arkAddress: arkAddr,
    onchainAddress: btcAddr,
    rails: { ark: true, lightning: true, onchain: true },
  }
  const arkOff = { ...base, rails: { ark: false, lightning: false, onchain: true } }
  await replaceDns({ DNS_ZONE_ID: 'z'.repeat(32), DNS_TOKEN: 'tok' }, base, arkOff, cf)
  assert.equal(batches, 1)
  assert.equal(records.get('alice.user._bitcoin-payment.satspath.com').content, JSON.stringify(arkMarker))
  assert.equal(records.get('alice.user._bitcoin-payment.btc.satspath.com').content, '"bitcoin:' + btcAddr + '"')

  // Retry is idempotent (no new batch)
  await replaceDns({ DNS_ZONE_ID: 'z'.repeat(32), DNS_TOKEN: 'tok' }, base, arkOff, cf)
  assert.equal(batches, 1)

  // Reactivate Ark
  await replaceDns({ DNS_ZONE_ID: 'z'.repeat(32), DNS_TOKEN: 'tok' }, arkOff, base, cf)
  assert.equal(batches, 2)
  assert.equal(records.get('alice.user._bitcoin-payment.satspath.com').content, '"bitcoin:?ark=' + arkAddr + '"')

  // Reject unrelated TXT record without modifying it
  records.set('alice.user._bitcoin-payment.satspath.com', {
    id: '1'.repeat(32),
    type: 'TXT',
    content: JSON.stringify(await disabledMarker('ark', 'ark1' + 'c'.repeat(110))),
  })
  await assert.rejects(replaceDns({ DNS_ZONE_ID: 'z'.repeat(32), DNS_TOKEN: 'tok' }, arkOff, base, cf), /unrelated DNS/)
  assert.equal(batches, 2)
})

test('authoritative replaceHosted enables before disabling, supports partial failure retry, and rejects missing disabled receipt', async () => {
  const arkAddr = 'ark1' + 'd'.repeat(110)
  const btcAddr = 'bc1p' + 'e'.repeat(58)
  const arkMarker = await disabledMarker('ark', arkAddr)
  const btcMarker = await disabledMarker('btc', btcAddr)
  const state = new Map([
    ['ark', 'bitcoin:?ark=' + arkAddr],
    ['btc', btcMarker],
  ])
  const calls = []
  let failArkWrite = true
  const env = {
    DNS_PUBLISHER: 'authoritative',
    DNS_AUTHORITY: {
      publish: async ({ name, host, rail, address, checkOnly, previous, enabled = true, previousEnabled = true }) => {
        calls.push({ rail, checkOnly, enabled })
        const fqdn = name + '.user._bitcoin-payment.' + (rail === 'btc' ? 'btc.' : '') + host
        const target = enabled
          ? (rail === 'btc' ? 'bitcoin:' : 'bitcoin:?ark=') + address
          : await disabledMarker(rail, address)
        const prev = previous
          ? previousEnabled
            ? (rail === 'btc' ? 'bitcoin:' : 'bitcoin:?ark=') + previous
            : await disabledMarker(rail, previous)
          : null
        const cur = state.get(rail)
        if (cur !== target && cur !== prev) return { status: 'conflict' }
        if (!checkOnly && rail === 'ark' && !enabled && failArkWrite) {
          failArkWrite = false
          throw Error('transient')
        }
        if (!checkOnly && cur !== target) state.set(rail, target)
        return {
          status: 'ok',
          fqdn,
          exists: true,
          created: false,
          address,
          ...(enabled ? {} : { enabled: false, marker: target }),
        }
      },
    },
  }
  const arkOnly = {
    name: 'alice',
    domain: 'satspath.com',
    arkAddress: arkAddr,
    onchainAddress: btcAddr,
    rails: { ark: true, lightning: false, onchain: false },
  }
  const btcOnly = { ...arkOnly, rails: { ark: false, lightning: false, onchain: true } }

  // Ark-only -> BTC-only fails mid-way on Ark disable AFTER BTC is already enabled
  await assert.rejects(replaceHosted(env, arkOnly, btcOnly), /transient/)
  assert.equal(calls.length, 4)
  // Preflight checks run in parallel; ark awaits disabledMarker before invoking publish.
  assert.deepEqual(
    calls.slice(0, 2).sort((a, b) => a.rail.localeCompare(b.rail)),
    [
      { rail: 'ark', checkOnly: true, enabled: false },
      { rail: 'btc', checkOnly: true, enabled: true },
    ],
  )
  assert.deepEqual(calls.slice(2), [
    { rail: 'btc', checkOnly: false, enabled: true },
    { rail: 'ark', checkOnly: false, enabled: false },
  ])
  assert.equal(state.get('btc'), 'bitcoin:' + btcAddr)
  assert.equal(state.get('ark'), 'bitcoin:?ark=' + arkAddr)

  // Retry finishes disabling Ark without losing BTC
  await replaceHosted(env, arkOnly, btcOnly)
  assert.equal(state.get('btc'), 'bitcoin:' + btcAddr)
  assert.equal(state.get('ark'), arkMarker)

  // Idempotent retry
  await replaceHosted(env, arkOnly, btcOnly)
  assert.equal(state.get('ark'), arkMarker)

  // Reactivate Ark (from BTC-only -> Ark+BTC)
  const both = { ...arkOnly, rails: { ark: true, lightning: false, onchain: true } }
  await replaceHosted(env, btcOnly, both)
  assert.equal(state.get('ark'), 'bitcoin:?ark=' + arkAddr)
  assert.equal(state.get('btc'), 'bitcoin:' + btcAddr)

  // Rejects authority that ignores enabled: false
  const badEnv = {
    DNS_AUTHORITY: {
      publish: async ({ name, host, address }) => ({
        status: 'ok',
        fqdn: name + '.user._bitcoin-payment.' + host,
        exists: true,
        address,
      }),
    },
  }
  await assert.rejects(
    publishHosted(badEnv, 'alice', 'satspath.com', arkAddr, false, false, true, arkAddr, false, true),
    /unavailable/,
  )
})

test('Cloudflare replaceDns handles hosted Lightning profile commitments, migrations, eligibility, and malformed hashes', async () => {
  const arkA = 'ark1' + 'a'.repeat(110)
  const arkB = 'ark1' + 'b'.repeat(110)
  const btcA = 'bc1p' + 'c'.repeat(58)
  const btcB = 'bc1p' + 'd'.repeat(58)
  const hash1 = '1'.repeat(64)
  const hash2 = '2'.repeat(64)
  const commit1 = 'bitcoin:?sp-profile-hash=' + hash1
  const commit2 = 'bitcoin:?sp-profile-hash=' + hash2
  const arkMarkerA = await disabledMarker('ark', arkA)
  const arkMarkerB = await disabledMarker('ark', arkB)
  const btcMarkerB = await disabledMarker('btc', btcB)
  const signed = (h) => JSON.stringify({ profile: { nonce: h.slice(0, 32) }, signature: '00'.repeat(64) })

  const fqdnArk = 'alice.user._bitcoin-payment.daemon.satspath.com'
  const fqdnBtc = 'alice.user._bitcoin-payment.btc.daemon.satspath.com'
  const records = new Map([
    [fqdnArk, { id: '1'.repeat(32), type: 'TXT', content: '"bitcoin:?ark=' + arkA + '"' }],
    [fqdnBtc, { id: '2'.repeat(32), type: 'TXT', content: '"bitcoin:' + btcA + '"' }],
  ])
  let listCalls = 0
  let batches = 0
  const cf = {
    isExact: (row, raw, quoted) => row.type === 'TXT' && (row.content === raw || row.content === quoted),
    listRecords: async (_, name) => {
      listCalls++
      return records.has(name) ? [records.get(name)] : []
    },
    request: async (_, init) => {
      batches++
      const { patches } = JSON.parse(init.body)
      for (const p of patches) records.set(p.name, { id: p.id, type: 'TXT', content: p.content })
      return { res: { ok: true }, data: { success: true, result: { patches } } }
    },
  }
  const env = { DNS_ZONE_ID: 'z'.repeat(32), DNS_TOKEN: 'tok' }
  const active = {
    live: true,
    btcPinned: true,
    publicRegistration: true,
    domain: 'daemon.satspath.com',
    name: 'alice',
    arkAddress: arkA,
    onchainAddress: btcA,
    lnurl: LNURL,
    rails: { ark: true, lightning: true, onchain: true },
  }
  const prof1 = {
    ...active,
    rails: { ark: false, lightning: true, onchain: true },
    lnProfile: { hash: hash1, signed: signed(hash1) },
  }
  const prof2 = { ...prof1, lnProfile: { hash: hash2, signed: signed(hash2) } }
  const transferred = { ...prof2, arkAddress: arkB, onchainAddress: btcB }

  // Ark enabled -> disabled with eligible hosted LN profile
  await replaceDns(env, active, prof1, cf)
  assert.equal(batches, 1)
  assert.equal(records.get(fqdnArk).content, JSON.stringify(commit1))
  assert.equal(records.get(fqdnBtc).content, '"bitcoin:' + btcA + '"')

  // Idempotent retry sends no batch
  await replaceDns(env, active, prof1, cf)
  assert.equal(batches, 1)

  // New revision updates commitment hash
  await replaceDns(env, prof1, prof2, cf)
  assert.equal(batches, 2)
  assert.equal(records.get(fqdnArk).content, JSON.stringify(commit2))

  // Transfer while disabled updates commitment and BTC address
  await replaceDns(env, prof2, transferred, cf)
  assert.equal(batches, 3)
  assert.equal(records.get(fqdnArk).content, JSON.stringify(commit2))
  assert.equal(records.get(fqdnBtc).content, '"bitcoin:' + btcB + '"')

  // Unrelated profile hash fails without clobbering
  records.set(fqdnArk, {
    id: '1'.repeat(32),
    type: 'TXT',
    content: JSON.stringify('bitcoin:?sp-profile-hash=' + 'f'.repeat(64)),
  })
  await assert.rejects(replaceDns(env, transferred, active, cf), /unrelated DNS/)
  assert.equal(batches, 3)
  records.set(fqdnArk, { id: '1'.repeat(32), type: 'TXT', content: JSON.stringify(commit2) })

  // Disable both rails (even with stale lnProfile spread) writes markers, never profile hash
  const bothOff = { ...transferred, rails: { ark: false, lightning: false, onchain: false } }
  await replaceDns(env, transferred, bothOff, cf)
  assert.equal(batches, 4)
  assert.equal(records.get(fqdnArk).content, JSON.stringify(arkMarkerB))
  assert.equal(records.get(fqdnBtc).content, JSON.stringify(btcMarkerB))

  // Migrate from legacy disabled marker back to profile commitment
  const noProfMarker = { ...active, rails: { ark: false, lightning: true, onchain: true } }
  records.set(fqdnArk, { id: '1'.repeat(32), type: 'TXT', content: JSON.stringify(arkMarkerA) })
  records.set(fqdnBtc, { id: '2'.repeat(32), type: 'TXT', content: '"bitcoin:' + btcA + '"' })
  await replaceDns(env, noProfMarker, prof1, cf)
  assert.equal(batches, 5)
  assert.equal(records.get(fqdnArk).content, JSON.stringify(commit1))

  // Reenable Ark replaces commitment with Ark URI (even with stale lnProfile spread)
  const arkBackOn = { ...prof1, rails: { ark: true, lightning: true, onchain: true } }
  await replaceDns(env, prof1, arkBackOn, cf)
  assert.equal(batches, 6)
  assert.equal(records.get(fqdnArk).content, '"bitcoin:?ark=' + arkA + '"')

  // Malformed lnProfile fails closed before any DNS read
  const beforeLists = listCalls
  for (const bad of [
    null,
    'bad',
    { hash: 'A'.repeat(64), signed: '{}' },
    { hash: 'a'.repeat(63), signed: '{}' },
    { hash: 'a'.repeat(64) + '\n', signed: '{}' },
    { hash: 'g'.repeat(64), signed: '{}' },
    { hash: hash1, signed: 123 },
  ]) {
    await assert.rejects(replaceDns(env, active, { ...prof1, lnProfile: bad }, cf), /conflict/)
  }
  assert.equal(listCalls, beforeLists)

  // Name/domain mismatch fails closed before any DNS read
  await assert.rejects(replaceDns(env, active, { ...prof1, name: 'other' }, cf), /conflict/)
  assert.equal(listCalls, beforeLists)

  // Founder alias on satspath.com without publicRegistration is eligible
  const founderRecords = new Map([
    [
      'alice.user._bitcoin-payment.satspath.com',
      { id: '3'.repeat(32), type: 'TXT', content: '"bitcoin:?ark=' + arkA + '"' },
    ],
    [
      'alice.user._bitcoin-payment.btc.satspath.com',
      { id: '4'.repeat(32), type: 'TXT', content: '"bitcoin:' + btcA + '"' },
    ],
  ])
  const founderCf = {
    ...cf,
    listRecords: async (_, name) => (founderRecords.has(name) ? [founderRecords.get(name)] : []),
    request: async (_, init) => {
      const { patches } = JSON.parse(init.body)
      for (const p of patches) founderRecords.set(p.name, { id: p.id, type: 'TXT', content: p.content })
      return { res: { ok: true }, data: { success: true, result: { patches } } }
    },
  }
  const founderBase = { ...active, domain: 'satspath.com', publicRegistration: false }
  const founderProf = {
    ...founderBase,
    rails: { ark: false, lightning: true, onchain: true },
    lnProfile: { hash: hash1, signed: signed(hash1) },
  }
  await replaceDns(env, founderBase, founderProf, founderCf)
  assert.equal(founderRecords.get('alice.user._bitcoin-payment.satspath.com').content, JSON.stringify(commit1))

  // Ineligible configurations never publish a profile hash
  const ineligible = [
    { ...prof1, rails: { ark: false, lightning: false, onchain: true } },
    { ...prof1, lightningAddress: 'alice@other.net' },
    { ...prof1, bolt12: 'lno1zcssy7d7vel0nh9m4326qc54e6rskpczn07dktww9rv4nu5ptvt0s9uc' },
    { ...prof1, btcPinned: false },
    { ...prof1, live: false },
    { ...prof1, lnurl: '' },
    { ...prof1, publicRegistration: false },
    { ...prof1, domain: 'other.example' },
    { ...prof1, name: 'Alice' },
    { ...prof1, name: 'chello' },
    { ...prof1, name: 'mutinynet-ark' },
    { ...prof1, name: 'signet-onchain' },
  ]
  for (const row of ineligible) {
    const arkName = row.name + '.user._bitcoin-payment.' + row.domain
    const btcName = row.name + '.user._bitcoin-payment.btc.' + row.domain
    const local = new Map([
      [arkName, { id: '5'.repeat(32), type: 'TXT', content: '"bitcoin:?ark=' + arkA + '"' }],
      [btcName, { id: '6'.repeat(32), type: 'TXT', content: '"bitcoin:' + btcA + '"' }],
    ])
    const localCf = {
      ...cf,
      listRecords: async (_, name) => (local.has(name) ? [local.get(name)] : []),
      request: async (_, init) => {
        const { patches } = JSON.parse(init.body)
        for (const p of patches) local.set(p.name, { id: p.id, type: 'TXT', content: p.content })
        return { res: { ok: true }, data: { success: true, result: { patches } } }
      },
    }
    await replaceDns(
      env,
      { ...row, lnProfile: undefined, rails: { ark: true, lightning: true, onchain: true } },
      row,
      localCf,
    )
    assert.equal(local.get(arkName).content, JSON.stringify(arkMarkerA))
    assert.equal(local.get(btcName).content, '"bitcoin:' + btcA + '"')
  }
})

test('authoritative replaceHosted supports profileHash lifecycle, migration, partial retry, and receipt checks', async () => {
  const arkA = 'ark1' + 'e'.repeat(110)
  const arkB = 'ark1' + 'f'.repeat(110)
  const btcA = 'bc1p' + '1'.repeat(58)
  const btcB = 'bc1p' + '2'.repeat(58)
  const hash1 = 'a'.repeat(64)
  const hash2 = 'b'.repeat(64)
  const commit1 = 'bitcoin:?sp-profile-hash=' + hash1
  const commit2 = 'bitcoin:?sp-profile-hash=' + hash2
  const arkMarkerA = await disabledMarker('ark', arkA)

  const state = new Map([
    ['ark', 'bitcoin:?ark=' + arkA],
    ['btc', 'bitcoin:' + btcA],
  ])
  const calls = []
  let failNextArkWrite = false
  const env = {
    DNS_PUBLISHER: 'authoritative',
    DNS_AUTHORITY: {
      publish: async ({
        name,
        host,
        rail,
        address,
        checkOnly,
        previous,
        enabled = true,
        previousEnabled = true,
        profileHash = null,
        previousProfileHash = null,
      }) => {
        calls.push({ rail, checkOnly, enabled, previousEnabled, profileHash, previousProfileHash })
        const fqdn = name + '.user._bitcoin-payment.' + (rail === 'btc' ? 'btc.' : '') + host
        const target = enabled
          ? (rail === 'btc' ? 'bitcoin:' : 'bitcoin:?ark=') + address
          : profileHash !== null
            ? 'bitcoin:?sp-profile-hash=' + profileHash
            : await disabledMarker(rail, address)
        const prev = previous
          ? previousEnabled
            ? (rail === 'btc' ? 'bitcoin:' : 'bitcoin:?ark=') + previous
            : previousProfileHash !== null
              ? 'bitcoin:?sp-profile-hash=' + previousProfileHash
              : await disabledMarker(rail, previous)
          : null
        const cur = state.get(rail)
        if (cur !== target && cur !== prev) return { status: 'conflict' }
        if (!checkOnly && rail === 'ark' && failNextArkWrite) {
          failNextArkWrite = false
          throw Error('transient')
        }
        if (!checkOnly && cur !== target) state.set(rail, target)
        return {
          status: 'ok',
          fqdn,
          exists: true,
          created: false,
          address,
          ...(enabled ? {} : { enabled: false, marker: target }),
        }
      },
    },
  }
  const active = {
    live: true,
    btcPinned: true,
    publicRegistration: true,
    domain: 'daemon.satspath.com',
    name: 'alice',
    arkAddress: arkA,
    onchainAddress: btcA,
    lnurl: LNURL,
    rails: { ark: true, lightning: true, onchain: true },
  }
  const prof1 = {
    ...active,
    rails: { ark: false, lightning: true, onchain: true },
    lnProfile: { hash: hash1, signed: '{}' },
  }
  const prof2 = { ...prof1, arkAddress: arkB, onchainAddress: btcB, lnProfile: { hash: hash2, signed: '{}' } }

  // Partial failure retry when switching active -> profile commitment
  failNextArkWrite = true
  await assert.rejects(replaceHosted(env, active, prof1), /transient/)
  assert.equal(state.get('ark'), 'bitcoin:?ark=' + arkA)
  await replaceHosted(env, active, prof1)
  assert.equal(state.get('ark'), commit1)
  assert.equal(state.get('btc'), 'bitcoin:' + btcA)
  assert.ok(
    calls.filter((c) => c.rail === 'btc').every((c) => c.profileHash === null && c.previousProfileHash === null),
  )

  // Transfer + new profile hash passes both profileHash and previousProfileHash
  calls.length = 0
  await replaceHosted(env, prof1, prof2)
  assert.equal(state.get('ark'), commit2)
  assert.equal(state.get('btc'), 'bitcoin:' + btcB)
  assert.deepEqual(
    calls
      .filter((c) => c.rail === 'ark')
      .map((c) => ({ checkOnly: c.checkOnly, p: c.profileHash, prev: c.previousProfileHash })),
    [
      { checkOnly: true, p: hash2, prev: hash1 },
      { checkOnly: false, p: hash2, prev: hash1 },
    ],
  )

  // Idempotent retry
  await replaceHosted(env, prof1, prof2)
  assert.equal(state.get('ark'), commit2)

  // Reactivate Ark clears profile commitment
  const backOn = { ...active, arkAddress: arkB, onchainAddress: btcB }
  await replaceHosted(env, prof2, backOn)
  assert.equal(state.get('ark'), 'bitcoin:?ark=' + arkB)

  // Migrate legacy marker -> profile commitment
  state.set('ark', arkMarkerA)
  state.set('btc', 'bitcoin:' + btcA)
  const legacyOff = { ...active, rails: { ark: false, lightning: false, onchain: true } }
  await replaceHosted(env, legacyOff, prof1)
  assert.equal(state.get('ark'), commit1)

  // Disable LN reverts commitment -> legacy marker
  await replaceHosted(env, prof1, legacyOff)
  assert.equal(state.get('ark'), arkMarkerA)

  // Malformed hash rejects before any RPC call
  calls.length = 0
  await assert.rejects(replaceHosted(env, active, { ...prof1, lnProfile: { hash: 'bad' } }), /conflict/)
  assert.equal(calls.length, 0)

  // Ineligible row never sends profileHash
  calls.length = 0
  state.set('ark', 'bitcoin:?ark=' + arkA)
  await replaceHosted(env, active, { ...prof1, bolt12: 'lno1zcssy7d7vel0nh9m4326qc54e6rskpczn07dktww9rv4nu5ptvt0s9uc' })
  assert.ok(calls.every((c) => c.profileHash === null && c.previousProfileHash === null))
  assert.equal(state.get('ark'), arkMarkerA)
})

test('rails v2 Blink lightningAddress, GET privacy, BOLT12 lock, provider binding, and missing Content-Length', async () => {
  const aliceW = wallet()
  const bobW = wallet()
  const BOLT12 = 'lno1zcssy7d7vel0nh9m4326qc54e6rskpczn07dktww9rv4nu5ptvt0s9uc'
  const alice = makeStore({
    live: true,
    btcPinned: true,
    publicRegistration: true,
    domain: DOMAIN,
    name: 'alice',
    arkAddress: aliceW.arkAddress,
    onchainAddress: aliceW.onchainAddress,
    lnurl: LNURL,
  })
  const b12 = makeStore({
    live: true,
    btcPinned: true,
    publicRegistration: true,
    domain: DOMAIN,
    name: 'offer',
    arkAddress: bobW.arkAddress,
    onchainAddress: bobW.onchainAddress,
    lnurl: LNURL,
    bolt12: BOLT12,
  })
  const stores = new Map([
    ['alice@' + DOMAIN, alice],
    ['offer@' + DOMAIN, b12],
  ])
  const checkedDestinations = []
  let providerOverride = {}
  let bindingError = null
  let readRoutesOverride = null
  const env = makeEnv()
  const deps = makeDeps(stores, {
    readRoutes: (row, host) => (readRoutesOverride ? readRoutesOverride(row, host) : row),
    checkProviderBinding: async (row) => {
      checkedDestinations.push(row.lightningAddress ?? null)
      if (bindingError) throw bindingError
      return {
        tag: 'payRequest', minSendable: 1000, maxSendable: 5000000,
        callback: 'https://lnurl.blink.sv/lnurlp/demo/fixture/pay',
        metadata: JSON.stringify([['text/plain', 'Test'], ['text/identifier', row.lightningAddress]]),
        ...providerOverride,
      }
    },
  })

  const signV1 = async (w, alias, arkAddress, revision, rails, expires = Date.now() + 300000) => {
    const msg = await railsMessage(alias, arkAddress, revision, rails, expires)
    return { alias, revision, rails, expires, owner: w.sign(msg) }
  }
  const signV2 = async (w, alias, arkAddress, revision, rails, lightningAddress, expires = Date.now() + 300000) => {
    const msg = await railsMessage(alias, arkAddress, revision, rails, expires, lightningAddress)
    return { alias, revision, rails, expires, lightningAddress, owner: w.sign(msg) }
  }

  // Exact v2 message vector (both string and null)
  const sampleExpires = Date.now() + 300000
  const lnOnly = { ark: false, lightning: true, onchain: false }
  for (const dest of ['alice@blink.sv', null]) {
    const expected = new Uint8Array(
      await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(
          JSON.stringify([
            'SatsPath/daemon.satspath.com/mainnet/rails/v2',
            'alice@' + DOMAIN,
            aliceW.arkAddress,
            0,
            false,
            true,
            false,
            dest,
            sampleExpires,
          ]),
        ),
      ),
    )
    assert.deepEqual(
      await railsMessage('alice@' + DOMAIN, aliceW.arkAddress, 0, lnOnly, sampleExpires, dest),
      expected,
    )
  }

  // Missing Content-Length rejected on legacy transfer endpoint
  const noLenTransfer = new Request(ORIGIN + '/api/aliases/transfer', {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal((await transfer(noLenTransfer, env, deps)).status, 400)

  // Reject invalid Blink addresses and rails.lightning: false even under permissive mock readRoutes
  const badAddresses = [
    '',
    'alice@example.com',
    'alice@sub.blink.sv',
    'alice@evilblink.sv',
    'alice@blink.sv.evil.com',
    'alice@BLINK.SV',
    'Alice@blink.sv',
    '@blink.sv',
    ' alice@blink.sv',
    'alice@blink.sv ',
    'alice @blink.sv',
    'alice@ blink.sv',
    'a@b@blink.sv',
    '.@blink.sv',
    '..@blink.sv',
    'a'.repeat(65) + '@blink.sv',
    'alice\n@blink.sv',
    123,
    {},
    [],
    false,
  ]
  for (const bad of badAddresses) {
    const req = postReq(await signV2(aliceW, 'alice@' + DOMAIN, aliceW.arkAddress, 0, lnOnly, bad))
    assert.equal((await handleRails(req, env, deps)).status, 400, `expected 400 for ${JSON.stringify(bad)}`)
  }
  const lnOff = { ark: true, lightning: false, onchain: false }
  assert.equal(
    (await handleRails(postReq(await signV2(aliceW, 'alice@' + DOMAIN, aliceW.arkAddress, 0, lnOff, 'alice@blink.sv')), env, deps)).status,
    400,
  )
  assert.equal(
    (await handleRails(postReq(await signV2(aliceW, 'alice@' + DOMAIN, aliceW.arkAddress, 0, lnOff, null)), env, deps)).status,
    400,
  )

  // Swapped v1/v2 signatures and malicious destination substitution -> 403
  const v1Base = await signV1(aliceW, 'alice@' + DOMAIN, aliceW.arkAddress, 0, lnOnly)
  const v2Blink = await signV2(aliceW, 'alice@' + DOMAIN, aliceW.arkAddress, 0, lnOnly, 'alice@blink.sv')
  assert.equal((await handleRails(postReq({ ...v1Base, lightningAddress: 'alice@blink.sv' }), env, deps)).status, 403)
  assert.equal((await handleRails(postReq({ ...v1Base, lightningAddress: null }), env, deps)).status, 403)
  const { lightningAddress: _, ...v2WithoutField } = v2Blink
  assert.equal((await handleRails(postReq(v2WithoutField), env, deps)).status, 403)
  assert.equal((await handleRails(postReq({ ...v2Blink, lightningAddress: 'mallory@blink.sv' }), env, deps)).status, 403)
  assert.equal((await handleRails(postReq({ ...v2Blink, lightningAddress: null }), env, deps)).status, 403)

  // readRoutes rejection / normalization mismatch on modified candidate -> 400
  readRoutesOverride = (row) => (row.lightningAddress ? null : row)
  assert.equal((await handleRails(postReq(v2Blink), env, deps)).status, 400)
  readRoutesOverride = (row) => (row.lightningAddress ? { ...row, lightningAddress: 'other@blink.sv' } : row)
  assert.equal((await handleRails(postReq(v2Blink), env, deps)).status, 400)
  readRoutesOverride = null

  // Provider binding failure prevents queuing change
  bindingError = Error('conflict')
  assert.equal((await handleRails(postReq(v2Blink), env, deps)).status, 409)
  assert.equal((await alice.handle.railsSnapshot()).pending, false)
  bindingError = Error('timeout')
  assert.equal((await handleRails(postReq(v2Blink), env, deps)).status, 503)
  assert.equal((await alice.handle.railsSnapshot()).pending, false)
  bindingError = null

  for (const invalid of [
    { metadata: '[["text/plain","Only description"]]' },
    { callback: 'https://lnurl.blink.sv/lnurlp/test?extra=1' },
  ]) {
    providerOverride = invalid
    assert.equal((await handleRails(postReq(v2Blink), env, deps)).status, 503)
    assert.equal((await alice.handle.railsSnapshot()).pending, false)
  }
  providerOverride = {}

  // Missing Content-Length allowed on handleRails POST (HTTP/2); oversize stream still rejected
  const validNoLenBody = JSON.stringify(v2Blink)
  const noLenPost = new Request(ORIGIN + '/api/aliases/rails', {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: validNoLenBody,
  })
  assert.equal(noLenPost.headers.get('content-length'), null)
  const oversizedStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"a":"' + 'x'.repeat(5000)))
      controller.enqueue(new TextEncoder().encode('y'.repeat(4000) + '"}'))
      controller.close()
    },
  })
  const oversizeNoLen = new Request(ORIGIN + '/api/aliases/rails', {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: oversizedStream,
    duplex: 'half',
  })
  assert.equal(oversizeNoLen.headers.get('content-length'), null)
  assert.equal((await handleRails(oversizeNoLen, env, deps)).status, 400)

  // Accept Blink destination with Ark+onchain off, verify prior not mutated and pending state
  const priorBefore = alice.db.get('routes')
  checkedDestinations.length = 0
  const setBlinkRes = await handleRails(noLenPost, env, deps)
  assert.equal(setBlinkRes.status, 202)
  assert.deepEqual(await setBlinkRes.json(), { status: 'accepted', alias: 'alice@' + DOMAIN, revision: 1 })
  assert.deepEqual(checkedDestinations, ['alice@blink.sv'])
  assert.equal(priorBefore.lightningAddress, undefined)
  assert.equal(alice.db.get('routes').lightningAddress, undefined)
  const pendingBlinkGet = await (await handleRails(getReq('alice@' + DOMAIN), env, deps)).json()
  assert.deepEqual(pendingBlinkGet, {
    alias: 'alice@' + DOMAIN,
    digest: await sha256(aliceW.arkAddress),
    revision: 0,
    rails: { ark: true, lightning: true, onchain: true },
    pending: true,
  })

  await finishTransfer(alice.storage, () => {}, () => {})
  const committedBlinkGet = await (await handleRails(getReq('alice@' + DOMAIN), env, deps)).json()
  assert.deepEqual(committedBlinkGet, {
    alias: 'alice@' + DOMAIN,
    digest: await sha256(aliceW.arkAddress),
    revision: 1,
    rails: lnOnly,
    pending: false,
    lightningAddress: 'alice@blink.sv',
  })

  // Change Blink A -> Blink B with rails unchanged still revalidates provider binding
  checkedDestinations.length = 0
  const changeBlink = await signV2(aliceW, 'alice@' + DOMAIN, aliceW.arkAddress, 1, lnOnly, 'alice.v2+1_2-3@blink.sv')
  assert.equal((await handleRails(postReq(changeBlink), env, deps)).status, 202)
  assert.deepEqual(checkedDestinations, ['alice.v2+1_2-3@blink.sv'])
  await finishTransfer(alice.storage, () => {}, () => {})
  assert.equal(
    (await (await handleRails(getReq('alice@' + DOMAIN), env, deps)).json()).lightningAddress,
    'alice.v2+1_2-3@blink.sv',
  )

  // A v1 rail change also checks that the existing Blink address still resolve.
  providerOverride = { metadata: '[]' }
  const keepBlink = await signV1(aliceW, 'alice@' + DOMAIN, aliceW.arkAddress, 2, lnOnly)
  assert.equal((await handleRails(postReq(keepBlink), env, deps)).status, 503)
  assert.equal((await alice.handle.railsSnapshot()).pending, false)
  providerOverride = {}

  // v1 request (absent lightningAddress) preserves registered Blink address; disabling LN hides it in GET
  checkedDestinations.length = 0
  const disableLnV1 = await signV1(aliceW, 'alice@' + DOMAIN, aliceW.arkAddress, 2, {
    ark: true,
    lightning: false,
    onchain: false,
  })
  assert.equal((await handleRails(postReq(disableLnV1), env, deps)).status, 202)
  assert.deepEqual(checkedDestinations, [])
  await finishTransfer(alice.storage, () => {}, () => {})
  const disabledGet = await (await handleRails(getReq('alice@' + DOMAIN), env, deps)).json()
  assert.deepEqual(disabledGet, {
    alias: 'alice@' + DOMAIN,
    digest: await sha256(aliceW.arkAddress),
    revision: 3,
    rails: { ark: true, lightning: false, onchain: false },
    pending: false,
  })
  assert.equal('lightningAddress' in disabledGet, false)
  assert.equal(alice.db.get('routes').lightningAddress, 'alice.v2+1_2-3@blink.sv')

  // Re-enabling LN via v1 revalidates current Blink binding and GET shows it again
  checkedDestinations.length = 0
  const reenableLnV1 = await signV1(aliceW, 'alice@' + DOMAIN, aliceW.arkAddress, 3, lnOnly)
  assert.equal((await handleRails(postReq(reenableLnV1), env, deps)).status, 202)
  assert.deepEqual(checkedDestinations, ['alice.v2+1_2-3@blink.sv'])
  await finishTransfer(alice.storage, () => {}, () => {})
  assert.equal(
    (await (await handleRails(getReq('alice@' + DOMAIN), env, deps)).json()).lightningAddress,
    'alice.v2+1_2-3@blink.sv',
  )

  // Restoring native wallet via v2 lightningAddress: null revalidates native binding and removes address
  checkedDestinations.length = 0
  const restoreNative = await signV2(aliceW, 'alice@' + DOMAIN, aliceW.arkAddress, 4, lnOnly, null)
  assert.equal((await handleRails(postReq(restoreNative), env, deps)).status, 202)
  assert.deepEqual(checkedDestinations, [null])
  await finishTransfer(alice.storage, () => {}, () => {})
  const nativeGet = await (await handleRails(getReq('alice@' + DOMAIN), env, deps)).json()
  assert.deepEqual(nativeGet, {
    alias: 'alice@' + DOMAIN,
    digest: await sha256(aliceW.arkAddress),
    revision: 5,
    rails: lnOnly,
    pending: false,
  })
  assert.equal('lightningAddress' in nativeGet, false)
  assert.equal('lightningAddress' in alice.db.get('routes'), false)

  // BOLT12 alias: GET exposes hasBolt12: true only (never the offer); v2 changes rejected with 409; v1 preserves it
  const b12Get = await (await handleRails(getReq('offer@' + DOMAIN), env, deps)).json()
  assert.deepEqual(b12Get, {
    alias: 'offer@' + DOMAIN,
    digest: await sha256(bobW.arkAddress),
    revision: 0,
    rails: { ark: true, lightning: true, onchain: true },
    pending: false,
    hasBolt12: true,
  })
  assert.equal('bolt12' in b12Get, false)
  assert.equal(
    (await handleRails(postReq(await signV2(bobW, 'offer@' + DOMAIN, bobW.arkAddress, 0, lnOnly, 'bob@blink.sv')), env, deps)).status,
    409,
  )
  assert.equal(
    (await handleRails(postReq(await signV2(bobW, 'offer@' + DOMAIN, bobW.arkAddress, 0, lnOnly, null)), env, deps)).status,
    409,
  )
  assert.equal(b12.db.get('routes').bolt12, BOLT12)
  // v1 disables LN on BOLT12 alias while preserving bolt12 and GET still never returns offer
  const b12Disable = await signV1(bobW, 'offer@' + DOMAIN, bobW.arkAddress, 0, {
    ark: true,
    lightning: false,
    onchain: false,
  })
  assert.equal((await handleRails(postReq(b12Disable), env, deps)).status, 202)
  await finishTransfer(b12.storage, () => {}, () => {})
  assert.equal(b12.db.get('routes').bolt12, BOLT12)
  const b12DisabledGet = await (await handleRails(getReq('offer@' + DOMAIN), env, deps)).json()
  assert.deepEqual(b12DisabledGet, {
    alias: 'offer@' + DOMAIN,
    digest: await sha256(bobW.arkAddress),
    revision: 1,
    rails: { ark: true, lightning: false, onchain: false },
    pending: false,
    hasBolt12: true,
  })
  assert.equal('bolt12' in b12DisabledGet, false)
})
