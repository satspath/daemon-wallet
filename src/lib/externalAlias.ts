import { secp256k1 } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bech32, createBase58check } from '@scure/base'
import { HDKey } from '@scure/bip32'
import { p2sh, p2tr, p2wpkh, NETWORK } from '@scure/btc-signer'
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

export type DescriptorScript = 'wpkh' | 'tr' | 'sh-wpkh'

export type OnchainRoute =
  | { kind: 'address'; address: string }
  /** Only `addresses` is published. The descriptor stays on this device: an xpub reveals the whole wallet history. */
  | { kind: 'descriptor'; descriptor: string; script: DescriptorScript; addresses: string[] }

/** Shown as a hint only: the service decides. Matches PROVIDERS in server/aliases/lightning.mjs. */
export const LIGHTNING_PROVIDERS = ['blink.sv'] as const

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
  | 'unsupported_network'
  | 'invalid_lightning'
  | 'invalid_fallback'
  | 'invalid_ark'
  | 'no_routes'

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: RouteError }

const fail = <T>(error: RouteError): Parsed<T> => ({ ok: false, error })

// ---------------------------------------------------------------------------
// On-chain

const base58check = createBase58check(sha256)
const XPUB_VERSION = 0x0488b21e
const MAINNET_VERSIONS: Record<string, number> = { xpub: 0x0488b21e, ypub: 0x049d7cb2, zpub: 0x04b24746 }

