import type { ServiceWorkerWallet } from '@arkade-os/sdk'
// Shared with the alias service, so the wallet checks its answers with the same rules.
import { dnsPaymentUri, LONGEST_ADDRESS, PaymentUriError } from '../../server/aliases/bip321.mjs'
import { proofMessage } from '../../server/aliases/bip353-message.mjs'
import {
  boardingDescriptor,
  DescriptorError,
  descriptorHash,
  parseDescriptor,
} from '../../server/aliases/descriptor.mjs'
import { OFFER_MIN_LIFE_MS, OfferError, readOffer } from '../../server/aliases/offer.mjs'
import {
  AliasControlFailure,
  aliasChallenge,
  aliasNonce,
  aliasRequest,
  signWithAliasPasskey,
  type AliasSession,
} from './aliasControl'
import { isPilotBitcoinAddress } from './aliasClaim'
import { prove } from './aliasTransfer'

/** Payments to an alias by BIP-353: one URI with an address that rotates, a BOLT12 offer, or both. */

export interface Bip353Status {
  alias: string
  enabled: boolean
  fixed?: boolean
  /** The owner turned on-chain off here. Only they turn it on again. */
  onchain_off?: boolean
  verification_status: 'none' | 'verified'
  current_address: string | null
  bolt12: string | null
  bolt12_expires_at: number | null
  dns: {
    name: string
    status: 'off' | 'pending' | 'propagating' | 'published' | 'unverified' | 'retrying' | 'withdrawn'
    uri: string | null
    error: string | null
    ttl: number
    verified_at: number | null
  }
}

export interface Bip353Proof {
  challenge: string
  index: number
  address: string
  script: 'wpkh' | 'tr' | 'sh-wpkh' | 'pkh'
  message: string
  expires_at: number
}

/** Signs one action with whatever controls the alias: its passkey, or the wallet that claimed it. */
export type AliasSigner = (action: string, payload: { alias: string }) => Promise<Record<string, unknown>>

export const passkeySigner =
  (session: AliasSession): AliasSigner =>
  (action, payload) =>
    signWithAliasPasskey(session, action, payload)

export const walletSigner =
  (wallet: ServiceWorkerWallet, arkAddress: string, exitDelay: bigint): AliasSigner =>
  async (action, payload) => {
    const nonce = await aliasNonce()
    const message = await aliasChallenge(action, nonce, payload)
    return { nonce, proof: await prove(wallet, arkAddress, exitDelay, message) }
  }

export class Bip353Failure extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'Bip353Failure'
  }
}

const call = async <T>(path: string, body?: unknown): Promise<T> => {
  try {
    return await aliasRequest<T>('/bip353/' + path, body === undefined ? undefined : { method: 'POST', body })
  } catch (e) {
    throw e instanceof AliasControlFailure ? new Bip353Failure(e.detail ?? e.code) : e
  }
}

const signed = async <T>(sign: AliasSigner, action: string, payload: { alias: string }, extra = {}): Promise<T> => {
  let approval: Record<string, unknown>
  try {
    approval = await sign('bip353-' + action, payload)
  } catch (e) {
    throw new Bip353Failure(e instanceof AliasControlFailure ? e.code : 'failed')
  }
  return call<T>(action, { ...payload, ...extra, ...approval })
}

export const fetchBip353 = (alias: string) => call<Bip353Status>('status?alias=' + encodeURIComponent(alias))

/** Checks the descriptor here first, so a pasted secret never leaves the device. */
export const checkReceiveDescriptor = (descriptor: string): string | undefined => {
  try {
    const parsed = parseDescriptor(descriptor)
    return parsed.ranged && parsed.receive ? undefined : 'not_receive_branch'
  } catch (e) {
    return e instanceof DescriptorError ? e.code : 'invalid_descriptor'
  }
}

