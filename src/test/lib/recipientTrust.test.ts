import { ArkAddress, SingleKey } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encodeLnurl } from '../../lib/externalAlias'
import { hostedRecipient } from '../../lib/hostedRecipient'
import { verifyNostrAlias } from '../../lib/nostrAlias'
import { walletOwnerSigner, ownerStorageKey, parseOwnerContact, saveOwner, readOwner } from '../../lib/ownerIdentity'
import { confirmOwnerContact, verifyRecipient } from '../../lib/recipientTrust'
import type { SatspathVerification } from '../../lib/satspath'
import { discoverSatspathProfile, verifiedPaymentRecord, verifiedProfileDigest } from '../../lib/satspathProfile'
import { mainnetArkDestination as ark } from '../fixtures/satspath'

vi.mock('../../lib/nostrAlias', () => ({ verifyNostrAlias: vi.fn() }))
vi.mock('../../lib/satspathProfile', () => ({
  discoverSatspathProfile: vi.fn(),
  verifiedPaymentRecord: vi.fn(),
  verifiedProfileDigest: vi.fn(),
}))

const alias = 'alice@daemon.satspath.com'
const identity = '02' + 'a'.repeat(64)
const address = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'
const now = 1_800_000_000
const input: SatspathVerification = {
  alias,
  displayAlias: alias,
  address,
  network: 'bitcoin',
  rail: 'onchain',
  amountSats: 2500,
  proofSource: 'dnssec',
  proofSubject: 'alice.user._bitcoin-payment.btc.daemon.satspath.com',
  expiresAt: now + 90,
  verifiedAt: now,
  operatorUrl: 'https://arkade.computer',
}
const btcMethod = { type: 'Onchain', address, network: 'Mainnet' }
const arkMethod = {
  type: 'Ark',
  opaque_uri: ark,
  server: input.operatorUrl,
  pubkey: '02' + hex.encode(ArkAddress.decode(ark).vtxoTaprootKey),
}
const lnMethod = { type: 'Lightning', lightning_address: alias }
const card = (override = {}, id = 'a') => {
  const profile = {
    alias,
    identity_pubkey: identity,
    sequence: 2,
    revoked: false,
    expires_at: now + 85,
    methods: [arkMethod, btcMethod, lnMethod],
    ...override,
  }
  return {
    alias,
    pubkey: profile.identity_pubkey.slice(2),
    eventId: id.repeat(64),
    content: JSON.stringify({ profile }),
    eventExpiresAt: now + 60,
    paymentAuthorized: false as const,
  }
}
const nostr = vi.mocked(verifyNostrAlias)
const dns = vi.mocked(verifiedPaymentRecord)
const committed = vi.mocked(discoverSatspathProfile)
const wallet = {
  identity: SingleKey.fromPrivateKey(crypto.getRandomValues(new Uint8Array(32))),
  getAddress: async () => ark,
  getBoardingAddress: async () => address,
}
const directory = { alias, ark, bitcoin: address, directoryKey: identity, expiresAt: now + 300 }
const signal = new AbortController().signal
let ownerText: string
let ownerKey: string
const issue = async () => {
  const signer = walletOwnerSigner(
    crypto.getRandomValues(new Uint8Array(32)),
    hex.encode(await wallet.identity.compressedPublicKey()),
  )
  return signer.issue(wallet, directory, signal)
}
const review = (v = input) => verifyRecipient(v, 'review', () => true, wallet)
const confirm = (v: SatspathVerification) => verifyRecipient(v, 'confirm', () => true, wallet)
const lock = vi.fn((_key: string, _options: unknown, callback: () => void) => callback())

beforeEach(async () => {
  vi.useFakeTimers()
  vi.setSystemTime(now * 1000)
  localStorage.clear()
  vi.stubGlobal('navigator', { locks: { request: lock } })
  lock.mockClear()
  nostr.mockReset().mockResolvedValue(card())
  dns.mockReset().mockImplementation(async (name) => {
    if (name === 'alice@btc.daemon.satspath.com') return { bitcoinUri: 'bitcoin:' + address, dnsExpiresAt: now + 120 }
    if (name === 'alice@daemon.ark.satspath.com') return { bitcoinUri: 'bitcoin:?ark=' + ark, dnsExpiresAt: now + 40 }
    return null
  })
  committed.mockReset()
  ownerKey = await ownerStorageKey(wallet, alias)
  ownerText = (await issue()).text
  saveOwner(ownerKey, ownerText, directory)
})
afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

