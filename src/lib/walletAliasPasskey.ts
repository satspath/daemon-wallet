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

export type IdentityDevice = { id: string; version: string; label: string; mode: 'off' | 'view' | 'edit' }
export type DeviceChange =
  | { op: 'list' }
  | { op: 'add'; label: string }
  | { op: 'remove' | 'view' | 'edit' | 'detach'; id: string; version: string }
export async function identityDevices(
  alias: string,
  change: DeviceChange,
  { wallet, ark, delay, valid }: WalletAccess,
) {
  const check = () => {
    if (!walletAliasAvailable() || !valid()) throw new AliasControlFailure('forbidden')
  }
  check()
  if (change.op === 'add' && !passkeysSupported()) throw new AliasControlFailure('unsupported')
  const nonce = await aliasNonce()
  check()
  const registration =
    change.op === 'add'
      ? await createAliasCredential(
          'SatsPath · ' + change.label,
          window.location.hostname,
          await aliasChallenge('identity-add', nonce, { alias, label: change.label }),
        )
      : undefined
  check()
  const message = await aliasChallenge('identity-devices', nonce, {
    alias,
    change,
    ...(registration ? { credential: registration.credential } : {}),
  })
  check()
  const proof = await prove(wallet, ark, delay, message)
  check()
  const result = await aliasRequest<{ devices: IdentityDevice[] }>('/wallet-access', {
    method: 'POST',
    body: { alias, operation: 'devices', change, nonce, proof, ...registration },
  })
  check()
  if (!Array.isArray(result.devices)) throw new AliasControlFailure('failed')
  return result.devices
}
