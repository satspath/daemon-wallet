import { externalAddress } from './externalLightning'
import { mainnetOffer } from './bolt12'
import { ArkAddress, timelockToSequence, type ServiceWorkerWallet } from '@arkade-os/sdk'
import { hex, bech32m } from '@scure/base'
import { hostedAliasDomain, isPilotAddress, isPilotBitcoinAddress, isPilotLnurl, MAINNET_OPERATOR } from './aliasClaim'

export type Routes = {
  alias: string
  arkAddress: string
  onchainAddress: string
  lnurl: string
  bolt12?: string
  lightningAddress?: string
  expires: number
}
export type Proof = { type: string; params: Record<string, string>; signature: string }
export type Offer = Routes & { receiver: Proof; boarding: Proof }
export function parseOffer(text: string): Offer {
  if (text.length > 8192) throw Error()
  const o = JSON.parse(text)
  if (
    typeof o?.alias !== 'string' ||
    !hostedAliasDomain(o.alias) ||
    !isPilotAddress(o.arkAddress) ||
    !isPilotBitcoinAddress(o.onchainAddress) ||
    !isPilotLnurl(o.lnurl) ||
    (o.bolt12 !== undefined && mainnetOffer(o.bolt12, true) !== o.bolt12) ||
    (o.lightningAddress !== undefined &&
      (o.bolt12 !== undefined || externalAddress(o.lightningAddress) !== o.lightningAddress)) ||
    !o.receiver ||
    !o.boarding ||
    !Number.isSafeInteger(o.expires) ||
    o.expires <= Date.now() ||
    o.expires > Date.now() + 900000
  )
    throw Error()
  return o
}
export async function transferMessage(o: Routes, previous?: string, revision?: number) {
  const data = JSON.stringify([
    'SatsPath/daemon.satspath.com/mainnet/transfer/v1',
    previous ? 'release' : 'receive',
    o.alias,
    o.arkAddress,
    o.onchainAddress,
    o.lnurl,
    o.expires,
    previous ?? '',
    revision ?? 0,
    ...(o.bolt12 === undefined ? [] : ['bolt12', o.bolt12]),
    ...(o.lightningAddress === undefined ? [] : ['lightningAddress', o.lightningAddress]),
  ])
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data)))
}
export async function prove(
  wallet: ServiceWorkerWallet,
  address: string,
  delay: bigint,
  message: Uint8Array,
): Promise<Proof> {
  const ark = isPilotAddress(address)
  if (!ark && !isPilotBitcoinAddress(address)) throw Error()
  const script = ark
    ? hex.encode(ArkAddress.decode(address).pkScript)
    : '5120' + hex.encode(bech32m.fromWords(bech32m.decode(address as `bc1${string}`).words.slice(1)))
  const contracts = await (await wallet.getContractManager()).getContracts({ script })
  const c = contracts.find(
    (x) => x.script === script && ['default', 'boarding', 'delegate', 'executor'].includes(x.type),
  )
  const pubKey = hex.encode(await wallet.identity.xOnlyPublicKey())
  const type = c && c.type !== 'boarding' ? c.type : 'default'
  const params = c?.params ?? {
    pubKey,
    serverPubKey: MAINNET_OPERATOR.slice(2),
    csvTimelock: String(timelockToSequence({ value: delay, type: delay < 512n ? 'blocks' : 'seconds' })),
  }
  if ((type === 'executor' ? params.owner?.slice(2) : params.pubKey) !== pubKey) throw Error()
  const allowed = [
    'pubKey',
    'delegatePubKey',
    'csvTimelock',
    'serverPubKey',
    'template',
    'owner',
    'exitDelay',
    'renewalWindow',
    'maxFee',
    'boardingExitDelay',
    'batchCosignerPubKey',
    'emulatorPubKey',
  ]
  return {
    type,
    params: Object.fromEntries(Object.entries(params).filter(([k]) => allowed.includes(k))),
    signature: hex.encode(await wallet.identity.signMessage(message, 'schnorr')),
  }
}
