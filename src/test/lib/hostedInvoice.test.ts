import { describe, expect, it } from 'vitest'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bech32, hex } from '@scure/base'
import { hostedInvoiceTerms } from '../../lib/hostedInvoice'
import fixtures from '../fixtures.json'
import { buildTestBolt11, TEST_BOLT11_TAGS } from '../fixtures/hostedInvoice'

const NOW = 1_760_000_000
const HASH_32 = sha256(Uint8Array.from([1, 2, 3, 4]))

describe('hostedInvoiceTerms', () => {
  it('accepts a valid synthetic mainnet plain-description BOLT11 invoice', () => {
    const built = buildTestBolt11({ hrp: 'lnbc21u', timestamp: NOW, expiry: 120, includePayee: true })
    expect(hostedInvoiceTerms(built.invoice, 2100, NOW)).toEqual({
      receiverPin: built.receiverPin,
      expiresAt: NOW + 120,
    })
  })

  it('recovers payee when explicit n tag is omitted', () => {
    const built = buildTestBolt11({ hrp: 'lnbc1500n', timestamp: NOW, expiry: 60 })
    expect(hostedInvoiceTerms(built.invoice, 150, NOW)).toEqual({
      receiverPin: built.receiverPin,
      expiresAt: NOW + 60,
    })
  })

  it('accepts valid uppercase bech32, default expiry, and all exact mainnet unit multipliers', () => {
    const upper = buildTestBolt11({ hrp: 'lnbc10m', timestamp: NOW, expiry: null, uppercase: true })
    expect(hostedInvoiceTerms(upper.invoice, 1_000_000, NOW)).toEqual({
      receiverPin: upper.receiverPin,
      expiresAt: NOW + 3600,
    })

    const btcUnit = buildTestBolt11({ hrp: 'lnbc1', timestamp: NOW, expiry: 90 })
    expect(hostedInvoiceTerms(btcUnit.invoice, 100_000_000, NOW)?.expiresAt).toBe(NOW + 90)

    const picoUnit = buildTestBolt11({ hrp: 'lnbc21000000p', timestamp: NOW, expiry: 90 })
    expect(hostedInvoiceTerms(picoUnit.invoice, 2100, NOW)?.expiresAt).toBe(NOW + 90)
  })

  it('accepts a valid single description_hash (h) invoice without d', () => {
    const built = buildTestBolt11({
      hrp: 'lnbc21u',
      timestamp: NOW,
      expiry: 180,
      description: null,
      descriptionHash: HASH_32,
    })
    expect(hostedInvoiceTerms(built.invoice, 2100, NOW)).toEqual({
      receiverPin: built.receiverPin,
      expiresAt: NOW + 180,
    })
  })

  it('allows multiple routing_info (r) and fallback (f) tags per BOLT11', () => {
    const built = buildTestBolt11({
      hrp: 'lnbc21u',
      timestamp: NOW,
      expiry: 180,
      extraTags: [
        { tag: TEST_BOLT11_TAGS.r, words: [1, 2, 3] },
        { tag: TEST_BOLT11_TAGS.r, words: [4, 5, 6] },
        { tag: TEST_BOLT11_TAGS.f, words: [0, 1, 2] },
        { tag: TEST_BOLT11_TAGS.f, words: [0, 3, 4] },
      ],
    })
    expect(hostedInvoiceTerms(built.invoice, 2100, NOW)?.receiverPin).toBe(built.receiverPin)
  })

  it('validates the existing mainnet fixture invoice from fixtures.json', () => {
    const invoice = fixtures.lib.bolt11.invoice
    const amountSats = fixtures.lib.bolt11.amountSats
    // Fixture timestamp=1734606755, expiry=43200 -> expiresAt=1734649955.
    const result = hostedInvoiceTerms(invoice, amountSats, 1_734_649_895)
    expect(result).toEqual({
      receiverPin: '02d96eadea3d780104449aca5c93461ce67c1564e2e1d73225fa67dd3b997a6018',
      expiresAt: 1_734_649_955,
    })
    expect(hostedInvoiceTerms(invoice, amountSats, 1_734_649_896)).toBeNull()
  })

  it('rejects malformed checksums, mixed case, whitespace, and non-mainnet networks', () => {
    const valid = buildTestBolt11({ hrp: 'lnbc21u', timestamp: NOW, expiry: 120 })
    const badChecksum = buildTestBolt11({ hrp: 'lnbc21u', timestamp: NOW, expiry: 120, corruptChecksum: true })
    const mixedCase = valid.invoice.slice(0, 10).toUpperCase() + valid.invoice.slice(10)

    expect(hostedInvoiceTerms(badChecksum.invoice, 2100, NOW)).toBeNull()
    expect(hostedInvoiceTerms(mixedCase, 2100, NOW)).toBeNull()
    expect(hostedInvoiceTerms(` ${valid.invoice}`, 2100, NOW)).toBeNull()
    expect(hostedInvoiceTerms(`lightning:${valid.invoice}`, 2100, NOW)).toBeNull()

    for (const hrp of ['lntb21u', 'lntbs21u', 'lnbcrt21u', 'lnsb21u']) {
      const wrongNet = buildTestBolt11({ hrp, timestamp: NOW, expiry: 120 })
      expect(hostedInvoiceTerms(wrongNet.invoice, 2100, NOW)).toBeNull()
    }
  })

  it('rejects missing, zero, leading-zero, mismatched, and fractional-sat amounts', () => {
    expect(hostedInvoiceTerms(buildTestBolt11({ hrp: 'lnbc', timestamp: NOW }).invoice, 2100, NOW)).toBeNull()
    expect(hostedInvoiceTerms(buildTestBolt11({ hrp: 'lnbc0u', timestamp: NOW }).invoice, 0, NOW)).toBeNull()
    expect(hostedInvoiceTerms(buildTestBolt11({ hrp: 'lnbc021u', timestamp: NOW }).invoice, 2100, NOW)).toBeNull()
    expect(hostedInvoiceTerms(buildTestBolt11({ hrp: 'lnbc21u', timestamp: NOW }).invoice, 2101, NOW)).toBeNull()
    // 15n = 1500 msat = 1.5 sats, 100p = 10 msat, 15p = sub-msat.
    expect(hostedInvoiceTerms(buildTestBolt11({ hrp: 'lnbc15n', timestamp: NOW }).invoice, 1, NOW)).toBeNull()
    expect(hostedInvoiceTerms(buildTestBolt11({ hrp: 'lnbc100p', timestamp: NOW }).invoice, 1, NOW)).toBeNull()
    expect(hostedInvoiceTerms(buildTestBolt11({ hrp: 'lnbc15p', timestamp: NOW }).invoice, 1, NOW)).toBeNull()
    expect(hostedInvoiceTerms(buildTestBolt11({ hrp: 'lnbc21u', timestamp: NOW }).invoice, 2100.5, NOW)).toBeNull()
  })

  it('rejects bad timestamps and invoices with less than 60s remaining', () => {
    expect(hostedInvoiceTerms(buildTestBolt11({ timestamp: 0, expiry: 3600 }).invoice, 2100, NOW)).toBeNull()
    expect(hostedInvoiceTerms(buildTestBolt11({ timestamp: NOW + 61, expiry: 3600 }).invoice, 2100, NOW)).toBeNull()
    expect(hostedInvoiceTerms(buildTestBolt11({ timestamp: NOW, expiry: 59 }).invoice, 2100, NOW)).toBeNull()
    expect(hostedInvoiceTerms(buildTestBolt11({ timestamp: NOW, expiry: 0 }).invoice, 2100, NOW)).toBeNull()
    const inv = buildTestBolt11({ timestamp: NOW, expiry: 120 }).invoice
    expect(hostedInvoiceTerms(inv, 2100, NOW + 60)).not.toBeNull()
    expect(hostedInvoiceTerms(inv, 2100, NOW + 61)).toBeNull()
  })

  it('rejects missing, duplicate, or invalid required and singleton tags', () => {
    // Missing payment hash.
    expect(hostedInvoiceTerms(buildTestBolt11({ timestamp: NOW, paymentHash: null }).invoice, 2100, NOW)).toBeNull()
    // Duplicate payment hash.
    const dupP = buildTestBolt11({
      timestamp: NOW,
      extraTags: [{ tag: TEST_BOLT11_TAGS.p, words: bech32.toWords(HASH_32) }],
    })
    expect(hostedInvoiceTerms(dupP.invoice, 2100, NOW)).toBeNull()
    // Short payment hash.
    const badP = buildTestBolt11({ timestamp: NOW, paymentHash: Uint8Array.from([1, 2, 3]) })
    expect(hostedInvoiceTerms(badP.invoice, 2100, NOW)).toBeNull()
    // Duplicate expiry.
    const dupX = buildTestBolt11({
      timestamp: NOW,
      expiry: 120,
      extraTags: [{ tag: TEST_BOLT11_TAGS.x, words: [3, 24] }],
    })
    expect(hostedInvoiceTerms(dupX.invoice, 2100, NOW)).toBeNull()
    // Truncated trailing field words.
    const trailing = buildTestBolt11({ timestamp: NOW, trailingWords: [1, 0] })
    expect(hostedInvoiceTerms(trailing.invoice, 2100, NOW)).toBeNull()
  })

  it('rejects inconsistent or malformed explicit n payee tags', () => {
    const otherKey = secp256k1.utils.randomSecretKey()
    const otherPub = secp256k1.getPublicKey(otherKey, true)
    const mismatch = buildTestBolt11({ timestamp: NOW, payeePubkey: otherPub })
    expect(hostedInvoiceTerms(mismatch.invoice, 2100, NOW)).toBeNull()

    const invalidPub = new Uint8Array(33).fill(0xff)
    const badKey = buildTestBolt11({ timestamp: NOW, payeePubkey: invalidPub })
    expect(hostedInvoiceTerms(badKey.invoice, 2100, NOW)).toBeNull()
  })

  it('rejects invalid description/metadata shapes', () => {
    // Neither d nor h.
    expect(hostedInvoiceTerms(buildTestBolt11({ timestamp: NOW, description: null }).invoice, 2100, NOW)).toBeNull()
    // Both d and h.
    const both = buildTestBolt11({ timestamp: NOW, description: 'hello', descriptionHash: HASH_32 })
    expect(hostedInvoiceTerms(both.invoice, 2100, NOW)).toBeNull()
    // Duplicate d.
    const dupD = buildTestBolt11({
      timestamp: NOW,
      description: 'one',
      extraTags: [{ tag: TEST_BOLT11_TAGS.d, words: bech32.toWords(Uint8Array.from([97, 98])) }],
    })
    expect(hostedInvoiceTerms(dupD.invoice, 2100, NOW)).toBeNull()
    // Invalid UTF-8 in d.
    const badUtf8 = buildTestBolt11({
      timestamp: NOW,
      description: null,
      extraTags: [{ tag: TEST_BOLT11_TAGS.d, words: bech32.toWords(Uint8Array.from([0xff, 0xfe])) }],
    })
    expect(hostedInvoiceTerms(badUtf8.invoice, 2100, NOW)).toBeNull()
    // Control char in d.
    const ctrlD = buildTestBolt11({ timestamp: NOW, description: 'bad\x00note' })
    expect(hostedInvoiceTerms(ctrlD.invoice, 2100, NOW)).toBeNull()
    // Non-zero padding bits in h.
    const badHWords = [...bech32.toWords(HASH_32)]
    badHWords[badHWords.length - 1] |= 1
    const badH = buildTestBolt11({
      timestamp: NOW,
      description: null,
      extraTags: [{ tag: TEST_BOLT11_TAGS.h, words: badHWords }],
    })
    expect(hostedInvoiceTerms(badH.invoice, 2100, NOW)).toBeNull()
    // Duplicate payment_metadata (m).
    const dupM = buildTestBolt11({
      timestamp: NOW,
      extraTags: [
        { tag: TEST_BOLT11_TAGS.m, words: bech32.toWords(Uint8Array.from([1])) },
        { tag: TEST_BOLT11_TAGS.m, words: bech32.toWords(Uint8Array.from([2])) },
      ],
    })
    expect(hostedInvoiceTerms(dupM.invoice, 2100, NOW)).toBeNull()
  })

  it('rejects high-S malleable signatures, invalid recovery ids, and zero signatures', () => {
    const highS = buildTestBolt11({ timestamp: NOW, highS: true })
    expect(hostedInvoiceTerms(highS.invoice, 2100, NOW)).toBeNull()

    const badRec = buildTestBolt11({ timestamp: NOW, recoveryIdOverride: 4 })
    expect(hostedInvoiceTerms(badRec.invoice, 2100, NOW)).toBeNull()

    const zeroSig = buildTestBolt11({ timestamp: NOW, signatureOverride: new Uint8Array(65) })
    expect(hostedInvoiceTerms(zeroSig.invoice, 2100, NOW)).toBeNull()
  })

  it('enforces expectedMetadataHash on the h tag without falling back', () => {
    const metadata = '[["text/plain","Pay Alice"],["text/identifier","alice@blink.sv"]]'
    const expectedHashBytes = sha256(new TextEncoder().encode(metadata))
    const expectedHashHex = hex.encode(expectedHashBytes)
    const otherHashHex = hex.encode(HASH_32)

    const withMatchingH = buildTestBolt11({
      hrp: 'lnbc21u',
      timestamp: NOW,
      expiry: 180,
      description: null,
      descriptionHash: expectedHashBytes,
    })
    expect(hostedInvoiceTerms(withMatchingH.invoice, 2100, NOW, expectedHashHex)).toEqual({
      receiverPin: withMatchingH.receiverPin,
      expiresAt: NOW + 180,
    })
    expect(hostedInvoiceTerms(withMatchingH.invoice, 2100, NOW, otherHashHex)).toBeNull()

    const plainDesc = buildTestBolt11({
      hrp: 'lnbc21u',
      timestamp: NOW,
      expiry: 180,
      description: metadata,
    })
    expect(hostedInvoiceTerms(plainDesc.invoice, 2100, NOW, expectedHashHex)).toBeNull()

    for (const badHash of ['', expectedHashHex.toUpperCase(), expectedHashHex.slice(0, 62), 'z'.repeat(64)]) {
      expect(hostedInvoiceTerms(withMatchingH.invoice, 2100, NOW, badHash), badHash).toBeNull()
    }
  })
})
