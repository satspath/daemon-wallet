// BIP-322 verification for single-key addresses: P2WPKH, P2TR key path, P2SH-P2WPKH and P2PKH.
//
// There is no script interpreter here. Anything that would need one returns 'inconclusive', which
// callers must treat as "not proven".
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js'
import { ripemd160 } from '@noble/hashes/legacy.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { equalBytes } from '@noble/curves/utils.js'
import { base64 } from '@scure/base'
import { Address, NETWORK, OutScript, RawTx, RawWitness, Script, SigHash, Transaction } from '@scure/btc-signer'
import { CompactSizeLen, RawOldTx } from '@scure/btc-signer/script.js'

const OP_RETURN = Uint8Array.of(0x6a)
const NULL_HASH = new Uint8Array(32)
const NOT_PROVEN = { state: 'invalid', lockTime: 0, sequence: 0 }
const sha256d = (bytes) => sha256(sha256(bytes))
const hash160 = (bytes) => ripemd160(sha256(bytes))

/** Txid (display order, as the library takes it) of the virtual transaction that commits to the message and script. */
export function toSpendHash(message, script) {
  const tag = sha256(utf8ToBytes('BIP0322-signed-message'))
  const messageHash = sha256(concatBytes(tag, tag, utf8ToBytes(message)))
  const txid = sha256d(
    RawOldTx.encode({
      version: 0,
      inputs: [
        {
          txid: NULL_HASH,
          index: 0xffffffff,
          finalScriptSig: concatBytes(Uint8Array.of(0, 32), messageHash),
          sequence: 0,
        },
      ],
      outputs: [{ amount: 0n, script }],
      lockTime: 0,
    }),
  )
  return txid.reverse()
}

const ecdsa = (signature, digest, pubkey) => {
  try {
    // Strict DER and low S are required, and enforced by the library.
    return secp256k1.verify(signature, digest, pubkey, { prehash: false, format: 'der', lowS: true })
  } catch {
    return false
  }
}

const withHashType = (signature) =>
  signature.length > 9 && signature.at(-1) === SigHash.ALL ? signature.subarray(0, -1) : undefined

/** Checks one spend of `script`. `witness` and `scriptSig` are the only signer-controlled scripts. */
function checkSpend(type, script, { version, lockTime, sequence, scriptSig, witness, spent }) {
  if (type === 'pkh') {
    if (witness.length) return 'invalid'
    let items
    try {
      items = Script.decode(scriptSig)
      if (!equalBytes(Script.encode(items), scriptSig)) return 'invalid' // minimal pushes only
    } catch {
      return 'invalid'
    }
    if (items.length !== 2 || !items.every((item) => item instanceof Uint8Array)) return 'invalid'
    const [signature, pubkey] = items
    const der = withHashType(signature)
    if (!der || !equalBytes(OutScript.encode({ type: 'pkh', hash: hash160(pubkey) }), script)) return 'invalid'
    const unsigned = RawOldTx.encode({
      version,
      inputs: [{ txid: spent, index: 0, finalScriptSig: script, sequence }],
      outputs: [{ amount: 0n, script: OP_RETURN }],
      lockTime,
    })
    return ecdsa(der, sha256d(concatBytes(unsigned, Uint8Array.of(1, 0, 0, 0))), pubkey) ? 'valid' : 'invalid'
  }

  const tx = new Transaction({ version, lockTime, allowUnknownVersion: true, allowUnknownOutputs: true })
  tx.addInput({ txid: spent, index: 0, sequence })
  tx.addOutput({ amount: 0n, script: OP_RETURN })

  if (type === 'tr') {
    if (scriptSig.length) return 'invalid'
    // More than one element is a script path or carries an annex.
    if (witness.length !== 1) return witness.length ? 'inconclusive' : 'invalid'
    const [signature] = witness
    const hashType = signature.length === 65 ? signature[64] : SigHash.DEFAULT
    if (signature.length !== 64 && hashType !== SigHash.ALL) return 'invalid'
    const digest = tx.preimageWitnessV1(0, [script], hashType, [0n])
    try {
      return schnorr.verify(signature.subarray(0, 64), digest, script.subarray(2)) ? 'valid' : 'invalid'
    } catch {
      return 'invalid'
    }
  }

  // P2WPKH, native or inside P2SH.
  if (witness.length !== 2) return 'invalid'
  const [signature, pubkey] = witness
  // BIP-141 WITNESS_PUBKEYTYPE: only compressed keys are valid in segwit v0 P2WPKH.
  if (pubkey.length !== 33 || (pubkey[0] !== 2 && pubkey[0] !== 3)) return 'invalid'
  const hash = hash160(pubkey)
  const program = OutScript.encode({ type: 'wpkh', hash })
  if (type === 'wpkh') {
    if (scriptSig.length || !equalBytes(program, script)) return 'invalid'
  } else {
    if (!equalBytes(scriptSig, concatBytes(Uint8Array.of(program.length), program))) return 'invalid'
    if (!equalBytes(OutScript.encode({ type: 'sh', hash: hash160(program) }), script)) return 'invalid'
  }
  const der = withHashType(signature)
  if (!der) return 'invalid'
  const digest = tx.preimageWitnessV0(0, OutScript.encode({ type: 'pkh', hash }), SigHash.ALL, 0n)
  return ecdsa(der, digest, pubkey) ? 'valid' : 'invalid'
}

