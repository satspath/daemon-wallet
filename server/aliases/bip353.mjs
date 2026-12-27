// BIP-353 receiving for one alias: an on-chain address that rotates, a BOLT12 offer, or both.
//
//   descriptor -> proof of control (BIP-322) -> next address -+
//                                          BOLT12 offer ------+-> bitcoin: URI -> one DNS TXT
//
// The owner's keys never come here. The service holds the public descriptor, encrypted, because it
// has to derive the next address while the owner is offline.
//
// What should be published is stored before DNS is touched, and tick() makes DNS match it. A crash
// or a provider failure at any point is repaired by the next tick, which repeats the same steps.
import { verifyBip322 } from './bip322.mjs'
import { LONGEST_ADDRESS, PaymentUriError, dnsPaymentUri } from './bip321.mjs'
import { MAX_TTL, recordName } from './bip353-dns.mjs'
import { NETWORK_NAME, proofMessage } from './bip353-message.mjs'
import { DescriptorError, canonicalDescriptor, descriptorHash, parseDescriptor } from './descriptor.mjs'
import { OFFER_MIN_LIFE_MS, OfferError, readOffer } from './offer.mjs'

export const GAP_LIMIT = 20 // Wallets such as Sparrow stop looking after this many unused addresses.
const SCAN_LIMIT = 200
// The wallet waits 20 seconds for an answer. Stop earlier, so it gets a reason instead of silence.
const SCAN_BUDGET_MS = 10_000
const SEEN_MS = 15 * 60_000
const SEEN_MAX = 1000
const PROOF_TTL_MS = 15 * 60_000
const PROOF_ATTEMPTS = 5
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const RECHECK_MS = 10 * MINUTE
const LATE_PER_TICK = 5
// An offer leaves DNS this long before it expires, so no cache can still hold it. A new one needs more.
const OFFER_MARGIN_MS = 2 * HOUR

export { proofMessage }

export class Bip353Error extends Error {
  constructor(code) {
    super(code)
    this.name = 'Bip353Error'
    this.code = code
  }
}
const fail = (code) => {
  throw new Bip353Error(code)
}

/** AES-256-GCM. The alias is authenticated, so a stored value cannot be moved to another alias. */
export function createSealer(keyBase64) {
  const raw = Uint8Array.from(atob(keyBase64 ?? ''), (c) => c.charCodeAt(0))
  if (raw.length !== 32) throw new Error('BIP353_KEY must be 32 bytes in base64')
  const key = crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
  const params = (iv, alias) => ({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(alias) })
  return {
    async seal(alias, text) {
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const data = await crypto.subtle.encrypt(params(iv, alias), await key, new TextEncoder().encode(text))
      return btoa(String.fromCharCode(...iv, ...new Uint8Array(data)))
    },
    async open(alias, sealed) {
      const bytes = Uint8Array.from(atob(sealed), (c) => c.charCodeAt(0))
      const data = await crypto.subtle.decrypt(params(bytes.slice(0, 12), alias), await key, bytes.slice(12))
      return new TextDecoder().decode(data)
    },
  }
}

const OFF = { status: 'off', uri: null, attempts: 0, error: null, changedAt: 0, checkedAt: 0, verifiedAt: 0 }
const addressKey = (hash, index) => `address:${hash}:${String(index).padStart(10, '0')}`

/**
 * One instance per alias. `store` is that alias's storage: get, put, delete, list(prefix) -> Map.
 *
 * @param {{ alias: string, store: any, publisher: any, chain: any,
 *   verifyDns: (alias: string) => Promise<{ ok: boolean, uri?: string, ttl?: number, code?: string }>,
 *   sealer: ReturnType<typeof createSealer>,
 *   mode?: () => 'on' | 'withdraw' | 'off',
 *   needsOffer?: () => Promise<boolean>,
 *   boardingMatches?: (owner: string, address: string) => Promise<boolean>,
 *   ownerOf?: (alias: string) => Promise<string | null>,
 *   schedule?: (at: number) => Promise<void> | void,
 *   confirmations?: number, pollMs?: number, now?: () => number }} options
 */
