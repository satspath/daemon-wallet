import { hostedInvoiceTerms } from './bolt12.mjs'
import { blinkPayment } from './blink.mjs'
import { isHostedLightningEligible as isBaseEligible } from './authoritative.mjs'
import {
  readRoutes, providerUrl, providerRequest, checkProviderBinding, slot,
} from './routes.mjs'
import { arkKey, DAEMON, FOUNDERS } from './nostr.mjs'
import { activeRails, beginTransfer } from './transfer.mjs'
import {
  generateSecretKey, getPublicKey, secp256k1, sign_profile_json, verify_signed_profile,
} from './vendor/signer.mjs'

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const HEX32_RE = /^[0-9a-f]{32}$/
const HEX64_RE = /^[0-9a-f]{64}$/
const SIG128_RE = /^[0-9a-f]{128}$/
const PUBKEY_RE = /^0[23][0-9a-f]{64}$/
const JSON_CT_RE = /^application\/json(?:\s*;|$)/i
const PROTECTED_NAMES = new Set(['chello', 'mutinynet-ark', 'signet-onchain'])
const SIGNED_PROFILE_LABEL = 'Arkade LNURL v1'
const BLINK_PROFILE_LABEL = 'Blink LNURL v1'
const INVOICE_DOMAIN = 'SatsPath/daemon.satspath.com/mainnet/hosted-invoice/v1'
const PUBLIC_ORIGIN = 'https://' + DAEMON
const MAX_INVOICE_REQUEST_BYTES = 1024
const UPSTREAM_TIMEOUT_MS = 6500
const INVOICE_MAX_TTL_SEC = 100
const INVOICE_MIN_TTL_SEC = 60
const MIGRATION_EXPIRES_MS = 300000
const utf8 = new TextEncoder()

const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
const hexToBytes = (v) => Uint8Array.from(v.match(/../g), (p) => Number.parseInt(p, 16))
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const exactKeys = (o, ks) =>
  isObj(o) && Object.keys(o).length === ks.length && ks.every((k) => Object.hasOwn(o, k))
const fail = (status, error) => ({ ok: false, status, error })
const sha256Hex = async (s) =>
  hex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(s))))
const reply = (status, body, { cors = false, ...extra } = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...(cors ? { 'access-control-allow-origin': '*' } : {}),
      ...extra,
    },
  })

const authorMatches = (author, pub, ann) =>
  (!pub || pub.author === author) && (!ann || ann.author === author)

export const isProtectedName = (name) => PROTECTED_NAMES.has(name)

export function parseHostedAlias(alias) {
  if (typeof alias !== 'string') return null
  const [name, host, extra] = alias.split('@')
  if (extra !== undefined || (host !== DAEMON && host !== FOUNDERS)) return null
  if (!LABEL_RE.test(name) || PROTECTED_NAMES.has(name) || alias !== `${name}@${host}`)
    return null
  return { name, host, alias }
}

function validStoredRoutes(row, name, host) {
  try {
    const input = {
      name, domain: host, arkAddress: row.arkAddress,
      onchainAddress: row.onchainAddress, lnurl: row.lnurl,
      ...(row.lightningAddress !== undefined ? { lightningAddress: row.lightningAddress } : {}),
      ...(row.bolt12 !== undefined ? { bolt12: row.bolt12 } : {}),
    }
    if (!readRoutes(input, host)) return false
    arkKey(row.arkAddress)
    return true
  } catch {
    return false
  }
}

export function isHostedLightningEligible(row) {
  if (!isObj(row) || !isBaseEligible(row) || !isObj(row.rails)) return false
  const rails = activeRails(row)
  return !rails.ark && rails.lightning && validStoredRoutes(row, row.name, row.domain)
}

// Lexicographic key order so JSON.stringify matches WASM canonical_profile_json.
const canonicalProfile = (alias, identityPubkey, sequence, updatedAt, nonce, lightningAddress) => ({
  alias,
  identity_pubkey: identityPubkey,
  methods: [{
    bolt12: null,
    label: lightningAddress ? BLINK_PROFILE_LABEL : SIGNED_PROFILE_LABEL,
    lightning_address: lightningAddress ?? alias,
    lnurl: null, receiver_pubkey: null, type: 'Lightning',
  }],
  nonce, pqc_required: false, revoked: false, sequence, updated_at: updatedAt,
})