describe('Identity QR issuance release', () => {
  beforeEach(() => localStorage.clear())

  it('retains DNSSEC, Nostr and pin checks without requiring an owner contact', async () => {
    const checked = await review()
    expect(checked.recipient?.firstUse).toBe(true)
    expect(checked.recipient?.owner).toBeUndefined()
    expect(localStorage.length).toBe(0)
    await confirm(checked)
    expect((await review()).recipient?.firstUse).toBe(false)
    expect(localStorage.getItem(ownerKey)).toBeNull()
    dns.mockResolvedValueOnce(null)
    await expect(review()).rejects.toMatchObject({ code: 'recipientUnavailable' })
    nostr.mockResolvedValue(card({ identity_pubkey: '03' + 'c'.repeat(64) }, 'd'))
    await expect(review()).rejects.toMatchObject({ code: 'identityChanged' })
  })
  it('matches the hosted Lightning address as well as the committed profile and identity', async () => {
    const v = {
      ...input,
      rail: 'lightning' as const,
      address: 'invoice',
      proofSource: 'signed_profile' as const,
      proofSubject: identity,
      profileDigest: 'abc',
      receiverPin: '03' + 'd'.repeat(64),
    }
    nostr.mockResolvedValue(card({ methods: [lnMethod, btcMethod] }))
    const profile = {
      identityPin: identity,
      profileDigest: 'abc',
      hostedAddress: alias,
      expiresAt: now + 45,
      requestHostedInvoice: vi.fn(),
    }
    committed.mockResolvedValue(profile)
    const checked = await review(v)
    expect(checked.expiresAt).toBe(now + 45)
    for (const change of [
      { hostedAddress: 'other@blink.sv' },
      { profileDigest: 'different' },
      { identityPin: 'other' },
    ]) {
      committed.mockResolvedValue({ ...profile, ...change })
      await expect(confirm(checked)).rejects.toThrow()
    }
    expect(profile.requestHostedInvoice).not.toHaveBeenCalled()
    expect(localStorage.length).toBe(0)
  })
})

