import { ArkAddress, type IWallet } from '@arkade-os/sdk'
import { sha256 } from '@noble/hashes/sha2.js'
import type { SignedPaymentProfile } from '@satspath/wasm/signed-profile'
import { hex } from '@scure/base'
import {
  destinationHash,
  isHostedOwnerScope,
  ownerStorageKey,
  parseOwnerContact,
  readOwner,
  requiresOwner,
  saveOwner,
  type OwnerDirectory,
} from './ownerIdentity'
import { verifyNostrAlias } from './nostrAlias'
import {
  arkRecordAlias,
  btcRecordAlias,
  canonicalizeSatspathAlias,
  isValidOnchainAddressForNetwork,
  type SatspathVerification,
  type TranslateFn,
  walletToSatspathNetwork,
} from './satspath'
import { discoverSatspathProfile, verifiedPaymentRecord, verifiedProfileDigest } from './satspathProfile'

type Recipient = NonNullable<SatspathVerification['recipient']>
type Pin = Pick<Recipient, 'identity' | 'sequence' | 'eventId'>
const now = () => Math.floor(Date.now() / 1000)

export class RecipientError extends Error {
  constructor(
    readonly code:
      | 'identityChanged'
      | 'recipientMismatch'
      | 'recipientUnavailable'
      | 'pinUnavailable'
      | 'ownerRequired'
      | 'ownerMismatch'
      | 'ownerInvoice',
  ) {
    super(code)
  }
}

const reject = (): never => {
  throw new RecipientError('recipientMismatch')
}

function storageKey({ alias, network }: Pick<SatspathVerification, 'alias' | 'network'>) {
  return 'satspath.recipient.v1.' + hex.encode(sha256(new TextEncoder().encode(network + ':' + alias)))
}

// Re-read under an exclusive origin lock at confirmation. Two tabs must never
// accept different first-use keys or replace a newer observation with an older one.
function checkPin(key: string, pin: Pin, save: boolean, expected?: Recipient) {
  try {
    if (!navigator.locks) throw new RecipientError('pinUnavailable')
    const raw = localStorage.getItem(key)
    if (raw !== null) {
      const stored: Pin = JSON.parse(raw)
      if (
        !Number.isSafeInteger(stored.sequence) ||
        stored.sequence < 0 ||
        !/^[a-f0-9]{64}$/.test(stored.eventId) ||
        !/^0[23][a-f0-9]{64}$/.test(stored.identity)
      )
        throw new RecipientError('pinUnavailable')
      if (stored.identity !== pin.identity) throw new RecipientError('identityChanged')
      if (stored.sequence > pin.sequence || (stored.sequence === pin.sequence && stored.eventId !== pin.eventId))
        reject()
    } else if (expected && !expected.firstUse) {
      throw new RecipientError('pinUnavailable')
    }
    if (save) {
      const value = JSON.stringify(pin)
      localStorage.setItem(key, value)
      if (localStorage.getItem(key) !== value) throw new RecipientError('pinUnavailable')
    }
    return raw === null
  } catch (error) {
    if (error instanceof RecipientError) throw error
    throw new RecipientError('pinUnavailable')
  }
}