async function verifyLnProfile(lnProfile, row, { key, publication, announced }) {
  if (
    !key || !Number.isSafeInteger(row.revision) || row.revision < 1 ||
    !exactKeys(lnProfile, ['hash', 'signed']) ||
    !HEX64_RE.test(String(lnProfile.hash ?? '')) || typeof lnProfile.signed !== 'string'
  ) return null
  let parsed
  try { parsed = JSON.parse(lnProfile.signed) } catch { return null }
  if (!exactKeys(parsed, ['profile', 'signature'])) return null
  const { profile, signature } = parsed
  const alias = `${row.name}@${row.domain}`
  if (
    !isObj(profile) || typeof signature !== 'string' || !SIG128_RE.test(signature) ||
    profile.alias !== alias || !PUBKEY_RE.test(String(profile.identity_pubkey ?? '')) ||
    !HEX32_RE.test(String(profile.nonce ?? '')) || profile.sequence !== row.revision ||
    !Number.isSafeInteger(profile.updated_at) || profile.updated_at <= 0
  ) return null
  const expected = canonicalProfile(
    alias, profile.identity_pubkey, profile.sequence, profile.updated_at, profile.nonce,
    row.lightningAddress,
  )
  const canonicalJson = JSON.stringify(expected)
  if (
    JSON.stringify(profile) !== canonicalJson ||
    lnProfile.signed !== JSON.stringify({ profile: expected, signature })
  ) return null
  const expectedPubkey = hex(secp256k1.getPublicKey(key))
  const expectedAuthor = getPublicKey(key)
  if (
    profile.identity_pubkey !== expectedPubkey ||
    profile.identity_pubkey.slice(2) !== expectedAuthor ||
    !authorMatches(expectedAuthor, publication, announced) ||
    (await sha256Hex(canonicalJson)) !== lnProfile.hash
  ) return null
  try {
    if (!verify_signed_profile(lnProfile.signed)) return null
  } catch {
    return null
  }
  return {
    hash: lnProfile.hash, signed: lnProfile.signed,
    identityPubkey: expectedPubkey, author: expectedAuthor, sequence: profile.sequence,
  }
}

async function withVerifiedCurrent(
  tx, name, domain, onVerified, { staleStatus = 404, staleError = 'unavailable' } = {},
) {
  if ((await tx.get('transfer')) || (await tx.get('upgrade'))) return fail(409, 'pending')
  const row = await tx.get('routes')
  if (!isHostedLightningEligible(row) || row.name !== name || row.domain !== domain)
    return fail(staleStatus, staleError)
  const key = (await tx.get('nostr-key'))?.slice()
  if (!key) return fail(409, 'identity_unavailable')
  try {
    const [publication, announced] = await Promise.all([
      tx.get('publication'), tx.get('announced'),
    ])
    const verified = await verifyLnProfile(row.lnProfile, row, { key, publication, announced })
    if (!verified) return fail(409, 'profile_unavailable')
    return await onVerified(row, verified, key)
  } finally {
    key.fill(0)
  }
}

const rowFingerprint = (r) => sha256Hex(JSON.stringify([
  r.name, r.domain, r.publicRegistration, r.revision, r.arkAddress, r.onchainAddress,
  r.lnurl, r.lightningAddress ?? null, r.rails.ark, r.rails.lightning, r.rails.onchain,
  r.lnProfile?.hash, r.lnProfile?.signed,
]))

// Schedule migration only when lnProfile is absent; malformed existing rows require
// operator intervention rather than looping on a corrupted previous hash.
export const shouldScheduleLnProfileMigration = (row) =>
  isHostedLightningEligible(row) && row.lnProfile === undefined

