import { ArkAddress } from '@arkade-os/sdk'
import { bech32 } from '@scure/base'
// Shared with the alias service, so both derive the same addresses.
import { DescriptorError, parseDescriptor as parseSharedDescriptor } from '../../server/aliases/descriptor.mjs'
import { isCanonicalAliasName } from './aliasClaim'
import { externalAddress, publicLightningHost } from './externalLightning'
import { isValidOnchainAddressForNetwork } from './satspath'

/**
 * Routes a person brings to a SatsPath alias. SatsPath never generates or stores spending keys:
 * every destination here comes from the user's own wallets, and each rail is optional.
 */

export const ALIAS_DOMAINS = ['daemon.satspath.com', 'satspath.com'] as const
export type AliasDomain = (typeof ALIAS_DOMAINS)[number]
export const FOUNDERS_DOMAIN: AliasDomain = 'satspath.com'

/** How many receive addresses are derived from a descriptor and published. */
export const DESCRIPTOR_ADDRESS_COUNT = 20

export type DescriptorScript = 'wpkh' | 'tr' | 'sh-wpkh' | 'pkh'

export type OnchainRoute =
  | { kind: 'address'; address: string }
  /** Only `addresses` is published. The descriptor stays on this device: an xpub reveals the whole wallet history. */
  | { kind: 'descriptor'; descriptor: string; script: DescriptorScript; addresses: string[] }

/** Shown as a hint only: the service decides. Matches PROVIDERS in server/aliases/lightning.mjs. */
export const LIGHTNING_PROVIDERS = ['blink.sv', 'arkade.money'] as const

export type LightningRoute =
  /** `fallback` is only used when the primary does not answer. `enabled` is only ever stored as false. */
  | { kind: 'address'; address: string; fallback?: string; enabled?: false }
  | { kind: 'lnurl'; lnurl: string; url: string }

export type ArkRoute = { address: string }

export interface ExternalRoutes {
  onchain?: OnchainRoute
  lightning?: LightningRoute
  ark?: ArkRoute
}

/** What leaves the device: destinations only, never descriptors or keys. */
export interface PublicRoutes {
  onchain?: { addresses: string[] }
  lightning?: { address?: string; lnurl?: string; fallback?: string; enabled?: false }
  ark?: { address: string }
}

export type RouteError =
  | 'empty'
  | 'invalid_address'
  | 'descriptor_needed'
  | 'invalid_descriptor'
  | 'checksum'
  | 'private_key'
  | 'unsupported_network'
  | 'invalid_lightning'
  | 'invalid_fallback'
  | 'invalid_ark'
  | 'no_routes'

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: RouteError }

const fail = <T>(error: RouteError): Parsed<T> => ({ ok: false, error })

// ---------------------------------------------------------------------------
// On-chain

/** Derives the first receive addresses of a mainnet single-key descriptor, or of a bare zpub/ypub. */
export const parseDescriptor = (raw: string, count = DESCRIPTOR_ADDRESS_COUNT): Parsed<OnchainRoute> => {
  try {
    const { script, ranged, derive } = parseSharedDescriptor(raw)
    // A single public key has exactly one address, reused by every payer.
    const addresses = Array.from({ length: ranged ? count : 1 }, (_, i) => derive(i) as string)
    const descriptor = raw.trim().replace(/#[a-z0-9]{8}$/, '')
    return { ok: true, value: { kind: 'descriptor', descriptor, script, addresses } }
  } catch (e) {
    return fail(e instanceof DescriptorError ? (e.code as RouteError) : 'invalid_descriptor')
  }
}

/** A single mainnet address, or a descriptor / extended public key that yields a list. */
export const parseOnchain = (raw: string): Parsed<OnchainRoute> => {
  const input = raw.trim()
  if (!input) return fail('empty')
  if (/^(?:wpkh|pkh|tr|sh)\(|^[xyztuv]p(?:ub|rv)|^\[|\s/.test(input)) return parseDescriptor(input)
  const address = /^bc1/i.test(input) ? input.toLowerCase() : input
  if (/^(?:tb1|bcrt1|[mn2])/i.test(address)) return fail('unsupported_network')
  if (!isValidOnchainAddressForNetwork(address, 'bitcoin')) return fail('invalid_address')
  return { ok: true, value: { kind: 'address', address } }
}

// ---------------------------------------------------------------------------
// Lightning

const decodeLnurl = (value: string): string | undefined => {
  try {
    const { prefix, words } = bech32.decode(value.toLowerCase() as `${string}1${string}`, 2000)
    if (prefix !== 'lnurl') return
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bech32.fromWords(words)))
  } catch {
    return
  }
}

export const encodeLnurl = (url: string): string =>
  bech32.encode('lnurl', bech32.toWords(new TextEncoder().encode(url)), 2000).toUpperCase()

/** A Lightning Address (user@domain) or an LNURL-pay link to a public HTTPS host. */
export const parseLightning = (raw: string): Parsed<LightningRoute> => {
  const input = raw.trim().replace(/^lightning:/i, '')
  if (!input) return fail('empty')
  if (input.includes('@')) {
    const address = externalAddress(input)
    return address ? { ok: true, value: { kind: 'address', address } } : fail('invalid_lightning')
  }
  const url = decodeLnurl(input)
  if (!url) return fail('invalid_lightning')
  try {
    const parsed = new URL(url)
    // A link to a Lightning Address endpoint is that address: keep the form that can be delegated.
    const user = /^\/\.well-known\/lnurlp\/([a-zA-Z0-9._+-]+)$/.exec(parsed.pathname)?.[1]
    const address = user && !parsed.port && !parsed.search ? externalAddress(`${user}@${parsed.hostname}`) : undefined
    if (address && parsed.protocol === 'https:') return { ok: true, value: { kind: 'address', address } }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !publicLightningHost(parsed.hostname))
      return fail('invalid_lightning')
  } catch {
    return fail('invalid_lightning')
  }
  return { ok: true, value: { kind: 'lnurl', lnurl: input.toUpperCase(), url } }
}

