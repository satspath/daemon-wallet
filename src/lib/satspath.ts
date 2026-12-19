import { isBtcAddress } from '@arkade-os/sdk'
import { l1ScriptForAddress } from '@arkade-os/swap/protocol'
import { initSatsPathWasm } from './satspathWasm'

/** Bitcoin supply cap in satoshis; matches SatsPath wallet adapter MAX_SATS. */
export const SATSPATH_MAX_SATS = 2_100_000_000_000_000

export type SatspathNetwork = 'mainnet' | 'testnet' | 'signet' | 'regtest'
export type SatspathWalletNetwork = 'bitcoin' | 'testnet' | 'signet' | 'regtest'
export type SatspathProofSource = 'dnssec' | 'signed_profile'

export type SatspathErrorCode =
  | 'invalid_alias'
  | 'invalid_amount'
  | 'invalid_identity_pin'
  | 'unsupported_network'
  | 'onchain_not_allowed'
  | 'sdk_unavailable'
  | 'resolution_failed'
  | 'verification_failed'
  | 'expired_proof'
  | 'network_mismatch'
  | 'provider_mismatch'
  | 'address_mismatch'
  | 'amount_mismatch'
  | 'method_mismatch'
  | 'invalid_binding'

export interface SatspathVerification {
  readonly alias: string
  readonly displayAlias: string
  readonly address: string
  readonly amountSats: number
  readonly network: SatspathWalletNetwork
  readonly proofSource: SatspathProofSource
  /** Canonical DNS name for DNSSEC proofs, or compressed identity pubkey for signed profiles. */
  readonly proofSubject: string
  /** Unix seconds expiry when present; null only for non-expiring signed profiles. */
  readonly expiresAt: number | null
  readonly verifiedAt: number
  readonly operatorUrl: string
}

export type SatspathResolveResult =
  | { readonly ok: true; readonly verification: SatspathVerification }
  | { readonly ok: false; readonly code: SatspathErrorCode }

export interface SatspathResolveInput {
  readonly alias: string
  readonly amountSatsText: string
  readonly identityPin?: string
  readonly walletNetwork: string | undefined
  readonly operatorUrl: string | undefined
  readonly onchainAllowed: boolean
  readonly nowSec?: number
}

export interface SatspathOnchainDnsRequest {
  readonly rail: 'onchain'
  readonly alias: string
  readonly amountSats: number
  readonly network: SatspathNetwork
}

export interface SatspathOnchainProfileRequest extends SatspathOnchainDnsRequest {
  readonly identityPin: string
}

export interface SatspathAdapterLike {
  prepare(request: SatspathOnchainProfileRequest): Promise<unknown>
  prepare(request: SatspathOnchainDnsRequest): Promise<unknown>
}

export type TranslateFn = (key: string, params?: Record<string, string | number>) => string

const COMPRESSED_PUBKEY_RE = /^(02|03)[0-9a-f]{64}$/i
const WHOLE_SATS_RE = /^[0-9]+$/
const BTC_DECIMAL_RE = /^([0-9]+)(?:\.([0-9]{1,8}))?$/
const ALIAS_USER_RE = /^[a-z0-9._+-]{1,64}$/i
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
const ASCII_NO_WS_CTRL_RE = /^[\x21-\x7e]+$/

const HANDOFF_KEYS = new Set(['alias', 'amount_sats', 'network', 'rail', 'payment_uri', 'proof'])
const DNSSEC_PROOF_KEYS = new Set(['source', 'dns_name', 'expires_at'])
const PROFILE_PROOF_KEYS = new Set(['source', 'identity_pubkey', 'expires_at'])

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const hasExactKeys = (obj: Record<string, unknown>, expected: Set<string>): boolean => {
  const keys = Object.keys(obj)
  return keys.length === expected.size && keys.every((key) => expected.has(key))
}

const isValidSatAmount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= SATSPATH_MAX_SATS

/**
 * Maps an active wallet network to the SatsPath adapter network name.
 * Fails closed for unsupported or unknown networks (including mutinynet and testnet4).
 */
export const walletToSatspathNetwork = (network: string | undefined): SatspathNetwork | null => {
  switch (network) {
    case 'bitcoin':
      return 'mainnet'
    case 'testnet':
      return 'testnet'
    case 'signet':
      return 'signet'
    case 'regtest':
      return 'regtest'
    default:
      return null
  }
}

