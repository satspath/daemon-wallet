import { secp256k1 } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes } from '@noble/hashes/utils.js'
import { bech32, hex, utils } from '@scure/base'

export interface HostedInvoiceTerms {
  readonly receiverPin: string
  readonly expiresAt: number
}

const MAX_INVOICE_LENGTH = 4096
const MIN_INVOICE_LENGTH = 122
const MAX_SATS = 2_100_000_000_000_000
const TIMESTAMP_WORDS = 7
const SIGNATURE_WORDS = 104
const SIGNATURE_BYTES = 65
const HASH_WORDS = 52
const PUBKEY_WORDS = 53
const DEFAULT_EXPIRY_SECONDS = 3600
const MIN_REMAINING_SECONDS = 60
const MAX_CLOCK_SKEW_SECONDS = 60
const MAX_UINT_FIELD_WORDS = 7

// BOLT11 5-bit tag codes in the bech32 alphabet.
const TAG_PAYMENT_HASH = 1 // p
const TAG_FEATURE_BITS = 5 // 9
const TAG_EXPIRY = 6 // x
const TAG_DESCRIPTION = 13 // d
const TAG_PAYMENT_SECRET = 16 // s
const TAG_PAYEE_PUBKEY = 19 // n
const TAG_DESCRIPTION_HASH = 23 // h
const TAG_MIN_FINAL_CLTV = 24 // c
const TAG_PAYMENT_METADATA = 27 // m

const SINGLETON_TAGS = new Set([
  TAG_PAYMENT_HASH,
  TAG_FEATURE_BITS,
  TAG_EXPIRY,
  TAG_DESCRIPTION,
  TAG_PAYMENT_SECRET,
  TAG_PAYEE_PUBKEY,
  TAG_DESCRIPTION_HASH,
  TAG_MIN_FINAL_CLTV,
  TAG_PAYMENT_METADATA,
])

const MAINNET_AMOUNT_RE = /^([1-9][0-9]*)([munp]?)$/
const HEX64_RE = /^[0-9a-f]{64}$/

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

const wordsToUint = (words: readonly number[]): number => {
  let value = 0
  for (let i = 0; i < words.length; i += 1) {
    value = value * 32 + words[i]
  }
  return value
}

const parseMainnetAmountSats = (prefix: string): number | null => {
  if (!prefix.startsWith('lnbc')) return null
  const match = MAINNET_AMOUNT_RE.exec(prefix.slice(4))
  if (!match) return null

  const amount = BigInt(match[1])
  const unit = match[2]
  let msats: bigint
  if (unit === '') msats = amount * 100_000_000_000n
  else if (unit === 'm') msats = amount * 100_000_000n
  else if (unit === 'u') msats = amount * 100_000n
  else if (unit === 'n') msats = amount * 100n
  else {
    if (amount % 10n !== 0n) return null
    msats = amount / 10n
  }

  if (msats <= 0n || msats % 1000n !== 0n) return null
  const sats = msats / 1000n
  if (sats > BigInt(MAX_SATS)) return null
  return Number(sats)
}

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i]
  return diff === 0
}

/**
 * Validates a mainnet BTC BOLT11 invoice strictly for the hosted SatsPath flow.
 *
 * Returns the recovered compressed lowercase hex payee node pubkey (`receiverPin`)
 * and the invoice's absolute expiry in unix seconds (`expiresAt`), or `null` on
 * any structural, network, amount, expiry, tag, or signature violation.
 */
