import assert from 'node:assert/strict'
import test from 'node:test'
import { publishHosted, useAuthority } from './authoritative.mjs'
import { replaceDns } from './replace.mjs'

test('a misconfigured private publisher cannot fall back to public DNS', async () => {
  assert.equal(useAuthority({}), false)
  assert.equal(useAuthority({ DNS_PUBLISHER: 'cloudflare' }), false)
  for (const DNS_PUBLISHER of ['authoritative', 'typo']) {
    await assert.rejects(replaceDns({ DNS_PUBLISHER }, {}, {}, {}), /unavailable/)
  }
})

test('publication requires the expected signed destination and alias', async () => {
  const host = 'satspath.com',
    name = 'test',
    address = 'ark1' + '0'.repeat(110)
  const fqdn = 'test.user._bitcoin-payment.satspath.com'
  for (const receipt of [{ exists: false }, { address: 'different' }, { fqdn: 'other' }]) {
    const env = { DNS_AUTHORITY: { publish: async () => ({ status: 'ok', exists: true, fqdn, address, ...receipt }) } }
    await assert.rejects(publishHosted(env, name, host, address, false, false, false), /unavailable/)
  }
})

test('conflicting Bitcoin route stops replacement before either write', async () => {
  const calls = []
  const env = {
    DNS_PUBLISHER: 'authoritative',
    DNS_AUTHORITY: {
      publish: async (r) => {
        calls.push(r)
        return r.rail === 'ark'
          ? { status: 'ok', address: r.address, fqdn: 'test.user._bitcoin-payment.satspath.com', exists: true }
          : { status: 'conflict' }
      },
    },
  }
  const row = {
    name: 'test',
    domain: 'satspath.com',
    arkAddress: 'ark1' + '0'.repeat(110),
    onchainAddress: 'bc1p' + '0'.repeat(58),
  }
  await assert.rejects(replaceDns(env, row, { ...row, arkAddress: 'ark1' + '1'.repeat(110) }, {}), /conflict/)
  assert.deepEqual(
    calls.map((r) => r.checkOnly),
    [true, true],
  )
})
