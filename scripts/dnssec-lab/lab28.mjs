// Discovery only. Signet genesis in Lightning wire order, no wallet or receiving node.
import { bech32m } from '@scure/base'
import { testOffer } from '../../server/aliases/fixtures/offer.mjs'

export const chain = Buffer.from('00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6', 'hex')
  .reverse()
  .toString('hex')
// Public BIP341 NUMS point. Never fund this fixture.
const point = Buffer.from('50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0', 'hex')
export const onchain = bech32m.encode('tb', [1, ...bech32m.toWords(point)])
export const ark = bech32m.encode('tark', bech32m.toWords(Uint8Array.of(0, ...point, ...point)), 115)
export const bolt12 = testOffer({ chain, description: 'Signet lab28 - no payments' })
export const uri = `bitcoin:${onchain}?lno=${bolt12}&ark=${ark}`