export function createBip353Service({
  alias,
  store,
  publisher,
  verifyDns,
  chain,
  sealer,
  mode = () => 'on',
  ownerOf,
  needsOffer,
  boardingMatches,
  schedule = () => {},
  confirmations = 1,
  pollMs = MINUTE,
  now = Date.now,
}) {
  const name = recordName(alias)

  // Network calls happen between reads and writes, so operations on an alias run one at a time.
  let tail = Promise.resolve()
  const serial = (work) => {
    const run = tail.then(work)
    tail = run.catch(() => {})
    return run
  }

  const load = async (readOnly = false) => {
    const state = (await store.get('state')) ?? { alias, serial: 0, target: null, offer: null, dns: OFF }
    if (!readOnly || !publisher.automatic) await publisher.enroll?.(state)
    return state
  }
  const save = (state) => store.put('state', state)
  const audit = async (state, action, details = {}) => {
    state.serial += 1
    await store.put(`audit:${String(state.serial).padStart(8, '0')}`, { action, at: now(), ...details })
  }

  // Unused addresses of recent scans, so a retry continues where the last one stopped. Only in memory.
  // Used ones are not remembered: an unconfirmed payment can vanish, and the gap must not grow from it.
  const unusedAt = new Map()
  const used = async (address) => {
    try {
      const value = await chain.used(address)
      if (value) unusedAt.delete(address)
      else {
        if (unusedAt.size >= SEEN_MAX) unusedAt.clear()
        unusedAt.set(address, now())
      }
      return value
    } catch {
      return fail('chain_unavailable')
    }
  }
  const usedRecently = async (address) => (now() - unusedAt.get(address) < SEEN_MS ? false : used(address))

  /** First index after the last used one, looking ahead as far as the owner's wallet would. */
  async function firstUnused(parsed) {
    const startedAt = now()
    for (;;) {
      let next = 0
      for (let index = 0; index < next + GAP_LIMIT; index += 5) {
        if (index >= SCAN_LIMIT) fail('scan_limit')
        if (now() - startedAt > SCAN_BUDGET_MS) fail('chain_unavailable')
        const results = await Promise.all([0, 1, 2, 3, 4].map((i) => usedRecently(parsed.derive(index + i))))
        const last = results.lastIndexOf(true)
        if (last >= 0) next = index + last + 1
      }
      // The chosen one is always asked again. If it was paid meanwhile, the rest of the memory is old too.
      if (!(await used(parsed.derive(next)))) return next
      unusedAt.clear()
    }
  }

  async function nextUnused(parsed, from) {
    for (let index = from; index < from + GAP_LIMIT; index += 1) if (!(await used(parsed.derive(index)))) return index
    return fail('scan_limit')
  }

  const foreignRecord = (rows) => rows.some((row) => !row.ours)

  function describe(state) {
    const { target, offer, dns } = state
    return {
      alias,
      network: NETWORK_NAME,
      enabled: !!target,
      fixed: target?.fixed === true,
      // The owner turned it off, so a wallet must not publish it again on its own.
      onchain_off: state.onchainOff === true,
      verification_status: target ? 'verified' : 'none',
      current_address: target?.address ?? null,
      // Approved by the alias owner. Nothing here proves who runs the node behind it.
      bolt12: offer?.value ?? null,
      bolt12_expires_at: offer?.expiresAt ?? null,
      dns: {
        name,
        status: dns.status,
        uri: publisher.automatic && dns.status === 'withdrawn' ? null : dns.uri,
        error: dns.error,
        ttl: publisher.ttl,
        verified_at: dns.verifiedAt || null,
      },
    }
  }

  /** The one URI for what is authorized now, or null. DNS follows it in reconcile(). */
  function pointDns(state) {
    const { target, offer } = state
    const uri = target || offer ? dnsPaymentUri({ onchain: target?.address, bolt12: offer?.value }, now()) : null
    if (uri === state.dns.uri) return
    state.dns = { ...state.dns, uri, status: 'pending', attempts: 0, error: null, changedAt: now() }
  }

  /** Points the alias at an address. The offer stays. */
  async function assign(state, target, index, action) {
    const parsed = parseDescriptor(await sealer.open(alias, target.sealed))
    const address = parsed.derive(index)
    const at = now()
    const before = state.target
    if (before && (before.hash !== target.hash || before.index !== index)) await retire(before, at)
    const key = addressKey(target.hash, index)
    const known = await store.get(key)
    await store.put(key, { payments: [], ...known, address, index, hash: target.hash, assignedAt: at, retiredAt: null })
    await audit(state, action, { hash: target.hash, index, address, from: before?.address ?? null })
    state.target = { ...target, index, address }
    state.onchainOff = false
    pointDns(state)
    await save(state)
  }

  async function retire(target, at) {
    if (target.fixed) return
    const key = addressKey(target.hash, target.index)
    const entry = await store.get(key)
    if (entry) await store.put(key, { ...entry, retiredAt: at })
  }

  async function removeTarget(state, action) {
    if (!state.target) return
    await retire(state.target, now())
    await audit(state, action, { from: state.target.address })
    state.target = null
    pointDns(state)
    await save(state)
  }

  /** For every change: what expires is dropped before a URI is built from it. */
  async function loadCurrent() {
    const state = await load()
    if (state.offer?.expiresAt && now() >= state.offer.expiresAt - OFFER_MARGIN_MS)
      await setOffer(state, null, 'offer_expired')
    return state
  }

  async function checkOffer(state, owner) {
    if (!needsOffer) return
    if (state.offer && state.offer.owner !== owner) fail('dns_busy')
    if (!state.offer && (await needsOffer())) fail('offer_required')
  }

  async function setOffer(state, offer, action) {
    if ((state.offer?.value ?? null) === (offer?.value ?? null)) return
    await audit(state, action, { from: state.offer?.value ?? null, offer: offer?.value ?? null })
    state.offer = offer
    pointDns(state)
    await save(state)
  }

  /** Makes DNS serve exactly `wanted`, or nothing of ours when it is null. Safe to repeat. */
  async function reconcile(state, wanted = state.dns.uri) {
    const dns = { ...state.dns }
    try {
      // Withhold an on-chain-only instruction if it would prevent Phoenix from using LNURL.
      let unknownRoute = false
      if (wanted && !state.offer && needsOffer) {
        try {
          if (await needsOffer()) wanted = null
        } catch {
          unknownRoute = true
          wanted = null
        }
      }
      const rows = await publisher.getRecord(name)
      const ours = rows.filter((row) => row.ours)
      // The other record is not ours to touch. Ours stays if it was there: two records make the name
      // invalid, so wallets refuse to pay, while removing ours would leave only the unknown one.
      if (wanted && foreignRecord(rows)) {
        if (dns.error !== 'dns_busy') await audit(state, 'dns_conflict')
        fail('dns_busy')
      }
      const [first, ...extra] = ours
      for (const row of wanted ? extra : ours) await publisher.deleteRecord(row.id)
      if (wanted && first?.value !== wanted) {
        if (first) await publisher.updateRecord(first.id, name, wanted)
        else await publisher.createRecord(name, wanted)
        // It was already published and something else changed or removed it.
        if (['published', 'propagating', 'unverified'].includes(dns.status))
          await audit(state, 'dns_restored', { found: first?.value ?? null, uri: wanted })
        Object.assign(dns, { status: 'propagating', changedAt: now(), verifiedAt: 0 })
      } else if (wanted && !['published', 'unverified'].includes(dns.status)) dns.status = 'propagating'
      if (unknownRoute) fail('dns_unavailable')
      if (!wanted) Object.assign(dns, { status: dns.uri ? 'withdrawn' : 'off', verifiedAt: 0 })
      Object.assign(dns, { attempts: 0, error: null })
    } catch (error) {
      const code = error?.code === 'dns_busy' ? 'dns_busy' : 'dns_unavailable'
      state.dns = { ...dns, status: 'retrying', attempts: dns.attempts + 1, error: code }
      await save(state)
      return
    }
    state.dns = dns
    await save(state)
    if (wanted) await verify(state, wanted)
  }

  /** The provider accepting a record proves nothing: check what the signed public DNS answers. */
  async function verify(state, wanted) {
    const { dns } = state
    if (dns.status === 'published' && now() - dns.checkedAt < RECHECK_MS) return
    const answer = await verifyDns(alias).catch(() => ({ ok: false, code: 'unavailable' }))
    const before = dns.status
    dns.checkedAt = now()
    // A longer or missing TTL means another record or an incomplete proof, even with the same text.
    if (answer.ok && answer.uri === wanted && Number.isFinite(answer.ttl) && answer.ttl >= 0 && answer.ttl <= MAX_TTL)
      Object.assign(dns, { status: 'published', verifiedAt: now(), error: null })
    else if (answer.code === 'unavailable') dns.error = 'dnssec_unavailable'
    else if (now() - dns.changedAt > (2 * publisher.ttl + 60) * 1000)
      // Caches had time to expire, so this is not propagation.
      Object.assign(dns, { status: 'unverified', error: answer.ok ? 'dns_mismatch' : 'dnssec_invalid' })
    if (dns.status !== before && ['published', 'unverified'].includes(dns.status))
      await audit(state, 'dns_' + dns.status, { uri: wanted, error: dns.error })
    await save(state)
  }

  /** Updates what is known about an address. Returns true once a payment has enough confirmations. */
  async function checkPayments(state, key, entry) {
    const found = await chain.payments(entry.address)
    const tip = confirmations > 1 && found.some((p) => p.height !== null) ? await chain.tip() : 0
    const settled = (p) => p.height !== null && (confirmations <= 1 || tip - p.height + 1 >= confirmations)
    for (const old of entry.payments) {
      const current = found.find((p) => p.txid === old.txid)
      // A long history is cut by the server, so only a payment seen as unconfirmed again, or gone from
      // a short list, is a reorganization or a replacement.
      if (current ? old.height !== null && current.height === null : found.length < 25)
        await audit(state, 'payment_reverted', { txid: old.txid, address: entry.address })
    }
    for (const p of found) {
      const old = entry.payments.find((q) => q.txid === p.txid)
      if (!old || (old.height === null && p.height !== null))
        await audit(state, p.height === null ? 'payment_pending' : 'payment_confirmed', {
          txid: p.txid,
          address: entry.address,
          late: entry.retiredAt !== null,
        })
    }
    await store.put(key, { ...entry, payments: found, checkedAt: now() })
    return found.some(settled)
  }

  async function checkRetired(state) {
    const due = [...(await store.list('address:'))]
      .filter(([, e]) => e.retiredAt !== null)
      .filter(([, e]) => now() - (e.checkedAt ?? 0) >= (now() - e.retiredAt < 30 * DAY ? HOUR : DAY))
      .sort(([, a], [, b]) => (a.checkedAt ?? 0) - (b.checkedAt ?? 0))
    for (const [key, entry] of due.slice(0, LATE_PER_TICK)) await checkPayments(state, key, entry)
  }

  async function plan(state) {
    const { dns, target, offer } = state
    if (dns.status === 'retrying') return schedule(now() + Math.min(HOUR, pollMs * 2 ** Math.min(dns.attempts, 6)))
    if ((target || offer) && mode() === 'on')
      // Without an address there are no payments to wait for, only DNS to watch.
      return schedule(now() + (dns.status !== 'published' ? Math.min(pollMs, 30_000) : target ? pollMs : RECHECK_MS))
    if (target || offer || (await store.list('address:')).size) return schedule(now() + HOUR)
  }

  async function step(state) {
    if (mode() === 'off') return
    if ((state.target || state.offer) && ownerOf) {
      const owner = await ownerOf(alias).catch(() => undefined) // Unknown is not the same as changed.
      if (owner !== undefined && state.target && owner !== state.target.owner)
        await removeTarget(state, 'owner_changed')
      if (owner !== undefined && state.offer && owner !== state.offer.owner)
        await setOffer(state, null, 'offer_owner_changed')
    }
    if (mode() === 'withdraw') return reconcile(state, null)
    if (state.target?.fixed && boardingMatches) {
      const valid = await boardingMatches(state.target.owner, state.target.address).catch(() => undefined)
      if (valid === false) await removeTarget(state, 'boarding_changed')
    }
    // Payments first: a used address must not be published again after a pause.
    try {
      const { target } = state
      if (target && !target.fixed) {
        const key = addressKey(target.hash, target.index)
        if (await checkPayments(state, key, await store.get(key))) {
          const parsed = parseDescriptor(await sealer.open(alias, target.sealed))
          await assign(state, target, await nextUnused(parsed, target.index + 1), 'rotate')
        }
      }
      await checkRetired(state)
    } catch {
      // Without chain data the current address stays. The next tick tries again.
    }
    await save(state)
    await reconcile(state)
  }

  return {
    automatic: publisher.automatic === true,
    status: async () => describe(await load(true)),

    // The Ark and boarding contracts both signed this fixed destination.
    boarding: (owner, address) =>
      serial(async () => {
        if (mode() !== 'on') fail('bip353_disabled')
        if (!boardingMatches || !(await boardingMatches(owner, address))) fail('forbidden')
        const state = await loadCurrent()
        if (foreignRecord(await publisher.getRecord(name).catch(() => fail('dns_unavailable')))) fail('dns_busy')
        if (state.target) fail('already_enabled')
        await checkOffer(state, owner)
        dnsPaymentUri({ onchain: address, bolt12: state.offer?.value }, now())
        await store.delete('proof')
        state.target = { owner, address, fixed: true, provenAt: now() }
        state.onchainOff = false
        pointDns(state)
        await audit(state, 'boarding_authorized', { address })
        await save(state)
        await reconcile(state)
        await plan(state)
        return describe(state)
      }),

    /** First step: checks the descriptor and returns the message its wallet has to sign. */
    register: (owner, descriptor) =>
      serial(async () => {
        if (mode() !== 'on') fail('bip353_disabled')
        if (typeof descriptor !== 'string' || descriptor.length > 500) fail('invalid_descriptor')
        let parsed
        try {
          parsed = parseDescriptor(descriptor)
        } catch (error) {
          fail(error instanceof DescriptorError ? error.code : 'invalid_descriptor')
        }
        // One fixed address could never rotate, and a change branch would mix with the wallet's own change.
        if (!parsed.ranged || !parsed.receive) fail('not_receive_branch')
        const state = await loadCurrent()
        if (foreignRecord(await publisher.getRecord(name).catch(() => fail('dns_unavailable')))) fail('dns_busy')
        await checkOffer(state, owner)
        const index = await firstUnused(parsed)
        const proof = {
          owner,
          hash: descriptorHash(parsed),
          script: parsed.script,
          sealed: await sealer.seal(alias, canonicalDescriptor(parsed)),
          index,
          address: parsed.derive(index),
          nonce: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24))))
            .replace(/\+/g, '-')
            .replace(/\//g, '_'),
          expiresAt: now() + PROOF_TTL_MS,
          attempts: 0,
        }
        await store.put('proof', proof)
        await audit(state, 'proof_requested', { hash: proof.hash, index, address: proof.address })
        await save(state)
        return {
          challenge: proof.nonce,
          index,
          address: proof.address,
          script: proof.script,
          descriptor_hash: proof.hash,
          message: proofMessage({ alias, ...proof }),
          expires_at: proof.expiresAt,
        }
      }),

    /** Second step: a valid signature authorizes the destination and starts publication. */
    activate: (owner, { challenge, address, signature }) =>
      serial(async () => {
        if (mode() !== 'on') fail('bip353_disabled')
        const proof = await store.get('proof')
        if (!proof || proof.owner !== owner || proof.nonce !== challenge || proof.address !== address)
          fail('proof_expired')
        if (proof.expiresAt <= now()) {
          await store.delete('proof')
          fail('proof_expired')
        }
        const text = typeof signature === 'string' && signature.length <= 4000 ? signature.trim() : ''
        const result = verifyBip322(proof.address, proofMessage({ alias, ...proof }), text)
        // A time lock would mean "valid later", which is not control now.
        if (result.state !== 'valid' || result.lockTime || result.sequence) {
          if (proof.attempts + 1 >= PROOF_ATTEMPTS) await store.delete('proof')
          else await store.put('proof', { ...proof, attempts: proof.attempts + 1 })
          fail(result.state === 'inconclusive' ? 'proof_inconclusive' : 'proof_invalid')
        }
        const parsed = parseDescriptor(await sealer.open(alias, proof.sealed))
        const index = await nextUnused(parsed, proof.index)
        const state = await loadCurrent()
        await checkOffer(state, owner)
        await store.delete('proof') // Single use, spent before anything is published.
        const { hash, script, sealed } = proof
        await assign(state, { owner, hash, script, sealed, provenAt: now() }, index, 'authorize')
        await reconcile(state)
        await plan(state)
        return { ...describe(state), index, descriptor_hash: hash }
      }),

    /** Stops receiving on-chain. The offer, if any, stays published. */
    disable: () =>
      serial(async () => {
        const state = await loadCurrent()
        await store.delete('proof')
        state.onchainOff = true
        await removeTarget(state, 'disable')
        await reconcile(state, mode() === 'on' ? state.dns.uri : null)
        await plan(state)
        return describe(state)
      }),

    /** Publishes an offer made by the owner's own wallet or node, or removes it with null. The address stays. */
    offer: (owner, value) =>
      serial(async () => {
        const state = await loadCurrent()
        if (value === null) await setOffer(state, null, 'offer_removed')
        else {
          if (mode() !== 'on') fail('bip353_disabled')
          if (publisher.automatic && state.target && state.target.owner !== owner) fail('dns_busy')
          const next = { owner, addedAt: now() }
          try {
            const terms = readOffer(value, now())
            if (!terms.reusable) fail('offer_not_reusable')
            if (terms.expiresAt !== null && terms.expiresAt - now() < OFFER_MIN_LIFE_MS) fail('offer_expired')
            Object.assign(next, { value: terms.offer, expiresAt: terms.expiresAt })
            dnsPaymentUri({ onchain: state.target?.address ?? LONGEST_ADDRESS, bolt12: next.value }, now())
          } catch (error) {
            if (error instanceof OfferError || error instanceof PaymentUriError) fail(error.code)
            throw error
          }
          if (foreignRecord(await publisher.getRecord(name).catch(() => fail('dns_unavailable')))) fail('dns_busy')
          await setOffer(state, next, 'offer_authorized')
        }
        await reconcile(state, mode() === 'on' ? state.dns.uri : null)
        await plan(state)
        return describe(state)
      }),

    /** For the owner: every address ever published and every change. */
    history: async () => ({
      addresses: [...(await store.list('address:')).values()].map(({ checkedAt, ...entry }) => entry),
      events: [...(await store.list('audit:')).values()],
    }),

    tick: () =>
      serial(async () => {
        const state = mode() === 'off' ? await load() : await loadCurrent()
        try {
          await step(state)
        } finally {
          await plan(state)
        }
        return describe(state)
      }),
  }
}