export const expectedSatspathResponseNetwork = (network: SatspathNetwork): SatspathWalletNetwork =>
  network === 'mainnet' ? 'bitcoin' : network

const onchainDecodeNetwork = (network: SatspathWalletNetwork): 'bitcoin' | 'testnet' | 'regtest' =>
  network === 'bitcoin' ? 'bitcoin' : network === 'regtest' ? 'regtest' : 'testnet'

const canDecodeAddress = (address: string, network: 'bitcoin' | 'testnet' | 'regtest'): boolean => {
  try {
    l1ScriptForAddress(address, network)
    return true
  } catch {
    return false
  }
}

/**
 * Validates a Bitcoin address strictly for the active wallet network.
 * Rejects legacy encodings that are ambiguous between testnet and regtest.
 */
export const isValidOnchainAddressForNetwork = (address: string, walletNetwork: SatspathWalletNetwork): boolean => {
  if (!address || !ASCII_NO_WS_CTRL_RE.test(address) || address.includes('%')) return false
  if (!isBtcAddress(address)) return false
  if (!canDecodeAddress(address, onchainDecodeNetwork(walletNetwork))) return false
  if (walletNetwork !== 'bitcoin' && canDecodeAddress(address, 'testnet') && canDecodeAddress(address, 'regtest')) {
    return false
  }
  return true
}

/**
 * Canonicalizes a BIP-353 / SatsPath alias (`user@domain` with optional leading `₿`).
 * Performs no network I/O and never logs input values.
 */
export const canonicalizeSatspathAlias = (raw: string): string | null => {
  if (typeof raw !== 'string') return null
  let value = raw.trim()
  if (value.startsWith('₿')) value = value.slice(1)
  if (!value || value.length > 254 || !ASCII_NO_WS_CTRL_RE.test(value)) return null

  const at = value.indexOf('@')
  if (at <= 0 || at !== value.lastIndexOf('@') || at === value.length - 1) return null

  const user = value.slice(0, at)
  const rawDomain = value.slice(at + 1)
  if (!ALIAS_USER_RE.test(user) || user.startsWith('.') || user.endsWith('.') || user.includes('..')) {
    return null
  }

  const domain = rawDomain.endsWith('.') ? rawDomain.slice(0, -1) : rawDomain
  if (!domain || domain.length > 253) return null
  const labels = domain.split('.')
  if (labels.length < 2 || labels.some((label) => !DNS_LABEL_RE.test(label))) return null

  return `${user.toLowerCase()}@${domain.toLowerCase()}`
}

const dnsNameMatchesAlias = (dnsName: unknown, canonicalAlias: string): dnsName is string => {
  if (typeof dnsName !== 'string' || !dnsName || !ASCII_NO_WS_CTRL_RE.test(dnsName)) return false
  const at = canonicalAlias.indexOf('@')
  if (at <= 0) return false
  const user = canonicalAlias.slice(0, at)
  const domain = canonicalAlias.slice(at + 1)
  const normalizedDns = (dnsName.endsWith('.') ? dnsName.slice(0, -1) : dnsName).toLowerCase()
  return normalizedDns === `${user}.user._bitcoin-payment.${domain}`
}

/** Parses a strictly positive whole-satoshi integer string without floating-point rounding. */
export const parseWholeSats = (raw: string): number | null => {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || !WHOLE_SATS_RE.test(trimmed)) return null
  try {
    const sats = BigInt(trimmed)
    if (sats < 1n || sats > BigInt(SATSPATH_MAX_SATS)) return null
    return Number(sats)
  } catch {
    return null
  }
}

/** Validates an optional independently obtained compressed secp256k1 identity public key. */
export const normalizeIdentityPin = (
  raw: string | undefined,
): { readonly ok: true; readonly value: string | undefined } | { readonly ok: false } => {
  if (raw === undefined) return { ok: true, value: undefined }
  if (typeof raw !== 'string') return { ok: false }
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, value: undefined }
  if (!COMPRESSED_PUBKEY_RE.test(trimmed)) return { ok: false }
  return { ok: true, value: trimmed.toLowerCase() }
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

/**
 * Parses a SatsPath on-chain BIP-21 URI and rejects non-onchain schemes, missing/mismatched
 * amounts, extra query parameters (including extra payment rails), fragments, and invalid
 * or ambiguous network addresses.
 */
