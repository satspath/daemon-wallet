import { isPilotAddress, MAINNET_OPERATOR, validateCompressedPubkey } from './aliasClaim'
import { verifyAliasQrProfile } from './aliasQr'
import type { AliasPublicKeys, AliasRailsState } from './aliasRails'

export async function detectAliasKeys(
  state: AliasRailsState,
  arkAddress: string,
  boardingAddress: string,
  signal: AbortSignal,
): Promise<AliasPublicKeys> {
  if (state.pending || !isPilotAddress(arkAddress)) throw Error('Invalid wallet or pending update')
  const profile = await verifyAliasQrProfile(state, arkAddress, boardingAddress, signal)
  const identity = validateCompressedPubkey(profile.identity)
  if (!identity.ok || identity.value.slice(2) !== profile.author || signal.aborted)
    throw Error('Profile identity mismatch')
  // Hosted Lightning has no fixed receiver. Preserve earlier declarations without inferring one.
  return {
    ...state.publicKeys,
    identityPubkey: identity.value,
    ...(state.rails.ark ? { arkadeOperatorPubkey: MAINNET_OPERATOR } : {}),
  }
}
