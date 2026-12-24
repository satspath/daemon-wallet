import { DefaultContractHandler, getNetwork, type ServiceWorkerWallet } from '@arkade-os/sdk'
import { schnorr } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import { afterEach, expect, it, vi } from 'vitest'
import { verifyOwner } from '../../../server/aliases/ownership.mjs'
import { challengeFor } from '../../../server/aliases/v2.mjs'
import { MAINNET_OPERATOR } from '../../lib/aliasClaim'
import { prepareBoarding } from '../../lib/bip353'

afterEach(() => {
  vi.unstubAllGlobals()
})

it('signs the server challenge with both contracts and rejects stale previews', async () => {
  const key = schnorr.utils.randomSecretKey()
  const server = hex.decode(MAINNET_OPERATOR.slice(2))
  const pub = schnorr.getPublicKey(key)
  const script = (csvTimelock: string) =>
    DefaultContractHandler.createScript({
      pubKey: hex.encode(pub),
      serverPubKey: hex.encode(server),
      csvTimelock,
    })
  const alias = 'demo@satspath.com'
  const ark = script('144').address('ark', server).encode()
  const address = script('432').onchainAddress(getNetwork('bitcoin'))
  const getBoardingAddress = vi.fn(async () => address)
  const signMessage = vi.fn(async (message: Uint8Array) => schnorr.sign(message, key))
  const wallet = {
    getAddress: async () => ark,
    getBoardingAddress,
    getContractManager: async () => ({ getContracts: async () => [] }),
    identity: { xOnlyPublicKey: async () => pub, signMessage },
  } as unknown as ServiceWorkerWallet
  const nonce = 'test-nonce'
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    expect(init.method).toBe('POST')
    expect(init.method).toBe('POST')
    if (url.endsWith('/challenge')) return Response.json({ nonce })
    return Response.json({ alias, fixed: true, enabled: true, current_address: address })
  })
  vi.stubGlobal('fetch', fetcher)
  const preview = await prepareBoarding(wallet, alias, ark, 144n, 432n, () => true)
  expect(preview.descriptor).toMatch(/^addr\(bc1p.+\)#[a-z0-9]{8}$/)
  expect(fetcher).not.toHaveBeenCalled()
  await preview.publish()
  const [url, init] = fetcher.mock.calls[1]
  expect(url).toMatch(/\/bip353\/boarding$/)
  const body = JSON.parse(String(init.body))
  const message = await challengeFor('bip353-boarding', nonce, { alias, address, descriptor: preview.descriptor })
  expect(await verifyOwner(ark, body.proof, message)).toBe(true)
  expect(await verifyOwner(address, body.boarding, message)).toBe(true)
  getBoardingAddress.mockResolvedValue(script('433').onchainAddress(getNetwork('bitcoin')))
  await expect(preview.publish()).rejects.toThrow('address_mismatch')
  expect(signMessage).toHaveBeenCalledTimes(2)
  expect(fetcher).toHaveBeenCalledTimes(2)
})
