import { canonicalizeSatspathAlias } from './satspathHistory'
import { ArkAddress, isBtcAddress, type RouteQuote } from '@arkade-os/sdk'
import { l1ScriptForAddress } from '@arkade-os/swap/protocol'
import type { ArkNetwork, PrepareRequest, ProfileNetwork } from '@satspath/wasm/wallet'
import { hex } from '@scure/base'
import { decodeInvoice, invoiceMatchesNetwork, isInvoiceExpired } from './bolt11'
import { initSatsPathWasm, isolatedVerification } from './satspathWasm'
import { LIGHTNING_RAIL, ONCHAIN_SWAP_RAIL, quoteIsForThisInvoice, WALLET_EXIT_RAIL } from './sendRouter'

/** Bitcoin supply cap in satoshis; matches SatsPath wallet adapter MAX_SATS. */
export const SATSPATH_MAX_SATS = 2_100_000_000_000_000

export type SatspathRail = 'onchain' | 'lightning' | 'ark'
export type SatspathNetwork = ProfileNetwork | ArkNetwork
export type SatspathWalletNetwork = 'bitcoin' | Exclude<ArkNetwork, 'mainnet'>
export type SatspathProofSource = 'dnssec' | 'signed_profile'

export type SatspathErrorCode =
  | 'invalid_alias'
  | 'invalid_amount'
  | 'invalid_identity_pin'
  | 'invalid_receiver_pin'
  | 'invalid_operator_pin'
  | 'invalid_operator_origin'
  | 'invalid_invoice'
  | 'invalid_quote'
  | 'invalid_ark_address'
  | 'invoice_consent_required'
  | 'unsupported_network'
  | 'onchain_not_allowed'
  | 'offchain_not_allowed'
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
  | 'insufficient_funds'

export interface SatspathVerification {
  readonly rail: SatspathRail
  readonly alias: string
  readonly displayAlias: string
  /** Exact native destination: Bitcoin address, bare BOLT11, or Arkade address. */
  readonly address: string
  readonly amountSats: number
  readonly network: SatspathWalletNetwork
  readonly proofSource: SatspathProofSource
  /** Canonical DNS name for DNSSEC proofs, or compressed identity pubkey for signed profiles. */
  readonly proofSubject: string
  readonly profileDigest?: string
  readonly recipient?: Readonly<{
    identity: string
    sequence: number
    eventId: string
    firstUse: boolean
    owner?: Readonly<{ id: string; pubkey: string; fingerprint: string }>
  }>
  readonly receiverPin?: string
  readonly operatorPin?: string
  /** Earliest expiry in Unix seconds; null only for non-expiring on-chain profiles. */
  readonly expiresAt: number | null
  readonly verifiedAt: number
  readonly operatorUrl: string
  readonly autoFeeSats?: number
  readonly autoOnchainRailId?: string
  readonly autoWalletSession?: symbol
}

export type SatspathResolveResult =
  | { readonly ok: true; readonly verification: SatspathVerification }
  | { readonly ok: false; readonly code: SatspathErrorCode }

export interface SatspathResolveInput {
  readonly rail?: SatspathRail
  readonly alias: string
  readonly amountSatsText: string
  readonly identityPin?: string
  readonly receiverPin?: string
  readonly operatorPin?: string
  readonly operatorSigner?: string
  readonly requestInvoice?: boolean
  readonly walletNetwork: string | undefined
  readonly operatorUrl: string | undefined
  readonly onchainAllowed: boolean
  readonly offchainAllowed?: boolean
  readonly nowSec?: number
  readonly isCurrent?: () => boolean
}

export interface SatspathAdapterLike {
  prepare(request: PrepareRequest): Promise<unknown>
}

export type TranslateFn = (key: string, params?: Record<string, string | number>) => string

const COMPRESSED_PUBKEY_RE = /^(02|03)[0-9a-f]{64}$/i
const HEX_32_RE = /^[0-9a-f]{64}$/i
const MIN_INVOICE_TTL = 60
const WHOLE_SATS_RE = /^[0-9]+$/
const BTC_DECIMAL_RE = /^([0-9]+)(?:\.([0-9]{1,8}))?$/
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
 * Only Arkade supports mutinynet; this wallet has no Lightning solver discovery on testnet.
 */