export const parseStrictOnchainPaymentUri = (
  uri: string,
  expectedAmountSats: number,
  walletNetwork: SatspathWalletNetwork,
): string | null => {
  if (typeof uri !== 'string' || !uri || !ASCII_NO_WS_CTRL_RE.test(uri)) return null
  if (!isValidSatAmount(expectedAmountSats)) return null
  if (uri.includes('#')) return null
  if (uri.slice(0, 8).toLowerCase() !== 'bitcoin:') return null

  const body = uri.slice(8)
  if (body.startsWith('//') || body.includes('@')) return null

  const firstQuery = body.indexOf('?')
  if (firstQuery === -1 || firstQuery !== body.lastIndexOf('?')) return null

  const address = body.slice(0, firstQuery)
  const query = body.slice(firstQuery + 1)
  if (!address || !query || query.includes('&') || query.includes('%')) return null

  const eq = query.indexOf('=')
  if (eq === -1 || eq !== query.lastIndexOf('=')) return null

  const key = query.slice(0, eq)
  const amountText = query.slice(eq + 1)
  if (key !== 'amount') return null

  const amountSats = parseExactBtcAmountSats(amountText)
  if (amountSats !== expectedAmountSats) return null

  if (!isValidOnchainAddressForNetwork(address, walletNetwork)) return null
  return address
}

/**
 * Verifies every field of a SatsPath adapter handoff response fail-closed against
 * the requested alias, whole-sat amount, active network, verification method, and time.
 */
export const verifySatspathHandoff = (
  handoff: unknown,
  expected: {
    readonly canonicalAlias: string
    readonly amountSats: number
    readonly walletNetwork: SatspathWalletNetwork
    readonly identityPin: string | undefined
    readonly operatorUrl: string
  },
  nowSec = Math.floor(Date.now() / 1000),
): SatspathResolveResult => {
  if (!isPlainObject(handoff) || !hasExactKeys(handoff, HANDOFF_KEYS)) {
    return { ok: false, code: 'verification_failed' }
  }

  const rawAlias = handoff.alias
  const rawAmount = handoff.amount_sats
  const rawNetwork = handoff.network
  const rawRail = handoff.rail
  const rawUri = handoff.payment_uri
  const rawProof = handoff.proof

  if (typeof rawAlias !== 'string' || canonicalizeSatspathAlias(rawAlias) !== expected.canonicalAlias) {
    return { ok: false, code: 'verification_failed' }
  }
  if (!isValidSatAmount(rawAmount) || rawAmount !== expected.amountSats) {
    return { ok: false, code: 'amount_mismatch' }
  }
  if (rawRail !== 'onchain') {
    return { ok: false, code: 'method_mismatch' }
  }
  if (rawNetwork !== expected.walletNetwork) {
    return { ok: false, code: 'network_mismatch' }
  }
  if (typeof rawUri !== 'string' || !isPlainObject(rawProof)) {
    return { ok: false, code: 'verification_failed' }
  }

  let proofSource: SatspathProofSource
  let proofSubject: string
  let expiresAt: number | null

  if (expected.identityPin !== undefined) {
    if (!hasExactKeys(rawProof, PROFILE_PROOF_KEYS)) {
      return { ok: false, code: 'verification_failed' }
    }
    if (rawProof.source !== 'signed_profile') {
      return { ok: false, code: 'verification_failed' }
    }
    const pubkey = rawProof.identity_pubkey
    if (
      typeof pubkey !== 'string' ||
      !COMPRESSED_PUBKEY_RE.test(pubkey) ||
      pubkey.toLowerCase() !== expected.identityPin.toLowerCase()
    ) {
      return { ok: false, code: 'verification_failed' }
    }
    const rawExpiry = rawProof.expires_at
    if (rawExpiry === null) {
      expiresAt = null
    } else if (typeof rawExpiry === 'number' && Number.isSafeInteger(rawExpiry)) {
      if (rawExpiry <= nowSec) return { ok: false, code: 'expired_proof' }
      expiresAt = rawExpiry
    } else {
      return { ok: false, code: 'verification_failed' }
    }
    proofSource = 'signed_profile'
    proofSubject = expected.identityPin.toLowerCase()
  } else {
    if (!hasExactKeys(rawProof, DNSSEC_PROOF_KEYS)) {
      return { ok: false, code: 'verification_failed' }
    }
    if (rawProof.source !== 'dnssec') {
      return { ok: false, code: 'verification_failed' }
    }
    const dnsName = rawProof.dns_name
    if (!dnsNameMatchesAlias(dnsName, expected.canonicalAlias)) {
      return { ok: false, code: 'verification_failed' }
    }
    const rawExpiry = rawProof.expires_at
    if (typeof rawExpiry !== 'number' || !Number.isSafeInteger(rawExpiry)) {
      return { ok: false, code: 'verification_failed' }
    }
    if (rawExpiry <= nowSec) return { ok: false, code: 'expired_proof' }
    proofSource = 'dnssec'
    proofSubject = (dnsName.endsWith('.') ? dnsName.slice(0, -1) : dnsName).toLowerCase()
    expiresAt = rawExpiry
  }

  const address = parseStrictOnchainPaymentUri(rawUri, expected.amountSats, expected.walletNetwork)
  if (!address) {
    return { ok: false, code: 'verification_failed' }
  }

  return {
    ok: true,
    verification: Object.freeze({
      alias: expected.canonicalAlias,
      displayAlias: rawAlias.trim(),
      address,
      amountSats: expected.amountSats,
      network: expected.walletNetwork,
      proofSource,
      proofSubject,
      expiresAt,
      verifiedAt: nowSec,
      operatorUrl: expected.operatorUrl,
    }),
  }
}