export async function prepareTransferLnProfile(
  storage, nowSec = Math.floor(Date.now() / 1000),
) {
  return storage.transaction(async (tx) => {
    const staged = await tx.get('transfer')
    if (!staged) return null
    const old = await tx.get('routes')
    if (!old?.live || staged.revision !== (old.revision ?? 0) + 1) throw Error('revision')
    if (!isHostedLightningEligible(staged)) {
      if (staged.lnProfile !== undefined) {
        const cleaned = { ...staged }
        delete cleaned.lnProfile
        await tx.put('transfer', cleaned)
      }
      return null
    }
    if (!Number.isSafeInteger(staged.revision) || staged.revision < 1) throw Error('revision')
    if (!Number.isSafeInteger(nowSec) || nowSec <= 0) throw Error('clock')
    const [publication, announced] = await Promise.all([
      tx.get('publication'), tx.get('announced'),
    ])
    let key = (await tx.get('nostr-key'))?.slice()
    if (!key && (publication || announced || old.lnProfile !== undefined)) throw Error('identity')
    if (!key) {
      key = generateSecretKey()
      await tx.put('nostr-key', key.slice())
    }
    try {
      if (!authorMatches(getPublicKey(key), publication, announced)) throw Error('identity')
      if (
        staged.lnProfile &&
        (await verifyLnProfile(staged.lnProfile, staged, { key, publication, announced }))
      ) return staged.lnProfile
      const profile = canonicalProfile(
        `${staged.name}@${staged.domain}`,
        hex(secp256k1.getPublicKey(key)),
        staged.revision,
        nowSec,
        hex(crypto.getRandomValues(new Uint8Array(16))),
        staged.lightningAddress,
      )
      const canonicalJson = JSON.stringify(profile)
      const signature = sign_profile_json(canonicalJson, hex(key))
      if (typeof signature !== 'string' || !SIG128_RE.test(signature)) throw Error('profile')
      const signed = JSON.stringify({ profile, signature })
      if (!verify_signed_profile(signed)) throw Error('profile')
      const lnProfile = { hash: await sha256Hex(canonicalJson), signed }
      await tx.put('transfer', { ...staged, lnProfile })
      return lnProfile
    } finally {
      key.fill(0)
    }
  })
}

export async function migrateDisabledLnProfile(
  storage, expires = Date.now() + MIGRATION_EXPIRES_MS,
) {
  const row = await storage.get('routes')
  if (!row || !isHostedLightningEligible(row) || row.lnProfile !== undefined) return false
  if ((await storage.get('transfer')) || (await storage.get('upgrade'))) return false
  const [publication, announced] = await Promise.all([
    storage.get('publication'), storage.get('announced'),
  ])
  const key = (await storage.get('nostr-key'))?.slice()
  if (key) {
    try {
      if (!authorMatches(getPublicKey(key), publication, announced)) return false
    } finally {
      key.fill(0)
    }
  } else if (publication || announced) return false
  const version = row.revision ?? 0
  return Number.isSafeInteger(version) && version >= 0
    ? beginTransfer(storage, { ...row }, version, expires)
    : false
}

export async function readHostedSignedProfile(storage, expectedName, expectedDomain) {
  if (
    typeof expectedName !== 'string' || !LABEL_RE.test(expectedName) ||
    PROTECTED_NAMES.has(expectedName) ||
    (expectedDomain !== DAEMON && expectedDomain !== FOUNDERS)
  ) return null
  return storage.transaction(async (tx) => {
    const res = await withVerifiedCurrent(
      tx, expectedName, expectedDomain,
      (_row, verified) => ({ ok: true, signed: verified.signed }),
    )
    return res.ok ? res.signed : null
  })
}

export async function handleSignedProfile(request, env, name, host) {
  try { new URL(request.url) } catch { return reply(400, { error: 'bad_request' }, { cors: true }) }
  if (request.method !== 'GET')
    return reply(405, { error: 'method_not_allowed' }, { cors: true, allow: 'GET' })
  if (request.url.includes('?'))
    return reply(400, { error: 'query_not_allowed' }, { cors: true })
  if (
    !LABEL_RE.test(name) || PROTECTED_NAMES.has(name) ||
    (host !== DAEMON && host !== FOUNDERS) || !env?.PAYMENT_ROUTES
  ) return reply(404, { error: 'not_found' }, { cors: true })
  try {
    const signed = await slot(env, name, host).signedProfile(name, host)
    return typeof signed === 'string'
      ? reply(200, signed, { cors: true })
      : reply(404, { error: 'not_found' }, { cors: true })
  } catch {
    return reply(404, { error: 'not_found' }, { cors: true })
  }
}