export async function requestBip353Proof(alias: string, descriptor: string, sign: AliasSigner): Promise<Bip353Proof> {
  const problem = checkReceiveDescriptor(descriptor)
  if (problem) throw new Bip353Failure(problem)
  const proof = await signed<Bip353Proof>(sign, 'register', { alias, descriptor } as { alias: string })
  const parsed = parseDescriptor(descriptor)
  const expected = {
    alias,
    hash: descriptorHash(parsed),
    index: proof.index,
    address: parsed.derive(proof.index) as string,
    nonce: proof.challenge,
    expiresAt: proof.expires_at,
  }
  if (proof.address !== expected.address || proof.message !== proofMessage(expected))
    throw new Bip353Failure('address_mismatch')
  return proof
}

export const activateBip353 = (alias: string, proof: Bip353Proof, signature: string, sign: AliasSigner) => {
  const { challenge, address } = proof
  return signed<Bip353Status>(sign, 'activate', { alias, challenge, address } as { alias: string }, { signature })
}

export const disableBip353 = (alias: string, sign: AliasSigner) => signed<Bip353Status>(sign, 'disable', { alias })

export interface OfferTerms {
  offer: string
  expiresAt: number | null
  description: string | null
  issuer: string | null
  nodeId: string | null
}

/** Reads an offer here, with the rules of the service, so the owner can review it before approving. */
export function checkOffer(text: string): OfferTerms {
  try {
    const now = Date.now()
    const terms = readOffer(text, now)
    if (!terms.reusable) throw new Bip353Failure('offer_not_reusable')
    if (terms.expiresAt !== null && terms.expiresAt - now < OFFER_MIN_LIFE_MS) throw new Bip353Failure('offer_expired')
    return terms as OfferTerms
  } catch (e) {
    throw e instanceof OfferError ? new Bip353Failure(e.code) : e
  }
}

/** The URI the alias would publish with these instructions. */
export function previewUri(onchain: string | null, bolt12: string | null): string {
  try {
    if (bolt12 && !onchain) dnsPaymentUri({ onchain: LONGEST_ADDRESS, bolt12 })
    return dnsPaymentUri({ onchain: onchain ?? undefined, bolt12: bolt12 ?? undefined })
  } catch (e) {
    throw e instanceof PaymentUriError ? new Bip353Failure(e.code) : e
  }
}

/** Publishes an offer next to the on-chain address, or removes it with null. */
export async function setBip353Offer(alias: string, offer: string | null, sign: AliasSigner): Promise<Bip353Status> {
  const status = await signed<Bip353Status>(sign, 'offer', { alias, offer } as { alias: string })
  if (status.bolt12 !== offer) throw new Bip353Failure('address_mismatch')
  return status
}

export async function prepareBoarding(
  wallet: ServiceWorkerWallet,
  alias: string,
  ark: string,
  exitDelay: bigint,
  boardingDelay: bigint,
  valid: () => boolean,
) {
  const address = await wallet.getBoardingAddress()
  const check = async () => {
    if (
      !valid() ||
      !isPilotBitcoinAddress(address) ||
      (await wallet.getAddress()) !== ark ||
      (await wallet.getBoardingAddress()) !== address ||
      !valid()
    )
      throw new Bip353Failure('address_mismatch')
  }
  await check()
  const descriptor = boardingDescriptor(address)
  return {
    address,
    descriptor,
    publish: async () => {
      await check()
      const payload = { alias, address, descriptor }
      const nonce = await aliasNonce()
      const message = await aliasChallenge('bip353-boarding', nonce, payload)
      const proof = await prove(wallet, ark, exitDelay, message)
      const boarding = await prove(wallet, address, boardingDelay, message)
      await check()
      const status = await call<Bip353Status>('boarding', { ...payload, nonce, proof, boarding })
      if (!status.fixed || status.alias !== alias || status.current_address !== address)
        throw new Bip353Failure('address_mismatch')
      return status
    },
  }
}
