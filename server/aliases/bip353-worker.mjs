// Cloudflare Worker side of BIP-353: the public route and one Durable Object per alias.
//
// Off unless BIP353 is `on`. `withdraw` also removes the records already published.
import { Bip353Error, createBip353Service, createSealer, handleBip353 } from './bip353.mjs'
import { boardingDescriptor } from './descriptor.mjs'
import { ownerPublisher } from './bip353-authority.mjs'
import { cloudflarePublisher, dnssecVerifier, DnsError } from './bip353-dns.mjs'
import { ESPLORA, esploraChain } from './bitcoin-chain.mjs'
import { paymentOwner, authorizeWalletPayment, aliasV2Registry, hasLightningV2, readBody } from './v2-worker.mjs'
import { aliasJson, challengeFor, parseAlias } from './v2.mjs'

const ORIGIN = 'https://daemon.satspath.com'
export const BIP353_PREFIX = '/api/aliases/v2/bip353/'
const mode = (env) => (['on', 'withdraw'].includes(env.BIP353) ? env.BIP353 : 'off')
const error = (status, code) => aliasJson(status, { error: code })

/** Wallet aliases are controlled by the key behind their Ark address, as for every other change to them. */
const walletOwner = (row) =>
  row?.live === true && typeof row.arkAddress === 'string' ? 'wallet:' + row.arkAddress : null

const matchesBoarding = (row, address) =>
  row?.live === true &&
  typeof address === 'string' &&
  row.onchainAddress === address &&
  (!row.rails || row.rails.onchain === true)

/**
 * `slot(env, name, domain).get()` reads the wallet directory. It wins over the passkey registry.
 * @returns {Promise<string | null>} who controls the alias now
 */
async function currentOwner(env, alias, slot) {
  const { name, domain } = parseAlias(alias)
  const row = await slot(env, name, domain).get()
  if (row) return walletOwner(row)
  const { status, data } = await aliasV2Registry(env)('owner', { alias })
  if (status !== 200) throw new Error('registry')
  return data.owner
}

/** Call it for BIP353_PREFIX paths, before handleAliasV2. */
export async function handleBip353Request(request, env, { slot, verifyOwner }) {
  const url = new URL(request.url)
  if (url.origin !== ORIGIN || !url.pathname.startsWith(BIP353_PREFIX)) return error(404, 'not_found')
  const { method } = request
  if (method !== 'GET' && method !== 'POST') return error(405, 'method_not_allowed')
  if (method === 'POST' && request.headers.get('origin') !== ORIGIN) return error(403, 'origin')
  if (method === 'POST' && url.search) return error(400, 'query_not_allowed')
  if (mode(env) === 'off') return error(503, 'bip353_disabled')
  try {
    const key = 'bip353:' + (request.headers.get('cf-connecting-ip') || 'unknown')
    if (!(await env.ALIAS_V2_LIMIT.limit({ key })).success) return error(429, 'rate_limited')
    let body
    if (method === 'POST') {
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || ''))
        return error(415, 'json_only')
      const bytes = await readBody(request)
      if (!bytes) return error(413, 'too_large')
      try {
        body = JSON.parse(new TextDecoder().decode(bytes))
      } catch {
        return error(400, 'bad_json')
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return error(400, 'bad_json')
    }
    if (!parseAlias(method === 'GET' ? url.searchParams.get('alias') : body.alias)) return error(400, 'invalid_alias')

    let delegatedOwner
    const authorize = async (action, payload, { nonce, assertion, proof, boarding }) => {
      const { alias } = payload
      const registry = aliasV2Registry(env)
      const { name, domain } = parseAlias(alias)
      const row = await slot(env, name, domain).get()
      if (
        action === 'bip353-boarding' &&
        (!boarding ||
          !matchesBoarding(row, payload.address) ||
          payload.descriptor !== boardingDescriptor(payload.address))
      )
        throw new Bip353Error('forbidden')
      if (!row) {
        const { status, data } = await registry('authorize', { alias, action, payload, nonce, assertion })
        if (status !== 200) throw new Bip353Error(data.error === 'not_found' ? 'not_found' : 'forbidden')
        return data.owner
      }
      const owner = walletOwner(row)
      if (
        owner &&
        !proof &&
        assertion &&
        (await authorizeWalletPayment(env, row, action, payload, { nonce, assertion }))
      ) {
        delegatedOwner = await paymentOwner(row)
        return owner
      }
      if (!owner || !proof) throw new Bip353Error('forbidden')
      if (!(await registry('nonce', { nonce })).data.ok) throw new Bip353Error('forbidden')
      const message = await challengeFor(action, nonce, payload)
      if (action === 'bip353-boarding' && (await verifyOwner(payload.address, boarding, message)) !== true)
        throw new Bip353Error('forbidden')
      if ((await verifyOwner(row.arkAddress, proof, message)) !== true) throw new Bip353Error('forbidden')
      return owner
    }
    const run = async (alias, operation, args) => {
      const object = env.ALIAS_BIP353.get(env.ALIAS_BIP353.idFromName(alias))
      const response = await object.fetch('https://bip353.internal/', {
        method: 'POST',
        body: JSON.stringify({ alias, operation, args, delegatedOwner }),
      })
      const data = await response.json()
      if (response.status !== 200) throw new Bip353Error(data.error)
      return data
    }
    const route = url.pathname.slice(BIP353_PREFIX.length)
    return aliasJson(...(await handleBip353({ method, route, query: url.searchParams, body }, { authorize, run })))
  } catch {
    return error(503, 'unavailable')
  }
}

