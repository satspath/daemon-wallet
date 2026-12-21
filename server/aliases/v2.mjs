// SatsPath alias service v2: aliases controlled by a passkey, with routes the owner brings.
//
// No spending key is generated, held or derived here. An alias maps to public destinations
// (on-chain addresses, a Lightning Address or LNURL, an Ark address) and to the public key of
// a WebAuthn credential that alone can change them.
//
// Runtime: Fetch API + WebCrypto only, so the same module runs in the Cloudflare Worker and in
// Node (the local Vite mock). Storage is injected: { get(key), put(key, value), delete(key) }.

const enc = new TextEncoder()
const NONCE_TTL_MS = 5 * 60_000
const DOMAINS = ['daemon.satspath.com', 'satspath.com']
const FOUNDERS_DOMAIN = 'satspath.com'
const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const MAX_ADDRESSES = 20
export const CHALLENGE_TAG = 'satspath-alias-v2'

// ---------------------------------------------------------------------------
// Encoding helpers

export const b64url = {
  encode(bytes) {
    let s = ''
    for (const b of bytes) s += String.fromCharCode(b)
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  },
  decode(text) {
    if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('bad base64url')
    const s = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4))
    return Uint8Array.from(s, (c) => c.charCodeAt(0))
  },
}

export const canonicalJson = (value) => {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  if (value && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + canonicalJson(v)).join(',') + '}'
  }
  return JSON.stringify(value)
}

const sha256 = async (bytes) => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))

const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let i = 0
  for (const p of parts) {
    out.set(p, i)
    i += p.length
  }
  return out
}

const equalBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])

/** The WebAuthn challenge binds the server nonce to the exact request. Client and service compute it alike. */
export const challengeFor = (action, nonce, payload) =>
  sha256(enc.encode(`${CHALLENGE_TAG}\n${action}\n${nonce}\n${canonicalJson(payload)}`))

// ---------------------------------------------------------------------------
// Route validation (syntax; the wallet validates strictly before sending)

const ONCHAIN_RE = /^(?:bc1[ac-hj-np-z02-9]{11,87}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/
const LN_ADDRESS_RE = /^[a-z0-9._+-]{1,64}@[a-z0-9.-]{1,189}\.[a-z]{2,63}$/
const LNURL_RE = /^LNURL1[02-9AC-HJ-NP-Z]{20,1900}$/
const ARK_RE = /^ark1[ac-hj-np-z02-9]{20,500}$/

export function validateRoutes(routes) {
  if (!routes || typeof routes !== 'object' || Array.isArray(routes)) return false
  const keys = Object.keys(routes)
  if (!keys.length || keys.some((k) => !['onchain', 'lightning', 'ark'].includes(k))) return false
  const { onchain, lightning, ark } = routes
  if (onchain !== undefined) {
    const list = onchain?.addresses
    if (!Array.isArray(list) || !list.length || list.length > MAX_ADDRESSES) return false
    if (new Set(list).size !== list.length || !list.every((a) => typeof a === 'string' && ONCHAIN_RE.test(a)))
      return false
    if (Object.keys(onchain).length !== 1) return false
  }
  if (lightning !== undefined) {
    if (!lightning || typeof lightning !== 'object') return false
    const { address, lnurl } = lightning
    if ((address === undefined) === (lnurl === undefined) || Object.keys(lightning).length !== 1) return false
    if (address !== undefined && !(typeof address === 'string' && LN_ADDRESS_RE.test(address))) return false
    if (lnurl !== undefined && !(typeof lnurl === 'string' && LNURL_RE.test(lnurl))) return false
    if (typeof address === 'string' && DOMAINS.includes(address.split('@')[1])) return false
  }
  if (ark !== undefined) {
    if (!ark || typeof ark.address !== 'string' || !ARK_RE.test(ark.address) || Object.keys(ark).length !== 1)
      return false
  }
  return true
}

// ---------------------------------------------------------------------------
// WebAuthn

const ES256 = -7
const RS256 = -257

/** DER ECDSA signature → raw r||s (64 bytes) as WebCrypto expects. */
export function derToRaw(der) {
  if (der[0] !== 0x30) throw new Error('bad signature')
  let i = 2
  const read = () => {
    if (der[i] !== 0x02) throw new Error('bad signature')
    const len = der[i + 1]
    let n = der.slice(i + 2, i + 2 + len)
    i += 2 + len
    while (n.length > 32 && n[0] === 0) n = n.slice(1)
    if (n.length > 32) throw new Error('bad signature')
    return concat(new Uint8Array(32 - n.length), n)
  }
  return concat(read(), read())
}

const importKey = (spki, alg) =>
  alg === ES256
    ? crypto.subtle.importKey('spki', spki, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
    : crypto.subtle.importKey('spki', spki, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])

const parseClientData = (bytes) => {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return null
  }
}