function resolveLightningLimits(payment) {
  if (
    !isObj(payment) || payment.tag !== 'payRequest' ||
    !Number.isSafeInteger(payment.minSendable) || !Number.isSafeInteger(payment.maxSendable) ||
    payment.minSendable <= 0 || payment.maxSendable < payment.minSendable ||
    !Array.isArray(payment.paymentOptions)
  ) return null
  const matches = payment.paymentOptions.filter((o) =>
    isObj(o) && (
      o.type === 'lightning' || o.id === 'lightning' ||
      o.caip19Id === 'bolt11:bitcoin/slip44:0'
    ))
  if (matches.length !== 1) return null
  const o = matches[0]
  if (
    o.type !== 'lightning' || o.id !== 'lightning' ||
    o.caip19Id !== 'bolt11:bitcoin/slip44:0' ||
    o.enabled === false || o.available === false
  ) return null
  let min = payment.minSendable
  let max = payment.maxSendable
  if (o.minSendable !== undefined) {
    if (!Number.isSafeInteger(o.minSendable) || o.minSendable <= 0) return null
    min = Math.max(min, o.minSendable)
  }
  if (o.maxSendable !== undefined) {
    if (!Number.isSafeInteger(o.maxSendable) || o.maxSendable < min) return null
    max = Math.min(max, o.maxSendable)
  }
  return max < min ? null : { min, max }
}

function parseInvoiceInput(raw, requireSplit = false) {
  if (!isObj(raw)) return null
  const p = parseHostedAlias(raw.alias)
  if (
    !p || (requireSplit && (raw.name !== p.name || raw.domain !== p.host)) ||
    typeof raw.profileHash !== 'string' || !HEX64_RE.test(raw.profileHash) ||
    typeof raw.challenge !== 'string' || !HEX64_RE.test(raw.challenge) ||
    !Number.isSafeInteger(raw.amountSats) || raw.amountSats <= 0 ||
    !Number.isSafeInteger(raw.amountSats * 1000)
  ) return null
  return { ...p, profileHash: raw.profileHash, challenge: raw.challenge, amountSats: raw.amountSats }
}

async function withUpstreamDeadline(timeoutMs, fetchImpl, fn) {
  const ac = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; ac.abort() }, timeoutMs)
  const race = (promise) => {
    if (ac.signal.aborted) return Promise.reject(Error('provider_timeout'))
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(Error('provider_timeout'))
      const done = (cb) => (v) => { ac.signal.removeEventListener('abort', onAbort); cb(v) }
      ac.signal.addEventListener('abort', onAbort, { once: true })
      Promise.resolve(promise).then(done(resolve), done(reject))
    })
  }
  const timedFetch = (url, init = {}) => {
    if (ac.signal.aborted) return Promise.reject(Error('provider_timeout'))
    if (!init.signal) return fetchImpl(url, { ...init, signal: ac.signal })
    const combined = new AbortController()
    const abort = () => combined.abort()
    init.signal.addEventListener('abort', abort, { once: true })
    ac.signal.addEventListener('abort', abort, { once: true })
    if (init.signal.aborted || ac.signal.aborted) combined.abort()
    return Promise.resolve()
      .then(() => fetchImpl(url, { ...init, signal: combined.signal }))
      .finally(() => {
        init.signal.removeEventListener('abort', abort)
        ac.signal.removeEventListener('abort', abort)
      })
  }
  try {
    return await fn({ signal: ac.signal, isTimedOut: () => timedOut, race, timedFetch })
  } finally {
    clearTimeout(timer)
    ac.abort()
  }
}

