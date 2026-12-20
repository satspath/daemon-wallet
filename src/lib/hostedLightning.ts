import { secp256k1 } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { hex } from '@scure/base'
import { externalAddress } from './externalLightning'
import { hostedInvoiceTerms } from './hostedInvoice'
import { SATSPATH_MAX_SATS, verifySatspathHandoff, type SatspathErrorCode, type SatspathVerification } from './satspath'

export const HOSTED_INVOICE_ENDPOINT = 'https://daemon.satspath.com/api/aliases/invoice'
export const HOSTED_INVOICE_DOMAIN_TAG = 'SatsPath/daemon.satspath.com/mainnet/hosted-invoice/v1'
export const HOSTED_LIGHTNING_LABEL = 'Arkade LNURL v1'
export const BLINK_LIGHTNING_LABEL = 'Blink LNURL v1'
export const MIN_HOSTED_INVOICE_TTL_SEC = 60
export const MAX_HOSTED_INVOICE_TTL_SEC = 120

const MAX_CLOCK_SKEW_SEC = 60
const MAX_RESPONSE_BYTES = 16 * 1024
const MAX_INVOICE_CHARS = 4096
const REQUEST_TIMEOUT_MS = 10_000
const ALIAS_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?@(?:daemon\.)?satspath\.com$/
const LEGACY_LABELS = new Set(['chello', 'mutinynet-ark', 'signet-onchain'])
const NONCE_RE = /^[0-9a-f]{32}$/
const HEX64_RE = /^[0-9a-f]{64}$/
const SIG_RE = /^[0-9a-f]{128}$/
const PUBKEY_RE = /^(02|03)[0-9a-f]{64}$/
const PROFILE_KEYS = 'alias,identity_pubkey,methods,nonce,pqc_required,revoked,sequence,updated_at'
const METHOD_KEYS = 'bolt12,label,lightning_address,lnurl,receiver_pubkey,type'
const RESPONSE_KEYS = 'expiresAt,invoice,receiverPin,signature'
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

export interface HostedLightningRequest {
  readonly amountSats: number
  readonly walletNetwork: string | undefined
  readonly operatorUrl: string | undefined
  readonly requestInvoice: boolean
  readonly isActive?: () => boolean
  readonly signal?: AbortSignal
}

export type HostedLightningResult =
  | { readonly ok: true; readonly verification: SatspathVerification }
  | { readonly ok: false; readonly code: SatspathErrorCode }

export type HostedLightningFn = (request: HostedLightningRequest) => Promise<HostedLightningResult>

export interface HostedLightningSignerParams {
  readonly alias: string
  readonly profileHash: string
  readonly identityPin: string
  readonly expiresAt: number
}

const fail = (code: SatspathErrorCode): HostedLightningResult => ({ ok: false, code })
const nowSec = (): number => Math.floor(Date.now() / 1000)

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(v))

const hasExactKeys = (obj: Record<string, unknown>, csv: string): boolean => {
  const keys = Object.keys(obj)
  return keys.length === csv.split(',').length && keys.sort().join(',') === csv
}

const isSafeInt = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max

const isPubkey = (v: unknown): v is string =>
  typeof v === 'string' && PUBKEY_RE.test(v) && secp256k1.utils.isValidPublicKey(hex.decode(v), true)

export const isHostedLightningAlias = (alias: unknown): alias is string =>
  typeof alias === 'string' && ALIAS_RE.test(alias) && !LEGACY_LABELS.has(alias.slice(0, alias.indexOf('@')))

const isValidHostedMethod = (m: Record<string, unknown>, alias: string): boolean => {
  if (m.label === HOSTED_LIGHTNING_LABEL) return m.lightning_address === alias
  if (m.label === BLINK_LIGHTNING_LABEL) {
    return (
      typeof m.lightning_address === 'string' &&
      m.lightning_address.endsWith('@blink.sv') &&
      externalAddress(m.lightning_address) === m.lightning_address
    )
  }
  return false
}

