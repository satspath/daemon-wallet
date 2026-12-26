import { secp256k1 } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes } from '@noble/hashes/utils.js'
import { bech32m, hex } from '@scure/base'
import type { PrepareRequest, WalletAdapterSdk } from '@satspath/wasm/wallet'
import {
  arkRecordAlias,
  canonicalizeSatspathAlias,
  legacyArkRecordAlias,
  SATSPATH_MAX_SATS,
  type SatspathAdapterLike,
} from './satspath'
import { isIOS } from './browser'
import {
  createHostedLightningRequester,
  isHostedLightningAlias,
  isHostedLightningProfile,
  readBoundedHostedBytes,
  type HostedLightningFn,
  type HostedLightningSignerParams,
} from './hostedLightning'
import { initSatsPathWasm, isolatedVerification } from './satspathWasm'

export interface SatspathProfileDiscovery {
  readonly hostedAddress?: string
  readonly profileDigest?: string
  readonly identityPin: string
  readonly receiverPin?: string
  readonly expiresAt: number
  readonly loadAdapter?: () => Promise<SatspathAdapterLike>
  readonly requestHostedInvoice?: HostedLightningFn
}

type ProfileSdk = WalletAdapterSdk &
  Pick<typeof import('@satspath/wasm/signed-profile'), 'verify_signed_profile' | 'canonical_profile_json'>

const MAX_DNSSEC_TTL_SECONDS = 86_400
const MAX_CLOCK_SKEW_SECONDS = 60
const MAX_DNS_RESOLUTION_BYTES = 64 * 1024
const MAX_SIGNED_PROFILE_BYTES = 128 * 1024
const MAX_HOSTED_PROFILE_BYTES = 8 * 1024
const HOSTED_PROFILE_TIMEOUT_MS = 10_000
const TRUSTED_HOSTED_ORIGIN = 'https://daemon.satspath.com'

const ASCII_NO_WS_CTRL_RE = /^[\x21-\x7e]+$/
const ALPHANUMERIC_RE = /^[a-zA-Z0-9]+$/
const URI_PARAM_KEY_RE = /^[a-zA-Z0-9._-]+$/
const BTC_DECIMAL_RE = /^([0-9]+)(?:\.([0-9]{1,8}))?$/
const HEX_32_RE = /^[0-9a-f]{64}$/i
const HEX_64_RE = /^[0-9a-f]{128}$/i
const HEX_64_LOWER_RE = /^[0-9a-f]{128}$/
const COMPRESSED_PUBKEY_RE = /^(02|03)[0-9a-f]{64}$/i

const BIP353_RESOLUTION_KEYS = new Set([
  'name',
  'bitcoin_uri',
  'dnssec_validated',
  'ttl_seconds',
  'resolved_at',
  'warnings',
])
const BIP353_NAME_KEYS = new Set(['user', 'domain', 'dns_name', 'display'])
const ENVELOPE_KEYS = new Set(['profile', 'signature', 'hybrid_signature'])
const PROFILE_KEYS = new Set([
  'alias',
  'identity_pubkey',
  'methods',
  'updated_at',
  'expires_at',
  'sequence',
  'preferences',
  'nonce',
  'rotation',
  'method_verifications',
  'hybrid_pubkey',
  'pqc_required',
  'revoked',
  'recovery_policy',
  'recovery',
])
const LIGHTNING_METHOD_KEYS = new Set(['type', 'label', 'lightning_address', 'lnurl', 'bolt12', 'receiver_pubkey'])

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })
const ENVELOPE_PREFIX = utf8Encoder.encode('{"profile":')
const ENVELOPE_MIDDLE = utf8Encoder.encode(',"signature":')
const ENVELOPE_SUFFIX = utf8Encoder.encode('}')

let sdkPromise: Promise<ProfileSdk> | undefined

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key)

