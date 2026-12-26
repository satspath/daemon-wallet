import type { IWallet } from '@arkade-os/sdk'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { base64urlnopad, hex } from '@scure/base'
import { finalizeEvent, getEventHash, verifyEvent } from 'nostr-tools/pure'
import migration from './ownerMigration.json'
import { canonicalizeSatspathAlias } from './satspathHistory'

const ownerPrefix = 'satspath-id:1:'
const lifetime = 90 * 86400
const utf8 = (s: string) => new TextEncoder().encode(s)
const hash = (s: string) => hex.encode(sha256(utf8(s)))
const now = () => Math.floor(Date.now() / 1000)

export type OwnerDirectory = Readonly<{
  alias: string
  directoryKey: string
  ark?: string
  bitcoin?: string
  expiresAt: number
}>
export type OwnerWallet = Pick<IWallet, 'identity' | 'getAddress' | 'getBoardingAddress'>

// The release build only issues identity codes. Payment enforcement is
// compiled into an explicit preview, never switched by a URL or local state.
export const ownerPaymentPreview = () => import.meta.env.MODE === 'owner-preview'

export function requiresOwner(alias: string, network: string | undefined) {
  return ownerPaymentPreview() && isHostedOwnerScope(alias, network)
}

export function isHostedOwnerScope(alias: string, network: string | undefined) {
  return network === 'bitcoin' && /(?:@|\.)satspath\.com$/.test(alias)
}

function validAlias(alias: string) {
  return canonicalizeSatspathAlias(alias) === alias && /@(?:daemon\.)?satspath\.com$/.test(alias)
}

// Only public directory keys are in the migration snapshot. No wallet
// fingerprint, literal address or alias needs to be bundled with the app.
export function migrationSlot(alias: string, ark: string, bitcoin: string) {
  return hash(JSON.stringify(['satspath-auto-owner-v1', alias, ark, bitcoin]))
}

// Never sign an opaque payload from a directory. Only the two static rails
// have locally verifiable ownership. Reissuing a service event is harmless.
export function destinationHash({ alias, directoryKey, ark, bitcoin }: Omit<OwnerDirectory, 'expiresAt'>) {
  if (!validAlias(alias) || !/^0[23][0-9a-f]{64}$/.test(directoryKey) || (!ark && !bitcoin)) throw Error()
  return hash(JSON.stringify(['satspath-owner-v1', 'bitcoin', alias, directoryKey, ark ?? null, bitcoin ?? null]))
}

// A private exchange of a NIP-78 event. The compact QR carries the inputs
// needed to reconstruct the exact event, never the payout addresses or seed.
function template(alias: string, content: string, created_at: number) {
  return {
    kind: 30078,
    created_at,
    tags: [
      ['d', 'satspath-owner-v1:bitcoin:' + alias],
      ['expiration', String(created_at + lifetime)],
    ],
    content,
  }
}

function decode(text: string) {
  if (!text.startsWith(ownerPrefix) || text.length > 512) throw Error()
  const [alias, timestamp, payload, ...extra] = text.slice(ownerPrefix.length).split(':')
  if (!validAlias(alias) || !/^\d{10}$/.test(timestamp) || extra.length || payload?.length !== 171) throw Error()
  const bytes = base64urlnopad.decode(payload)
  if (bytes.length !== 128 || base64urlnopad.encode(bytes) !== payload) throw Error()
  const pubkey = hex.encode(bytes.subarray(0, 32))
  const digest = hex.encode(bytes.subarray(32, 64))
  const created = Number(timestamp)
  const expiresAt = created + lifetime
  const event = { ...template(alias, digest, created), pubkey }
  if (created > now() + 60 || !verifyEvent({ ...event, id: getEventHash(event), sig: hex.encode(bytes.subarray(64)) }))
    throw Error()
  const fingerprint = hash('satspath-owner-v1:bitcoin:' + alias + ':' + pubkey)
    .slice(0, 32)
    .match(/.{4}/g)!
    .join(' ')
  return Object.freeze({ alias, pubkey, digest, fingerprint, created, expiresAt, id: getEventHash(event) })
}

export function parseOwnerContact(text: string) {
  try {
    const proof = decode(text)
    return proof.expiresAt > now() ? proof : null
  } catch {
    return null
  }
}

function signContact(root: Uint8Array, alias: string, digest: string) {
  const child = hkdf(sha256, root, utf8('SatsPath/Owner/NIP78/v1'), utf8(alias), 32)
  try {
    const event = finalizeEvent(template(alias, digest, now()), child)
    const payload = base64urlnopad.encode(hex.decode(event.pubkey + digest + event.sig))
    const text = ownerPrefix + alias + ':' + event.created_at + ':' + payload
    const proof = parseOwnerContact(text)
    if (!proof || proof.id !== event.id) throw Error()
    return Object.freeze({ text, proof })
  } finally {
    child.fill(0)
  }
}

