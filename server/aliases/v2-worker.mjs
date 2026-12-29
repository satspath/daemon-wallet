import { challengeFor, b64url, aliasJson, createAliasService, parseAlias, registrationTarget } from './v2.mjs'
import { createLightningResolver, LightningError, lnurlError, lnurlpName, lnurlReply } from './lightning.mjs'

const RP_ID = 'daemon.satspath.com'
const ORIGIN = 'https://' + RP_ID
const PREFIX = '/api/aliases/v2/'
const HOSTS = [RP_ID, 'satspath.com']
// Only this module can address the registry with these. Public requests keep the ORIGIN URL and
// get a new set of headers, so neither can be supplied from outside.
const ROUTE_URL = 'https://registry.internal/lightning/'
const AUTH_URL = 'https://registry.internal/bip353/'
const LEGACY_URL = 'https://registry.internal/reserve-legacy'
const CHECKS = 'x-lightning-checks'
const EXPIRY_BATCH = 64 // Two keys per challenge, up to 128 deletes per call.
const error = (status, code) => aliasJson(status, { error: code })

/** Kill switch for Lightning delegation. It also needs the Worker's public-address check. */
const lightningResolver = (env, { checkHost, fetchImpl }) =>
  env.LIGHTNING_DELEGATION === 'on' && checkHost
    ? createLightningResolver({ checkHost, fetchImpl, enabled: () => true })
    : undefined

/**
 * Providers are contacted here, never inside the registry transaction. The registry decides which
 * of these results matter: a destination the owner already had may be offline.
 */
async function checkDestinations(body, resolver) {
  let lightning
  try {
    lightning = JSON.parse(new TextDecoder().decode(body))?.routes?.lightning
  } catch {
    return {} // The service answers bad_json.
  }
  const addresses = [lightning?.address, lightning?.fallback].filter((a) => typeof a === 'string' && a.length <= 320)
  const results = await Promise.all(
    addresses.map(async (address) => {
      if (!resolver) return [address, 'lightning_disabled']
      try {
        await resolver.resolveAddress(address)
        return [address, 'ok']
      } catch (e) {
        return [address, e.code]
      }
    }),
  )
  return Object.fromEntries(results)
}

// Bound chunked uploads at the edge, before forwarding anything to the shared object.
export async function readBody(request) {
  const bytes = new Uint8Array(16_384)
  if (!request.body) return new Uint8Array(0)
  const reader = request.body.getReader()
  let offset = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (offset + value.byteLength > bytes.length) {
      await reader.cancel()
      return null
    }
    bytes.set(value, offset)
    offset += value.byteLength
  }
  return bytes.subarray(0, offset)
}

// Preserve existing links until the first transfer. Returning to an earlier
// Ark address must never restore a previous ownership term's grant.
export async function paymentOwner(row) {
  const identity = row.paymentTerm ? JSON.stringify([row.arkAddress, row.paymentTerm]) : row.arkAddress
  return b64url.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity))))
}

async function walletRow(env, slot, isProtectedName, alias) {
  const target = parseAlias(alias)
  if (!target || isProtectedName(target.name, target.domain)) return null
  const row = await slot(env, target.name, target.domain).get()
  if (!row?.live || !row.arkAddress || row.name !== target.name || (row.domain ?? RP_ID) !== target.domain) return null
  const owner = await paymentOwner(row)
  return { row, owner }
}

