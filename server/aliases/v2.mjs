// SatsPath alias service v2: aliases controlled by a passkey, with routes the owner brings.
//
// No spending key is generated, held or derived here. An alias maps to public destinations
// (on-chain addresses, a Lightning Address or LNURL, an Ark address) and to the public key of
// a WebAuthn credential that alone can change them.
//
// Runtime: Fetch API + WebCrypto only, so the same module runs in the Cloudflare Worker and in
// Node (the local Vite mock). Storage is injected: { get(key), put(key, value), delete(key) }.

import { lnurlError, lnurlpName, lnurlReply } from './lightning.mjs'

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

/** Hosts under satspath.com are refused: an alias that points at an alias could loop. */
const isDestination = (address) =>
  typeof address === 'string' && LN_ADDRESS_RE.test(address) && !/[@.]satspath\.com$/.test(address)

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
    const { address, lnurl, fallback, enabled } = lightning
    if (Object.keys(lightning).some((k) => !['address', 'lnurl', 'fallback', 'enabled'].includes(k))) return false
    if ((address === undefined) === (lnurl === undefined)) return false
    if (address !== undefined && !isDestination(address)) return false
    if (lnurl !== undefined && !(typeof lnurl === 'string' && LNURL_RE.test(lnurl))) return false
    if (fallback !== undefined && (address === undefined || fallback === address || !isDestination(fallback)))
      return false
    // Only the exception is stored, so an active route has a single canonical form to sign.
    if (enabled !== undefined && enabled !== false) return false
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
  const ceremony = await checkCeremony({
    clientDataJSON,
    authenticatorData,
    type: 'webauthn.get',
    challenge,
    origins,
    rpId,
  })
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

/** What the owner gets back after proving control. Never includes the credential. */
const ownerRecord = (rec) => ({
  alias: rec.alias,
  routes: rec.routes,
  revision: rec.revision,
  updatedAt: rec.updatedAt,
})

/** What anyone can look up: active destinations only. */
const publicRecord = (rec) => {
  const { lightning, ...routes } = rec.routes
  if (lightning && lightning.enabled !== false) {
    const { fallback, ...active } = lightning
    routes.lightning = active
  }
  return { ...ownerRecord(rec), routes }
}

/**
 * @param {{ store: { get(k: string): Promise<any>, put(k: string, v: any): Promise<void>, delete(k: string): Promise<void> },
 *   origins: string[], rpId: string, foundersCode?: string, now?: () => number,
 *   isReserved?: (name: string, domain: string) => Promise<boolean> | boolean,
 *   lightning?: ReturnType<typeof import('./lightning.mjs').createLightningResolver>,
 *   limit?: (kind: 'pay' | 'probe' | 'read' | 'write', ip: string) => Promise<boolean> }} options
 */