const migrationKeys: Readonly<Record<string, string>> = Object.freeze(migration)

export function walletOwnerSigner(secret: Uint8Array, walletKey: string) {
  const root = hkdf(sha256, secret, utf8('SatsPath/Owner/v1'), utf8('bitcoin'), 32)
  const prepared = new Map<string, ReturnType<typeof signContact>>()
  let active = true

  async function currentAddresses(wallet: OwnerWallet, signal: AbortSignal) {
    if (!active || signal.aborted) throw Error()
    const [key, ark, bitcoin] = await Promise.all([
      wallet.identity.compressedPublicKey(),
      wallet.getAddress(),
      wallet.getBoardingAddress(),
    ])
    if (!active || signal.aborted || hex.encode(key) !== walletKey) throw Error()
    return { ark, bitcoin }
  }

  return {
    destroy() {
      active = false
      prepared.clear()
      root.fill(0)
    },
    // Only the signed-in device can prepare its own two destinations. No
    // proof leaves this closure until a subsequent live check in issue().
    async prepare(wallet: OwnerWallet, aliases: readonly string[], signal: AbortSignal) {
      const eligible = [...new Set(aliases)].filter((alias) => validAlias(alias) && alias !== 'trujasx@satspath.com')
      if (!eligible.length) return []
      const { ark, bitcoin } = await currentAddresses(wallet, signal)
      if (!active || signal.aborted || !ark || !bitcoin) return []
      const ready: string[] = []
      for (const alias of eligible) {
        const directoryKey = migrationKeys[migrationSlot(alias, ark, bitcoin)]
        if (!directoryKey) continue
        const digest = destinationHash({ alias, directoryKey, ark, bitcoin })
        const cached = prepared.get(alias)
        if (!cached || cached.proof.digest !== digest || cached.proof.expiresAt <= now()) {
          prepared.set(alias, signContact(root, alias, digest))
        }
        ready.push(alias)
      }
      return ready
    },
    async issue(wallet: OwnerWallet, directory: OwnerDirectory, signal: AbortSignal) {
      const { alias, ark, bitcoin, expiresAt } = directory
      const digest = destinationHash(directory)
      const addresses = await currentAddresses(wallet, signal)
      if (
        !active ||
        signal.aborted ||
        (ark && ark !== addresses.ark) ||
        (bitcoin && bitcoin !== addresses.bitcoin) ||
        !Number.isSafeInteger(expiresAt) ||
        expiresAt <= now()
      )
        throw Error()
      const cached = prepared.get(alias)
      if (cached) {
        // A directory rotation or a disabled rail must not silently produce
        // a replacement while the user expects to view a prepared contact.
        if (cached.proof.digest !== digest || cached.proof.expiresAt <= now() || cached.proof.created > now() + 60)
          throw Error()
        return cached
      }
      return signContact(root, alias, digest)
    },
  }
}

export async function ownerStorageKey(wallet: Pick<IWallet, 'identity'>, alias: string) {
  const key = hex.encode(await wallet.identity.compressedPublicKey())
  if (!/^0[23][0-9a-f]{64}$/.test(key) || !validAlias(alias)) throw Error()
  return 'satspath.owner.v1.' + hash('bitcoin:' + key + ':' + alias)
}

export function readOwner(key: string, alias: string) {
  const raw = localStorage.getItem(key)
  return raw === null ? null : parseOwnerContact(ownerPrefix + alias + ':' + raw)
}

export function saveOwner(key: string, text: string, directory: OwnerDirectory) {
  const next = parseOwnerContact(text)
  if (
    !next ||
    next.alias !== directory.alias ||
    next.digest !== destinationHash(directory) ||
    directory.expiresAt <= now()
  )
    throw Error()
  const raw = localStorage.getItem(key)
  if (raw !== null) {
    // An expired signature remains evidence of the previously confirmed key.
    const previous = decode(ownerPrefix + directory.alias + ':' + raw)
    if (
      previous.alias !== next.alias ||
      previous.pubkey !== next.pubkey ||
      previous.created > next.created ||
      (previous.created === next.created && previous.id !== next.id)
    )
      throw Error()
  }
  // The alias is already bound into the signature and hashed storage key.
  const compact = text.slice(ownerPrefix.length + directory.alias.length + 1)
  localStorage.setItem(key, compact)
  if (localStorage.getItem(key) !== compact) throw Error()
}