/**
 * Guards a previously verified SatsPath handoff at handoff, Send Form continue,
 * and final confirmation against expiry, network/provider switches, method drift, or edits.
 */
export const validateSatspathBinding = (
  binding: SatspathVerification,
  context: {
    readonly address?: string
    readonly satoshis?: number
    readonly network?: string
    readonly operatorUrl?: string
    readonly hasNonOnchainTarget?: boolean
    readonly isAssetSend?: boolean
    readonly hasAppIntent?: boolean
  },
  nowSec = Math.floor(Date.now() / 1000),
): SatspathErrorCode | null => {
  if (!isPlainObject(binding)) return 'invalid_binding'

  if (context.hasNonOnchainTarget || context.isAssetSend || context.hasAppIntent) {
    return 'method_mismatch'
  }

  const satspathNet = walletToSatspathNetwork(binding.network)
  if (!satspathNet) return 'unsupported_network'

  const expectedWalletNet = expectedSatspathResponseNetwork(satspathNet)
  if (context.network !== expectedWalletNet) return 'network_mismatch'

  if ((binding.operatorUrl ?? '') !== (context.operatorUrl ?? '')) return 'provider_mismatch'

  if (!isValidOnchainAddressForNetwork(binding.address, expectedWalletNet) || context.address !== binding.address) {
    return 'address_mismatch'
  }

  if (!isValidSatAmount(binding.amountSats) || context.satoshis !== binding.amountSats) {
    return 'amount_mismatch'
  }

  if (binding.expiresAt !== null) {
    if (typeof binding.expiresAt !== 'number' || !Number.isSafeInteger(binding.expiresAt)) {
      return 'invalid_binding'
    }
    if (binding.expiresAt <= nowSec) return 'expired_proof'
  }

  return null
}

let adapterPromise: Promise<SatspathAdapterLike> | undefined

/**
 * Lazily loads and initializes `@satspath/wasm/signed-profile` via the packaging
 * helper `initSatsPathWasm`, then constructs the adapter from `@satspath/wasm/wallet`.
 * Failed attempts are cleared so transient load errors can be retried.
 */
export const loadSatspathAdapter = async (): Promise<SatspathAdapterLike> => {
  if (!adapterPromise) {
    adapterPromise = (async () => {
      const sdk = await import('@satspath/wasm/signed-profile')
      await initSatsPathWasm(sdk)
      const { createWalletAdapter } = await import('@satspath/wasm/wallet')
      return createWalletAdapter(sdk)
    })().catch((err) => {
      adapterPromise = undefined
      throw err
    })
  }
  return adapterPromise
}

/**
 * Resolves and verifies an on-chain SatsPath handoff without logging aliases,
 * profiles, identity keys, payment URIs, or raw SDK errors.
 */
