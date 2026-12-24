// Lightning Address delegation (LUD-06 / LUD-16) for aliases whose owner brings a destination.
//
// The payer asks SatsPath for the alias and gets the provider's own LNURL-pay object. The invoice
// request and the payment then go straight to the provider: no funds or invoices pass through here.
//
// This is not an HTTP proxy. The only URL ever requested is
// https://<approved provider>/.well-known/lnurlp/<user>, and no redirect is followed.
import { blinkPayment } from './blink.mjs'

/**
 * Approved providers: exact host → validator of its LNURL-pay response. The validator checks limits,
 * metadata, identifier and that the callback stays on the provider's own hosts, returning null
 * otherwise. Add a provider only together with a validator that pins its callback hosts.
 */
export const PROVIDERS = new Map([['blink.sv', blinkPayment]])

const MAX_BYTES = 16_384
const TIMEOUT_MS = 4000
const ADDRESS_RE = /^([a-z0-9._+-]{1,64})@([a-z0-9.-]{1,253})$/

/** `code` is safe to show; provider and network details are never exposed. */
export class LightningError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

/** The owner's order: primary first, then the fallback they authorized. A disabled route has none. */
export const selectDestinations = (lightning) =>
  !lightning || lightning.enabled === false ? [] : [lightning.address, lightning.fallback].filter(Boolean)

async function readJson(response) {
  // Redirects are refused rather than followed: approved providers answer directly.
  if (response.status !== 200 || response.redirected) {
    await response.body?.cancel?.().catch(() => {})
    throw new Error('status')
  }
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if (type !== 'application/json' || !response.body) {
    await response.body?.cancel?.().catch(() => {})
    throw new Error('type')
  }
  const reader = response.body.getReader()
  const bytes = new Uint8Array(MAX_BYTES)
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (size + value.length > MAX_BYTES) {
      await reader.cancel()
      throw new Error('size')
    }
    bytes.set(value, size)
    size += value.length
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)))
}

/**
 * @param {{ checkHost: (host: string) => Promise<void>, fetchImpl?: typeof fetch,
 *   enabled?: () => boolean, providers?: Map<string, Function>, timeoutMs?: number }} options
 *   `checkHost` must reject when the host does not resolve to public addresses only.
 */
export function createLightningResolver({
  checkHost,
  fetchImpl = (...args) => fetch(...args),
  enabled = () => false,
  providers = PROVIDERS,
  timeoutMs = TIMEOUT_MS,
}) {
  if (typeof checkHost !== 'function') throw new TypeError('checkHost is required')

  /** The provider's LNURL-pay object, validated and with every field it sent. */
  async function resolveAddress(address) {
    if (!enabled()) throw new LightningError('lightning_disabled')
    const [, user, host] = ADDRESS_RE.exec(address ?? '') ?? []
    const validate = host && providers.get(host)
    if (!validate || user === '.' || user === '..') throw new LightningError('provider_not_allowed')

    const controller = new AbortController()
    let timer
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new Error('timeout'))
      }, timeoutMs)
    })
    const lookup = async () => {
      await checkHost(host)
      const response = await fetchImpl(`https://${host}/.well-known/lnurlp/${user}`, {
        headers: { accept: 'application/json' },
        redirect: 'manual',
        cache: 'no-store',
        signal: controller.signal,
      })
      const payment = await readJson(response)
      if (!validate(payment, address)) throw new Error('payment')
      return payment
    }
    try {
      return await Promise.race([lookup(), deadline])
    } catch {
      controller.abort()
      throw new LightningError('lightning_unavailable')
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Picks the provider before anything reaches the payer. The fallback is only tried here; once an
   * object is returned, its callback and metadata belong to one provider.
   */
  async function resolveRoute(lightning) {
    for (const address of selectDestinations(lightning)) {
      try {
        return await resolveAddress(address)
      } catch {
        // Try the next destination the owner authorized.
      }
    }
    throw new LightningError('lightning_unavailable')
  }

  return { resolveAddress, resolveRoute }
}

const LNURLP_RE = /^\/\.well-known\/lnurlp\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)$/i

export const lnurlpName = (pathname) => LNURLP_RE.exec(pathname)?.[1].toLowerCase()

/** LUD-06 body. Errors keep HTTP 200, like the existing resolver: some payers only parse 200s. */
export const lnurlReply = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'access-control-allow-origin': '*',
      // Never cached: a cached answer would keep paying a destination the owner has replaced.
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  })

export const lnurlError = (reason = 'Lightning address unavailable', status = 200) =>
  lnurlReply({ status: 'ERROR', reason }, status)
