import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { bech32 } from '@scure/base'
import { dnsPaymentUri, parsePaymentUri, paymentUri, splitPaymentUri } from './bip321.mjs'
import { readOffer } from './offer.mjs'
import { testOffer } from './fixtures/offer.mjs'

const NOW = 1_800_000_000_000
const ADDRESS = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu'
const OFFER = testOffer()
// BOLT11 specification, "Please make a donation of any amount". Its timestamp is 1496314658.
const INVOICE =
  'lnbc1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdpl2pkx2ctnv5sxxmmwwd5kgetjypeh2ursdae8g6twvus8g6rfwvs8qun0dfjkxaq9qrsgq357wnc5r2ueh7ck6q93dj32dlqnls087fxdwk8qakdyafkq3yap9us6v52vjjsrvywa6rt52cm9r9zqt8r2t7mlcwspyetp5h2tztugp9lfyql'
const INVOICE_NOW = 1_496_314_700_000
const code = (work) => {
  try {
    work()
    return 'ok'
  } catch (e) {
    return e.code ?? String(e)
  }
}

test('builds one URI for each combination, and reads it back', () => {
  assert.equal(paymentUri({ onchain: ADDRESS }), `bitcoin:${ADDRESS}`)
  assert.equal(paymentUri({ bolt12: OFFER }), `bitcoin:?lno=${OFFER}`)
  assert.equal(paymentUri({ onchain: ADDRESS, bolt12: OFFER }), `bitcoin:${ADDRESS}?lno=${OFFER}`)
  assert.equal(paymentUri({ bolt11: INVOICE }, INVOICE_NOW), `bitcoin:?lightning=${INVOICE}`)
  const all = { onchain: ADDRESS, bolt12: OFFER, bolt11: INVOICE, label: 'José & co', message: '50% = más?' }
  const uri = paymentUri(all, INVOICE_NOW)
  assert.match(uri, /^[\x21-\x7e]+$/)
  assert.deepEqual(parsePaymentUri(uri, INVOICE_NOW), { ...all, other: [] })
})

test('refuses instructions of the wrong kind, network or time', () => {
  const lnurl = bech32.encode(
    'lnurl',
    bech32.toWords(Buffer.from('https://satspath.com/.well-known/lnurlp/truja')),
    200,
  )
  const notOffers = [
    lnurl,
    'lno' + lnurl.slice(5), // the prefix alone does not make an offer
    INVOICE,
    INVOICE.replace(/^lnbc/, 'lno'),
    'truja@satspath.com',
    'https://satspath.com/.well-known/lnurlp/truja',
    OFFER + '&amount=1',
    'lno1...',
    '',
  ]
  for (const bolt12 of notOffers.filter(Boolean)) {
    assert.equal(
      code(() => paymentUri({ bolt12 })),
      'invalid_offer',
      bolt12,
    )
    assert.notEqual(
      code(() => parsePaymentUri('bitcoin:?lno=' + encodeURIComponent(bolt12))),
      'ok',
    )
  }
  for (const bolt11 of [
    lnurl,
    'truja@satspath.com',
    OFFER,
    INVOICE.slice(0, -1) + 'q',
    INVOICE.replace('lnbc', 'lntb'),
  ])
    assert.equal(
      code(() => paymentUri({ bolt11 }, INVOICE_NOW)),
      'invalid_invoice',
      bolt11,
    )
  assert.equal(
    code(() => paymentUri({ bolt11: INVOICE }, NOW)),
    'invoice_expired',
  )
  assert.equal(
    code(() => paymentUri({ bolt12: testOffer({ expiry: NOW / 1000 }) }, NOW)),
    'offer_expired',
  )
  for (const onchain of [
    'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx',
    ADDRESS.slice(0, -1) + 'x',
    `${ADDRESS}?amount=1`,
  ])
    assert.equal(
      code(() => paymentUri({ onchain })),
      'invalid_address',
    )
  assert.equal(
    code(() => paymentUri({})),
    'no_instructions',
  )
})

test('a DNS record only takes what can be paid many times', () => {
  assert.equal(dnsPaymentUri({ onchain: ADDRESS, bolt12: OFFER }), `bitcoin:${ADDRESS}?lno=${OFFER}`)
  assert.equal(
    code(() => dnsPaymentUri({ onchain: ADDRESS, bolt11: INVOICE }, INVOICE_NOW)),
    'not_reusable',
  )
  assert.equal(
    code(() => dnsPaymentUri({ onchain: ADDRESS, label: 'x' })),
    'not_reusable',
  )
  assert.equal(
    code(() => dnsPaymentUri({ bolt12: testOffer({ description: 'x'.repeat(1300) }) })),
    'uri_too_long',
  )
})