describe('Strict owner payment preview', () => {
  beforeEach(() => {
    vi.stubEnv('MODE', 'owner-preview')
  })

  it('blocks first payment without a verified owner, even for a previously pinned directory', async () => {
    await confirm(await review())
    localStorage.removeItem(ownerKey)
    await expect(review()).rejects.toMatchObject({ code: 'ownerRequired' })
    await expect(confirmOwnerContact(wallet, alias, ownerText, 'not-code', signal)).rejects.toThrow()
    expect(localStorage.getItem(ownerKey)).toBeNull()
    await confirmOwnerContact(wallet, alias, ownerText, parseOwnerContact(ownerText)!.fingerprint.slice(-9), signal)
    const v = await review()
    expect(v.recipient?.owner?.pubkey).toBe(parseOwnerContact(ownerText)?.pubkey)
    await confirm(v)
    const other = SingleKey.fromPrivateKey(crypto.getRandomValues(new Uint8Array(32)))
    await expect(verifyRecipient(input, 'review', () => true, { identity: other })).rejects.toMatchObject({
      code: 'ownerRequired',
    })
  })
  it('blocks matched DNS and directory substitution and does not import it', async () => {
    const changed = 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh'
    nostr.mockResolvedValue(card({ methods: [arkMethod, { ...btcMethod, address: changed }] }))
    dns.mockImplementation(async (name) => ({
      bitcoinUri: name.includes('@btc.') ? 'bitcoin:' + changed : 'bitcoin:?ark=' + ark,
      dnsExpiresAt: now + 60,
    }))
    await expect(review({ ...input, address: changed })).rejects.toMatchObject({ code: 'ownerMismatch' })
    await expect(
      confirmOwnerContact(wallet, alias, ownerText, parseOwnerContact(ownerText)!.fingerprint.slice(-9), signal),
    ).rejects.toMatchObject({ code: 'ownerMismatch' })
  })
  it('requires the identical owner approval under the confirmation lock', async () => {
    const reviewed = await review()
    const other = await issue()
    await expect(
      confirmOwnerContact(wallet, alias, other.text, other.proof.fingerprint.slice(-9), signal),
    ).rejects.toThrow()
    expect(localStorage.getItem(ownerKey)).not.toContain(alias)
    expect(readOwner(ownerKey, alias)).toEqual(parseOwnerContact(ownerText))
    lock.mockImplementationOnce((_key, _opts, cb) => {
      localStorage.removeItem(ownerKey)
      saveOwner(ownerKey, other.text, directory)
      cb()
    })
    await expect(confirm(reviewed)).rejects.toMatchObject({ code: 'ownerMismatch' })
    expect(localStorage.length).toBe(1)
  })
  it('fails closed if an owner record is deleted or malformed', async () => {
    const reviewed = await review()
    localStorage.removeItem(ownerKey)
    await expect(confirm(reviewed)).rejects.toMatchObject({ code: 'ownerRequired' })
    localStorage.setItem(ownerKey, ownerText + 'x')
    await expect(review()).rejects.toMatchObject({ code: 'ownerRequired' })
    await expect(
      confirmOwnerContact(wallet, alias, ownerText, parseOwnerContact(ownerText)!.fingerprint.slice(-9), signal),
    ).rejects.toThrow()
  })
  it.each([
    input,
    {
      ...input,
      rail: 'ark' as const,
      address: ark,
      proofSubject: 'alice.user._bitcoin-payment.daemon.ark.satspath.com',
    },
  ])('checks both DNS names for $rail and saves only on confirmation', async (v) => {
    const reviewed = await review(v)
    expect(reviewed.recipient).toMatchObject({ firstUse: true, identity })
    expect(reviewed.expiresAt).toBe(now + 40)
    expect(localStorage.length).toBe(1)
    await confirm(reviewed)
    expect(localStorage.length).toBe(2)
    expect(localStorage.key(0)).not.toContain(alias)
    const value = JSON.parse(
      localStorage.getItem(Object.keys(localStorage).find((k) => k.startsWith('satspath.recipient.'))!)!,
    )
    expect(value).toEqual({ identity, sequence: 2, eventId: 'a'.repeat(64) })
    expect(lock).toHaveBeenCalledOnce()
    expect((await review(v)).recipient.firstUse).toBe(false)
    expect(dns).toHaveBeenCalledTimes(6)
    expect(nostr).toHaveBeenCalledTimes(3)
    expect(nostr).toHaveBeenLastCalledWith(alias, expect.any(AbortSignal))
  })
  it('requires a reviewed event and fails if the event changed before signing', async () => {
    await expect(confirm(input)).rejects.toMatchObject({ code: 'recipientMismatch' })
    const checked = await review()
    nostr.mockResolvedValue(card({ sequence: 3 }, 'b'))
    await expect(confirm(checked)).rejects.toMatchObject({ code: 'recipientMismatch' })
    expect(localStorage.length).toBe(1)
  })
  it('rejects a changed identity, rollback or conflict, then accepts a newer matching profile', async () => {
    await confirm(await review())
    for (const event of [
      card({ sequence: 1 }, 'b'),
      card({}, 'c'),
      card({ identity_pubkey: '03' + 'c'.repeat(64) }, 'd'),
    ]) {
      nostr.mockResolvedValue(event)
      await expect(review()).rejects.toThrow()
    }
    nostr.mockResolvedValue(card({ sequence: 3 }, 'e'))
    await confirm(await review())
    expect(
      JSON.parse(localStorage.getItem(Object.keys(localStorage).find((k) => k.startsWith('satspath.recipient.'))!)!)
        .sequence,
    ).toBe(3)
  })
  it('compares the pin again under the lock when a different tab confirms first', async () => {
    const checked = await review()
    lock.mockImplementationOnce((key, _options, cb) => {
      localStorage.setItem(
        key,
        JSON.stringify({ identity: '03' + 'd'.repeat(64), sequence: 3, eventId: 'f'.repeat(64) }),
      )
      cb()
    })
    await expect(confirm(checked)).rejects.toMatchObject({ code: 'identityChanged' })
  })
  it('blocks a missing or corrupt pin and a failed durable write', async () => {
    await confirm(await review())
    const known = await review()
    const key = Object.keys(localStorage).find((k) => k.startsWith('satspath.recipient.'))!
    localStorage.clear()
    await expect(confirm(known)).rejects.toMatchObject({ code: 'pinUnavailable' })
    localStorage.setItem(key, '{')
    await expect(review()).rejects.toMatchObject({ code: 'pinUnavailable' })
    localStorage.removeItem(key)
    saveOwner(ownerKey, ownerText, directory)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw Error()
    })
    await expect(confirm(await review())).rejects.toMatchObject({ code: 'pinUnavailable' })
  })
  it.each([
    { methods: [arkMethod] },
    { methods: [btcMethod, btcMethod] },
    { methods: [{ ...btcMethod, network: 'Testnet' }] },
    { methods: [{ ...btcMethod, address_list: [address] }] },
    { methods: [btcMethod, { ...arkMethod, pubkey: identity }] },
    { alias: 'other@satspath.com' },
    { revoked: true },
    { expires_at: now },
    { sequence: -1 },
  ])('rejects invalid or ambiguous signed data %#', async (changes) => {
    nostr.mockResolvedValue(card(changes))
    await expect(review()).rejects.toThrow()
    expect(localStorage.length).toBe(1)
  })
  it('rejects the other rail changing, a different selected address and an expired event', async () => {
    dns.mockResolvedValueOnce({ bitcoinUri: 'bitcoin:?ark=changed', dnsExpiresAt: now + 40 })
    await expect(review()).rejects.toMatchObject({ code: 'recipientMismatch' })
    await expect(review({ ...input, address: 'different' })).rejects.toMatchObject({ code: 'recipientMismatch' })
    nostr.mockResolvedValue({ ...card(), eventExpiresAt: now })
    await expect(review()).rejects.toThrow()
  })
  it('blocks stale requests, absent proofs and timeouts without writing a pin', async () => {
    const checked = await review()
    await expect(verifyRecipient(checked, 'confirm', () => false)).rejects.toThrow()
    dns.mockResolvedValueOnce(null)
    await expect(confirm(checked)).rejects.toThrow()
    nostr.mockRejectedValueOnce(new Error())
    await expect(confirm(checked)).rejects.toThrow()
    nostr.mockReturnValueOnce(new Promise(() => {}))
    const timeout = expect(confirm(checked)).rejects.toMatchObject({ code: 'recipientUnavailable' })
    await vi.advanceTimersByTimeAsync(20001)
    await timeout
    expect(localStorage.length).toBe(1)
  })
  it('rejects dynamic hosted invoices even with matching service proofs', async () => {
    const v = {
      ...input,
      rail: 'lightning' as const,
      address: 'invoice',
      proofSource: 'signed_profile' as const,
      proofSubject: identity,
      profileDigest: 'abc',
      receiverPin: '03' + 'd'.repeat(64),
    }
    nostr.mockResolvedValue(card({ methods: [lnMethod, btcMethod] }))
    const profile = {
      identityPin: identity,
      profileDigest: 'abc',
      hostedAddress: alias,
      expiresAt: now + 45,
      requestHostedInvoice: vi.fn(),
    }
    committed.mockResolvedValue(profile)
    await expect(review(v)).rejects.toMatchObject({ code: 'ownerInvoice' })
    expect(profile.requestHostedInvoice).not.toHaveBeenCalled()
    expect(localStorage.length).toBe(1)
  })
  it('requires a matching profile digest and receiver on standard signed invoices', async () => {
    const receiverPin = '03' + 'd'.repeat(64)
    const v = {
      ...input,
      rail: 'lightning' as const,
      address: 'invoice',
      proofSource: 'signed_profile' as const,
      proofSubject: identity,
      profileDigest: 'abc',
      receiverPin,
    }
    v.alias = 'alice@example.org'
    nostr.mockResolvedValue({
      ...card({ alias: v.alias, methods: [{ ...lnMethod, lightning_address: v.alias, receiver_pubkey: receiverPin }] }),
      alias: v.alias,
    })
    committed.mockResolvedValue({ identityPin: identity, profileDigest: 'abc', receiverPin, expiresAt: now + 70 })
    vi.mocked(verifiedProfileDigest).mockResolvedValue('abc')
    const checked = await review(v)
    vi.mocked(verifiedProfileDigest).mockResolvedValue('changed')
    await expect(confirm(checked)).rejects.toThrow()
  })
})

it('recognizes hosted LNURL QR codes, blocks ambiguous routes and preserves external lightning', () => {
  const url = 'https://daemon.satspath.com/.well-known/lnurlp/alice'
  expect(hostedRecipient(encodeLnurl(url))).toBe(alias)
  expect(hostedRecipient('lightning:' + encodeLnurl(url))).toBe(alias)
  expect(hostedRecipient('alice@btc.daemon.satspath.com')).toBeNull()
  expect(hostedRecipient(encodeLnurl(url + '?amount=1'))).toBeNull()
  expect(hostedRecipient('alice@example.org')).toBeUndefined()
  expect(hostedRecipient(encodeLnurl('https://example.org/.well-known/lnurlp/alice'))).toBeUndefined()
})