export const isHostedLightningProfile = (profile: unknown, alias: string, now = nowSec()): boolean => {
  if (!isHostedLightningAlias(alias) || !isPlainObject(profile) || !hasExactKeys(profile, PROFILE_KEYS)) return false
  if (profile.alias !== alias || !isPubkey(profile.identity_pubkey)) return false
  if (typeof profile.nonce !== 'string' || !NONCE_RE.test(profile.nonce)) return false
  if (profile.pqc_required !== false || profile.revoked !== false) return false
  if (!isSafeInt(profile.sequence, 1) || !isSafeInt(profile.updated_at, 1, now + MAX_CLOCK_SKEW_SEC)) return false
  const m: unknown = Array.isArray(profile.methods) && profile.methods.length === 1 ? profile.methods[0] : null
  return (
    isPlainObject(m) &&
    hasExactKeys(m, METHOD_KEYS) &&
    m.bolt12 === null &&
    m.lnurl === null &&
    m.receiver_pubkey === null &&
    m.type === 'Lightning' &&
    isValidHostedMethod(m, alias)
  )
}

export const hostedInvoiceSigningHash = (p: {
  readonly alias: string
  readonly profileHash: string
  readonly amountSats: number
  readonly challenge: string
  readonly invoice: string
  readonly receiverPin: string
  readonly expiresAt: number
}): Uint8Array =>
  sha256(
    encoder.encode(
      JSON.stringify([
        HOSTED_INVOICE_DOMAIN_TAG,
        p.alias,
        p.profileHash,
        p.amountSats,
        p.challenge,
        p.invoice,
        p.receiverPin,
        p.expiresAt,
      ]),
    ),
  )

// Reads at most maxBytes from a response stream into a single fixed buffer.
export const readBoundedHostedBytes = async (
  response: Response,
  maxBytes: number,
  isActive: () => boolean,
  controller: AbortController,
): Promise<Uint8Array | null> => {
  const len = response.headers?.get?.('content-length')?.trim()
  if (len && /^\d+$/.test(len) && Number(len) > maxBytes) {
    controller.abort()
    return null
  }
  const reader = typeof response.body?.getReader === 'function' ? response.body.getReader() : null
  if (!reader) return null
  const buffer = new Uint8Array(maxBytes)
  let offset = 0
  try {
    for (;;) {
      if (!isActive() || controller.signal.aborted) break
      const { done, value } = await reader.read()
      if (done) return offset > 0 && isActive() && !controller.signal.aborted ? buffer.subarray(0, offset) : null
      const isBytes = value instanceof Uint8Array || Object.prototype.toString.call(value) === '[object Uint8Array]'
      if (!isActive() || controller.signal.aborted || !isBytes) break
      if (value.byteLength > maxBytes - offset) {
        controller.abort()
        break
      }
      buffer.set(value, offset)
      offset += value.byteLength
    }
    void reader.cancel().catch(() => {})
    return null
  } finally {
    reader.releaseLock?.()
  }
}