/** Checks clientDataJSON and authenticatorData shared by create and get. */
async function checkCeremony({ clientDataJSON, authenticatorData, type, challenge, origins, rpId }) {
  const client = parseClientData(clientDataJSON)
  if (!client || client.type !== type || !origins.includes(client.origin) || client.crossOrigin === true) return null
  let got
  try {
    got = b64url.decode(client.challenge)
  } catch {
    return null
  }
  if (!equalBytes(got, challenge)) return null
  if (authenticatorData.length < 37) return null
  if (!equalBytes(authenticatorData.slice(0, 32), await sha256(enc.encode(rpId)))) return null
  const flags = authenticatorData[32]
  // User present and user verified: the passkey was unlocked by its owner.
  if ((flags & 0x01) === 0 || (flags & 0x04) === 0) return null
  const signCount = new DataView(authenticatorData.buffer, authenticatorData.byteOffset).getUint32(33)
  return { flags, signCount }
}

async function verifyAssertion(cred, assertion, challenge, origins, rpId) {
  let clientDataJSON, authenticatorData, signature
  try {
    clientDataJSON = b64url.decode(assertion.clientDataJSON)
    authenticatorData = b64url.decode(assertion.authenticatorData)
    signature = b64url.decode(assertion.signature)
  } catch {
    return null
  }
  const ceremony = await checkCeremony({ clientDataJSON, authenticatorData, type: 'webauthn.get', challenge, origins, rpId })
  if (!ceremony) return null
  // A counter that stops increasing means a cloned authenticator (0 means the authenticator keeps none).
  if (ceremony.signCount !== 0 && ceremony.signCount <= cred.signCount) return null
  const signed = concat(authenticatorData, await sha256(clientDataJSON))
  try {
    const key = await importKey(b64url.decode(cred.publicKey), cred.alg)
    const ok =
      cred.alg === ES256
        ? await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, derToRaw(signature), signed)
        : await crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, signature, signed)
    return ok ? ceremony : null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Service

export const aliasJson = (status, body) =>
  Response.json(body, {
    status,
    headers: {
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    },
  })

const err = (status, code) => aliasJson(status, { error: code })

export const parseAlias = (alias) => {
  if (typeof alias !== 'string') return null
  const at = alias.indexOf('@')
  const name = alias.slice(0, at)
  const domain = alias.slice(at + 1)
  return at > 0 && NAME_RE.test(name) && DOMAINS.includes(domain) ? { name, domain, alias } : null
}

export const registrationTarget = ({ name, domain }) =>
  typeof name === 'string' && typeof domain === 'string' ? parseAlias(`${name}@${domain}`) : null

const publicRecord = (rec) => ({ alias: rec.alias, routes: rec.routes, revision: rec.revision, updatedAt: rec.updatedAt })

/**
 * @param {{ store: { get(k: string): Promise<any>, put(k: string, v: any): Promise<void>, delete(k: string): Promise<void> },
 *   origins: string[], rpId: string, foundersCode?: string, reserved?: string[], now?: () => number }} options
 */
