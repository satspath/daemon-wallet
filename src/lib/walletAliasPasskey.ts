import type { ServiceWorkerWallet } from '@arkade-os/sdk'
import {
  aliasChallenge,
  aliasNonce,
  aliasRequest,
  AliasControlFailure,
  createAliasCredential,
  passkeysSupported,
  walletAliasAvailable,
} from './aliasControl'
import { prove } from './aliasTransfer'

export type WalletAccess = {
  wallet: ServiceWorkerWallet
  ark: string
  delay: bigint
  valid: () => boolean
}
export async function walletPasskey(
  alias: string,
  operation: 'grant' | 'revoke' | 'status' | 'link' | 'unlink',
  { wallet, ark, delay, valid }: WalletAccess,
  version?: string,
) {
  if (!walletAliasAvailable() || !valid()) throw new AliasControlFailure('forbidden')
  if (operation === 'link' && !passkeysSupported()) throw new AliasControlFailure('unsupported')
  const nonce = await aliasNonce()
  if (!valid()) throw new AliasControlFailure('forbidden')
  const registration =
    operation === 'link'
      ? await createAliasCredential(
          alias,
          window.location.hostname,
          await aliasChallenge('wallet-link', nonce, { alias }),
        )
      : undefined
  const payload = registration
    ? { alias, credential: registration.credential }
    : operation === 'grant' || operation === 'revoke'
      ? { alias, version }
      : { alias }
  const challenge = await aliasChallenge('wallet-access-' + operation, nonce, payload)
  if (!valid()) throw new AliasControlFailure('forbidden')
  const proof = await prove(wallet, ark, delay, challenge)
  if (!valid()) throw new AliasControlFailure('forbidden')
  const result = await aliasRequest<{ linked: boolean; version?: string; canEdit?: boolean }>('/wallet-access', {
    method: 'POST',
    body: { alias, operation, nonce, proof, version, ...registration },
  })
  if (typeof result.linked !== 'boolean') throw new AliasControlFailure('failed')
  return result
}