// ---------------------------------------------------------------------------
// HTTP

const STATUS = {
  dns_busy: 409,
  offer_required: 409,
  dns_unavailable: 503,
  chain_unavailable: 503,
  bip353_disabled: 503,
  forbidden: 403,
  not_found: 404,
  rate_limited: 429,
}
const ACTIONS = {
  boarding: ({ alias, address, descriptor }) => ({ alias, address, descriptor }),
  register: ({ alias, descriptor }) => ({ alias, descriptor }),
  activate: ({ alias, challenge, address }) => ({ alias, challenge, address }),
  disable: ({ alias }) => ({ alias }),
  offer: ({ alias, offer }) => ({ alias, offer: offer ?? null }),
  history: ({ alias }) => ({ alias }),
}

/**
 * GET  status?alias=   what the public DNS already shows, and its state
 * POST boarding | register | activate | disable | offer | history
 *
 * `authorize(action, payload, body)` returns the alias's current owner after checking a one-time
 * signature over exactly that action and payload. `run(alias, operation, args)` runs it.
 */
export async function handleBip353({ method, route, query, body }, { authorize, run }) {
  try {
    if (method === 'GET')
      return route === 'status' ? [200, await run(query.get('alias'), 'status', [])] : [404, { error: 'not_found' }]
    if (!Object.hasOwn(ACTIONS, route)) return [404, { error: 'not_found' }]
    const owner = await authorize('bip353-' + route, ACTIONS[route](body), body)
    const args = {
      boarding: [owner, body.address],
      register: [owner, body.descriptor],
      activate: [owner, { challenge: body.challenge, address: body.address, signature: body.signature }],
      disable: [],
      offer: [owner, body.offer ?? null],
      history: [],
    }[route]
    return [200, await run(body.alias, route, args)]
  } catch (error) {
    // Only our own codes leave. Anything else could carry a provider message.
    const code = error instanceof Bip353Error ? error.code : 'unavailable'
    return [STATUS[code] ?? (code === 'unavailable' ? 503 : 422), { error: code }]
  }
}

export const memoryAliasStore = () => {
  const map = new Map()
  return {
    get: async (key) => (map.has(key) ? structuredClone(map.get(key)) : undefined),
    put: async (key, value) => void map.set(key, structuredClone(value)),
    delete: async (key) => void map.delete(key),
    list: async (prefix) =>
      new Map([...map].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1))),
  }
}