export function createAliasService({ store, origins, rpId, foundersCode, reserved = [], now = Date.now }) {
  const takeNonce = async (nonce) => {
    if (typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{22,64}$/.test(nonce)) return false
    const entry = await store.get('nonce:' + nonce)
    if (!entry) return false
    await store.delete('nonce:' + nonce) // single use
    return entry.expiresAt > now()
  }

  const isTaken = async (alias) => reserved.includes(alias) || !!(await store.get('alias:' + alias))

  async function challenge() {
    const nonce = b64url.encode(crypto.getRandomValues(new Uint8Array(24)))
    const expiresAt = now() + NONCE_TTL_MS
    await store.put('nonce:' + nonce, { expiresAt })
    return aliasJson(200, { nonce, expiresAt })
  }

  async function available(url) {
    const target = parseAlias(url.searchParams.get('alias'))
    if (!target) return err(400, 'invalid_alias')
    return aliasJson(200, { alias: target.alias, available: !(await isTaken(target.alias)) })
  }

  async function lookup(alias) {
    const target = parseAlias(alias)
    if (!target) return err(400, 'invalid_alias')
    const rec = await store.get('alias:' + target.alias)
    return rec ? aliasJson(200, publicRecord(rec)) : err(404, 'not_found')
  }

  async function register(body) {
    const { name, domain, routes, nonce, credential, clientDataJSON, authenticatorData, foundersCode: code } = body
    const target = registrationTarget(body)
    if (!target) return err(400, 'invalid_alias')
    if (!validateRoutes(routes)) return err(400, 'invalid_routes')
    if (domain === FOUNDERS_DOMAIN && (!foundersCode || code !== foundersCode)) return err(401, 'founders_code')
    if (
      !credential ||
      typeof credential.id !== 'string' ||
      typeof credential.publicKey !== 'string' ||
      ![ES256, RS256].includes(credential.alg)
    )
      return err(400, 'invalid_credential')
    if (!(await takeNonce(nonce))) return err(400, 'expired_challenge')

    let clientData, authData, credId, spki
    try {
      clientData = b64url.decode(clientDataJSON)
      authData = b64url.decode(authenticatorData)
      credId = b64url.decode(credential.id)
      spki = b64url.decode(credential.publicKey)
    } catch {
      return err(400, 'invalid_credential')
    }
    const expected = await challengeFor('register', nonce, { name, domain, routes })
    const ceremony = await checkCeremony({
      clientDataJSON: clientData,
      authenticatorData: authData,
      type: 'webauthn.create',
      challenge: expected,
      origins,
      rpId,
    })
    // Attested credential data must be present and name this credential.
    if (!ceremony || (ceremony.flags & 0x40) === 0 || authData.length < 55) return err(400, 'invalid_credential')
    const idLen = (authData[53] << 8) | authData[54]
    if (!equalBytes(authData.slice(55, 55 + idLen), credId)) return err(400, 'invalid_credential')
    try {
      await importKey(spki, credential.alg)
    } catch {
      return err(400, 'invalid_credential')
    }

    if (await isTaken(target.alias)) return err(409, 'taken')
    if (await store.get('cred:' + credential.id)) return err(409, 'credential_in_use')
    const rec = {
      alias: target.alias,
      routes,
      revision: 1,
      updatedAt: now(),
      credential: { id: credential.id, publicKey: credential.publicKey, alg: credential.alg, signCount: ceremony.signCount },
    }
    await store.put('alias:' + target.alias, rec)
    await store.put('cred:' + credential.id, { alias: target.alias })
    return aliasJson(201, publicRecord(rec))
  }

  async function update(body) {
    const { alias, routes, revision, nonce, assertion } = body
    const target = parseAlias(alias)
    if (!target) return err(400, 'invalid_alias')
    if (!validateRoutes(routes)) return err(400, 'invalid_routes')
    if (!assertion || typeof assertion.credentialId !== 'string') return err(400, 'invalid_assertion')
    if (!(await takeNonce(nonce))) return err(400, 'expired_challenge')
    const rec = await store.get('alias:' + target.alias)
    if (!rec) return err(404, 'not_found')
    if (rec.credential.id !== assertion.credentialId) return err(403, 'forbidden')
    if (revision !== rec.revision) return err(409, 'stale_revision')
    const expected = await challengeFor('update', nonce, { alias: target.alias, routes, revision })
    const ceremony = await verifyAssertion(rec.credential, assertion, expected, origins, rpId)
    if (!ceremony) return err(403, 'forbidden')
    const next = {
      ...rec,
      routes,
      revision: rec.revision + 1,
      updatedAt: now(),
      credential: { ...rec.credential, signCount: ceremony.signCount },
    }
    await store.put('alias:' + target.alias, next)
    return aliasJson(200, publicRecord(next))
  }

  async function login(body) {
    const { nonce, assertion } = body
    if (!assertion || typeof assertion.credentialId !== 'string') return err(400, 'invalid_assertion')
    if (!(await takeNonce(nonce))) return err(400, 'expired_challenge')
    const link = await store.get('cred:' + assertion.credentialId)
    const rec = link && (await store.get('alias:' + link.alias))
    if (!rec) return err(404, 'not_found')
    const expected = await challengeFor('login', nonce, {})
    const ceremony = await verifyAssertion(rec.credential, assertion, expected, origins, rpId)
    if (!ceremony) return err(403, 'forbidden')
    await store.put('alias:' + rec.alias, { ...rec, credential: { ...rec.credential, signCount: ceremony.signCount } })
    return aliasJson(200, publicRecord(rec))
  }

  /** Returns a Response for /api/aliases/v2/* paths, or null for anything else. */
  async function handle(request) {
    const url = new URL(request.url)
    const path = url.pathname
    if (!path.startsWith('/api/aliases/v2/')) return null
    const route = path.slice('/api/aliases/v2/'.length)
    try {
      if (request.method === 'GET') {
        if (route === 'available') return await available(url)
        if (route.startsWith('alias/')) return await lookup(decodeURIComponent(route.slice(6)))
        return err(404, 'not_found')
      }
      if (request.method !== 'POST') return err(405, 'method_not_allowed')
      const origin = request.headers.get('origin')
      if (origin && !origins.includes(origin)) return err(403, 'origin')
      if (route === 'challenge') return await challenge()
      if (!(request.headers.get('content-type') || '').startsWith('application/json')) return err(415, 'json_only')
      const text = await request.text()
      if (text.length > 16_384) return err(413, 'too_large')
      let body
      try {
        body = JSON.parse(text)
      } catch {
        return err(400, 'bad_json')
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return err(400, 'bad_json')
      if (route === 'register') return await register(body)
      if (route === 'update') return await update(body)
      if (route === 'login') return await login(body)
      return err(404, 'not_found')
    } catch {
      return err(500, 'internal')
    }
  }

  return { handle }
}

/** In-memory storage for tests and the local mock. */
export const memoryStore = () => {
  const map = new Map()
  return {
    get: async (k) => (map.has(k) ? structuredClone(map.get(k)) : undefined),
    put: async (k, v) => void map.set(k, structuredClone(v)),
    delete: async (k) => void map.delete(k),
  }
}
