import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { ripemd160 } from '@noble/hashes/legacy.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes } from '@noble/hashes/utils.js'
import { base64 } from '@scure/base'
import { Address, NETWORK, OutScript, RawWitness, SigHash, Transaction } from '@scure/btc-signer'
import { toSpendHash, verifyBip322 } from './bip322.mjs'

// Official vectors of BIP-322 2.2.0 (bitcoin/bips, bip-0322/*.json), merged into one file.
const vectors = JSON.parse(readFileSync(new URL('./fixtures/bip322-vectors.json', import.meta.url), 'utf8'))
const SINGLE_KEY = ['p2wpkh', 'p2tr', 'p2sh-p2wpkh', 'p2pkh']

test('official valid single-key vectors verify, and other scripts are never called valid', () => {
  let proven = 0
  for (const kind of ['simple', 'full', 'proof_of_funds'])
    for (const vector of vectors[kind])
      for (const signature of vector.bip322_signatures) {
        const { state } = verifyBip322(vector.address, vector.message, signature)
        const supported = kind !== 'proof_of_funds' && SINGLE_KEY.includes(vector.type)
        assert.equal(state, supported ? 'valid' : 'inconclusive', `${kind} ${vector.type}`)
        proven += supported
      }
  assert.ok(proven >= 8, `only ${proven} vectors verified`)
})

test('official vectors that must be rejected are never valid', () => {
  for (const { address, message, signature, description, expected_result } of vectors.error) {
    const { state } = verifyBip322(address, message, signature)
    assert.notEqual(state, 'valid', description)
    // Without an interpreter, a broken script may be reported as unknown. Single-key ones may not.
    if (address.length === 42) assert.equal(state, expected_result, description)
  }
})

test('the original form without prefix still verifies, and any other message or address does not', () => {
  const { address, message, bip322_signatures } = vectors.simple.find((v) => v.type === 'p2wpkh')
  const bare = bip322_signatures[0].slice(3)
  assert.equal(verifyBip322(address, message, bare).state, 'valid')
  assert.equal(verifyBip322(address, message + ' ', bare).state, 'invalid')
  const other = vectors.simple.find((v) => v.type === 'p2tr' || v.address !== address).address
  assert.notEqual(verifyBip322(other, message, bare).state, 'valid')
  for (const junk of ['', 'smp', 'ful', 'x', null, undefined, 7])
    assert.equal(verifyBip322(address, message, junk).state, 'invalid')
})

test('P2WPKH rejects an uncompressed 65-byte public key in the witness', () => {
  const priv = new Uint8Array(32).fill(1)
  const uncompressed = secp256k1.getPublicKey(priv, false)
  assert.equal(uncompressed.length, 65)
  const hash = ripemd160(sha256(uncompressed))
  const address = Address(NETWORK).encode({ type: 'wpkh', hash })
  const script = OutScript.encode({ type: 'wpkh', hash })
  const message = 'test uncompressed wpkh'
  const tx = new Transaction({ version: 0, lockTime: 0, allowUnknownVersion: true, allowUnknownOutputs: true })
  tx.addInput({ txid: toSpendHash(message, script), index: 0, sequence: 0 })
  tx.addOutput({ amount: 0n, script: Uint8Array.of(0x6a) })
  const digest = tx.preimageWitnessV0(0, OutScript.encode({ type: 'pkh', hash }), SigHash.ALL, 0n)
  const sig = secp256k1.sign(digest, priv, { prehash: false, format: 'der', lowS: true })
  const witness = RawWitness.encode([concatBytes(sig, Uint8Array.of(SigHash.ALL)), uncompressed])
  assert.equal(verifyBip322(address, message, 'smp' + base64.encode(witness)).state, 'invalid')
})