const hasOnlyAllowedKeys = (obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean =>
  Object.keys(obj).every((key) => allowed.has(key))

const hasExactKeys = (obj: Record<string, unknown>, expected: ReadonlySet<string>): boolean =>
  Object.keys(obj).length === expected.size && hasOnlyAllowedKeys(obj, expected)

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

const isUint8Array = (value: unknown): value is Uint8Array =>
  value instanceof Uint8Array || Object.prototype.toString.call(value) === '[object Uint8Array]'

const isIntInRange = (value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max

const currentUnixSec = (): number => Math.floor(Date.now() / 1000)

const assertUnexpired = (expiresAt: number): void => {
  const nowSec = currentUnixSec()
  if (!isIntInRange(nowSec, 1) || nowSec >= expiresAt) {
    throw new Error('Committed SatsPath profile expired')
  }
}

const isValidCompressedPubkey = (value: unknown): value is string => {
  if (typeof value !== 'string' || !COMPRESSED_PUBKEY_RE.test(value)) return false
  try {
    return secp256k1.utils.isValidPublicKey(hex.decode(value), true)
  } catch {
    return false
  }
}

const constantTimeHexEqual = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

const parseExactBtcAmountSats = (value: string): number | null => {
  const match = BTC_DECIMAL_RE.exec(value)
  if (!match) return null
  const whole = match[1]
  const frac = (match[2] ?? '').padEnd(8, '0')
  try {
    const sats = BigInt(whole) * 100_000_000n + BigInt(frac)
    if (sats < 1n || sats > BigInt(SATSPATH_MAX_SATS)) return null
    return Number(sats)
  } catch {
    return null
  }
}

const dnsNameMatchesAlias = (dnsName: unknown, user: string, domain: string): boolean => {
  if (typeof dnsName !== 'string' || !dnsName || !ASCII_NO_WS_CTRL_RE.test(dnsName)) return false
  const stripped = dnsName.endsWith('.') ? dnsName.slice(0, -1) : dnsName
  return stripped.toLowerCase() === `${user}.user._bitcoin-payment.${domain}`
}

const freeQuietly = (resource: unknown): void => {
  try {
    if (resource && typeof resource === 'object' && 'free' in resource && typeof resource.free === 'function') {
      resource.free()
    }
  } catch {
    // Never surface WASM disposal failures or resolver state.
  }
}

const loadProfileSdk = async (): Promise<ProfileSdk> => {
  if (!sdkPromise) {
    sdkPromise = (async () => {
      const sdk = await import('@satspath/wasm/signed-profile')
      await initSatsPathWasm(sdk)
      if (
        typeof sdk.Bip353Resolver !== 'function' ||
        typeof sdk.ChainResolver !== 'function' ||
        typeof sdk.inspect_wallet_receivers !== 'function' ||
        typeof sdk.verify_signed_profile !== 'function' ||
        typeof sdk.canonical_profile_json !== 'function'
      ) {
        throw new Error('Missing SatsPath signed-profile exports')
      }
      return sdk
    })().catch((err) => {
      sdkPromise = undefined
      throw err
    })
  }
  return sdkPromise
}

/**
 * Parses a DNSSEC-validated BIP-353 `bitcoin:` URI strictly and extracts the required
 * `sp-profile-hash` SHA-256 commitment. Rejects required (`req-*`), duplicate, malformed,
 * mismatched amount, and non-well-known `sp-profile` parameters.
 */
const parseCommittedBitcoinUri = (
  uri: string,
  expectedAmountSats: number,
  user: string,
  domain: string,
): string | null => {
  if (typeof uri !== 'string' || !uri || !ASCII_NO_WS_CTRL_RE.test(uri)) return null
  if (uri.includes('#')) return null
  if (uri.slice(0, 8).toLowerCase() !== 'bitcoin:') return null

  const body = uri.slice(8)
  if (body.startsWith('//')) return null

  const queryIndex = body.indexOf('?')
  if (queryIndex === -1 || queryIndex !== body.lastIndexOf('?')) return null

  const address = body.slice(0, queryIndex)
  const query = body.slice(queryIndex + 1)
  if ((address !== '' && !ALPHANUMERIC_RE.test(address)) || !query) return null

  const allowedProfileUrls = new Set([
    `https://${domain}/.well-known/satspath/${user}`,
    `https://${domain}/.well-known/satspath/${user}.json`,
  ])

  const seenKeys = new Set<string>()
  let profileHash: string | null = null

  for (const part of query.split('&')) {
    if (!part) return null
    const eq = part.indexOf('=')
    if (eq <= 0 || eq !== part.lastIndexOf('=')) return null

    const rawKey = part.slice(0, eq)
    const rawValue = part.slice(eq + 1)
    if (!URI_PARAM_KEY_RE.test(rawKey) || !rawValue) return null

    const key = rawKey.toLowerCase()
    if (key.startsWith('req-') || seenKeys.has(key)) return null
    seenKeys.add(key)

    let decodedValue: string
    try {
      decodedValue = decodeURIComponent(rawValue)
    } catch {
      return null
    }
    if (!decodedValue || hasControlChar(decodedValue)) return null

    if (key === 'amount') {
      if (rawValue.includes('%') || parseExactBtcAmountSats(rawValue) !== expectedAmountSats) return null
    } else if (key === 'sp-profile-hash') {
      if (rawValue.includes('%') || !HEX_32_RE.test(rawValue)) return null
      profileHash = rawValue.toLowerCase()
    } else if (key === 'sp-profile') {
      if (!allowedProfileUrls.has(decodedValue)) return null
    }
  }

  return profileHash
}

const parseDnssecRecord = (
  rawDns: unknown,
  canonicalAlias: string,
  user: string,
  domain: string,
  afterDnsSec: number,
): { readonly bitcoinUri: string; readonly dnsExpiresAt: number } | null => {
  if (typeof rawDns !== 'string' || !rawDns || rawDns.length > MAX_DNS_RESOLUTION_BYTES) return null

  let resolution: unknown
  try {
    resolution = JSON.parse(rawDns)
  } catch {
    return null
  }

  if (!isPlainObject(resolution) || !hasExactKeys(resolution, BIP353_RESOLUTION_KEYS)) return null
  if (resolution.dnssec_validated !== true) return null
  if (!Array.isArray(resolution.warnings) || resolution.warnings.length !== 0) return null

  const { name, bitcoin_uri: bitcoinUri, ttl_seconds: ttlSeconds, resolved_at: resolvedAt } = resolution
  if (!isPlainObject(name) || !hasExactKeys(name, BIP353_NAME_KEYS)) return null
  if (name.user !== user || name.domain !== domain) return null
  if (!dnsNameMatchesAlias(name.dns_name, user, domain)) return null
  if (typeof name.display !== 'string' || canonicalizeSatspathAlias(name.display) !== canonicalAlias) return null

  if (!isIntInRange(resolvedAt, 1, afterDnsSec)) return null
  if (!isIntInRange(ttlSeconds, 1, MAX_DNSSEC_TTL_SECONDS)) return null

  const dnsExpiresAt = resolvedAt + ttlSeconds
  if (!Number.isSafeInteger(dnsExpiresAt) || dnsExpiresAt <= afterDnsSec) return null

  if (typeof bitcoinUri !== 'string') return null
  return { bitcoinUri, dnsExpiresAt }
}

// Owner payment records may coexist with a separate Ark commitment.
// Display can read an inline Ark address. Payment verification still uses the split lookup.
const needsSplitLookup = (raw: unknown, display: boolean): boolean => {
  try {
    const uri = JSON.parse(raw as string).bitcoin_uri
    return typeof uri === 'string' && /^bitcoin:(?:[a-z0-9]|\?lno=)/i.test(uri) && !(display && /[?&]ark=/i.test(uri))
  } catch {
    return false
  }
}

const resolveArkRecord = async (
  canonicalAlias: string,
  resolve: (name: string) => Promise<unknown>,
  isCurrent: () => boolean,
  display = false,
  directoryMatch = false,
): Promise<{ readonly raw: unknown; readonly recordAlias: string }> => {
  const separate = arkRecordAlias(canonicalAlias)
  // Hosted Daemon directory entries publish Ark separately. Avoid spending the
  // display timeout on a missing primary TXT. Payment lookups stay primary-first.
  const legacy = legacyArkRecordAlias(canonicalAlias)
  const splitFirst = display && directoryMatch && separate && legacy
  if (splitFirst) {
    try {
      const raw = await resolve(separate)
      if (!isCurrent() || displayRecord(raw, separate)) return { raw, recordAlias: separate }
      // A missing or unusable split proof cannot authenticate the primary name.
      // Require a separate, exact DNSSEC proof for the primary record below.
    } catch (error) {
      if (!isCurrent()) throw error
    }
  }
  try {
    const raw = await resolve(canonicalAlias)
    if (!separate || !needsSplitLookup(raw, display) || !isCurrent()) return { raw, recordAlias: canonicalAlias }
  } catch (error) {
    if (!separate || !isCurrent()) throw error
  }
  if (splitFirst) {
    return { raw: await resolve(legacy), recordAlias: legacy }
  }
  try {
    return { raw: await resolve(separate), recordAlias: separate }
  } catch (error) {
    if (!legacy || !isCurrent()) throw error
    return { raw: await resolve(legacy), recordAlias: legacy }
  }
}

// Recognize unified forms that include an inline Ark destination for reverse display.
// Do not change the split-record lookup used to verify signed payment profiles.
const unifiedDisplayArk = (uri: string): string | null => {
  if (uri.length > 2000) return null
  const match = /^bitcoin:(?:((?:bc|tb)1[a-z0-9]+))?\?(?:lno=lno1[a-z0-9]+&)?ark=((?:t)?ark1[a-z0-9]{110})$/.exec(uri)
  if (!match) return null
  const [, address, ark] = match
  try {
    const { prefix, words } = bech32m.decode(ark as `${string}1${string}`, 115)
    const data = bech32m.fromWords(words)
    if (data.length !== 65 || data[0] !== 0) return null
    if (address && prefix !== (address.startsWith('tb1') ? 'tark' : 'ark')) return null
    return ark
  } catch {
    return null
  }
}

// Payment checks must resolve the exact name without display or legacy fallback.
export async function verifiedPaymentRecord(alias: string) {
  const sdk = await paymentSdk()
  const resolver = sdk ? new sdk.Bip353Resolver() : null
  try {
    const raw = await (resolver ? resolver.resolve_alias_async(alias) : isolatedVerification('alias', alias))
    const [user, domain] = alias.split('@')
    return parseDnssecRecord(raw, alias, user, domain, currentUnixSec())
  } finally {
    if (resolver) freeQuietly(resolver)
  }
}

export async function verifiedProfileDigest(content: string) {
  const sdk = await paymentSdk()
  const bytes = sdk
    ? sdk.canonical_profile_json(JSON.stringify(JSON.parse(content).profile))
    : await isolatedVerification('verifiedProfileBytes', content)
  if (!isUint8Array(bytes) || !bytes.length) throw new Error('Invalid profile')
  return hex.encode(sha256(bytes))
}

const paymentSdk = () =>
  shouldUseIsolatedFallbackDirectly()
    ? null
    : loadProfileSdk().catch((error) => {
        if (error instanceof WebAssembly.CompileError) return null
        throw error
      })

function displayRecord(raw: unknown, recordAlias: string) {
  const [user, domain] = recordAlias.split('@')
  const record = parseDnssecRecord(raw, recordAlias, user, domain, currentUnixSec())
  const prefix = 'bitcoin:?ark='
  if (!record) return null
  const address = record.bitcoinUri.startsWith(prefix)
    ? record.bitcoinUri.slice(prefix.length)
    : unifiedDisplayArk(record.bitcoinUri)
  return address ? { address, expiresAt: record.dnsExpiresAt } : null
}

// Display-only lookup. An exact DNSSEC match does not authorize a send.
export async function resolveDisplayAlias(alias: string, isCurrent: () => boolean, directoryMatch = false) {
  // Avoid a second download and module transfer on iOS: Safari enforces
  // document CSP even for a module already compiled by the worker.
  const sdk =
    isIOS() && location.origin === 'https://daemon.satspath.com'
      ? null
      : await loadProfileSdk().catch((error) => {
          if (error instanceof WebAssembly.CompileError) return null
          throw error
        })
  if (!isCurrent()) return null
  const resolver = sdk ? new sdk.Bip353Resolver() : null
  try {
    const { raw, recordAlias } = await resolveArkRecord(
      alias,
      (name) => (resolver ? resolver.resolve_alias_async(name) : isolatedVerification('alias', name)),
      isCurrent,
      true,
      directoryMatch,
    )
    if (!isCurrent()) return null
    const proof = displayRecord(raw, recordAlias)
    return proof ? { alias, ...proof } : null
  } finally {
    if (resolver) freeQuietly(resolver)
  }
}

const parseDnssecCommitment = (
  rawDns: unknown,
  canonicalAlias: string,
  user: string,
  domain: string,
  expectedAmountSats: number,
  afterDnsSec: number,
): { readonly profileHash: string; readonly dnsExpiresAt: number } | null => {
  const record = parseDnssecRecord(rawDns, canonicalAlias, user, domain, afterDnsSec)
  if (!record) return null
  const { bitcoinUri, dnsExpiresAt } = record
  const profileHash = parseCommittedBitcoinUri(bitcoinUri, expectedAmountSats, user, domain)
  if (!profileHash) return null

  return { profileHash, dnsExpiresAt }
}

const matchesEnvelopeCommitment = (
  canonicalProfileBytes: Uint8Array,
  signature: string,
  isTwoFieldEnvelope: boolean,
  expectedHash: string,
): boolean => {
  // Match core bip353.rs: only accept the canonical two-field envelope literal in sorted key order.
  if (!isTwoFieldEnvelope) return false

  const signatureBytes = utf8Encoder.encode(JSON.stringify(signature))
  const envelopeBytes = concatBytes(
    ENVELOPE_PREFIX,
    canonicalProfileBytes,
    ENVELOPE_MIDDLE,
    signatureBytes,
    ENVELOPE_SUFFIX,
  )
  const envelopeDigest = hex.encode(sha256(envelopeBytes))
  return constantTimeHexEqual(envelopeDigest, expectedHash)
}

const extractSingleReceiverPin = (methods: readonly unknown[]): string | undefined => {
  const lnAddressMethods: Record<string, unknown>[] = []
  for (const method of methods) {
    if (!isPlainObject(method) || method.type !== 'Lightning') continue
    if (method.lightning_address !== undefined && method.lightning_address !== null) {
      lnAddressMethods.push(method)
    }
  }

  if (lnAddressMethods.length !== 1) return undefined
  const method = lnAddressMethods[0]
  if (!hasOnlyAllowedKeys(method, LIGHTNING_METHOD_KEYS)) return undefined
  if (typeof method.label !== 'string') return undefined
  if (method.lnurl !== undefined && method.lnurl !== null) return undefined
  if (method.bolt12 !== undefined && method.bolt12 !== null) return undefined

  const lnAddress = method.lightning_address
  if (
    typeof lnAddress !== 'string' ||
    lnAddress !== lnAddress.trim() ||
    lnAddress.startsWith('₿') ||
    canonicalizeSatspathAlias(lnAddress) === null
  ) {
    return undefined
  }

  if (!isValidCompressedPubkey(method.receiver_pubkey)) return undefined
  return method.receiver_pubkey.toLowerCase()
}

const validateSignedProfileFields = (
  profile: unknown,
  canonicalAlias: string,
  nowSec: number,
): {
  readonly profile: Record<string, unknown>
  readonly identityPin: string
  readonly profileExpiresAt?: number
} | null => {
  if (!isPlainObject(profile) || !hasOnlyAllowedKeys(profile, PROFILE_KEYS)) return null
  if (profile.alias !== canonicalAlias) return null
  if (!isValidCompressedPubkey(profile.identity_pubkey)) return null
  if (!Array.isArray(profile.methods)) return null
  for (const method of profile.methods) {
    if (!isPlainObject(method) || typeof method.type !== 'string' || typeof method.label !== 'string') return null
  }

  if (profile.revoked !== undefined && typeof profile.revoked !== 'boolean') return null
  if (profile.revoked === true) return null

  if (profile.pqc_required !== undefined && typeof profile.pqc_required !== 'boolean') return null
  if (profile.sequence !== undefined && !isIntInRange(profile.sequence, 0)) return null
  if (
    profile.preferences !== undefined &&
    (!Array.isArray(profile.preferences) || !profile.preferences.every((item) => typeof item === 'string'))
  ) {
    return null
  }
  if (profile.nonce !== undefined && typeof profile.nonce !== 'string') return null
  if (profile.method_verifications !== undefined && !Array.isArray(profile.method_verifications)) return null

  const updatedAt = profile.updated_at
  if (!isIntInRange(updatedAt, 1, nowSec + MAX_CLOCK_SKEW_SECONDS)) return null

  let profileExpiresAt: number | undefined
  if (profile.expires_at !== undefined) {
    if (!isIntInRange(profile.expires_at, updatedAt) || profile.expires_at <= nowSec) return null
    profileExpiresAt = profile.expires_at
  }

  return {
    profile,
    identityPin: profile.identity_pubkey.toLowerCase(),
    profileExpiresAt,
  }
}

const createPinnedAdapterLoader = (
  sdk: ProfileSdk,
  rawSigned: string,
  expiresAt: number,
): (() => Promise<SatspathAdapterLike>) => {
  // Subclass only for this loader so the shared SDK module and global state stay untouched.
  class PinnedChainResolver extends sdk.ChainResolver {
    constructor() {
      assertUnexpired(expiresAt)
      super()
      let registry: unknown
      try {
        registry = this.local_registry
        if (
          !registry ||
          typeof registry !== 'object' ||
          !('add_profile' in registry) ||
          typeof registry.add_profile !== 'function'
        ) {
          throw new Error('Unavailable local registry')
        }
        registry.add_profile(rawSigned)
      } catch (err) {
        freeQuietly(registry)
        registry = undefined
        freeQuietly(this)
        throw err
      } finally {
        freeQuietly(registry)
      }
    }
  }

  return async (): Promise<SatspathAdapterLike> => {
    assertUnexpired(expiresAt)
    const { createWalletAdapter } = await import('@satspath/wasm/wallet')
    assertUnexpired(expiresAt)
    const scopedSdk: WalletAdapterSdk = {
      inspect_wallet_receivers: sdk.inspect_wallet_receivers,
      Bip353Resolver: sdk.Bip353Resolver,
      ChainResolver: PinnedChainResolver,
    }
    const adapter = createWalletAdapter(scopedSdk)
    return Object.freeze({
      prepare: async (request: PrepareRequest) => {
        assertUnexpired(expiresAt)
        return adapter.prepare(request)
      },
    })
  }
}

const isTrustedHostedOrigin = (): boolean =>
  typeof location !== 'undefined' && location.origin === TRUSTED_HOSTED_ORIGIN

const shouldUseIsolatedFallbackDirectly = (): boolean => isIOS() && isTrustedHostedOrigin()

const fetchHostedProfileJson = async (
  user: string,
  domain: string,
  isCurrent: () => boolean,
): Promise<string | null> => {
  const url = `https://${domain}/.well-known/satspath/${user}`
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined

  const aborted = new Promise<null>((resolve) => {
    controller.signal.addEventListener('abort', () => resolve(null), { once: true })
  })

  const load = async (): Promise<string | null> => {
    if (!isCurrent() || controller.signal.aborted) return null
    const response = await fetch(url, {
      method: 'GET',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })

    if (!isCurrent() || controller.signal.aborted) return null
    if (response.redirected) return null
    if (response.url && response.url !== url) return null
    if (!response.ok || response.status !== 200) return null

    const contentType = response.headers?.get?.('content-type')
    const mediaType = contentType?.split(';', 1)[0].trim().toLowerCase()
    if (mediaType !== 'application/json') return null

    const rawBytes = await readBoundedHostedBytes(response, MAX_HOSTED_PROFILE_BYTES, isCurrent, controller)
    if (!rawBytes || !isCurrent() || controller.signal.aborted) return null

    return utf8Decoder.decode(rawBytes)
  }

  timer = setTimeout(() => controller.abort(), HOSTED_PROFILE_TIMEOUT_MS)
  const loadPromise = load().catch(() => null)
  try {
    return await Promise.race([loadPromise, aborted])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

const createBoundHostedLightningRequester = (
  expectedAmountSats: number,
  params: HostedLightningSignerParams,
): HostedLightningFn => {
  const requester = createHostedLightningRequester(params)
  return async (request) => {
    if (request.amountSats !== expectedAmountSats) {
      return { ok: false, code: 'amount_mismatch' }
    }
    return requester(request)
  }
}

const buildDiscoveryResult = (
  profileDigest: string,
  hostedAddress: string | undefined,
  identityPin: string,
  expiresAt: number,
  loadAdapter?: () => Promise<SatspathAdapterLike>,
  receiverPin?: string,
  requestHostedInvoice?: HostedLightningFn,
): SatspathProfileDiscovery => {
  const result: SatspathProfileDiscovery =
    receiverPin !== undefined ? { identityPin, receiverPin, expiresAt } : { identityPin, expiresAt }
  if (hostedAddress) Object.defineProperty(result, 'hostedAddress', { value: hostedAddress })
  Object.defineProperty(result, 'profileDigest', { value: profileDigest })
  // Keep closures non-enumerable so JSON.stringify, structuredClone, and object spread never emit them as data.
  if (loadAdapter) {
    Object.defineProperty(result, 'loadAdapter', {
      value: loadAdapter,
      enumerable: false,
      writable: false,
      configurable: false,
    })
  }
  if (requestHostedInvoice) {
    Object.defineProperty(result, 'requestHostedInvoice', {
      value: requestHostedInvoice,
      enumerable: false,
      writable: false,
      configurable: false,
    })
  }
  return Object.freeze(result)
}

/**
 * Automatically discovers recipient identity and optional Lightning receiver pins
 * strictly when BIP-353 DNSSEC independently commits via `sp-profile-hash` to a
 * valid, non-revoked, unexpired SatsPath signed payment profile.
 *
 * Returns a non-enumerable `loadAdapter` closure (valid only until `expiresAt`)
 * that pins the exact committed signed profile into a fresh scoped `ChainResolver`
 * local registry without mutating the SDK or persisting state.
 *
 * Fails closed and returns `undefined` on any missing commitment, mismatch, expiry,
 * or SDK error. Never performs TOFU, follows arbitrary URLs, or logs inputs.
 */
export async function discoverSatspathProfile(
  alias: string,
  amountSats: number,
  isCurrent: () => boolean = () => true,
): Promise<SatspathProfileDiscovery | undefined> {
  const canonicalAlias = canonicalizeSatspathAlias(alias)
  if (!canonicalAlias || !isIntInRange(amountSats, 1, SATSPATH_MAX_SATS)) return undefined

  const at = canonicalAlias.indexOf('@')
  if (at <= 0) return undefined
  const user = canonicalAlias.slice(0, at)
  const domain = canonicalAlias.slice(at + 1)

  try {
    if (!isCurrent()) return undefined
    const isEligibleHostedAlias = isHostedLightningAlias(canonicalAlias)
    const sdk =
      isEligibleHostedAlias && shouldUseIsolatedFallbackDirectly()
        ? null
        : await loadProfileSdk().catch((error) => {
            if (error instanceof WebAssembly.CompileError) return null
            throw error
          })
    if (!isCurrent()) return undefined
    if (!sdk && (!isEligibleHostedAlias || !isTrustedHostedOrigin())) return undefined

    const beforeDnsSec = currentUnixSec()
    const { raw: rawDns, recordAlias } = await resolveArkRecord(
      canonicalAlias,
      async (name) => {
        if (!sdk) return isolatedVerification('alias', name)
        const bip353Resolver = new sdk.Bip353Resolver()
        try {
          return await bip353Resolver.resolve_alias_async(name)
        } finally {
          freeQuietly(bip353Resolver)
        }
      },
      isCurrent,
    )
    if (!isCurrent()) return undefined
    const afterDnsSec = currentUnixSec()
    if (!isIntInRange(beforeDnsSec, 1) || !isIntInRange(afterDnsSec, beforeDnsSec)) {
      return undefined
    }

    const commitment = parseDnssecCommitment(
      rawDns,
      recordAlias,
      user,
      recordAlias.slice(at + 1),
      amountSats,
      afterDnsSec,
    )
    if (!commitment) return undefined

    let rawSigned: unknown
    if (sdk) {
      const chainResolver = new sdk.ChainResolver()
      try {
        rawSigned = await chainResolver.resolve_alias(canonicalAlias)
      } finally {
        freeQuietly(chainResolver)
      }
    } else {
      rawSigned = await fetchHostedProfileJson(user, domain, isCurrent)
    }
    if (!isCurrent()) return undefined
    const afterProfileSec = currentUnixSec()
    if (!isIntInRange(afterProfileSec, afterDnsSec) || commitment.dnsExpiresAt <= afterProfileSec) {
      return undefined
    }

    if (typeof rawSigned !== 'string' || !rawSigned || rawSigned.length > MAX_SIGNED_PROFILE_BYTES) {
      return undefined
    }
    if (!sdk && rawSigned.length > MAX_HOSTED_PROFILE_BYTES) return undefined
    if (sdk && sdk.verify_signed_profile(rawSigned) !== true) return undefined

    const envelope: unknown = JSON.parse(rawSigned)
    if (
      !isPlainObject(envelope) ||
      !hasOnlyAllowedKeys(envelope, ENVELOPE_KEYS) ||
      !hasOwn(envelope, 'profile') ||
      !hasOwn(envelope, 'signature')
    ) {
      return undefined
    }
    if (typeof envelope.signature !== 'string' || !HEX_64_RE.test(envelope.signature)) return undefined

    const isTwoFieldEnvelope = Object.keys(envelope).length === 2
    const validated = validateSignedProfileFields(envelope.profile, canonicalAlias, afterProfileSec)
    if (!validated) return undefined

    if (
      !sdk &&
      (!isTwoFieldEnvelope ||
        !HEX_64_LOWER_RE.test(envelope.signature) ||
        !isHostedLightningProfile(validated.profile, canonicalAlias, afterProfileSec))
    ) {
      return undefined
    }

    const rawCanonical = sdk
      ? sdk.canonical_profile_json(JSON.stringify(validated.profile))
      : await isolatedVerification('verifiedProfileBytes', rawSigned)
    if (!isCurrent()) return undefined
    if (!isUint8Array(rawCanonical) || rawCanonical.byteLength === 0) return undefined
    const canonicalProfileBytes = new Uint8Array(rawCanonical)

    const canonicalProfileDigest = hex.encode(sha256(canonicalProfileBytes))
    const matchesCanonicalHash = constantTimeHexEqual(canonicalProfileDigest, commitment.profileHash)
    if (
      !matchesCanonicalHash &&
      (!sdk ||
        !matchesEnvelopeCommitment(
          canonicalProfileBytes,
          envelope.signature,
          isTwoFieldEnvelope,
          commitment.profileHash,
        ))
    ) {
      return undefined
    }

    const finalNowSec = currentUnixSec()
    const expiresAt =
      validated.profileExpiresAt !== undefined
        ? Math.min(commitment.dnsExpiresAt, validated.profileExpiresAt)
        : commitment.dnsExpiresAt
    if (!isIntInRange(finalNowSec, afterProfileSec) || !Number.isSafeInteger(expiresAt) || expiresAt <= finalNowSec) {
      return undefined
    }

    const isHosted =
      isTwoFieldEnvelope &&
      matchesCanonicalHash &&
      HEX_64_LOWER_RE.test(envelope.signature) &&
      isHostedLightningProfile(validated.profile, canonicalAlias, finalNowSec)

    if (!sdk && !isHosted) return undefined

    const receiverPin = sdk ? extractSingleReceiverPin(validated.profile.methods as readonly unknown[]) : undefined
    const loadAdapter = sdk ? createPinnedAdapterLoader(sdk, rawSigned, expiresAt) : undefined
    const requestHostedInvoice =
      receiverPin === undefined && isHosted
        ? createBoundHostedLightningRequester(amountSats, {
            alias: canonicalAlias,
            profileHash: canonicalProfileDigest,
            identityPin: validated.identityPin,
            expiresAt,
          })
        : undefined
    const hostedAddress = requestHostedInvoice
      ? (validated.profile.methods as { lightning_address: string }[])[0].lightning_address
      : undefined
    return buildDiscoveryResult(
      canonicalProfileDigest,
      hostedAddress,
      validated.identityPin,
      expiresAt,
      loadAdapter,
      receiverPin,
      requestHostedInvoice,
    )
  } catch {
    return undefined
  }
}
