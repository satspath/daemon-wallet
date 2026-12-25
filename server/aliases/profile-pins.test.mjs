import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import test from 'node:test'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { sign_profile_json } from '@satspath/wasm/signed-profile'
import { verifyPins } from '../../scripts/dnssec-lab/profile-pins.mjs'

test('split profile pins require a signed envelope matching the trusted alias, signer and revision', () => {
  const key = randomBytes(32)
  const identity = Buffer.from(secp256k1.getPublicKey(key)).toString('hex')
  const alias = 'demo@satspath.com'
  const profile = {
    alias, identity_pubkey: identity,
    methods: [{ bolt12: null, label: 'Arkade LNURL v1', lightning_address: alias, lnurl: null, receiver_pubkey: null, type: 'Lightning' }],
    nonce: '1'.repeat(32), pqc_required: false, revoked: false, sequence: 3, updated_at: 1800000000,
  }
  const raw = JSON.stringify(profile)
  const signed = { profile, signature: sign_profile_json(raw, key.toString('hex')) }
  const entry = { alias, identity, signed, arkDigest: 'a'.repeat(64), revision: 3 }
  assert.equal(verifyPins([entry])[alias].hash, createHash('sha256').update(raw).digest('hex'))
  for (const patch of [{ alias: 'other@satspath.com' }, { revision: 4 }, { identity: '02' + 'b'.repeat(64) },
    { signed: { profile, signature: '0'.repeat(128) } }]) assert.throws(() => verifyPins([{ ...entry, ...patch }]))
  assert.throws(() => verifyPins([entry, entry]))
})