// ---------------------------------------------------------------------------
// Ark

export const parseArk = (raw: string): Parsed<ArkRoute> => {
  const input = raw.trim().replace(/^ark:/i, '').toLowerCase()
  if (!input) return fail('empty')
  try {
    const decoded = ArkAddress.decode(input)
    if (decoded.hrp === 'ark' && decoded.encode() === input) return { ok: true, value: { address: input } }
    if (decoded.hrp === 'tark') return fail('unsupported_network')
  } catch {
    // fall through
  }
  return fail('invalid_ark')
}

// ---------------------------------------------------------------------------
// Alias and publication

export const isAliasDomain = (value: unknown): value is AliasDomain =>
  typeof value === 'string' && (ALIAS_DOMAINS as readonly string[]).includes(value)

export const isAliasName = isCanonicalAliasName

export const hasAnyRoute = (routes: ExternalRoutes): boolean => !!(routes.onchain || routes.lightning || routes.ark)

export const publicRoutes = (routes: ExternalRoutes): PublicRoutes => {
  const out: PublicRoutes = {}
  if (routes.onchain)
    out.onchain = {
      addresses: routes.onchain.kind === 'address' ? [routes.onchain.address] : [...routes.onchain.addresses],
    }
  if (routes.lightning)
    out.lightning =
      routes.lightning.kind === 'address'
        ? {
            address: routes.lightning.address,
            ...(routes.lightning.fallback ? { fallback: routes.lightning.fallback } : {}),
            ...(routes.lightning.enabled === false ? { enabled: false as const } : {}),
          }
        : { lnurl: routes.lightning.lnurl }
  if (routes.ark) out.ark = { address: routes.ark.address }
  return out
}

/** Stable JSON: sorted keys, no whitespace. Both client and service hash exactly this. */
export const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + canonicalJson(v)).join(',') + '}'
  }
  return JSON.stringify(value)
}

// ---------------------------------------------------------------------------
// Receive QR

export const isLightningActive = (routes: ExternalRoutes): boolean =>
  !!routes.lightning && !(routes.lightning.kind === 'address' && routes.lightning.enabled === false)

/**
 * The payment request shown under an alias. One rail: that rail alone. Both: a BIP-21 unified URI that
 * any wallet reads, taking Lightning when it can and falling back to on-chain otherwise.
 */
export const unifiedPaymentUri = (opts: {
  onchainAddress?: string
  lnurl?: string
  arkAddress?: string
  sats?: number
}): string => {
  const { onchainAddress, lnurl, arkAddress, sats } = opts
  const amount = sats && Number.isSafeInteger(sats) && sats > 0 ? (sats / 1e8).toFixed(8).replace(/\.?0+$/, '') : ''
  if (onchainAddress || arkAddress) {
    const params = [
      amount && `amount=${amount}`,
      arkAddress && `ark=${arkAddress}`,
      lnurl && `lightning=${lnurl}`,
    ].filter(Boolean)
    return `bitcoin:${onchainAddress ?? ''}${params.length ? '?' + params.join('&') : ''}`
  }
  if (lnurl) return `lightning:${lnurl}`
  return ''
}
