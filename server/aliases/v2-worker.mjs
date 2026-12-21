import { aliasJson, createAliasService, parseAlias, registrationTarget } from './v2.mjs'

const RP_ID = 'daemon.satspath.com'
const ORIGIN = 'https://' + RP_ID
const PREFIX = '/api/aliases/v2/'
const EXPIRY_BATCH = 64 // Two keys per challenge, up to 128 deletes per call.
const error = (status, code) => aliasJson(status, { error: code })

// Bound chunked uploads at the edge, before forwarding anything to the shared object.
async function readBody(request) {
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

export async function handleAliasV2(request, env, { slot, isProtectedName }) {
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
    if (target && (isProtectedName(target.name) || (await slot(env, target.name, target.domain).get()))) {
      return method === 'GET' ? aliasJson(200, { alias: target.alias, available: false }) : error(409, 'taken')
    }

    const registry = env.ALIAS_V2.get(env.ALIAS_V2.idFromName('registry'))
    const headers = method === 'POST' ? { origin: ORIGIN, 'content-type': 'application/json' } : {}
    return await registry.fetch(request.url, { method, headers, body })
  } catch {
    return error(503, 'unavailable')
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
      })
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