async function checkDestinations(
  v: Pick<SatspathVerification, 'network' | 'alias'> &
    Partial<
      Pick<
        SatspathVerification,
        'rail' | 'address' | 'proofSource' | 'proofSubject' | 'receiverPin' | 'profileDigest' | 'amountSats'
      >
    >,
  profile: SignedPaymentProfile['profile'],
  content: string,
  isCurrent: () => boolean,
) {
  const ark = profile.methods.find((m) => m.type === 'Ark')
  const btc = profile.methods.find((m) => m.type === 'Onchain')
  const ln = profile.methods.find((m) => m.type === 'Lightning')
  if (profile.methods.length !== [ark, btc, ln].filter(Boolean).length) reject()
  if (
    btc &&
    (!btc.address ||
      btc.address_list?.length ||
      btc.silent_payment_pubkey ||
      btc.descriptor_hint ||
      btc.network.toLowerCase() !== walletToSatspathNetwork(v.network) ||
      !isValidOnchainAddressForNetwork(btc.address, v.network))
  )
    reject()
  if (ark) {
    const decoded = ArkAddress.decode(ark.opaque_uri ?? '')
    if (
      decoded.encode() !== ark.opaque_uri ||
      decoded.hrp !== (v.network === 'bitcoin' ? 'ark' : 'tark') ||
      ark.pubkey !== '02' + hex.encode(decoded.vtxoTaprootKey) ||
      ark.vtxo_pointer ||
      (arkRecordAlias(v.alias) && ark.server !== 'https://arkade.computer')
    )
      reject()
  }
  if (v.rail === 'ark' && ark?.opaque_uri !== v.address) reject()
  if (v.rail === 'onchain' && btc?.address !== v.address) reject()

  const expiries = [Number(profile.expires_at)]
  if (ark?.expires_at != null) expiries.push(ark.expires_at)
  if (v.proofSource === 'signed_profile') {
    // Bind the original invoice/quote to the same DNSSEC-committed profile.
    if (!v.amountSats || v.proofSubject !== profile.identity_pubkey || !v.profileDigest) return reject()
    const fresh = await discoverSatspathProfile(v.alias, v.amountSats, isCurrent)
    if (!fresh) throw new RecipientError('recipientUnavailable')
    if (fresh.profileDigest !== v.profileDigest || fresh.identityPin !== v.proofSubject) reject()
    if (v.rail === 'lightning' && (!ln || !ln.lightning_address || ln.lnurl || ln.bolt12 || !v.receiverPin)) reject()
    if (fresh.requestHostedInvoice && v.rail === 'lightning') {
      // Hosted DNS profiles have a separate nonce and revision. Both signatures
      // must name the same identity and exact Lightning Address. The invoice
      // challenge and BOLT11 payee remain checked by the hosted requester.
      if (!fresh.hostedAddress || fresh.hostedAddress !== ln?.lightning_address || ln?.receiver_pubkey || ark) reject()
      if (btc) {
        const name = btcRecordAlias(v.alias)
        if (!name) return reject()
        const record = await verifiedPaymentRecord(name)
        if (!record || record.bitcoinUri !== 'bitcoin:' + btc.address) return reject()
        expiries.push(record.dnsExpiresAt)
      }
    } else {
      if ((await verifiedProfileDigest(content)) !== v.profileDigest) reject()
      if (v.rail === 'lightning' && (fresh.receiverPin !== v.receiverPin || ln?.receiver_pubkey !== v.receiverPin))
        reject()
    }
    expiries.push(fresh.expiresAt)
  } else {
    if (v.rail === 'lightning' || v.proofSource !== 'dnssec') reject()
    // Every static destination on the signed card must also be published.
    // A missing secondary record is not permission to choose the other rail.
    const records: [string, string][] = []
    if (ark) records.push([arkRecordAlias(v.alias) ?? v.alias, 'bitcoin:?ark=' + ark.opaque_uri])
    if (btc) records.push([btcRecordAlias(v.alias) ?? v.alias, 'bitcoin:' + btc.address])
    const selected = (v.rail === 'ark' ? arkRecordAlias(v.alias) : btcRecordAlias(v.alias)) ?? v.alias
    if (v.rail && v.proofSubject !== selected.replace('@', '.user._bitcoin-payment.')) reject()
    await Promise.all(
      records.map(async ([name, expected]) => {
        const record = await verifiedPaymentRecord(name)
        if (!record) throw new RecipientError('recipientUnavailable')
        if (record.bitcoinUri !== expected) reject()
        expiries.push(record.dnsExpiresAt)
      }),
    )
  }
  return Math.min(...expiries)
}

async function directoryEvent(alias: string, signal: AbortSignal, isCurrent: () => boolean) {
  // Fresh NIP-05 is mandatory even on repeat payments. A pin never replaces discovery.
  const event = await verifyNostrAlias(alias, signal)
  if (!isCurrent()) reject()
  const { profile }: SignedPaymentProfile = JSON.parse(event.content)
  const pin = { identity: profile.identity_pubkey, sequence: Number(profile.sequence), eventId: event.eventId }
  if (
    event.alias !== alias ||
    profile.alias !== alias ||
    profile.revoked !== false ||
    !/^0[23][a-f0-9]{64}$/.test(pin.identity) ||
    pin.identity.slice(2) !== event.pubkey ||
    !/^[a-f0-9]{64}$/.test(pin.eventId) ||
    !Number.isSafeInteger(profile.sequence) ||
    pin.sequence < 0
  )
    reject()
  return { event, profile, pin }
}

function staticDestinations(profile: SignedPaymentProfile['profile'], expiresAt: number): OwnerDirectory {
  return Object.freeze({
    alias: profile.alias,
    directoryKey: profile.identity_pubkey,
    ark: profile.methods.find((m) => m.type === 'Ark')?.opaque_uri ?? undefined,
    bitcoin: profile.methods.find((m) => m.type === 'Onchain')?.address ?? undefined,
    expiresAt,
  })
}

// Non-paying check for issuance and import. No invoice, quote or transfer.
export async function checkOwnerDirectory(alias: string, signal: AbortSignal) {
  if (signal.aborted || canonicalizeSatspathAlias(alias) !== alias || !isHostedOwnerScope(alias, 'bitcoin')) reject()
  const current = () => !signal.aborted
  const { event, profile, pin } = await directoryEvent(alias, signal, current)
  const scope = { network: 'bitcoin', alias, proofSource: 'dnssec' } as const
  const expiresAt = Math.min(
    event.eventExpiresAt ?? Infinity,
    await checkDestinations(scope, profile, event.content, current),
  )
  if (!current() || !Number.isSafeInteger(expiresAt) || expiresAt <= now()) reject()
  const directory = staticDestinations(profile, expiresAt)
  destinationHash(directory)
  return { directory, pin }
}

