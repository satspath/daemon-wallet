// Connects the v2 alias service to the private Cloudflare Worker. See docs/lightning-delegation.md.
//
// One Durable Object holds every v2 alias, so nonces, revisions and claims are serialized.
// The existing (v1) registry always wins: a v2 record can never shadow an alias it already serves.
import { createAliasService } from './v2.mjs'
import { createLightningResolver, lnurlError, lnurlpName } from './lightning.mjs'

const DAEMON = 'daemon.satspath.com'
const FOUNDERS = 'satspath.com'
const API = '/api/aliases/v2/'

/** Kill switch: anything but "on" leaves every request to the existing Worker. */
const isOn = (env) => env.LIGHTNING_DELEGATION === 'on'

const stub = (env) => env.ALIAS_V2.get(env.ALIAS_V2.idFromName('v2'))

/**
 * @param {{ checkHost: (host: string) => Promise<void>,
 *   takenInV1: (env: any, name: string, domain: string) => Promise<boolean>, fetchImpl?: typeof fetch }} deps
 */
export const createAliasV2 = ({ checkHost, takenInV1, fetchImpl }) =>
  class AliasV2 {
    constructor(ctx, env) {
      this.service = createAliasService({
        store: {
          get: (key) => ctx.storage.get(key),
          put: (key, value) => ctx.storage.put(key, value),
          delete: (key) => ctx.storage.delete(key),
        },
        origins: ['https://' + DAEMON],
        rpId: DAEMON,
        foundersCode: env.FOUNDERS_CODE,
        isReserved: (name, domain) => takenInV1(env, name, domain),
        lightning: createLightningResolver({ checkHost, fetchImpl, enabled: () => isOn(env) }),
        limit: async (kind, ip) => (await env.ALIAS_V2_LIMIT.limit({ key: kind + ':' + ip })).success,
      })
    }

    async fetch(request) {
      return (await this.service.handle(request)) ?? new Response(null, { status: 404 })
    }
  }

/** Call first in the Worker's fetch handler. Null means: continue with the existing routes. */
export async function routeV2(request, env, { takenInV1 }) {
  if (!isOn(env)) return null
  const { hostname, pathname } = new URL(request.url)
  if (hostname === DAEMON && pathname.startsWith(API)) return stub(env).fetch(request)

  const name = lnurlpName(pathname)
  if (!name || (hostname !== DAEMON && hostname !== FOUNDERS)) return null
  try {
    if (await takenInV1(env, name, hostname)) return null
  } catch {
    return null // The existing routes answer when their registry cannot be read here.
  }
  try {
    const response = await stub(env).fetch(request)
    return response.status === 404 ? null : response
  } catch {
    return lnurlError()
  }
}

/** The v1 registration must refuse names held here. Throws if the registry cannot answer. */
export async function takenInV2(request, env, name, domain) {
  const url = `https://${DAEMON}${API}alias/${encodeURIComponent(`${name}@${domain}`)}`
  const headers = { 'cf-connecting-ip': request.headers.get('cf-connecting-ip') ?? 'unknown' }
  const { status } = await stub(env).fetch(new Request(url, { headers }))
  if (status !== 200 && status !== 404) throw new Error('alias_v2')
  return status === 200
}