const KEY_RE =
  /^(?:\[[0-9a-fA-F]{8}(?:\/\d+['h]?)*\])?([xyz]pub[1-9A-HJ-NP-Za-km-z]{100,112})((?:\/(?:\d+|<\d+;\d+>))*)(\/\*)?$/

const toXpub = (key: string): HDKey | null => {
  try {
    const bytes = base58check.decode(key)
    if (bytes.length !== 78) return null
    const version = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0)
    if (version !== MAINNET_VERSIONS[key.slice(0, 4)]) return null
    const normalized = Uint8Array.from(bytes)
    new DataView(normalized.buffer).setUint32(0, XPUB_VERSION)
    return HDKey.fromExtendedKey(base58check.encode(normalized))
  } catch {
    return null
  }
}

const parseKeyExpression = (expr: string): { key: HDKey; steps: number[] } | null => {
  const match = KEY_RE.exec(expr)
  if (!match) return null
  const key = toXpub(match[1])
  if (!key || key.privateKey) return null
  const steps: number[] = []
  for (const part of match[2].split('/').filter(Boolean)) {
    // Multipath <0;1>: the receive branch is the first one.
    const step = part.startsWith('<') ? Number(part.slice(1, part.indexOf(';'))) : Number(part)
    if (!Number.isSafeInteger(step) || step >= 0x80000000) return null
    steps.push(step)
  }
  // A key without a path or wildcard is the account key: receive addresses live under /0/*.
  if (!match[3]) {
    if (steps.length) return null
    steps.push(0)
  }
  return { key, steps }
}

const addressFor = (script: DescriptorScript, pubkey: Uint8Array): string | undefined => {
  if (script === 'wpkh') return p2wpkh(pubkey, NETWORK).address
  if (script === 'tr') return p2tr(pubkey.slice(1), undefined, NETWORK).address
  return p2sh(p2wpkh(pubkey, NETWORK), NETWORK).address
}

const SINGLE_KEY_RE = /^(?:\[[0-9a-fA-F]{8}(?:\/\d+['h]?)*\])?(?:0[23][0-9a-fA-F]{64}|[0-9a-fA-F]{64})$/

/** Compressed keys for every script; 32-byte x-only keys only inside tr(). Uncompressed keys are not allowed (BIP-382). */
const singleKeyAddress = (script: DescriptorScript, expr: string): string | undefined => {
  const key = expr.replace(/^\[[^\]]*\]/, '').toLowerCase()
  if (key.length === 64 && script !== 'tr') return
  const compressed = key.length === 64 ? '02' + key : key
  try {
    const point = secp256k1.Point.fromHex(compressed)
    if (point.toHex(true) !== compressed) return
    return addressFor(script, point.toBytes(true))
  } catch {
    return
  }
}

/** Derives the first receive addresses of a mainnet single-key descriptor, or of a bare zpub/ypub. */
export const parseDescriptor = (raw: string, count = DESCRIPTOR_ADDRESS_COUNT): Parsed<OnchainRoute> => {
  const input = raw.trim().replace(/#[a-z0-9]{8}$/, '')
  if (!input) return fail('empty')
  if (/^[tuv]pub/.test(input) || /\[[0-9a-fA-F]{8}\/(?:\d+['h]?\/)?1['h]/.test(input))
    return fail('unsupported_network')

  let script: DescriptorScript
  let expr: string
  const wrapped = /^(wpkh|tr|sh\(wpkh)\((.+?)\)\)?$/.exec(input)
  if (wrapped) {
    script = wrapped[1] === 'sh(wpkh' ? 'sh-wpkh' : (wrapped[1] as DescriptorScript)
    if (script === 'sh-wpkh' && !input.endsWith('))')) return fail('invalid_descriptor')
    expr = wrapped[2]
  } else if (/^zpub/.test(input)) {
    script = 'wpkh'
    expr = input
  } else if (/^ypub/.test(input)) {
    script = 'sh-wpkh'
    expr = input
  } else if (/^xpub/.test(input)) {
    // An xpub alone does not say which address type the wallet uses.
    return fail('descriptor_needed')
  } else {
    return fail('invalid_descriptor')
  }

  // A single public key (BIP-380 KEY without an extended key): exactly one address, reused by every payer.
  if (SINGLE_KEY_RE.test(expr)) {
    const address = singleKeyAddress(script, expr)
    return address
      ? { ok: true, value: { kind: 'descriptor', descriptor: input, script, addresses: [address] } }
      : fail('invalid_descriptor')
  }

  const parsed = parseKeyExpression(expr)
  if (!parsed) return fail('invalid_descriptor')
  try {
    const branch = parsed.steps.reduce((node, step) => node.deriveChild(step), parsed.key)
    const addresses: string[] = []
    for (let i = 0; i < count; i += 1) {
      const pubkey = branch.deriveChild(i).publicKey
      const address = pubkey && addressFor(script, pubkey)
      if (!address) return fail('invalid_descriptor')
      addresses.push(address)
    }
    return { ok: true, value: { kind: 'descriptor', descriptor: input, script, addresses } }
  } catch {
    return fail('invalid_descriptor')
  }
}

/** A single mainnet address, or a descriptor / extended public key that yields a list. */
export const parseOnchain = (raw: string): Parsed<OnchainRoute> => {
  const input = raw.trim()
  if (!input) return fail('empty')
  if (/^(?:wpkh|tr|sh)\(|^[xyztuv]pub|^\[/.test(input)) return parseDescriptor(input)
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
// Ark (coming soon in the UI; validated so the model is ready)

export const parseArk = (raw: string): Parsed<ArkRoute> => {
  const input = raw.trim().toLowerCase()
  if (!input) return fail('empty')
  try {
    const { prefix } = bech32.decode(input as `${string}1${string}`, 1000)
    if (prefix === 'ark') return { ok: true, value: { address: input } }
    if (prefix === 'tark') return fail('unsupported_network')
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
export const unifiedPaymentUri = (opts: { onchainAddress?: string; lnurl?: string; sats?: number }): string => {
  const { onchainAddress, lnurl, sats } = opts
  const amount = sats && Number.isSafeInteger(sats) && sats > 0 ? (sats / 1e8).toFixed(8).replace(/\.?0+$/, '') : ''
  if (onchainAddress) {
    const params = [amount && `amount=${amount}`, lnurl && `lightning=${lnurl}`].filter(Boolean)
    return `bitcoin:${onchainAddress}${params.length ? '?' + params.join('&') : ''}`
  }
  if (lnurl) return `lightning:${lnurl}`
  return ''
}