export async function confirmOwnerContact(
  wallet: Pick<IWallet, 'identity'>,
  alias: string,
  text: string,
  lastGroups: string,
  signal: AbortSignal,
) {
  const proof = parseOwnerContact(text)
  if (
    !proof ||
    proof.alias !== alias ||
    proof.fingerprint.slice(-9).replace(' ', '') !== lastGroups.trim().toLowerCase().replace(' ', '')
  )
    return reject()
  const scope = { alias, network: 'bitcoin' } as const
  const key = storageKey(scope)
  const ownerKey = await ownerStorageKey(wallet, alias)
  const { directory, pin } = await checkOwnerDirectory(alias, signal)
  if (proof.digest !== destinationHash(directory)) throw new RecipientError('ownerMismatch')
  await navigator.locks.request(key, { signal }, () => {
    if (signal.aborted || directory.expiresAt <= now()) reject()
    checkPin(key, pin, false)
    saveOwner(ownerKey, text, directory)
  })
}

type Payer = Pick<IWallet, 'identity'>
async function verify(
  v: SatspathVerification,
  confirm: boolean,
  current: () => boolean,
  signal: AbortSignal,
  wallet?: Payer,
) {
  const isCurrent = () => !signal.aborted && current()
  if (!isCurrent() || canonicalizeSatspathAlias(v.alias) !== v.alias || (confirm && !v.recipient)) reject()
  const strict = requiresOwner(v.alias, v.network)
  if (strict && v.rail === 'lightning') throw new RecipientError('ownerInvoice')
  if (strict && (v.proofSource !== 'dnssec' || (v.rail !== 'ark' && v.rail !== 'onchain'))) reject()
  const { event, profile, pin } = await directoryEvent(v.alias, signal, isCurrent)
  const key = storageKey(v)
  const firstUse = checkPin(key, pin, false, v.recipient)
  if (
    confirm &&
    (v.recipient?.eventId !== pin.eventId ||
      v.recipient.identity !== pin.identity ||
      v.recipient.sequence !== pin.sequence)
  )
    reject()
  let expiresAt = Math.min(
    v.expiresAt ?? Infinity,
    event.eventExpiresAt ?? Infinity,
    await checkDestinations(v, profile, event.content, isCurrent),
  )
  const requireLive = () => {
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now() || !isCurrent())
      throw new RecipientError('recipientUnavailable')
  }
  requireLive()
  let owner: Recipient['owner']
  if (strict && !wallet) throw new RecipientError('ownerRequired')
  const ownerKey = strict && wallet ? await ownerStorageKey(wallet, v.alias) : undefined
  const requireOwner = () => {
    if (!ownerKey) return
    const proof = readOwner(ownerKey, v.alias)
    if (!proof) throw new RecipientError('ownerRequired')
    if (
      proof.alias !== v.alias ||
      proof.digest !== destinationHash(staticDestinations(profile, expiresAt)) ||
      (confirm && (proof.id !== v.recipient?.owner?.id || proof.pubkey !== v.recipient.owner.pubkey))
    )
      throw new RecipientError('ownerMismatch')
    expiresAt = Math.min(expiresAt, proof.expiresAt)
    owner = Object.freeze({ id: proof.id, pubkey: proof.pubkey, fingerprint: proof.fingerprint })
  }
  requireOwner()
  requireLive()
  if (confirm) {
    await navigator.locks.request(key, { signal }, () => {
      requireLive()
      requireOwner()
      checkPin(key, pin, true, v.recipient)
    })
    requireLive()
  }
  return Object.freeze({ ...v, expiresAt, recipient: Object.freeze({ ...pin, firstUse, owner }) })
}

export async function verifyRecipient(
  v: SatspathVerification,
  stage: 'review' | 'confirm',
  current: () => boolean,
  wallet?: Payer,
) {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      verify(v, stage === 'confirm', current, controller.signal, wallet),
      new Promise<never>((_, fail) => {
        timer = setTimeout(() => {
          controller.abort()
          fail(new RecipientError('recipientUnavailable'))
        }, 20_000)
      }),
    ])
  } catch (error) {
    if (error instanceof RecipientError) throw error
    throw new RecipientError('recipientUnavailable')
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

export function translateRecipientError(error: unknown, t: TranslateFn): string {
  switch (error instanceof RecipientError && error.code) {
    case 'ownerRequired':
      return t('satspath.ownerRequired')
    case 'ownerMismatch':
      return t('satspath.ownerMismatch')
    case 'ownerInvoice':
      return t('satspath.ownerInvoice')
    case 'identityChanged':
      return t('satspath.identityChanged')
    case 'recipientMismatch':
      return t('satspath.recipientMismatch')
    case 'pinUnavailable':
      return t('satspath.pinUnavailable')
    default:
      return t('satspath.recipientUnavailable')
  }
}