// BIP-321 appendix. Its addresses are invalid on purpose, so these check the syntax.
const A = 'bitcoin:175tWpb8K1S7NmH4Zx6rewF9WQrcZv245W'
test('BIP-321 examples', () => {
  const params = (uri) => splitPaymentUri(uri).params
  assert.deepEqual(splitPaymentUri(A), { address: A.slice(8), params: [] })
  assert.deepEqual(params(A + '?amount=50&label=Luke-Jr&message=Donation%20for%20project%20xyz'), [
    ['amount', '50'],
    ['label', 'Luke-Jr'],
    ['message', 'Donation for project xyz'],
  ])
  assert.deepEqual(params('bitcoin:?lno=lno1bogusoffer&sp=sp1qsilentpayment'), [
    ['lno', 'lno1bogusoffer'],
    ['sp', 'sp1qsilentpayment'],
  ])
  assert.equal(params(A + '?somethingyoudontunderstand=50&somethingelseyoudontget=999').length, 2)
  const upper = 'BITCOIN:?BC=BC1QUFGY354J3KMVUCH987XE4S40836X3H0LG8F5NQ&BC=BC1P5SWK'
  assert.deepEqual(
    params(upper).map(([key]) => key),
    ['bc', 'bc'],
  )
  assert.equal(
    code(() => params(A + '?req-somethingyoudontunderstand=50&req-somethingelseyoudontget=999')),
    'unsupported_requirement',
  )
  for (const query of ['label=Luke-Jr&label=Matt', 'amount=42&amount=10', 'amount=42&amount=42', 'pop=a&POP=b'])
    assert.equal(
      code(() => params(`${A}?${query}`)),
      'invalid_uri',
      query,
    )
  assert.notEqual(
    code(() => params(A + '?pop=callback%3a&req-pop=callback%3a')),
    'ok',
  )
})

test('reads QR codes in capitals, and keeps what it does not know', () => {
  const upper = `BITCOIN:${ADDRESS.toUpperCase()}?LNO=${OFFER.toUpperCase()}`
  assert.deepEqual(parsePaymentUri(upper), { onchain: ADDRESS, bolt12: OFFER, other: [] })
  assert.deepEqual(parsePaymentUri(`bitcoin:${ADDRESS}?ark=ark1x&sp=sp1y`).other, [
    ['ark', 'ark1x'],
    ['sp', 'sp1y'],
  ])
  for (const uri of ['bitcoin:', 'http://x', `bitcoin:${ADDRESS}?label=%E0%A4%A`, `bitcoin:${ADDRESS}?amount=1,5`])
    assert.notEqual(
      code(() => parsePaymentUri(uri)),
      'ok',
      uri,
    )
})

// https://github.com/lightning/bolts/blob/master/bolt12/offers-test.json
test('official BOLT12 offer vectors', () => {
  const vectors = JSON.parse(readFileSync(new URL('fixtures/bolt12-offers.json', import.meta.url)))
  const results = vectors.map((v) => [v, code(() => readOffer(v.bolt12, 0))])
  for (const [v, result] of results) {
    // Another chain, or unknown features, is valid BOLT12 that a mainnet alias still refuses.
    const other = v.valid && result === 'unsupported_network'
    assert.equal(result === 'ok' || other, v.valid, `${v.description}: ${result}`)
  }
  assert.ok(results.filter(([v]) => v.valid).length > 10 && results.filter(([v]) => !v.valid).length > 10)
})

test('reads the terms of an offer', () => {
  const offer = testOffer({ expiry: NOW / 1000 + 60, description: 'Truja', issuer: 'node' })
  assert.deepEqual(readOffer(' LIGHTNING:' + offer.toUpperCase() + ' ', NOW), {
    offer,
    expiresAt: NOW + 60_000,
    reusable: true,
    description: 'Truja',
    issuer: 'node',
    nodeId: '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
  })
  assert.equal(readOffer(testOffer({ amount: 5, description: 'fixed' })).reusable, false)
  assert.equal(
    code(() => readOffer(testOffer({ chain: '01'.repeat(32) }))),
    'unsupported_network',
  )
})
