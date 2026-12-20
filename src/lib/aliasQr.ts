import type { SignedPaymentProfile } from '@satspath/wasm/signed-profile'
import { validateCompressedPubkey, isPilotAddress } from './aliasClaim'
import { decodeArkAddress } from './address'
import { mainnetOffer } from './bolt12'
import { sha256Hex, type AliasRailsState } from './aliasRails'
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
  // The signed Ark key is the Taproot output, separate from both signing identities.
  if (ark) {
    const outputKey = validateCompressedPubkey(ark.pubkey)
    if (
      ark.server !== 'https://arkade.computer' ||
      ark.opaque_uri !== arkAddress ||
      !isPilotAddress(arkAddress) ||
      !outputKey.ok ||
      outputKey.value.slice(2) !== decodeArkAddress(arkAddress).vtxoTaprootKey ||
      ark.vtxo_pointer != null ||
      (ark.expires_at != null && (!Number.isSafeInteger(ark.expires_at) || ark.expires_at <= Date.now() / 1000))
    )
      throw new Error('Ark receiver changed')
  }
  if (
    methods.length !== [ark, btc, ln].filter(Boolean).length ||
    Boolean(ark) !== rails.ark ||
    Boolean(btc) !== rails.onchain ||
    Boolean(ln) !== rails.lightning ||
    (btc &&
      (btc.network !== 'Mainnet' ||
        btc.address !== boardingAddress ||
        !!btc.address_list?.length ||
        !!btc.pubkey_hint ||
        !!btc.descriptor_hint ||
        !!btc.silent_payment_pubkey)) ||
    (ln &&
      (!!ln.lnurl ||
        !!ln.receiver_pubkey ||
        ln.lightning_address !== (state.lightningAddress ?? state.alias) ||
        Boolean(ln.bolt12) !== !!state.hasBolt12 ||
        (ln.bolt12 &&
          (mainnetOffer(ln.bolt12, true) !== ln.bolt12 || (await sha256Hex(ln.bolt12)) !== state.bolt12Digest))))
  )
    throw new Error('Alias destinations changed')
  return { author: verified.pubkey, expiresAt: Math.min(Number(profile.expires_at), ark?.expires_at ?? Infinity) }
}