export async function signHostedInvoice(
  storage,
  rawReq,
  {
    checkBinding = checkProviderBinding,
    fetchImpl = fetch,
    request = providerRequest,
    invoiceTerms = hostedInvoiceTerms,
    nowSec = () => Math.floor(Date.now() / 1000),
  } = {},
) {
  const req = parseInvoiceInput(rawReq, true)
  if (!req) return fail(400, 'bad_request')
  if (typeof invoiceTerms !== 'function') return fail(503, 'unavailable')

  const snapshot = await storage.transaction((tx) =>
    withVerifiedCurrent(tx, req.name, req.host, async (row, verified) => {
      if (verified.hash !== req.profileHash) return fail(409, 'stale_profile')
      return {
        ok: true,
        fingerprint: await rowFingerprint(row),
        binding: {
          name: row.name, domain: row.domain,
          lnurl: row.lnurl, onchainAddress: row.onchainAddress,
          ...(row.lightningAddress !== undefined ? { lightningAddress: row.lightningAddress } : {}),
        },
        identityPubkey: verified.identityPubkey,
        author: verified.author,
      }
    }),
  )
  if (!snapshot.ok) return snapshot

  const isBlink = snapshot.binding.lightningAddress !== undefined
  let expectedCallback
  if (!isBlink) {
    try { expectedCallback = providerUrl(snapshot.binding.lnurl) + '/callback' }
    catch { return fail(409, 'unavailable') }
  }

  const upstream = await withUpstreamDeadline(
    UPSTREAM_TIMEOUT_MS, fetchImpl,
    async ({ signal, isTimedOut, race, timedFetch }) => {
      let payment
      try {
        payment = await race(checkBinding(snapshot.binding, timedFetch, signal))
      } catch (err) {
        if (isTimedOut()) return fail(504, 'provider_timeout')
        return err?.message === 'conflict'
          ? fail(409, 'provider_conflict')
          : fail(503, 'provider_unavailable')
      }
      let callback = expectedCallback
      let expectedMetadataHash
      let limits
      if (isBlink) {
        limits = blinkPayment(payment, snapshot.binding.lightningAddress)
        if (!limits) return fail(502, 'provider_metadata')
        callback = limits.callback
        expectedMetadataHash = await sha256Hex(limits.metadata)
      } else {
        if (payment?.callback !== expectedCallback) return fail(502, 'provider_callback')
        limits = resolveLightningLimits(payment)
      }
      if (!limits) return fail(409, 'lightning_unavailable')
      const amountMsat = req.amountSats * 1000
      if (amountMsat < limits.min || amountMsat > limits.max)
        return fail(400, 'amount_out_of_range')
      try {
        const url = isBlink
          ? `${callback}?amount=${amountMsat}`
          : `${callback}?amount=${amountMsat}&paymentOption=lightning`
        return {
          ok: true,
          expectedMetadataHash,
          answer: await race(request(url, 'invoice', timedFetch, signal)),
        }
      } catch {
        return isTimedOut() ? fail(504, 'provider_timeout') : fail(503, 'provider_unavailable')
      }
    },
  )
  if (!upstream.ok) return upstream

  const { answer, expectedMetadataHash } = upstream
  if (
    !isObj(answer) || answer.status === 'ERROR' ||
    (answer.paymentOption !== undefined && answer.paymentOption !== 'lightning') ||
    typeof answer.pr !== 'string' || !/^lnbc/i.test(answer.pr)
  ) return fail(502, 'invalid_invoice')

  const invoice = answer.pr
  const now = nowSec()
  if (!Number.isSafeInteger(now) || now <= 0) return fail(500, 'unavailable')
  let terms
  try {
    terms = isBlink
      ? invoiceTerms(invoice, req.amountSats, now, expectedMetadataHash)
      : invoiceTerms(invoice, req.amountSats, now)
  } catch { return fail(502, 'invalid_invoice') }
  if (
    !isObj(terms) || typeof terms.receiverPin !== 'string' ||
    !PUBKEY_RE.test(terms.receiverPin) ||
    !secp256k1.utils.isValidPublicKey(hexToBytes(terms.receiverPin)) ||
    !Number.isSafeInteger(terms.expiresAt)
  ) return fail(502, 'invalid_invoice')

  const { receiverPin } = terms
  const expiresAt = Math.min(terms.expiresAt, now + INVOICE_MAX_TTL_SEC)
  if (expiresAt - now < INVOICE_MIN_TTL_SEC) return fail(502, 'invoice_expiring')

  return storage.transaction((tx) =>
    withVerifiedCurrent(tx, req.name, req.host, async (current, verified, key) => {
      if ((await rowFingerprint(current)) !== snapshot.fingerprint)
        return fail(409, 'stale_profile')
      if (
        verified.hash !== req.profileHash ||
        verified.identityPubkey !== snapshot.identityPubkey ||
        verified.author !== snapshot.author
      ) return fail(409, 'identity_mismatch')
      const nowAfter = nowSec()
      if (!Number.isSafeInteger(nowAfter) || expiresAt - nowAfter < INVOICE_MIN_TTL_SEC)
        return fail(502, 'invoice_expiring')
      const payload = JSON.stringify([
        INVOICE_DOMAIN, req.alias, req.profileHash, req.amountSats,
        req.challenge, invoice, receiverPin, expiresAt,
      ])
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(payload)))
      const signature = hex(secp256k1.sign(digest, key, { prehash: false, format: 'compact' }))
      if (!SIG128_RE.test(signature)) return fail(500, 'unavailable')
      return { ok: true, body: { invoice, receiverPin, expiresAt, signature } }
    }, { staleStatus: 409, staleError: 'stale_profile' }),
  )
}

