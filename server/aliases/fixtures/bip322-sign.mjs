// Test wallet: signs BIP-322 messages the way Sparrow does. Uses the public BIP-39 test mnemonic.
import { base64 } from '@scure/base'
import { HDKey } from '@scure/bip32'
import { mnemonicToSeedSync } from '@scure/bip39'
import { NETWORK, RawWitness, Transaction, p2tr, p2wpkh } from '@scure/btc-signer'
import { toSpendHash } from '../bip322.mjs'

const TEST_WORDS = 'abandon '.repeat(11) + 'about'

export function testWallet(script = 'wpkh', account = 0, words = TEST_WORDS) {
  const root = HDKey.fromMasterSeed(mnemonicToSeedSync(words))
  const path = `${script === 'tr' ? 86 : 84}h/0h/${account}h`
  const node = root.derive('m/' + path.replaceAll('h', "'"))
  const child = (index, branch = 0) => node.deriveChild(branch).deriveChild(index)
  const payment = (key) =>
    script === 'tr' ? p2tr(key.publicKey.slice(1), undefined, NETWORK) : p2wpkh(key.publicKey, NETWORK)
  return {
    descriptor: `${script}([73c5da0a/${path}]${node.publicExtendedKey}/<0;1>/*)`,
    address: (index) => payment(child(index)).address,
    sign(index, message) {
      const key = child(index)
      const pay = payment(key)
      const tx = new Transaction({ version: 0, allowUnknownOutputs: true })
      tx.addInput({
        txid: toSpendHash(message, pay.script),
        index: 0,
        sequence: 0,
        witnessUtxo: { script: pay.script, amount: 0n },
        ...(script === 'tr' ? { tapInternalKey: pay.tapInternalKey } : {}),
      })
      tx.addOutput({ amount: 0n, script: Uint8Array.of(0x6a) })
      tx.signIdx(key.privateKey, 0)
      tx.finalizeIdx(0)
      return 'smp' + base64.encode(RawWitness.encode(tx.getInput(0).finalScriptWitness))
    },
  }
}
