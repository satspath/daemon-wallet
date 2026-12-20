import type { SignedPaymentProfile } from '@satspath/wasm/signed-profile'
import type { AliasRailsState } from './aliasRails'
import { verifyNostrAlias } from './nostrAlias'

export async function verifyAliasQrProfile(
  state: AliasRailsState,
  arkAddress: string,
  boardingAddress: string,
  signal: AbortSignal,
) {
  const verified = await verifyNostrAlias(state.alias, signal)
  const { profile }: SignedPaymentProfile = JSON.parse(verified.content)
  const { rails } = state
  const { methods } = profile
  const ark = methods.find((m) => m.type === 'Ark')
  const btc = methods.find((m) => m.type === 'Onchain')
  const ln = methods.find((m) => m.type === 'Lightning')
  if (
    methods.length !== [ark, btc, ln].filter(Boolean).length ||
    Boolean(ark) !== rails.ark ||
    Boolean(btc) !== rails.onchain ||
    Boolean(ln) !== rails.lightning ||
    (ark && ark.opaque_uri !== arkAddress) ||
    (btc &&
      (btc.network !== 'Mainnet' ||
        btc.address !== boardingAddress ||
        !!btc.address_list?.length ||
        !!btc.silent_payment_pubkey)) ||
    (ln &&
      (!!ln.lnurl ||
        !!ln.receiver_pubkey ||
        ln.lightning_address !== (state.lightningAddress ?? state.alias) ||
        Boolean(ln.bolt12) !== !!state.hasBolt12))
  )
    throw new Error('Alias destinations changed')
  return { author: verified.pubkey, expiresAt: Number(profile.expires_at) }
}