export async function authorizeWalletPayment(env, row, action, payload, approval) {
  const { alias } = payload
  const target = parseAlias(alias)
  if (
    !target ||
    !row?.live ||
    !row.arkAddress ||
    row.name !== target.name ||
    (row.domain ?? RP_ID) !== target.domain ||
    !approval?.assertion
  )
    return false
  const walletOwner = await paymentOwner(row)
  const { status } = await aliasV2Registry(env)('authorize', {
    alias,
    walletOwner,
    action,
    payload,
    nonce: approval.nonce,
    assertion: approval.assertion,
  })
  return status === 200
}
export async function handleAliasV2(request, env, { slot, isProtectedName, checkHost, fetchImpl, verifyOwner }) {
  const url = new URL(request.url)
  if (url.origin !== ORIGIN || !url.pathname.startsWith(PREFIX)) return error(404, 'not_found')
  const { method } = request
  if (method !== 'GET' && method !== 'POST') return error(405, 'method_not_allowed')
  if (method === 'POST' && request.headers.get('origin') !== ORIGIN) return error(403, 'origin')
  if (method === 'POST' && url.search) return error(400, 'query_not_allowed')

  try {
    const key = request.headers.get('cf-connecting-ip') || 'unknown'
    if (!(await env.ALIAS_V2_LIMIT.limit({ key })).success) return error(429, 'rate_limited')

    const route = url.pathname.slice(PREFIX.length)
    const resolver = lightningResolver(env, { checkHost, fetchImpl })
    if (method === 'GET' && route === 'lightning') {
      // Answered without storage: the service only validates the address and asks the provider.
      return await createAliasService({ store: null, origins: [ORIGIN], rpId: RP_ID, lightning: resolver }).handle(
        request,
      )
    }
    let target, body
    if (method === 'GET' && route === 'available') target = parseAlias(url.searchParams.get('alias'))
    if (method === 'POST' && route !== 'challenge') {
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || ''))
        return error(415, 'json_only')
      body = await readBody(request)
      if (!body) return error(413, 'too_large')
      if (route === 'register') {
        try {
          target = registrationTarget(JSON.parse(new TextDecoder().decode(body)))
        } catch {
          return error(400, 'bad_json')
        }
      }
    }

    // The legacy directory owns these names even when the v2 database is empty.
    if (
      target &&
      (isProtectedName(target.name, target.domain) || (await slot(env, target.name, target.domain).get()))
    ) {
      return method === 'GET' ? aliasJson(200, { alias: target.alias, available: false }) : error(409, 'taken')
    }

    const registry = env.ALIAS_V2.get(env.ALIAS_V2.idFromName('registry'))
    const headers = method === 'POST' ? { origin: ORIGIN, 'content-type': 'application/json' } : {}
    if (route === 'register' || route === 'update')
      headers[CHECKS] = encodeURIComponent(JSON.stringify(await checkDestinations(body, resolver)))
    if (route === 'wallet-access' && method === 'POST') {
      let input
      try {
        input = JSON.parse(new TextDecoder().decode(body))
      } catch {
        return error(400, 'bad_json')
      }
      const { alias, operation, nonce, version, proof, credential, authenticatorData, clientDataJSON } = input ?? {}
      if (operation === 'devices' && proof && typeof nonce === 'string') {
        const { change } = input
        if (!['add', 'list', 'edit', 'view', 'detach', 'remove'].includes(change?.op)) return error(400, 'bad_request')
        const current = await walletRow(env, slot, isProtectedName, alias)
        if (!current || !verifyOwner) return error(403, 'forbidden')
        const payload = { alias, change, ...(change.op === 'add' ? { credential } : {}) }
        const message = await challengeFor('identity-devices', nonce, payload)
        if ((await verifyOwner(current.row.arkAddress, proof, message)) !== true) return error(403, 'forbidden')
        const identity = await paymentOwner({ arkAddress: current.row.arkAddress })
        const call = aliasV2Registry(env)
        const retired = []
        if (change.op === 'view') {
          const snapshot = await call('capacity', { identity, change, alias })
          if (snapshot.status !== 200) return error(503, 'unavailable')
          // Only a verified change of owner or ownership term frees a slot.
          for (const scope of snapshot.data.scopes) {
            try {
              const live = await walletRow(env, slot, isProtectedName, scope.alias)
              if (live && live.owner !== scope.owner) retired.push(scope)
            } catch {
              continue
            }
          }
        }
        const { status, data } = await call('devices', {
          retired,
          identity,
          owner: current.owner,
          alias,
          nonce,
          change,
          credential,
          authenticatorData,
          clientDataJSON,
        })
        if (status !== 200) return error(status, data.error)
        // Only return membership for the requested live ownership term.
        return aliasJson(200, {
          devices: data.devices.map(({ scopes, ...device }) => {
            const scope = scopes.find((s) => s.alias === alias && s.owner === current.owner)
            return { ...device, mode: scope ? (scope.edit ? 'edit' : 'view') : 'off' }
          }),
        })
      }
      if (!['status', 'link', 'unlink', 'grant', 'revoke'].includes(operation) || !proof || typeof nonce !== 'string')
        return error(400, 'bad_request')
      const current = await walletRow(env, slot, isProtectedName, alias)
      if (!current || !verifyOwner) return error(403, 'forbidden')
      const payload =
        operation === 'link'
          ? { alias, credential }
          : operation === 'grant' || operation === 'revoke'
            ? { alias, version }
            : { alias }
      const message = await challengeFor('wallet-access-' + operation, nonce, payload)
      if ((await verifyOwner(current.row.arkAddress, proof, message)) !== true) return error(403, 'forbidden')
      return await registry.fetch(AUTH_URL + 'wallet-access', {
        method,
        body: JSON.stringify({
          alias,
          operation,
          version,
          nonce,
          credential,
          authenticatorData,
          clientDataJSON,
          owner: current.owner,
        }),
      })
    }
    const result = await registry.fetch(request.url, { method, headers, body })
    if (route !== 'login' || !result.ok) return result
    const login = await result.json()
    if (login.scopes) {
      const aliases = []
      let unavailable = false
      for (const scope of login.scopes) {
        let current
        try {
          current = await walletRow(env, slot, isProtectedName, scope.alias)
        } catch {
          unavailable = true
          continue
        }
        if (!current || current.owner !== scope.owner) continue
        const { rails, onchainAddress, lnurl } = current.row
        aliases.push({
          alias: scope.alias,
          paymentGrant: scope.paymentGrant,
          walletRails: {
            ark: rails?.ark ?? true,
            onchain: rails?.onchain ?? !!onchainAddress,
            lightning: rails?.lightning ?? !!lnurl,
          },
        })
      }
      if (!aliases.length && unavailable) return error(503, 'unavailable')
      return aliases.length ? aliasJson(200, { ...aliases[0], aliases }) : error(403, 'forbidden')
    }
    if (!login.walletOwner) return aliasJson(200, login)
    const current = await walletRow(env, slot, isProtectedName, login.alias)
    if (!current || current.owner !== login.walletOwner) return error(403, 'forbidden')
    const { rails } = current.row
    return aliasJson(200, {
      alias: login.alias,
      paymentGrant: login.paymentGrant,
      walletRails: {
        ark: rails?.ark ?? true,
        onchain: rails?.onchain ?? !!current.row.onchainAddress,
        lightning: rails?.lightning ?? !!current.row.lnurl,
      },
    })
  } catch {
    return error(503, 'unavailable')
  }
}

