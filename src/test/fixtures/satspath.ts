import { encodeLnurl } from '@arkade-os/lnurl-client/arkade'
import { decodeInvoice } from '../../lib/bolt11'
import { LIGHTNING_RAIL } from '../../lib/sendRouter'
import lightning from './sdk-signed-lightning.json'

// Public pilot vector from satspath-sdk/crates/satspath-wasm/tests/fixtures/wallet_delivery.rs.
export const arkDestination =
  'tark1qqcpq7yq3e8hhsx6ml3fud93m7827qggaurtzu3zwsr4a0qs0gf853a2905g6r4ca0xluklz2tc9mj6fx83jt0q9ym6ggt2excluwj3p5m4mdt'
// Public synthetic vector (never pay): Mutinynet fixture receiver re-encoded with the mainnet `ark` HRP.
export const mainnetArkDestination =
  'ark1qqcpq7yq3e8hhsx6ml3fud93m7827qggaurtzu3zwsr4a0qs0gf853a2905g6r4ca0xluklz2tc9mj6fx83jt0q9ym6ggt2excluwj3pjf7v5r'
export const operatorPin = '03301078808e4f7bc0dadfe29e34b1df8eaf0108ef06b1722274075ebc107a127a'
export const aspOrigin = 'https://operator.example'
export const arkHandoff = (expiry: number) => ({
  alias: 'alice@example.com',
  rail: 'ark',
  amount_sats: 21_000,
  network: 'mutinynet',
  payment_uri: 'bitcoin:?ark=' + arkDestination + '&amount=0.00021000',
  proof: { source: 'dnssec', dns_name: 'alice.user._bitcoin-payment.example.com', expires_at: expiry },
})
export const mainnetArkHandoff = (expiry: number) => ({
  alias: 'alice@example.com',
  rail: 'ark',
  amount_sats: 21_000,
  network: 'bitcoin',
  payment_uri: 'bitcoin:?ark=' + mainnetArkDestination + '&amount=0.00021000',
  proof: { source: 'dnssec', dns_name: 'alice.user._bitcoin-payment.example.com', expires_at: expiry },
})

export const lnHandoff = (expiry: number) => ({
  alias: lightning.signed.profile.alias,
  rail: 'lightning',
  amount_sats: 2500,
  network: 'signet',
  payment_uri: lightning.invoice,
  proof: { source: 'signed_profile', identity_pubkey: lightning.signed.profile.identity_pubkey, expires_at: expiry },
})

export const lnQuote = () => ({
  amount: 2500,
  fee: 8,
  total: 2508,
  railId: LIGHTNING_RAIL,
  meta: { paymentHash: decodeInvoice(lightning.invoice).paymentHash },
  send: async (): Promise<never> => {
    throw new Error('Unexpected payment attempt')
  },
})

// Synthetic receiver from the SatsPath SDK adapter tests.
export const pilotArkAddress =
  'ark1qzpq904am6clw3pgqwyh4p02708fy4xs0hcpwt7rwfdttuxsjameetl3ujgrw8089sl27rtp79aqcl0xspkahwnm4teg5lmhe47pxulw9m6rn8'

export const pilotLnurl = encodeLnurl('https://arkade.money/lnurl/' + 'c'.repeat(32)).toUpperCase()
export const pilotBitcoinAddress = 'bc1pqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqfy7ys3'
