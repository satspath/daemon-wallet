import { createRoot } from 'react-dom/client'
import AliasPanel from '../../components/AliasPanel'
import { WalletContext } from '../../providers/wallet'
import { OperatorContext } from '../../providers/operator'
import { saveWalletToStorage } from '../../lib/storage'
import { mockOperatorContextValue, mockWalletContextValue, mockSvcWallet } from '../screens/mocks'
import { pilotBitcoinAddress, operatorPin } from '../fixtures/satspath'

import { DefaultContractHandler } from '@arkade-os/sdk'
import { schnorr } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import { MAINNET_OPERATOR } from '../../lib/aliasClaim'

const secret = schnorr.utils.randomSecretKey()
const pub = schnorr.getPublicKey(secret)
const server = hex.decode(MAINNET_OPERATOR.slice(2))
const pilotArkAddress = DefaultContractHandler.createScript({
  pubKey: hex.encode(pub),
  serverPubKey: hex.encode(server),
  csvTimelock: '144',
})
  .address('ark', server)
  .encode()
const wallet = { ...mockWalletContextValue.wallet, network: 'bitcoin' as const, pubkey: operatorPin }
saveWalletToStorage(wallet)
const svcWallet = {
  ...mockSvcWallet,
  identity: {
    xOnlyPublicKey: async () => pub,
    signMessage: async (message: Uint8Array) => schnorr.sign(message, secret),
  },
  getContractManager: async () => ({ getContracts: async () => [] }),
  getAddress: async () => pilotArkAddress,
  getBoardingAddress: async () => pilotBitcoinAddress,
} as unknown as import('@arkade-os/sdk').ServiceWorkerWallet
createRoot(document.body).render(
  <OperatorContext.Provider
    value={{
      ...mockOperatorContextValue,
      operatorInfo: { ...mockOperatorContextValue.operatorInfo, unilateralExitDelay: 144n, network: 'bitcoin' },
    }}
  >
    <WalletContext.Provider value={{ ...mockWalletContextValue, wallet, svcWallet }}>
      <AliasPanel />
    </WalletContext.Provider>
  </OperatorContext.Provider>,
)