export function createAliasService({
  store,
  origins,
  rpId,
  foundersCode,
  isReserved = () => false,
  lightning,
  limit = async () => true,
  now = Date.now,
}) {
  const takeNonce = async (nonce) => {
    if (typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{22,64}$/.test(nonce)) return false
    const entry = await store.get('nonce:' + nonce)
    if (!entry) return false
    await store.delete('nonce:' + nonce) // single use
    return entry.expiresAt > now()
  }

  const isTaken = async ({ name, domain, alias }) =>
    !!(await isReserved(name, domain)) || !!(await store.get('alias:' + alias))

  /**
   * Destinations being added must answer now. This shows the endpoint works, not who owns the
   * account. Unchanged ones are not checked, so a route can be disabled while its provider is down.
   */
  const checkAddedLightning = async (next, prev) => {
    if (!next) return null
    if (next.lnurl !== undefined) return prev?.lnurl === next.lnurl ? null : 'provider_not_allowed'
    const known = [prev?.address, prev?.fallback]
    for (const address of [next.address, next.fallback]) {
      if (!address || known.includes(address)) continue
      if (!lightning) return 'lightning_disabled'
      try {
        await lightning.resolveAddress(address)
      } catch (e) {
        return e?.code ?? 'lightning_unavailable'
      }
    }
    return null
  }

  /** One entry per revision, written before the change it describes. */
  const audit = (action, alias, revision, before, after) =>
    store.put(`audit:${alias}:${String(revision).padStart(8, '0')}`, {
      action,
      alias,
      revision,
      at: now(),
      before,
      after,
    })

  async function challenge() {
    const nonce = b64url.encode(crypto.getRandomValues(new Uint8Array(24)))
    const expiresAt = now() + NONCE_TTL_MS
    await store.put('nonce:' + nonce, { expiresAt })
    return aliasJson(200, { nonce, expiresAt })
  }

  async function available(url) {
    const target = parseAlias(url.searchParams.get('alias'))
    if (!target) return err(400, 'invalid_alias')
    return aliasJson(200, { alias: target.alias, available: !(await isTaken(target)) })
  }

  async function lookup(alias) {
    const target = parseAlias(alias)
    if (!target) return err(400, 'invalid_alias')
    const rec = await store.get('alias:' + target.alias)
    return rec ? aliasJson(200, publicRecord(rec)) : err(404, 'not_found')
  }

  async function probe(url) {
    const address = url.searchParams.get('address')
    if (!isDestination(address)) return err(400, 'invalid_routes')
    if (!lightning) return err(503, 'lightning_disabled')
    try {
      const { minSendable, maxSendable } = await lightning.resolveAddress(address)
      return aliasJson(200, { address, minSendable, maxSendable })
    } catch (e) {
      return e?.code === 'provider_not_allowed' ? err(400, e.code) : err(503, e?.code ?? 'lightning_unavailable')
    }
  }

  /** LUD-16 for the payer, without authentication. Null when the alias is not registered here. */
  async function lnurlp(request, name, hostname, ip) {
    if (request.method !== 'GET') return lnurlError('Method not allowed', 405)
    if (!(await limit('pay', ip))) return lnurlError('Too many requests', 429)
    const rec = DOMAINS.includes(hostname) && (await store.get(`alias:${name}@${hostname}`))
    if (!rec) return null
    try {
      return lnurlReply(await lightning.resolveRoute(rec.routes.lightning))
    } catch {
      return lnurlError()
    }
  }

  async function checkRegistration(body, action, payload) {
    const { nonce, credential, clientDataJSON, authenticatorData } = body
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
    const expected = await challengeFor(action, nonce, payload)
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

    const { id, publicKey, alg } = credential
    return { credential: { id, publicKey, alg, signCount: ceremony.signCount } }
  }

  // Internal only. A linked passkey never creates an alias: row and starts with view-only access.
  // Profile credentials use a separate index. Legacy links keep their original scope.
  async function devices({ identity, owner, alias, nonce, change, retired = [], ...attestation }) {
    const { op, id, label, version } = change
    const key = 'devices:' + identity
    const list = (await store.get(key)) ?? []
    if (op === 'add') {
      if (typeof label !== 'string' || !label.trim() || label.length > 32 || list.some((d) => d.label === label))
        return err(409, 'device_label')
      if (list.length >= 8) return err(409, 'device_limit')
      const checked = await checkRegistration({ ...attestation, nonce }, 'identity-add', { alias, label })
      if (checked instanceof Response) return checked
      const { credential } = checked
      if (await store.get('cred:' + credential.id)) return err(409, 'device_duplicate')
      const device = { id: crypto.randomUUID(), label, version: crypto.randomUUID() }
      const deviceKey = 'device:' + device.id
      await store.put(deviceKey, { credential, scopes: [{ alias, owner }] })
      await store.put('cred:' + credential.id, { deviceKey })
      list.push(device)
      await store.put(key, list)
    } else {
      if (!(await takeNonce(nonce))) return err(400, 'expired_challenge')
      if (op !== 'list') {
        const device = list.find((d) => d.id === id)
        if (!device || device.version !== version) return err(403, 'forbidden')
        const deviceKey = 'device:' + device.id
        const rec = await store.get(deviceKey)
        if (op === 'remove') {
          await store.delete('cred:' + rec.credential.id)
          await store.delete(deviceKey)
          list.splice(list.indexOf(device), 1)
        } else {
          const prior = rec.scopes.find((s) => s.alias === alias && s.owner === owner)
          if (op === 'edit' && !prior) return err(403, 'forbidden')
          // Only the edge supplies retired terms, and the device version must still match.
          const scopes = rec.scopes.filter(
            (s) => s.alias !== alias && !retired.some((r) => r.alias === s.alias && r.owner === s.owner),
          )
          if (op !== 'detach')
            scopes.push({ alias, owner, paymentGrant: op === 'edit' ? crypto.randomUUID() : undefined })
          if (scopes.length > 12) return err(409, 'scope_limit')
          await store.put(deviceKey, { ...rec, scopes })
          device.version = crypto.randomUUID()
        }
        await store.put(key, list)
      }
    }
    const devices = []
    for (const d of list) {
      const rec = await store.get('device:' + d.id)
      devices.push({
        ...d,
        scopes: rec.scopes.map((s) => ({ alias: s.alias, edit: !!s.paymentGrant, owner: s.owner })),
      })
    }
    return aliasJson(200, { devices })
  }
  async function walletAccess({ alias, operation, owner, nonce, version, ...attestation }) {
    if (!parseAlias(alias) || !owner || !['status', 'link', 'unlink', 'grant', 'revoke'].includes(operation))
      return err(400, 'bad_request')
    if (await store.get('alias:' + alias)) return err(409, 'taken')
    const key = 'wallet-access:' + alias
    const previous = await store.get(key)
    const linked = previous?.owner === owner
    if (operation !== 'link') {
      if (!(await takeNonce(nonce))) return err(400, 'expired_challenge')
      if (operation === 'status') {
        if (!linked) return aliasJson(200, { linked })
        if (!previous.version) {
          previous.version = crypto.randomUUID()
          await store.put(key, previous)
        }
        return aliasJson(200, { linked, version: previous.version, canEdit: previous.canEdit === true })
      }
      if (!linked) return err(404, 'not_found')
      if (operation === 'grant' || operation === 'revoke') {
        if (!version || version !== previous.version) return err(403, 'forbidden')
        const scope = { version: crypto.randomUUID(), canEdit: operation === 'grant' }
        await store.put(key, { ...previous, ...scope })
        return aliasJson(200, { linked, ...scope })
      }
      await store.delete('cred:' + previous.credential.id)
      await store.delete(key)
      return aliasJson(200, { linked: false })
    }
    const checked = await checkRegistration({ ...attestation, nonce }, 'wallet-link', { alias })
    if (checked instanceof Response) return checked
    const { credential } = checked
    if (linked || (await store.get('cred:' + credential.id))) return err(409, 'taken')
    if (previous) await store.delete('cred:' + previous.credential.id)
    const scope = { version: crypto.randomUUID(), canEdit: false }
    await store.put(key, { alias, owner, credential, ...scope })
    await store.put('cred:' + credential.id, { alias, wallet: true })
    return aliasJson(201, { linked: true, ...scope })
  }

  async function register(body) {
    const { name, domain, routes, foundersCode: code } = body
    const target = registrationTarget(body)
    if (!target) return err(400, 'invalid_alias')
    if (!validateRoutes(routes)) return err(400, 'invalid_routes')
    if (domain === FOUNDERS_DOMAIN && (!foundersCode || code !== foundersCode)) return err(401, 'founders_code')
    const checked = await checkRegistration(body, 'register', { name, domain, routes })
    if (checked instanceof Response) return checked
    const { credential } = checked
    if (await isTaken(target)) return err(409, 'taken')
    const problem = await checkAddedLightning(routes.lightning)
    if (problem) return err(422, problem)
    // The provider check may have let another claim through: look again right before writing.
    if (await store.get('alias:' + target.alias)) return err(409, 'taken')
    if (await store.get('cred:' + credential.id)) return err(409, 'credential_in_use')
    const rec = {
      alias: target.alias,
      routes,
      revision: 1,
      updatedAt: now(),
      credential,
    }
    await audit('register', target.alias, 1, null, routes)
    await store.put('alias:' + target.alias, rec)
    await store.put('cred:' + credential.id, { alias: target.alias })
    return aliasJson(201, ownerRecord(rec))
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
    // Older editors omit Ark even when the owner only edited another route.
    // Require the removal itself to be covered by the passkey assertion.
    const removingArk = !!rec.routes.ark && !routes.ark
    if (removingArk && body.removeArk !== true) return err(400, 'invalid_routes')
    const expected = await challengeFor('update', nonce, {
      alias: target.alias,
      routes,
      revision,
      ...(removingArk ? { removeArk: true } : {}),
    })
    const ceremony = await verifyAssertion(rec.credential, assertion, expected, origins, rpId)
    if (!ceremony) return err(403, 'forbidden')
    const problem = await checkAddedLightning(routes.lightning, rec.routes.lightning)
    if (problem) return err(422, problem)
    // Another change may have landed during the checks above.
    if ((await store.get('alias:' + target.alias))?.revision !== revision) return err(409, 'stale_revision')
    const next = {
      ...rec,
      routes,
      revision: rec.revision + 1,
      updatedAt: now(),
      credential: { ...rec.credential, signCount: ceremony.signCount },
    }
    await audit('update', target.alias, next.revision, rec.routes, routes)
    await store.put('alias:' + target.alias, next)
    return aliasJson(200, ownerRecord(next))
  }

  async function login(body) {
    const { nonce, assertion } = body
    if (!assertion || typeof assertion.credentialId !== 'string') return err(400, 'invalid_assertion')
    if (!(await takeNonce(nonce))) return err(400, 'expired_challenge')
    const link = await store.get('cred:' + assertion.credentialId)
    const key = link && (link.deviceKey ?? (link.wallet ? 'wallet-access:' : 'alias:') + link.alias)
    const rec = key && (await store.get(key))
    if (!rec) return err(404, 'not_found')
    const expected = await challengeFor('login', nonce, {})
    const ceremony = await verifyAssertion(rec.credential, assertion, expected, origins, rpId)
    if (!ceremony) return err(403, 'forbidden')
    await store.put(key, { ...rec, credential: { ...rec.credential, signCount: ceremony.signCount } })
    if (link.deviceKey) return aliasJson(200, { scopes: rec.scopes })
    if (link.wallet)
      return aliasJson(200, {
        alias: rec.alias,
        walletOwner: rec.owner,
        paymentGrant: rec.canEdit === true ? rec.version : undefined,
      })
    return aliasJson(200, ownerRecord(rec))
  }

  /**
   * For services beside this one: checks a one-time passkey signature by the alias owner over an
   * action and its payload. The action names keep it apart from the requests handled here.
   */
  async function authorize({ alias, action, payload, nonce, assertion, walletOwner = undefined }) {
    const delegated = walletOwner !== undefined
    const allowed = delegated
      ? ['wallet-rails', 'bip353-register', 'bip353-activate', 'bip353-disable', 'bip353-offer'].includes(action)
      : typeof action === 'string' && action.startsWith('bip353-')
    if (!allowed || payload?.alias !== alias) return err(400, 'invalid_assertion')
    if (!assertion || typeof assertion.credentialId !== 'string') return err(400, 'invalid_assertion')
    if (!(await takeNonce(nonce))) return err(400, 'expired_challenge')
    const target = parseAlias(alias)
    const link = delegated ? await store.get('cred:' + assertion.credentialId) : null
    const key = link?.deviceKey ?? (delegated ? 'wallet-access:' : 'alias:') + alias
    const rec = target && (await store.get(key))
    if (!rec) return err(404, 'not_found')
    if (link?.deviceKey) {
      const scope = rec.scopes.find((s) => s.alias === alias && s.owner === walletOwner)
      if (!scope?.paymentGrant) return err(403, 'forbidden')
      action += ':' + scope.paymentGrant
    } else if (delegated) {
      if (!walletOwner || rec.owner !== walletOwner || rec.canEdit !== true || !rec.version)
        return err(403, 'forbidden')
      action += ':' + rec.version
    }
    if (rec.credential.id !== assertion.credentialId) return err(403, 'forbidden')
    const expected = await challengeFor(action, nonce, payload)
    const ceremony = await verifyAssertion(rec.credential, assertion, expected, origins, rpId)
    if (!ceremony) return err(403, 'forbidden')
    await store.put(key, { ...rec, credential: { ...rec.credential, signCount: ceremony.signCount } })
    return aliasJson(200, { owner: 'passkey:' + rec.credential.id })
  }

  /** Who controls an alias held here, in the form authorize() returns it. */
  async function ownerOf(alias) {
    const rec = await store.get('alias:' + alias)
    return rec ? 'passkey:' + rec.credential.id : null
  }

  /** Returns a Response for /api/aliases/v2/* and LUD-16 lookups of aliases held here, else null. */
  async function handle(request) {
    const url = new URL(request.url)
    const path = url.pathname
    const ip = request.headers.get('cf-connecting-ip') || 'unknown'
    const payee = lnurlpName(path)
    if (payee) return lnurlp(request, payee, url.hostname, ip).catch(() => lnurlError())
    if (!path.startsWith('/api/aliases/v2/')) return null
    const route = path.slice('/api/aliases/v2/'.length)
    try {
      if (request.method === 'GET') {
        if (!(await limit(route === 'lightning' ? 'probe' : 'read', ip))) return err(429, 'rate_limited')
        if (route === 'lightning') return await probe(url)
        if (route === 'available') return await available(url)
        if (route.startsWith('alias/')) return await lookup(decodeURIComponent(route.slice(6)))
        return err(404, 'not_found')
      }
      if (request.method !== 'POST') return err(405, 'method_not_allowed')
      const origin = request.headers.get('origin')
      if (origin && !origins.includes(origin)) return err(403, 'origin')
      if (!(await limit('write', ip))) return err(429, 'rate_limited')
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

  return { devices, handle, authorize, ownerOf, takeNonce, walletAccess }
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
