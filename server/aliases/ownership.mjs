import { DefaultContractHandler, DelegateContractHandler, ExecutorContractHandler, ArkAddress } from '@arkade-os/sdk'
import { schnorr } from '@noble/curves/secp256k1.js'
import { bech32m, hex } from '@scure/base'

export function verifyOwner(address, proof, message) {
  try {
    const { type, params, signature } = proof
    const handler =
      type === 'executor'
        ? ExecutorContractHandler
        : type === 'delegate'
          ? DelegateContractHandler
          : type === 'default'
            ? DefaultContractHandler
            : null
    if (!handler || !Object.values(params).every((x) => typeof x === 'string' && x.length <= 66)) return false
    const key = type === 'executor' ? params.owner.slice(2) : params.pubKey
    const script = handler.createScript(params)
    return (
      key.length === 64 &&
      hex.encode(script.options.pubKey) === key &&
      hex.encode(script.pkScript) ===
        (address.startsWith('ark1')
          ? hex.encode(ArkAddress.decode(address).pkScript)
          : '5120' + hex.encode(bech32m.fromWords(bech32m.decode(address).words.slice(1)))) &&
      schnorr.verify(hex.decode(signature), message, hex.decode(key))
    )
  } catch {
    return false
  }
}