async function readBoundedJson(request, maxBytes) {
  if (!request.body) return { err: reply(400, { error: 'missing_body' }) }
  const reader = request.body.getReader()
  const buf = new Uint8Array(maxBytes)
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (total + value.byteLength > maxBytes) {
      await reader.cancel()
      return { err: reply(413, { error: 'payload_too_large' }) }
    }
    buf.set(value, total)
    total += value.byteLength
  }
  try {
    return { data: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, total))) }
  } catch {
    return { err: reply(400, { error: 'invalid_json' }) }
  }
}

export async function handleHostedInvoice(request, env, { slotImpl = slot } = {}) {
  let url
  try { url = new URL(request.url) } catch { return reply(400, { error: 'bad_request' }) }
  if (url.origin !== PUBLIC_ORIGIN || url.pathname !== '/api/aliases/invoice')
    return reply(404, { error: 'not_found' })
  if (request.url.includes('?')) return reply(400, { error: 'query_not_allowed' })
  if (request.method !== 'POST')
    return reply(405, { error: 'method_not_allowed' }, { allow: 'POST' })
  if (request.headers.get('origin') !== PUBLIC_ORIGIN)
    return reply(403, { error: 'forbidden' })
  const limiter = env?.RECEIVER_LIMIT ?? env?.TRANSFER_LIMIT
  if (!limiter?.limit || !env?.PAYMENT_ROUTES) return reply(503, { error: 'unavailable' })
  if (!JSON_CT_RE.test(request.headers.get('content-type') || ''))
    return reply(415, { error: 'unsupported_media_type' })
  const cl = request.headers.get('content-length')?.trim()
  if (cl !== undefined && !/^\d+$/.test(cl)) return reply(400, { error: 'invalid_content_length' })
  if (cl !== undefined && Number(cl) > MAX_INVOICE_REQUEST_BYTES)
    return reply(413, { error: 'payload_too_large' })
  // Namespace payer invoice requests so they cannot starve owner transfer/rails limits.
  const limitKey = 'invoice:' + (request.headers.get('CF-Connecting-IP') || 'unknown')
  if (!(await limiter.limit({ key: limitKey })).success)
    return reply(429, { error: 'rate_limited' })
  const parsedBody = await readBoundedJson(request, MAX_INVOICE_REQUEST_BYTES)
  if (parsedBody.err) return parsedBody.err
  const body = parsedBody.data
  if (!exactKeys(body, ['alias', 'amountSats', 'challenge', 'profileHash']))
    return reply(400, { error: 'bad_request' })
  const req = parseInvoiceInput(body)
  if (!req) return reply(400, { error: 'bad_request' })
  try {
    const result = await slotImpl(env, req.name, req.host).hostedInvoice({
      alias: req.alias, name: req.name, domain: req.host,
      profileHash: req.profileHash, amountSats: req.amountSats, challenge: req.challenge,
    })
    if (!result?.ok)
      return reply(result?.status ?? 503, { error: result?.error ?? 'unavailable' })
    const { invoice, receiverPin, expiresAt, signature } = result.body ?? {}
    if (
      typeof invoice !== 'string' || typeof receiverPin !== 'string' ||
      !Number.isSafeInteger(expiresAt) || typeof signature !== 'string'
    ) return reply(502, { error: 'invalid_invoice' })
    return reply(200, { invoice, receiverPin, expiresAt, signature })
  } catch {
    return reply(503, { error: 'unavailable' })
  }
}