/**
 * LUD-16 for aliases held in the registry. Call it before the Worker's own lnurlp route, on both
 * hosts. Null means: continue with the existing routes. The v1 directory always wins.
 */
export async function payAliasV2(request, env, { slot, isProtectedName, checkHost, fetchImpl }) {
  const { hostname, pathname } = new URL(request.url)
  const name = lnurlpName(pathname)
  const resolver = lightningResolver(env, { checkHost, fetchImpl })
  if (!name || !HOSTS.includes(hostname) || !resolver) return null
  let routes
  try {
    if (isProtectedName(name, hostname) || (await slot(env, name, hostname).get())) return null
    const registry = env.ALIAS_V2.get(env.ALIAS_V2.idFromName('registry'))
    const response = await registry.fetch(ROUTE_URL + name + '@' + hostname)
    if (response.status !== 200) return null
    routes = await response.json()
  } catch {
    return null // The existing routes answer when either registry cannot be read.
  }
  if (request.method !== 'GET') return lnurlError('Method not allowed', 405)
  try {
    const key = 'pay:' + (request.headers.get('cf-connecting-ip') || 'unknown')
    if (!(await env.ALIAS_V2_LIMIT.limit({ key })).success) return lnurlError('Too many requests', 429)
    return lnurlReply(await resolver.resolvePayment(request, routes))
  } catch {
    return lnurlError()
  }
}

export async function hasLightningV2(env, alias) {
  const registry = env.ALIAS_V2.get(env.ALIAS_V2.idFromName('registry'))
  const response = await registry.fetch(ROUTE_URL + alias)
  if (response.status !== 200) throw new Error('alias_v2')
  const { lightning } = await response.json()
  return Boolean(lightning) && lightning.enabled !== false
}

// Only authenticated, validated V1 writers call this. The marker assigns a namespace,
// not an owner. A failed publication can retry through V1 without opening a V2 race.
export async function reserveLegacy(env, name, domain) {
  const registry = env.ALIAS_V2.get(env.ALIAS_V2.idFromName('registry'))
  const response = await registry.fetch(LEGACY_URL, { method: 'POST', body: JSON.stringify({ name, domain }) })
  if (response.status === 409) return false
  if (response.status !== 204) throw new Error('alias_v2')
  return true
}

/** For the v1 registration: it must refuse names held here. Throws if the registry cannot answer. */
export async function takenInV2(env, name, domain) {
  const registry = env.ALIAS_V2.get(env.ALIAS_V2.idFromName('registry'))
  const response = await registry.fetch(ROUTE_URL + name + '@' + domain)
  await response.body?.cancel?.().catch(() => {})
  if (response.status !== 200 && response.status !== 404) throw new Error('alias_v2')
  return response.status === 200
}

/**
 * Internal calls for the BIP-353 Worker: `authorize` checks a passkey signature, `nonce` spends a
 * challenge that another key signed, and `owner` says who controls an alias.
 */
