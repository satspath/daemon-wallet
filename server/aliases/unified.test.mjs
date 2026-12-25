import assert from 'node:assert/strict'
import test from 'node:test'
import { Address, TEST_NETWORK } from '@scure/btc-signer'
import { bech32m } from '@scure/base'
import { decodeOffer } from 'bolt12-utils'
import * as lab from '../../scripts/dnssec-lab/lab28.mjs'
import { dnsPaymentUri, parsePaymentUri, splitPaymentUri } from './bip321.mjs'
import { testOffer } from './fixtures/offer.mjs'
import { unifiedDnsUri } from './unified.mjs'

const ark = bech32m.encode('ark', bech32m.decode(lab.ark, 115).words, 114)
const row = { onchain: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', bolt12: testOffer(), ark }

test('one unified URI preserves the legacy on-chain and offer parser', () => {
  const uri = unifiedDnsUri(row)
  assert.equal(uri, dnsPaymentUri({ onchain: row.onchain, bolt12: row.bolt12 }) + '&ark=' + ark)
  assert.deepEqual(parsePaymentUri(uri), { onchain: row.onchain, bolt12: row.bolt12, other: [['ark', ark]] })
  assert.throws(() => dnsPaymentUri(row))
})

test('never mix networks, single-use instructions, duplicated keys or broken checksums', () => {
  for (const patch of [
    { onchain: lab.onchain }, { bolt12: lab.bolt12 }, { ark: lab.ark }, { ark: ark + '&ark=' + ark },
    { ark: ark.slice(0, -1) + (ark.endsWith('q') ? 'p' : 'q') }, { bolt11: 'invoice' },
    { bolt12: testOffer({ amount: 1, description: 'fixed' }) }, { bolt12: undefined }, { lnurl: 'lnurl1' },
  ]) assert.throws(() => unifiedDnsUri({ ...row, ...patch }))
})

test('lab28 is Signet only and survives DNS character-string boundaries', () => {
  const parts = lab.uri.match(/.{1,255}/g)
  assert.equal(parts.length, 2)
  const { address, params } = splitPaymentUri(parts.join(''))
  assert.equal(Address(TEST_NETWORK).decode(address).type, 'tr')
  assert.deepEqual(params, [['lno', lab.bolt12], ['ark', lab.ark]])
  assert.deepEqual(decodeOffer(lab.bolt12).chains.map(c => c.hash), [lab.chain])
  assert.equal(bech32m.decode(lab.ark, 115).prefix, 'tark')
})