export const resolveSatspathOnchain = async (
  input: SatspathResolveInput,
  loadAdapter: () => Promise<SatspathAdapterLike> = loadSatspathAdapter,
): Promise<SatspathResolveResult> => {
  const satspathNetwork = walletToSatspathNetwork(input.walletNetwork)
  if (!satspathNetwork) return { ok: false, code: 'unsupported_network' }
  if (!input.onchainAllowed) return { ok: false, code: 'onchain_not_allowed' }

  const canonicalAlias = canonicalizeSatspathAlias(input.alias)
  if (!canonicalAlias) return { ok: false, code: 'invalid_alias' }

  const amountSats = parseWholeSats(input.amountSatsText)
  if (amountSats === null) return { ok: false, code: 'invalid_amount' }

  const pin = normalizeIdentityPin(input.identityPin)
  if (!pin.ok) return { ok: false, code: 'invalid_identity_pin' }

  let adapter: SatspathAdapterLike
  try {
    adapter = await loadAdapter()
  } catch {
    return { ok: false, code: 'sdk_unavailable' }
  }

  let handoff: unknown
  try {
    if (pin.value !== undefined) {
      handoff = await adapter.prepare({
        rail: 'onchain',
        alias: canonicalAlias,
        amountSats,
        network: satspathNetwork,
        identityPin: pin.value,
      })
    } else {
      handoff = await adapter.prepare({
        rail: 'onchain',
        alias: input.alias.trim(),
        amountSats,
        network: satspathNetwork,
      })
    }
  } catch {
    return { ok: false, code: 'resolution_failed' }
  }

  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000)
  return verifySatspathHandoff(
    handoff,
    {
      canonicalAlias,
      amountSats,
      walletNetwork: expectedSatspathResponseNetwork(satspathNetwork),
      identityPin: pin.value,
      operatorUrl: input.operatorUrl ?? '',
    },
    nowSec,
  )
}

export const formatSatspathNetwork = (network: string | undefined): string =>
  network === 'bitcoin' ? 'mainnet (bitcoin)' : network || 'unknown'

const MAX_TIMEOUT_MS = 2_147_483_647

/**
 * Schedules `onExpire` at `expiresAtSec` (Unix seconds), chaining timeouts when the
 * remaining duration exceeds the 32-bit `setTimeout` cap (~24.85 days).
 * Returns a cleanup function that cancels the active timer.
 */
export const scheduleProofExpiry = (expiresAtSec: number, onExpire: () => void): (() => void) => {
  let cancelled = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const schedule = () => {
    if (cancelled) return
    const remainingMs = expiresAtSec * 1000 - Date.now()
    if (remainingMs <= 0) {
      onExpire()
      return
    }
    timer = setTimeout(
      () => {
        if (cancelled) return
        if (expiresAtSec * 1000 - Date.now() > 0) {
          schedule()
        } else {
          onExpire()
        }
      },
      Math.min(remainingMs, MAX_TIMEOUT_MS),
    )
  }

  schedule()
  return () => {
    cancelled = true
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Translates a neutral SatsPath error code using literal keys for i18n integrity checks. */
export const translateSatspathError = (code: SatspathErrorCode, t: TranslateFn): string => {
  switch (code) {
    case 'invalid_alias':
      return t('satspath.errorInvalidAlias')
    case 'invalid_amount':
      return t('satspath.errorInvalidAmount')
    case 'invalid_identity_pin':
      return t('satspath.errorInvalidIdentityPin')
    case 'unsupported_network':
      return t('satspath.errorUnsupportedNetwork')
    case 'onchain_not_allowed':
      return t('satspath.errorOnchainNotAllowed')
    case 'sdk_unavailable':
      return t('satspath.errorSdkUnavailable')
    case 'resolution_failed':
      return t('satspath.errorResolutionFailed')
    case 'expired_proof':
      return t('satspath.errorExpiredProof')
    case 'network_mismatch':
      return t('satspath.errorNetworkMismatch')
    case 'provider_mismatch':
      return t('satspath.errorProviderMismatch')
    case 'address_mismatch':
      return t('satspath.errorAddressMismatch')
    case 'amount_mismatch':
      return t('satspath.errorAmountMismatch')
    case 'method_mismatch':
      return t('satspath.errorMethodMismatch')
    case 'invalid_binding':
    case 'verification_failed':
      return t('satspath.errorVerificationFailed')
  }
}