export const walletToSatspathNetwork = (
  network: string | undefined,
  rail: SatspathRail = 'onchain',
): SatspathNetwork | null => {
  switch (network) {
    case 'bitcoin':
      return 'mainnet'
    case 'mutinynet':
      return rail === 'ark' ? 'mutinynet' : null
    case 'testnet':
      // This wallet has no Lightning solver discovery on testnet.
      return rail === 'lightning' ? null : 'testnet'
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
  if (
    !walletToSatspathNetwork(walletNetwork) ||
    typeof address !== 'string' ||
    !ASCII_NO_WS_CTRL_RE.test(address) ||
    address.includes('%')
  )
    return false
  if (!isBtcAddress(address)) return false
  if (!canDecodeAddress(address, onchainDecodeNetwork(walletNetwork))) return false
  if (walletNetwork !== 'bitcoin' && canDecodeAddress(address, 'testnet') && canDecodeAddress(address, 'regtest')) {
    return false
  }
  return true
}

export { canonicalizeSatspathAlias }

const dnsNameMatchesAlias = (dnsName: unknown, canonicalAlias: string): dnsName is string => {
  if (typeof dnsName !== 'string' || !dnsName || !ASCII_NO_WS_CTRL_RE.test(dnsName)) return false
  const at = canonicalAlias.indexOf('@')
  if (at <= 0) return false
  const user = canonicalAlias.slice(0, at)
  const domain = canonicalAlias.slice(at + 1)
  const normalizedDns = (dnsName.endsWith('.') ? dnsName.slice(0, -1) : dnsName).toLowerCase()
  return normalizedDns === `${user}.user._bitcoin-payment.${domain}`
}

const HOSTED_ALIAS_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?@(?:daemon\.)?satspath\.com$/
// Names managed outside the two hosted directories keep their original single record.
const LEGACY_HOSTED_ALIASES = new Set([
  'chello@daemon.satspath.com',
  'chello@satspath.com',
  'signet-onchain@satspath.com',
  'mutinynet-ark@satspath.com',
])
const isManagedHostedAlias = (canonicalAlias: string): boolean =>
  HOSTED_ALIAS_RE.test(canonicalAlias) && !LEGACY_HOSTED_ALIASES.has(canonicalAlias)

/**
 * DNS name of the on-chain BIP-353 record when published apart from the primary alias
 * (used by Bitcoin-only wallets such as Sparrow when no BOLT 12 offer is configured).
 */
export const btcRecordAlias = (canonicalAlias: string): string | undefined =>
  isManagedHostedAlias(canonicalAlias) ? canonicalAlias.replace('@', '@btc.') : undefined

/**
 * DNS name of the Ark record when it is published apart from the BIP-353 name, which
 * Phoenix rejects unless it carries a BOLT12 offer. Both hosted domains share the single
 * consolidated `ark.satspath.com` zone (`@ark.satspath.com` and `@daemon.ark.satspath.com`).
 */
export const arkRecordAlias = (canonicalAlias: string): string | undefined => {
  if (!isManagedHostedAlias(canonicalAlias)) return undefined
  const [user, domain] = canonicalAlias.split('@')
  return domain === 'daemon.satspath.com' ? `${user}@daemon.ark.satspath.com` : `${user}@ark.${domain}`
}

/**
 * Transitional legacy DNS name used for Daemon split Ark records prior to the
 * five-zone consolidation under `ark.satspath.com`.
 */
export const legacyArkRecordAlias = (canonicalAlias: string): string | undefined => {
  if (!isManagedHostedAlias(canonicalAlias)) return undefined
  const [user, domain] = canonicalAlias.split('@')
  return domain === 'daemon.satspath.com' ? `${user}@ark.daemon.satspath.com` : undefined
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

// An Ark handoff is tied to the wallet's own ASP. Never pick a server or pin from the alias.
export const satspathOperatorOrigin = (url: string | undefined): string | null => {
  if (!url) return null
  try {
    const { origin, protocol } = new URL(url)
    return protocol === 'https:' && (url === origin || url === origin + '/') ? origin : null
  } catch {
    return null
  }
}

const matchesSigner = (pin: string, signer?: string): boolean => {
  if (!signer || !COMPRESSED_PUBKEY_RE.test(pin)) return false
  return (HEX_32_RE.test(signer) ? pin.slice(2) : pin).toLowerCase() === signer.toLowerCase()
}

const arkHrpForNetwork = (network: SatspathWalletNetwork): 'ark' | 'tark' => (network === 'bitcoin' ? 'ark' : 'tark')

export const matchesArkOperator = (address: string, pin: string, network: SatspathWalletNetwork): boolean => {
  if (typeof address !== 'string' || !walletToSatspathNetwork(network, 'ark')) return false
  const hrp = arkHrpForNetwork(network)
  if (!address.startsWith(`${hrp}1`)) return false
  try {
    const decoded = ArkAddress.decode(address)
    return decoded.hrp === hrp && decoded.encode() === address && matchesSigner(pin, hex.encode(decoded.serverPubKey))
  } catch {
    return false
  }
}

const parseArkUri = (uri: string, amount: number, pin: string, network: SatspathWalletNetwork): string | null => {
  if (!walletToSatspathNetwork(network, 'ark')) return null
  const hrp = arkHrpForNetwork(network)
  // The SDK emits exactly these two parameters, without an on-chain fallback.
  const match =
    hrp === 'ark'
      ? /^bitcoin:\?ark=(ark1[a-z0-9]+)&amount=([0-9.]+)$/.exec(uri)
      : /^bitcoin:\?ark=(tark1[a-z0-9]+)&amount=([0-9.]+)$/.exec(uri)
  if (!match || match[0] !== uri || parseExactBtcAmountSats(match[2]) !== amount) return null
  return matchesArkOperator(match[1], pin, network) ? match[1] : null
}

// The signed-profile SDK verifies the payee against receiverPin. Check the exact
// invoice the wallet will quote as well, without rounding fractional sats.
const readLightningInvoice = (invoice: string, network: SatspathWalletNetwork, sats: number, now: number) => {
  if (!/^ln[0-9a-z]+$/i.test(invoice) || !Number.isSafeInteger(sats * 1000)) return null
  try {
    const decoded = decodeInvoice(invoice)
    if (
      !invoiceMatchesNetwork(decoded, network) ||
      isInvoiceExpired(decoded, now) ||
      !Number.isSafeInteger(decoded.expiresAt) ||
      decoded.milliSats !== sats * 1000 ||
      !HEX_32_RE.test(decoded.paymentHash)
    )
      return null
    return decoded
  } catch {
    return null
  }
}

export const satspathTarget = (verified: SatspathVerification) => {
  switch (verified.rail) {
    case 'lightning':
      return { invoice: verified.address }
    case 'ark':
      return { arkAddress: verified.address }
    case 'onchain':
      return { address: verified.address }
  }
}

export const satspathRailLabel = (rail: SatspathRail, t: TranslateFn): string =>
  rail === 'ark'
    ? t('receive.methodArkade')
    : rail === 'lightning'
      ? t('receive.methodLightning')
      : t('satspath.railOnchain')

/**
 * Verifies every field of a SatsPath adapter handoff response fail-closed against
 * the requested alias, whole-sat amount, active network, verification method, and time.
 */
export const verifySatspathHandoff = (
  handoff: unknown,
  expected: {
    readonly rail?: SatspathRail
    readonly receiverPin?: string
    readonly operatorPin?: string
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
  const rail = expected.rail ?? 'onchain'
  if (rawRail !== rail) {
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

  if (!walletToSatspathNetwork(expected.walletNetwork, rail)) return { ok: false, code: 'unsupported_network' }
  let address: string | null
  if (rail === 'lightning') {
    if (proofSource !== 'signed_profile' || !expected.receiverPin || !COMPRESSED_PUBKEY_RE.test(expected.receiverPin))
      return { ok: false, code: 'verification_failed' }
    const invoice = readLightningInvoice(rawUri, expected.walletNetwork, expected.amountSats, nowSec)
    if (!invoice || expiresAt === null) return { ok: false, code: 'invalid_invoice' }
    expiresAt = Math.min(expiresAt, invoice.expiresAt)
    if (expiresAt - nowSec < MIN_INVOICE_TTL) return { ok: false, code: 'expired_proof' }
    address = rawUri
  } else if (rail === 'ark') {
    if (
      proofSource !== 'dnssec' ||
      !expected.operatorPin ||
      !COMPRESSED_PUBKEY_RE.test(expected.operatorPin) ||
      !satspathOperatorOrigin(expected.operatorUrl)
    )
      return { ok: false, code: 'verification_failed' }
    address = parseArkUri(rawUri, expected.amountSats, expected.operatorPin, expected.walletNetwork)
    if (!address) return { ok: false, code: 'invalid_ark_address' }
  } else {
    address = parseStrictOnchainPaymentUri(rawUri, expected.amountSats, expected.walletNetwork)
    if (!address) return { ok: false, code: 'verification_failed' }
  }

  return {
    ok: true,
    verification: Object.freeze({
      rail,
      ...(rail === 'ark' && { operatorPin: expected.operatorPin }),
      ...(rail === 'lightning' && { receiverPin: expected.receiverPin }),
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

const walletSessions = new WeakMap<object, symbol>()
const consumedAutoApprovals = new WeakSet<SatspathVerification>()

/**
 * Returns a process-local, non-serializable token uniquely identifying `wallet`
 * so imported automatic routes bind to their originating wallet without storing it.
 */
export const satspathWalletSession = (wallet: object | undefined): symbol | undefined => {
  if (!wallet || typeof wallet !== 'object') return undefined
  let token = walletSessions.get(wallet)
  if (!token) {
    token = Symbol('satspath-wallet-session')
    walletSessions.set(wallet, token)
  }
  return token
}

/** Returns whether an automatic SatsPath approval has already been committed. */
export const isSatspathApprovalConsumed = (binding: SatspathVerification | undefined): boolean =>
  Boolean(binding && typeof binding === 'object' && consumedAutoApprovals.has(binding))

/**
 * Atomically marks an automatic SatsPath approval as committed immediately before
 * sending funds. Returns false if missing or already consumed.
 */
export const consumeSatspathApproval = (binding: SatspathVerification | undefined): boolean => {
  if (!binding || typeof binding !== 'object' || consumedAutoApprovals.has(binding)) return false
  consumedAutoApprovals.add(binding)
  return true
}

/**
 * Returns the earliest Unix-second expiry across `quote.validUntil` and
 * `quote.meta.expiresAt`, `0` if any provided field (or `quote.meta`) is invalid,
 * or `undefined` when neither deadline is provided.
 */
export const satspathQuoteDeadline = (quote: RouteQuote): number | undefined => {
  const { validUntil, meta } = quote
  const candidates: number[] = []

  if (validUntil !== undefined) {
    if (typeof validUntil !== 'number' || !Number.isSafeInteger(validUntil) || validUntil <= 0) {
      return 0
    }
    candidates.push(validUntil)
  }

  if (meta !== undefined) {
    if (!isPlainObject(meta)) return 0
    const expiresAt = meta.expiresAt
    if (expiresAt !== undefined) {
      if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
        return 0
      }
      candidates.push(expiresAt)
    }
  }

  return candidates.length === 0 ? undefined : Math.min(...candidates)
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
    readonly invoice?: string
    readonly arkAddress?: string
    readonly lnUrl?: string
    readonly pendingLnSend?: RouteQuote
    readonly operatorSigner?: string
    readonly onchainAllowed?: boolean
    readonly offchainAllowed?: boolean
    readonly hasNonOnchainTarget?: boolean
    readonly isAssetSend?: boolean
    readonly hasAppIntent?: boolean
  },
  nowSec = Math.floor(Date.now() / 1000),
): SatspathErrorCode | null => {
  if (!isPlainObject(binding)) return 'invalid_binding'

  if (context.hasNonOnchainTarget || context.isAssetSend || context.hasAppIntent || context.lnUrl) {
    return 'method_mismatch'
  }

  const { rail } = binding
  const satspathNet = walletToSatspathNetwork(binding.network, rail)
  if (!satspathNet) return 'unsupported_network'

  const expectedWalletNet = expectedSatspathResponseNetwork(satspathNet)
  if (context.network !== expectedWalletNet) return 'network_mismatch'

  if ((binding.operatorUrl ?? '') !== (context.operatorUrl ?? '')) return 'provider_mismatch'

  if (!isValidSatAmount(binding.amountSats) || context.satoshis !== binding.amountSats) {
    return 'amount_mismatch'
  }

  if (binding.expiresAt !== null) {
    if (typeof binding.expiresAt !== 'number' || !Number.isSafeInteger(binding.expiresAt)) {
      return 'invalid_binding'
    }
    if (binding.expiresAt <= nowSec) return 'expired_proof'
  }

  const isAuto = binding.autoFeeSats !== undefined
  if (isAuto) {
    if (isSatspathApprovalConsumed(binding) || binding.expiresAt === null) return 'invalid_binding'
    if (
      typeof binding.autoFeeSats !== 'number' ||
      !Number.isSafeInteger(binding.autoFeeSats) ||
      binding.autoFeeSats < 0 ||
      !Number.isSafeInteger(binding.amountSats + binding.autoFeeSats)
    ) {
      return 'invalid_quote'
    }
    // Native direct Ark quotes via arkRail with zero additional fee.
    if (rail === 'ark' && binding.autoFeeSats !== 0) return 'invalid_quote'
    if (rail === 'onchain') {
      if (binding.autoOnchainRailId !== WALLET_EXIT_RAIL && binding.autoOnchainRailId !== ONCHAIN_SWAP_RAIL) {
        return 'invalid_quote'
      }
    } else if (binding.autoOnchainRailId !== undefined) {
      return 'invalid_quote'
    }
  }

  if (rail === 'onchain') {
    if (context.onchainAllowed === false) return 'onchain_not_allowed'
    if (context.arkAddress || context.invoice || context.pendingLnSend) return 'method_mismatch'
    return isValidOnchainAddressForNetwork(binding.address, expectedWalletNet) && context.address === binding.address
      ? null
      : 'address_mismatch'
  }
  if (!context.offchainAllowed) return 'offchain_not_allowed'
  if (context.address || binding.expiresAt === null) return 'method_mismatch'

  if (rail === 'ark') {
    if (
      context.invoice ||
      context.pendingLnSend ||
      binding.proofSource !== 'dnssec' ||
      ![binding.alias, arkRecordAlias(binding.alias), legacyArkRecordAlias(binding.alias)].some(
        (name) => name !== undefined && dnsNameMatchesAlias(binding.proofSubject, name),
      )
    )
      return 'method_mismatch'
    if (
      !binding.operatorPin ||
      !matchesSigner(binding.operatorPin, context.operatorSigner) ||
      !satspathOperatorOrigin(context.operatorUrl)
    )
      return 'invalid_operator_pin'
    return binding.address === context.arkAddress &&
      matchesArkOperator(binding.address, binding.operatorPin, expectedWalletNet)
      ? null
      : 'address_mismatch'
  }
  if (
    rail !== 'lightning' ||
    context.arkAddress ||
    binding.proofSource !== 'signed_profile' ||
    !binding.receiverPin ||
    !COMPRESSED_PUBKEY_RE.test(binding.receiverPin) ||
    !COMPRESSED_PUBKEY_RE.test(binding.proofSubject)
  )
    return 'method_mismatch'
  if (binding.address !== context.invoice) return 'address_mismatch'
  const invoice = readLightningInvoice(binding.address, binding.network, binding.amountSats, nowSec)
  if (!invoice || binding.expiresAt > invoice.expiresAt) return 'invalid_invoice'

  const quote = context.pendingLnSend
  if (isAuto && !quote) return 'invalid_quote'
  const quoteDeadline = quote ? satspathQuoteDeadline(quote) : undefined
  if (
    quote &&
    (quote.railId !== LIGHTNING_RAIL ||
      typeof quote.send !== 'function' ||
      quote.assets ||
      quote.amount !== binding.amountSats ||
      !Number.isSafeInteger(quote.fee) ||
      quote.fee < 0 ||
      !Number.isSafeInteger(quote.total) ||
      quote.total !== quote.amount + quote.fee ||
      !quoteIsForThisInvoice(quote, binding.address) ||
      (quoteDeadline !== undefined && quoteDeadline <= nowSec) ||
      (isAuto &&
        (quote.fee !== binding.autoFeeSats || (quoteDeadline !== undefined && binding.expiresAt > quoteDeadline))))
  )
    return 'invalid_quote'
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
      try {
        await initSatsPathWasm(sdk)
      } catch (error) {
        if (!(error instanceof WebAssembly.CompileError)) throw error
        const { MAINNET_OPERATOR } = await import('./aliasClaim')
        return {
          prepare: async (request: PrepareRequest) => {
            if (
              request.network !== 'mainnet' ||
              !/^[a-z0-9-]{1,63}@(?:(?:(?:ark|btc)\.)?(?:daemon\.)?|daemon\.ark\.)satspath\.com$/.test(request.alias) ||
              !(
                (request.rail === 'ark' &&
                  request.aspOrigin === 'https://arkade.computer' &&
                  request.operatorPin === MAINNET_OPERATOR) ||
                (request.rail === 'onchain' && !request.identityPin)
              )
            )
              throw error
            return isolatedVerification('prepare', JSON.stringify(request))
          },
        }
      }
      const { createWalletAdapter } = await import('@satspath/wasm/wallet')
      return createWalletAdapter(sdk)
    })().catch((err) => {
      adapterPromise = undefined
      throw err
    })
  }
  return adapterPromise
}

export const resolveSatspath = async (
  input: SatspathResolveInput,
  loadAdapter: () => Promise<SatspathAdapterLike> = loadSatspathAdapter,
): Promise<SatspathResolveResult> => {
  const rail = input.rail ?? 'onchain'
  const network = walletToSatspathNetwork(input.walletNetwork, rail)
  if (!network) return { ok: false, code: 'unsupported_network' }
  if (rail === 'onchain' && !input.onchainAllowed) return { ok: false, code: 'onchain_not_allowed' }
  if (rail !== 'onchain' && !input.offchainAllowed) return { ok: false, code: 'offchain_not_allowed' }

  const canonicalAlias = canonicalizeSatspathAlias(input.alias)
  if (!canonicalAlias) return { ok: false, code: 'invalid_alias' }
  const amountSats = parseWholeSats(input.amountSatsText)
  if (amountSats === null) return { ok: false, code: 'invalid_amount' }

  const pin = normalizeIdentityPin(input.identityPin)
  if (!pin.ok || (rail === 'lightning' && !pin.value)) return { ok: false, code: 'invalid_identity_pin' }

  // The pilot keeps each DNSSEC payment record single-purpose. Ask for the
  // Bitcoin record by its exact name and validate that name before showing the logical alias.
  // Preserve pre-existing names managed outside the two hosted directories.
  const pilotBtcAlias =
    rail === 'onchain' && !pin.value && network === 'mainnet' ? btcRecordAlias(canonicalAlias) : undefined
  const pilotBitcoin = pilotBtcAlias !== undefined
  const recordAlias = pilotBtcAlias ?? canonicalAlias
  let request: PrepareRequest
  if (rail === 'ark') {
    const aspOrigin = satspathOperatorOrigin(input.operatorUrl)
    if (!aspOrigin) return { ok: false, code: 'invalid_operator_origin' }
    const operatorPin = input.operatorPin?.trim().toLowerCase()
    if (!operatorPin || !matchesSigner(operatorPin, input.operatorSigner))
      return { ok: false, code: 'invalid_operator_pin' }
    if (pin.value) return { ok: false, code: 'method_mismatch' }
    request = { rail, network, alias: input.alias.trim(), amountSats, operatorPin, aspOrigin }
  } else if (rail === 'lightning' && network !== 'mutinynet' && pin.value) {
    if (input.requestInvoice !== true) return { ok: false, code: 'invoice_consent_required' }
    const receiverPin = input.receiverPin?.trim().toLowerCase()
    if (!receiverPin || !COMPRESSED_PUBKEY_RE.test(receiverPin)) return { ok: false, code: 'invalid_receiver_pin' }
    request = {
      rail,
      network,
      alias: canonicalAlias,
      amountSats,
      receiverPin,
      identityPin: pin.value,
      requestInvoice: true,
    }
  } else if (rail === 'onchain' && network !== 'mutinynet') {
    request = pin.value
      ? { rail, network, alias: canonicalAlias, amountSats, identityPin: pin.value }
      : { rail, network, alias: pilotBitcoin ? recordAlias : input.alias.trim(), amountSats }
  } else {
    return { ok: false, code: 'method_mismatch' }
  }

  let adapter: SatspathAdapterLike
  try {
    adapter = await loadAdapter()
  } catch {
    return { ok: false, code: 'sdk_unavailable' }
  }
  if (input.isCurrent) {
    try {
      if (!input.isCurrent()) return { ok: false, code: 'resolution_failed' }
    } catch {
      return { ok: false, code: 'resolution_failed' }
    }
  }
  const attempt = async (request: PrepareRequest, recordAlias: string): Promise<SatspathResolveResult> => {
    const handoff = await adapter.prepare(request)
    const result = verifySatspathHandoff(
      handoff,
      {
        rail,
        canonicalAlias: recordAlias,
        amountSats,
        walletNetwork: expectedSatspathResponseNetwork(network),
        identityPin: pin.value,
        receiverPin: request.rail === 'lightning' ? request.receiverPin : undefined,
        operatorPin: request.rail === 'ark' ? request.operatorPin : undefined,
        operatorUrl: input.operatorUrl ?? '',
      },
      input.nowSec ?? Math.floor(Date.now() / 1000),
    )
    if (recordAlias === canonicalAlias || !result.ok) return result
    return {
      ok: true,
      verification: Object.freeze({ ...result.verification, alias: canonicalAlias, displayAlias: canonicalAlias }),
    }
  }
  try {
    try {
      return await attempt(request, recordAlias)
    } catch (error) {
      // The SDK reports a missing record as an error. Only then try the separate Ark name,
      // and legacy ark.daemon.satspath.com if unmigrated, under the same DNSSEC/operator checks.
      const separate = rail === 'ark' && network === 'mainnet' ? arkRecordAlias(canonicalAlias) : undefined
      if (!separate || (input.isCurrent && !input.isCurrent())) throw error
      try {
        return await attempt({ ...request, alias: separate }, separate)
      } catch (splitError) {
        const legacy = rail === 'ark' && network === 'mainnet' ? legacyArkRecordAlias(canonicalAlias) : undefined
        if (!legacy || (input.isCurrent && !input.isCurrent())) throw splitError
        return await attempt({ ...request, alias: legacy }, legacy)
      }
    }
  } catch {
    // Resolver failures can contain profiles and invoices. Never surface the raw exception.
    return { ok: false, code: 'resolution_failed' }
  }
}

export const resolveSatspathOnchain = (input: SatspathResolveInput, loadAdapter?: () => Promise<SatspathAdapterLike>) =>
  resolveSatspath({ ...input, rail: 'onchain' }, loadAdapter)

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
    case 'invalid_receiver_pin':
      return t('satspath.invalidReceiverPin')
    case 'invalid_operator_pin':
      return t('satspath.invalidOperatorPin')
    case 'invalid_operator_origin':
      return t('satspath.invalidOperatorOrigin')
    case 'offchain_not_allowed':
      return t('satspath.offchainNotAllowed')
    case 'invoice_consent_required':
      return t('satspath.invoiceConsentRequired')
    case 'invalid_invoice':
      return t('satspath.invalidInvoice')
    case 'invalid_ark_address':
      return t('satspath.invalidArkAddress')
    case 'invalid_quote':
      return t('satspath.invalidQuote')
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
    case 'insufficient_funds':
      return t('send.insufficientFunds')
    case 'invalid_binding':
    case 'verification_failed':
      return t('satspath.errorVerificationFailed')
  }
}