export const createHostedLightningRequester = (params: HostedLightningSignerParams): HostedLightningFn => {
  const { alias, profileHash, identityPin, expiresAt: profileExpiresAt } = params

  return async ({ amountSats, walletNetwork, operatorUrl, requestInvoice, signal, isActive: activeFn }) => {
    const isActive = (): boolean => {
      try {
        return !signal?.aborted && (activeFn?.() ?? true)
      } catch {
        return false
      }
    }
    const invalidParam = !isHostedLightningAlias(alias) || !HEX64_RE.test(profileHash) || !isPubkey(identityPin)
    if (invalidParam) return fail('verification_failed')
    if (!Number.isSafeInteger(profileExpiresAt)) return fail('expired_proof')
    if (walletNetwork !== 'bitcoin') return fail('unsupported_network')
    if (requestInvoice !== true) return fail('invoice_consent_required')
    if (!isSafeInt(amountSats, 1, SATSPATH_MAX_SATS)) return fail('invalid_amount')
    if (!isActive()) return fail('resolution_failed')
    const startNow = nowSec()
    if (!isSafeInt(startNow, 1) || profileExpiresAt - startNow < MIN_HOSTED_INVOICE_TTL_SEC)
      return fail('expired_proof')

    const challenge = hex.encode(globalThis.crypto.getRandomValues(new Uint8Array(32)))
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    const alive = () => isActive() && !controller.signal.aborted

    try {
      const response = await fetch(HOSTED_INVOICE_ENDPOINT, {
        method: 'POST',
        mode: 'same-origin',
        redirect: 'error',
        credentials: 'omit',
        referrerPolicy: 'origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ alias, profileHash, amountSats, challenge }),
        signal: controller.signal,
      })
      if (!alive()) return fail('resolution_failed')
      if (response.redirected || (response.url && response.url !== HOSTED_INVOICE_ENDPOINT))
        return fail('verification_failed')
      if (!response.ok || response.status !== 200) return fail('resolution_failed')
      if (response.headers?.get?.('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json')
        return fail('resolution_failed')

      const raw = await readBoundedHostedBytes(response, MAX_RESPONSE_BYTES, isActive, controller)
      if (!raw || !alive()) return fail('resolution_failed')
      let payload: unknown
      try {
        payload = JSON.parse(decoder.decode(raw))
      } catch {
        return fail('verification_failed')
      }
      if (!isPlainObject(payload) || !hasExactKeys(payload, RESPONSE_KEYS)) return fail('verification_failed')

      const { invoice, receiverPin, expiresAt, signature } = payload
      if (typeof invoice !== 'string' || !invoice || invoice.length > MAX_INVOICE_CHARS || invoice !== invoice.trim())
        return fail('invalid_invoice')
      if (!isPubkey(receiverPin)) return fail('invalid_receiver_pin')
      if (typeof signature !== 'string' || !SIG_RE.test(signature)) return fail('verification_failed')

      const now = nowSec()
      const expired =
        !isSafeInt(now, startNow) ||
        profileExpiresAt - now < MIN_HOSTED_INVOICE_TTL_SEC ||
        !isSafeInt(expiresAt, now + MIN_HOSTED_INVOICE_TTL_SEC, now + MAX_HOSTED_INVOICE_TTL_SEC)
      if (expired) return fail('expired_proof')

      const terms = hostedInvoiceTerms(invoice, amountSats, now)
      if (!terms) return fail('invalid_invoice')
      if (terms.receiverPin !== receiverPin) return fail('verification_failed')
      if (expiresAt > terms.expiresAt) return fail('expired_proof')

      const digest = hostedInvoiceSigningHash({
        alias,
        profileHash,
        amountSats,
        challenge,
        invoice,
        receiverPin,
        expiresAt,
      })
      const sigOk = secp256k1.verify(hex.decode(signature), digest, hex.decode(identityPin), {
        prehash: false,
        format: 'compact',
        lowS: true,
      })
      if (!sigOk) return fail('verification_failed')
      if (!alive()) return fail('resolution_failed')

      const handoff = { alias, amount_sats: amountSats, network: 'bitcoin', rail: 'lightning', payment_uri: invoice }
      const proof = {
        source: 'signed_profile',
        identity_pubkey: identityPin,
        expires_at: Math.min(expiresAt, profileExpiresAt),
      }
      const expected = {
        rail: 'lightning' as const,
        canonicalAlias: alias,
        amountSats,
        walletNetwork: 'bitcoin' as const,
      }
      return verifySatspathHandoff(
        { ...handoff, proof },
        { ...expected, identityPin, receiverPin, operatorUrl: operatorUrl ?? '' },
        now,
      )
    } catch {
      // Never log or surface raw fetch errors, keys, or invoices.
      return fail('resolution_failed')
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }
}