export function aliasV2Registry(env) {
  const registry = env.ALIAS_V2.get(env.ALIAS_V2.idFromName('registry'))
  return async (call, input) => {
    const response = await registry.fetch(AUTH_URL + call, { method: 'POST', body: JSON.stringify(input) })
    return { status: response.status, data: await response.json() }
  }
}

// One registry keeps alias ownership, the reverse credential index and challenges
// in the same transaction. The existing AliasRoutes objects keep their own alarms.
export class AliasV2 {
  constructor(ctx, env) {
    this.storage = ctx.storage
    this.env = env
  }

  async fetch(request) {
    if (request.url === LEGACY_URL && request.method === 'POST') {
      const target = registrationTarget(await request.json())
      if (!target) return error(400, 'invalid_alias')
      return this.storage.transaction(async (tx) => {
        if (await tx.get('alias:' + target.alias)) return new Response(null, { status: 409 })
        await tx.put('legacy:' + target.alias, true)
        return new Response(null, { status: 204 })
      })
    }
    if (request.url.startsWith(ROUTE_URL)) {
      const rec = await this.storage.get('alias:' + request.url.slice(ROUTE_URL.length))
      if (!rec) return new Response(null, { status: 404 })
      const { lightning, ark } = rec.routes
      return Response.json({ lightning, ark })
    }
    const internal = request.url.startsWith(AUTH_URL) ? request.url.slice(AUTH_URL.length) : undefined
    const checks = JSON.parse(decodeURIComponent(request.headers.get(CHECKS) ?? '{}'))
    // Transaction callbacks may retry. Read the stream once outside the transaction.
    const body = request.body ? await request.arrayBuffer() : undefined
    return this.storage.transaction(async (tx) => {
      const store = {
        get: (key) => tx.get(key),
        delete: (key) => tx.delete(key),
        async put(key, value) {
          await tx.put(key, value)
          if (key.startsWith('nonce:')) {
            await tx.put('expiry:' + value.expiresAt + ':' + key, key)
            if ((await tx.getAlarm()) === null) await tx.setAlarm(value.expiresAt)
          }
        },
      }
      const service = createAliasService({
        store,
        rpId: RP_ID,
        origins: [ORIGIN],
        foundersCode: this.env.FOUNDERS_CODE,
        isReserved: (name, domain) => tx.get('legacy:' + name + '@' + domain),
        lightning: {
          async resolveAddress(address) {
            const result = Object.hasOwn(checks, address) ? checks[address] : 'lightning_unavailable'
            if (result !== 'ok') throw new LightningError(result)
          },
        },
      })
      if (internal) {
        const input = JSON.parse(new TextDecoder().decode(body))
        if (internal === 'capacity') {
          const { identity, change, alias } = input
          const list = await tx.get('devices:' + identity)
          const device = list?.find((d) => d.id === change.id && d.version === change.version)
          const rec = device && (await tx.get('device:' + device.id))
          const full = rec?.scopes.length >= 12 && !rec.scopes.some((s) => s.alias === alias)
          return Response.json({ scopes: full ? rec.scopes.map(({ alias, owner }) => ({ alias, owner })) : [] })
        }
        if (internal === 'devices') return service.devices(input)
        if (internal === 'wallet-access') return service.walletAccess(input)
        if (internal === 'authorize') return service.authorize(input)
        if (internal === 'nonce') return Response.json({ ok: await service.takeNonce(input.nonce) })
        if (internal === 'owner') return Response.json({ owner: await service.ownerOf(input.alias) })
        throw new Error('Unknown registry call')
      }
      const response = await service.handle(
        new Request(request.url, { method: request.method, headers: request.headers, body }),
      )
      // The service converts storage failures to 500. Never commit half a registration.
      if (!response || response.status >= 500) throw new Error('Alias transaction failed')
      if (this.env.WALLET_REVISION) response.headers.set('x-wallet-revision', this.env.WALLET_REVISION)
      return response
    })
  }

  async alarm() {
    await this.storage.transaction(async (tx) => {
      const now = Date.now()
      const entries = await tx.list({ prefix: 'expiry:', limit: EXPIRY_BATCH })
      const expired = []
      for (const [index, key] of entries) {
        const expiresAt = Number(index.split(':')[1])
        if (expiresAt > now) {
          await tx.setAlarm(expiresAt)
          break
        }
        expired.push(index, key)
      }
      if (expired.length) await tx.delete(expired)
      if (expired.length === EXPIRY_BATCH * 2) await tx.setAlarm(now + 1000)
    })
  }
}