/**
 * The Durable Object class. index.mjs exports it as AliasBip353:
 *   export const AliasBip353 = defineAliasBip353({ slot, loadSdk })
 * `loadSdk` returns the initialized SDK (see dnssec-sdk.mjs).
 */
export const defineAliasBip353 = ({ slot, loadSdk, chain, publisher, verifyDns }) =>
  class AliasBip353 {
    constructor(ctx, env) {
      this.storage = ctx.storage
      this.env = env
    }

    service(alias, maintenance = false, legacy = false) {
      // A legacy pin can import an existing TXT. New owners can start only from signed absence.
      const authoritative = !publisher && this.env.DNS_PUBLISHER === 'authoritative'
      const pins = authoritative && this.env.BIP353_OWNER_PINS ? JSON.parse(this.env.BIP353_OWNER_PINS) : {}
      const enrolled = Object.hasOwn(pins, alias)
      const automatic = authoritative && !legacy && !enrolled && !!this.env.DNS_AUTHORITY?.publish
      if (authoritative && !enrolled && !automatic && !maintenance) throw new Error('unsupported DNS publisher')
      if (
        !publisher &&
        !authoritative &&
        this.env.DNS_PUBLISHER !== undefined &&
        this.env.DNS_PUBLISHER !== 'cloudflare'
      )
        throw new Error('unsupported DNS publisher')
      if (this.current) {
        if (this.currentAlias !== alias) throw new Error('alias mismatch')
        if (authoritative && !enrolled && !maintenance && !this.current.automatic) throw new DnsError('dns_busy')
        return this.current
      }
      this.currentAlias = alias
      const { env, storage } = this
      this.current = createBip353Service({
        alias,
        store: {
          get: (key) => storage.get(key),
          put: (key, value) => storage.put(key, value),
          delete: (key) => storage.delete(key),
          list: (prefix) => storage.list({ prefix }),
        },
        // DNS_TOKEN is the token the Worker already uses. BIP353_DNS_TOKEN can narrow it to another zone.
        publisher:
          publisher ??
          (enrolled || automatic
            ? ownerPublisher(alias, automatic ? null : pins[alias], storage, env.DNS_AUTHORITY, automatic)
            : cloudflarePublisher({
                zoneId: env.DNS_ZONE_ID,
                token: env.BIP353_DNS_TOKEN || env.DNS_TOKEN,
                ttl: Number(env.BIP353_TTL) || 60,
              })),
        verifyDns: verifyDns ?? dnssecVerifier(loadSdk),
        chain: chain ?? esploraChain({ urls: env.BIP353_ESPLORA?.split(',') ?? ESPLORA }),
        sealer: createSealer(env.BIP353_KEY),
        mode: () => mode(env),
        boardingMatches: async (owner, address) => {
          const { name, domain } = parseAlias(alias)
          const row = await slot(env, name, domain).get()
          return walletOwner(row) === owner && matchesBoarding(row, address)
        },
        ownerOf: () => currentOwner(env, alias, slot),
        needsOffer: automatic
          ? async () => {
              const { name, domain } = parseAlias(alias)
              const row = await slot(env, name, domain).get()
              if (!row) return hasLightningV2(env, alias)
              return Boolean(row?.live && row.lnurl && (!row.rails || row.rails.lightning))
            }
          : undefined,
        confirmations: Math.max(1, Number(env.BIP353_CONFIRMATIONS) || 1),
        schedule: (at) => storage.setAlarm(at),
      })
      return this.current
    }

    async selectService(alias, maintenance) {
      if (!publisher && this.env.DNS_PUBLISHER === 'authoritative') {
        const state = await this.storage.get('state')
        const journal = await this.storage.get('bip353-authority:' + alias)
        if (journal && !this.env.DNS_AUTHORITY?.publish) throw new DnsError('dns_unavailable')
        // Existing Cloudflare records retain maintenance until explicitly pinned.
        if (!journal && (state?.target || state?.offer || state?.dns?.uri)) {
          const pins = JSON.parse(this.env.BIP353_OWNER_PINS || '{}')
          if (!Object.hasOwn(pins, alias)) {
            if (!maintenance) throw new DnsError('dns_busy')
            return this.service(alias, true, true)
          }
        }
      }
      return this.service(alias, maintenance)
    }

    async fetch(request) {
      const { alias, operation, args, delegatedOwner } = await request.json()
      if (this.env.DNS_CUTOVER_FREEZE === 'on' && !['status', 'history'].includes(operation))
        return Response.json({ error: 'unavailable' }, { status: 503 })
      try {
        const maintenance =
          ['disable', 'status', 'history'].includes(operation) || (operation === 'offer' && args[1] === null)
        const service = await this.selectService(alias, maintenance)
        if (!maintenance && service.automatic) {
          const { name, domain } = parseAlias(alias)
          const row = await slot(this.env, name, domain).get()
          if (row) {
            const split =
              row.splitDns === true ||
              this.env.ARK_DNS_SPLIT === 'on' ||
              this.env.ARK_DNS_SPLIT?.split(',').some((s) => s.trim() === alias)
            if (!split || row.unifiedDns) throw new Bip353Error('dns_busy')
            if (!walletOwner(row) || walletOwner(row) !== args[0]) throw new Bip353Error('forbidden')
          } else if (!args[0] || (await currentOwner(this.env, alias, slot)) !== args[0]) {
            throw new Bip353Error('forbidden')
          }
        }
        // Recheck queued delegated writes, including disable and offer removal.
        if (delegatedOwner !== undefined) {
          const { name, domain } = parseAlias(alias)
          const live = await slot(this.env, name, domain).get()
          if (!walletOwner(live) || (await paymentOwner(live)) !== delegatedOwner) throw new Bip353Error('forbidden')
        }
        // The alarm has no request to read the alias from.
        if (['register', 'offer', 'boarding'].includes(operation)) await this.storage.put('alias', alias)
        return Response.json(await service[operation](...args))
      } catch (e) {
        return Response.json(
          { error: e instanceof Bip353Error || e instanceof DnsError ? e.code : 'unavailable' },
          { status: 422 },
        )
      }
    }

    async alarm() {
      const alias = await this.storage.get('alias')
      if (!alias) return
      if (this.env.DNS_CUTOVER_FREEZE === 'on') {
        await this.storage.setAlarm(Date.now() + 60_000)
        return
      }
      try {
        await (await this.selectService(alias, true)).tick()
      } catch (error) {
        // tick may already have scheduled its own backoff in a finally block.
        await this.storage.transaction(async (tx) => {
          if ((await tx.getAlarm()) === null) await tx.setAlarm(Date.now() + 60_000)
        })
        throw error
      }
    }
  }
