import { secp256k1 } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes } from '@noble/hashes/utils.js'
import { bech32, hex, utils } from '@scure/base'

export const TEST_BOLT11_TAGS = {
  p: 1,
  r: 3,
  featureBits: 5,
  x: 6,
  f: 9,
  d: 13,
  s: 16,
  n: 19,
  h: 23,
  c: 24,
  m: 27,
} as const

export interface TestBolt11Tag {
  tag: number
  words: number[]
}

export interface BuildTestBolt11Options {
  hrp?: string
  timestamp: number
  secretKey?: Uint8Array
  description?: string | null
  descriptionHash?: Uint8Array | null
  paymentHash?: Uint8Array | null
  paymentSecret?: Uint8Array
  expiry?: number | null
  includePayee?: boolean
  payeePubkey?: Uint8Array
  extraTags?: TestBolt11Tag[]
  trailingWords?: number[]
  highS?: boolean
  recoveryIdOverride?: number
  signatureOverride?: Uint8Array
  uppercase?: boolean
  corruptChecksum?: boolean
}

const encodeUintWords = (value: number, minLength = 1): number[] => {
  const words: number[] = []
  let remaining = value
  while (remaining > 0) {
    words.unshift(remaining % 32)
    remaining = Math.floor(remaining / 32)
  }
  while (words.length < minLength) words.unshift(0)
  return words
}

const pushTag = (out: number[], tag: number, fieldWords: readonly number[]): void => {
  out.push(tag, (fieldWords.length >> 5) & 0x1f, fieldWords.length & 0x1f, ...fieldWords)
}

const utf8Bytes = (text: string): Uint8Array => Uint8Array.from(new TextEncoder().encode(text))

/**
 * Test-only synthetic BOLT11 encoder using ephemeral random secp256k1 keys.
 * Never use with real keys, payments, or production invoices.
 */
export function buildTestBolt11(options: BuildTestBolt11Options): {
  invoice: string
  receiverPin: string
  secretKey: Uint8Array
  expiresAt: number
} {
  const secretKey = options.secretKey ?? secp256k1.utils.randomSecretKey()
  const pubkey = secp256k1.getPublicKey(secretKey, true)
  const hrp = options.hrp ?? 'lnbc21u'
  const expiry = options.expiry === undefined ? 600 : options.expiry

  const dataWords: number[] = encodeUintWords(options.timestamp, 7)

  if (options.paymentHash !== null) {
    const hash = options.paymentHash ?? sha256(utf8Bytes('synthetic-payment-preimage'))
    pushTag(dataWords, TEST_BOLT11_TAGS.p, bech32.toWords(hash))
  }

  if (options.description !== null && options.descriptionHash === undefined) {
    pushTag(dataWords, TEST_BOLT11_TAGS.d, bech32.toWords(utf8Bytes(options.description ?? 'Synthetic test invoice')))
  } else if (options.description !== null && options.description !== undefined) {
    pushTag(dataWords, TEST_BOLT11_TAGS.d, bech32.toWords(utf8Bytes(options.description)))
  }

  if (options.descriptionHash !== null && options.descriptionHash !== undefined) {
    pushTag(dataWords, TEST_BOLT11_TAGS.h, bech32.toWords(options.descriptionHash))
  }

  if (expiry !== null) {
    pushTag(dataWords, TEST_BOLT11_TAGS.x, encodeUintWords(expiry))
  }

  if (options.paymentSecret) {
    pushTag(dataWords, TEST_BOLT11_TAGS.s, bech32.toWords(options.paymentSecret))
  }

  if (options.payeePubkey) {
    pushTag(dataWords, TEST_BOLT11_TAGS.n, bech32.toWords(options.payeePubkey))
  } else if (options.includePayee) {
    pushTag(dataWords, TEST_BOLT11_TAGS.n, bech32.toWords(pubkey))
  }

  for (const extra of options.extraTags ?? []) {
    pushTag(dataWords, extra.tag, extra.words)
  }

  if (options.trailingWords) {
    dataWords.push(...options.trailingWords)
  }

  const hrpBytes = new Uint8Array(hrp.length)
  for (let i = 0; i < hrp.length; i += 1) hrpBytes[i] = hrp.charCodeAt(i)
  const dataBytes = Uint8Array.from(utils.convertRadix2(dataWords, 5, 8, true))
  const msgHash = sha256(concatBytes(hrpBytes, dataBytes))

  let sig65: Uint8Array
  if (options.signatureOverride) {
    sig65 = options.signatureOverride
  } else {
    const recovered = secp256k1.sign(msgHash, secretKey, { prehash: false, format: 'recovered', lowS: true })
    let recoveryId = recovered[0]
    const compact = recovered.slice(1)
    if (options.highS) {
      // Flip s to n - s and toggle recovery parity bit to produce a valid high-S malleable signature.
      const order = secp256k1.Point.CURVE().n
      let s = 0n
      for (let i = 32; i < 64; i += 1) s = (s << 8n) | BigInt(compact[i])
      const highS = order - s
      for (let i = 63; i >= 32; i -= 1) {
        compact[i] = Number((highS >> BigInt((63 - i) * 8)) & 0xffn)
      }
      recoveryId ^= 1
    }
    if (options.recoveryIdOverride !== undefined) recoveryId = options.recoveryIdOverride
    sig65 = concatBytes(compact, new Uint8Array([recoveryId]))
  }

  const sigWords = bech32.toWords(sig65)
  let encoded: string = bech32.encode(hrp as `${string}1`, [...dataWords, ...sigWords], 4096)
  if (options.corruptChecksum) {
    const last = encoded[encoded.length - 1]
    encoded = encoded.slice(0, -1) + (last === 'q' ? 'p' : 'q')
  }
  if (options.uppercase) encoded = encoded.toUpperCase()

  return {
    invoice: encoded,
    receiverPin: hex.encode(pubkey),
    secretKey,
    expiresAt: options.timestamp + (expiry ?? 3600),
  }
}