export function hostedInvoiceTerms(
  invoice: string,
  amountSats: number,
  nowSec: number,
  expectedMetadataHash?: string,
): HostedInvoiceTerms | null {
  if (typeof invoice !== 'string' || invoice.length < MIN_INVOICE_LENGTH || invoice.length > MAX_INVOICE_LENGTH) {
    return null
  }
  if (typeof amountSats !== 'number' || !Number.isSafeInteger(amountSats) || amountSats < 1 || amountSats > MAX_SATS) {
    return null
  }
  if (typeof nowSec !== 'number' || !Number.isSafeInteger(nowSec) || nowSec < 1) {
    return null
  }
  if (
    expectedMetadataHash !== undefined &&
    (typeof expectedMetadataHash !== 'string' || !HEX64_RE.test(expectedMetadataHash))
  ) {
    return null
  }

  try {
    const { prefix, words } = bech32.decode(invoice as `${string}1${string}`, MAX_INVOICE_LENGTH)
    if (words.length < TIMESTAMP_WORDS + SIGNATURE_WORDS) return null

    const invoiceAmountSats = parseMainnetAmountSats(prefix)
    if (invoiceAmountSats === null || invoiceAmountSats !== amountSats) return null

    const dataWords = words.slice(0, words.length - SIGNATURE_WORDS)
    const sigWords = words.slice(words.length - SIGNATURE_WORDS)

    const timestamp = wordsToUint(dataWords.slice(0, TIMESTAMP_WORDS))
    if (!Number.isSafeInteger(timestamp) || timestamp < 1 || timestamp > nowSec + MAX_CLOCK_SKEW_SECONDS) {
      return null
    }

    const seenTags = new Set<number>()
    let hasPaymentHash = false
    let hasDescription = false
    let hasDescriptionHash = false
    let descriptionHash: Uint8Array | undefined
    let expiry = DEFAULT_EXPIRY_SECONDS
    let explicitPayee: Uint8Array | undefined

    let pos = TIMESTAMP_WORDS
    while (pos < dataWords.length) {
      if (pos + 3 > dataWords.length) return null
      const tag = dataWords[pos]
      const fieldLen = (dataWords[pos + 1] << 5) | dataWords[pos + 2]
      pos += 3
      if (pos + fieldLen > dataWords.length) return null
      const fieldWords = dataWords.slice(pos, pos + fieldLen)
      pos += fieldLen

      if (SINGLETON_TAGS.has(tag)) {
        if (seenTags.has(tag)) return null
        seenTags.add(tag)
      }

      if (tag === TAG_PAYMENT_HASH) {
        if (fieldLen !== HASH_WORDS) return null
        if (bech32.fromWords(fieldWords).length !== 32) return null
        hasPaymentHash = true
      } else if (tag === TAG_DESCRIPTION) {
        if (hasDescriptionHash) return null
        const descBytes = bech32.fromWords(fieldWords)
        const desc = utf8Decoder.decode(descBytes)
        if (hasControlChar(desc)) return null
        hasDescription = true
      } else if (tag === TAG_DESCRIPTION_HASH) {
        if (hasDescription || fieldLen !== HASH_WORDS) return null
        const descHash = bech32.fromWords(fieldWords)
        if (descHash.length !== 32) return null
        descriptionHash = descHash
        hasDescriptionHash = true
      } else if (tag === TAG_EXPIRY) {
        if (fieldLen < 1 || fieldLen > MAX_UINT_FIELD_WORDS) return null
        expiry = wordsToUint(fieldWords)
        if (!Number.isSafeInteger(expiry) || expiry < 1) return null
      } else if (tag === TAG_PAYEE_PUBKEY) {
        if (fieldLen !== PUBKEY_WORDS) return null
        const pubkeyBytes = bech32.fromWords(fieldWords)
        if (pubkeyBytes.length !== 33 || !secp256k1.utils.isValidPublicKey(pubkeyBytes, true)) return null
        explicitPayee = pubkeyBytes
      } else if (tag === TAG_PAYMENT_SECRET) {
        if (fieldLen !== HASH_WORDS) return null
        if (bech32.fromWords(fieldWords).length !== 32) return null
      } else if (tag === TAG_MIN_FINAL_CLTV) {
        if (fieldLen < 1 || fieldLen > MAX_UINT_FIELD_WORDS) return null
      } else if (tag === TAG_PAYMENT_METADATA) {
        bech32.fromWords(fieldWords)
      }
    }

    if (!hasPaymentHash || !(hasDescription !== hasDescriptionHash)) return null
    if (expectedMetadataHash !== undefined) {
      if (!hasDescriptionHash || descriptionHash === undefined) return null
      if (!bytesEqual(descriptionHash, hex.decode(expectedMetadataHash))) return null
    }

    const expiresAt = timestamp + expiry
    if (!Number.isSafeInteger(expiresAt) || expiresAt < nowSec + MIN_REMAINING_SECONDS) return null

    const sigBytes = bech32.fromWords(sigWords)
    if (sigBytes.length !== SIGNATURE_BYTES) return null
    const compactSig = sigBytes.subarray(0, 64)
    const recoveryId = sigBytes[64]
    if (recoveryId > 3) return null

    // BOLT11 hashes ASCII HRP bytes followed by 5->8 zero-padded data words (excluding the 104-word signature).
    const hrpBytes = new Uint8Array(prefix.length)
    for (let i = 0; i < prefix.length; i += 1) hrpBytes[i] = prefix.charCodeAt(i)
    const dataBytes = Uint8Array.from(utils.convertRadix2(dataWords, 5, 8, true))
    const msgHash = sha256(concatBytes(hrpBytes, dataBytes))

    const recoveredSig = new Uint8Array(SIGNATURE_BYTES)
    recoveredSig[0] = recoveryId
    recoveredSig.set(compactSig, 1)

    const recoveredPub = secp256k1.recoverPublicKey(recoveredSig, msgHash, { prehash: false })
    if (recoveredPub.length !== 33 || !secp256k1.utils.isValidPublicKey(recoveredPub, true)) return null
    if (!secp256k1.verify(compactSig, msgHash, recoveredPub, { prehash: false, format: 'compact', lowS: true })) {
      return null
    }
    if (explicitPayee !== undefined && !bytesEqual(explicitPayee, recoveredPub)) return null

    return {
      receiverPin: hex.encode(recoveredPub),
      expiresAt,
    }
  } catch {
    return null
  }
}