/** BIP-137 style recoverable signature. BIP-322 only allows it for P2PKH. */
function checkLegacy(message, bytes, hash) {
  const text = utf8ToBytes(message)
  const header = bytes[0] - 27
  if (header < 0 || header > 7) return 'invalid'
  const digest = sha256d(
    concatBytes(utf8ToBytes('\x18Bitcoin Signed Message:\n'), CompactSizeLen.encode(text.length), text),
  )
  try {
    const point = secp256k1.Signature.fromBytes(bytes.subarray(1), 'compact')
      .addRecoveryBit(header & 3)
      .recoverPublicKey(digest)
    return equalBytes(hash160(point.toBytes(header >= 4)), hash) ? 'valid' : 'invalid'
  } catch {
    return 'invalid'
  }
}

/**
 * @returns {{ state: 'valid' | 'invalid' | 'inconclusive', lockTime: number, sequence: number }}
 */
export function verifyBip322(address, message, signature) {
  try {
    const decoded = Address(NETWORK).decode(address)
    const script = OutScript.encode(decoded)
    const variant = /^(?:smp|ful|pof)/.exec(signature)?.[0]
    const bytes = base64.decode(variant ? signature.slice(3) : signature)
    if (!bytes.length) return NOT_PROVEN
    if (variant === 'pof') return { ...NOT_PROVEN, state: 'inconclusive' }
    const spent = toSpendHash(message, script)

    if (variant !== 'ful') {
      if (decoded.type === 'pkh' && !variant && bytes.length === 65)
        return { ...NOT_PROVEN, state: checkLegacy(message, bytes, decoded.hash) }
      if (decoded.type === 'pkh' || decoded.type === 'sh') return NOT_PROVEN // needs a full signature
      const witness = RawWitness.decode(bytes)
      if (decoded.type !== 'wpkh' && decoded.type !== 'tr') return { ...NOT_PROVEN, state: 'inconclusive' }
      const spend = { version: 0, lockTime: 0, sequence: 0, scriptSig: new Uint8Array(), witness, spent }
      return { ...NOT_PROVEN, state: checkSpend(decoded.type, script, spend) }
    }

    const tx = RawTx.decode(bytes)
    if (!equalBytes(RawTx.encode(tx), bytes)) return NOT_PROVEN
    const [input] = tx.inputs
    const [output] = tx.outputs
    if (tx.inputs.length < 1 || tx.outputs.length !== 1) return NOT_PROVEN
    if (!equalBytes(input.txid, spent) || input.index !== 0) return NOT_PROVEN
    if (output.amount !== 0n || !equalBytes(output.script, OP_RETURN)) return NOT_PROVEN
    const witness = tx.witnesses?.[0] ?? []
    let type = decoded.type
    if (type === 'sh') {
      // Only the P2WPKH form can be judged without an interpreter.
      if (input.finalScriptSig.length !== 23 || input.finalScriptSig[1] !== 0 || witness.length !== 2)
        return { ...NOT_PROVEN, state: 'inconclusive' }
      type = 'sh-wpkh'
    }
    if (tx.inputs.length !== 1 || !['pkh', 'wpkh', 'tr', 'sh-wpkh'].includes(type))
      return { ...NOT_PROVEN, state: 'inconclusive' }
    const { version, lockTime } = tx
    const { sequence } = input
    const state = checkSpend(type, script, {
      version,
      lockTime,
      sequence,
      scriptSig: input.finalScriptSig,
      witness,
      spent,
    })
    // A rule that fails outright comes before one that is merely unknown.
    if (state === 'valid' && version !== 0 && version !== 2) return { ...NOT_PROVEN, state: 'inconclusive' }
    return { state, lockTime, sequence }
  } catch {
    return NOT_PROVEN
  }
}
