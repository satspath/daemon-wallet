// Lightning Address delegation (LUD-06 / LUD-16) for aliases whose owner brings a destination.
//
// The payer asks SatsPath for the alias and gets the provider's own LNURL-pay object. The invoice
// request and the payment then go straight to the provider: no funds or invoices pass through here.
//
// This is not an HTTP proxy. The only URL ever requested is
// https://<approved provider>/.well-known/lnurlp/<user>, and no redirect is followed.
import { blinkPayment } from './blink.mjs'
import { bech32m } from './ark-codec.mjs'

/**
 * Approved providers: exact host → validator of its LNURL-pay response. The validator checks limits,
 * metadata, identifier and that the callback stays on the provider's own hosts, returning a falsy value
 * otherwise. Add a provider only together with a validator that pins its callback hosts.
 */
export const PROVIDERS = new Map([
  ['blink.sv', blinkPayment],
  ['arkade.money', arkadePayment],
])

export function mainnetArkAddress(value) {
  if (typeof value !== 'string' || !/^ark1[a-z0-9]{110}$/.test(value)) return false
  try {
    const bytes = bech32m.fromWords(bech32m.decode(value, 114).words)
    return bytes.length === 65 && bytes[0] === 0
  } catch {
    return false
  }
}

// Arkade's LUD-16 endpoint is scoped to the address domain. A session LNURL or
// a callback for another user must never receive a delegated payment.
function arkadePayment(pay, address) {
  const user = address.split('@')[0]
  if (
    pay?.tag !== 'payRequest' ||
    pay.status === 'ERROR' ||
    pay.callback !== 'https://arkade.money/.well-known/lnurlp/' + user + '/callback' ||
    !Number.isSafeInteger(pay.minSendable) ||
    !Number.isSafeInteger(pay.maxSendable) ||
    pay.minSendable < 1 ||
    pay.maxSendable < pay.minSendable ||
    typeof pay.metadata !== 'string' ||
    Object.values(pay.payerData ?? {}).some((item) => item?.mandatory)
  )
    return false

  // A plain LUD-06 response omits paymentOptions. Multi-rail responses
  // must offer Lightning explicitly, even when Ark is available.
  if (pay.paymentOptions !== undefined) {
    if (!Array.isArray(pay.paymentOptions)) return false
    const ln = pay.paymentOptions.filter((option) => option?.id === 'lightning')
    if (ln.length !== 1 || ln[0].type !== 'lightning' || (ln[0].available !== undefined && ln[0].available !== true))
      return false
  }
  let fields
  try {
    fields = JSON.parse(pay.metadata)
  } catch {
    return false
  }
  if (
    !Array.isArray(fields) ||
    !fields.every((f) => Array.isArray(f) && f.length === 2 && f.every((v) => typeof v === 'string')) ||
    !fields.some(([key, value]) => key === 'text/plain' && value.length > 0)
  )
    return false
  const ids = fields.filter(([key]) => key === 'text/identifier')
  return ids.length === 1 && ids[0][1] === address
}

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

  /** Validate the provider's LNURL-pay response before offering it to payers. */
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
      // Delegation authorizes the Lightning route only. Arkade may also
      // advertise unrelated asset, Ark and on-chain payment instructions.
      if (host === 'arkade.money') {
        const { tag, callback, minSendable, maxSendable, metadata } = payment
        return { tag, callback, minSendable, maxSendable, metadata }
      }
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

  // Arkade Money asks the alias itself for the permanent Ark destination.
  // Never infer it from the Lightning provider, including during failover.
  async function resolvePayment(request, { lightning, ark }) {
    if (!enabled() || !lightning?.address || lightning.enabled === false)
      throw new LightningError('lightning_unavailable')
    const url = new URL(request.url)
    const hasArk = mainnetArkAddress(ark?.address)
    if (url.searchParams.has('method')) {
      if (url.search !== '?method=ark' || !hasArk) throw new LightningError('lightning_unavailable')
      return { address: ark.address }
    }
    const pay = await resolveRoute(lightning)
    delete pay.transferAmounts
    if (hasArk) pay.transferAmounts = [{ method: 'Ark', available: true }]
    return pay
  }

  return { resolveAddress, resolveRoute, resolvePayment }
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
