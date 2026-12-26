import { sha256 } from '@noble/hashes/sha2.js'
import { hex } from '@scure/base'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  initWasmMock,
  sdkDefaultMock,
  inspectWalletReceiversMock,
  bip353ResolveMock,
  bip353FreeMock,
  chainResolveMock,
  chainFreeMock,
  chainAddProfileMock,
  chainRegistryFreeMock,
  chainLocalRegistryGetterMock,
  chainPrepareLightningMock,
  chainPrepareProfileMock,
  chainState,
  verifySignedProfileMock,
  canonicalProfileJsonMock,
} = vi.hoisted(() => ({
  initWasmMock: vi.fn(async () => undefined),
  sdkDefaultMock: vi.fn(async () => undefined),
  inspectWalletReceiversMock: vi.fn(),
  bip353ResolveMock: vi.fn(),
  bip353FreeMock: vi.fn(),
  chainResolveMock: vi.fn(),
  chainFreeMock: vi.fn(),
  chainAddProfileMock: vi.fn(),
  chainRegistryFreeMock: vi.fn(),
  chainLocalRegistryGetterMock: vi.fn(),
  chainPrepareLightningMock: vi.fn(),
  chainPrepareProfileMock: vi.fn(),
  chainState: {
    nextId: 1,
    instances: [] as { id: number; profiles: Map<string, string>; freed: boolean }[],
  },
  verifySignedProfileMock: vi.fn(),
  canonicalProfileJsonMock: vi.fn(),
}))

vi.mock('../../lib/satspathWasm', () => ({
  initSatsPathWasm: initWasmMock,
  isolatedVerification: vi.fn(),
}))

vi.mock('../../lib/hostedInvoice', () => ({
  hostedInvoiceTerms: vi.fn(),
}))

vi.mock('@satspath/wasm/signed-profile', () => ({
  default: sdkDefaultMock,
  inspect_wallet_receivers: inspectWalletReceiversMock,
  Bip353Resolver: class {
    resolve_alias_async(alias: string) {
      return bip353ResolveMock(alias)
    }
    free() {
      bip353FreeMock()
    }
  },
  ChainResolver: class {
    readonly id = chainState.nextId++
    readonly profiles = new Map<string, string>()
    freed = false

    constructor() {
      chainState.instances.push(this)
    }

    get local_registry() {
      return chainLocalRegistryGetterMock(this)
    }

    resolve_alias(alias: string) {
      return chainResolveMock(alias)
    }

    prepare_lightning_handoff_async(request: Record<string, unknown>, identityPin: string, receiverPin: string) {
      return chainPrepareLightningMock(request, identityPin, receiverPin, this.profiles)
    }

    prepare_profile_handoff_async(request: Record<string, unknown>, identityPin: string) {
      return chainPrepareProfileMock(request, identityPin, this.profiles)
    }

    free() {
      this.freed = true
      chainFreeMock(this.id)
    }
  },
  verify_signed_profile: verifySignedProfileMock,
  canonical_profile_json: canonicalProfileJsonMock,
}))

import * as satspathSdk from '@satspath/wasm/signed-profile'
import { SATSPATH_MAX_SATS } from '../../lib/satspath'
import { discoverSatspathProfile, resolveDisplayAlias, verifiedPaymentRecord } from '../../lib/satspathProfile'
import lightning from '../fixtures/sdk-signed-lightning.json'

const NOW = 1_750_000_000
const ALIAS = lightning.signed.profile.alias
const USER = 'verified-lightning'
const DOMAIN = 'example.com'
const DNS_NAME = `${USER}.user._bitcoin-payment.${DOMAIN}`
const AMOUNT_SATS = 2_500
const IDENTITY_PIN = lightning.signed.profile.identity_pubkey
const RECEIVER_PIN = lightning.receiver
const OTHER_PUBKEY = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
const VALID_SIG = lightning.signed.signature
const encoder = new TextEncoder()

const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

const sha256Hex = (input: string | Uint8Array): string =>
  hex.encode(sha256(typeof input === 'string' ? encoder.encode(input) : input))

const makeEnvelopeJson = (profile: Record<string, unknown>, signature = VALID_SIG): string =>
  `{"profile":${canonicalJson(profile)},"signature":${JSON.stringify(signature)}}`

const cloneProfile = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...(JSON.parse(JSON.stringify(lightning.signed.profile)) as Record<string, unknown>),
  ...overrides,
})

const makeDnsJson = (
  profileHash: string,
  overrides: Record<string, unknown> = {},
  nameOverrides: Record<string, unknown> = {},
): string =>
  JSON.stringify({
    name: {
      user: USER,
      domain: DOMAIN,
      dns_name: DNS_NAME,
      display: `₿${ALIAS}`,
      ...nameOverrides,
    },
    bitcoin_uri:
      `bitcoin:?amount=0.00002500&sp-profile=https://${DOMAIN}/.well-known/satspath/${USER}.json` +
      `&sp-profile-hash=${profileHash}`,
    dnssec_validated: true,
    ttl_seconds: 300,
    resolved_at: NOW,
    warnings: [],
    ...overrides,
  })

const setupFixture = (profile: Record<string, unknown> = cloneProfile(), useEnvelopeHash = false) => {
  const rawSigned = JSON.stringify({ profile, signature: VALID_SIG })
  const canonicalBytes = encoder.encode(canonicalJson(profile))
  const hash = sha256Hex(useEnvelopeHash ? makeEnvelopeJson(profile) : canonicalBytes)

  bip353ResolveMock.mockResolvedValue(makeDnsJson(hash))
  chainResolveMock.mockResolvedValue(rawSigned)
  verifySignedProfileMock.mockReturnValue(true)
  canonicalProfileJsonMock.mockImplementation((raw: string) => encoder.encode(canonicalJson(JSON.parse(raw))))

  return { rawSigned, canonicalBytes, hash }
}

describe('discoverSatspathProfile', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW * 1000)

    initWasmMock.mockClear()
    sdkDefaultMock.mockClear()
    inspectWalletReceiversMock.mockReset()
    bip353ResolveMock.mockReset()
    bip353FreeMock.mockClear()
    chainResolveMock.mockReset()
    chainFreeMock.mockClear()
    chainAddProfileMock.mockReset()
    chainRegistryFreeMock.mockReset()
    chainLocalRegistryGetterMock.mockReset()
    chainPrepareLightningMock.mockReset()
    chainPrepareProfileMock.mockReset()
    chainState.nextId = 1
    chainState.instances = []
    verifySignedProfileMock.mockReset()
    canonicalProfileJsonMock.mockReset()

    chainLocalRegistryGetterMock.mockImplementation((resolver: { id: number; profiles: Map<string, string> }) => ({
      add_profile: (raw: string) => {
        chainAddProfileMock(raw, resolver.id)
        const parsed = JSON.parse(raw) as { profile: { alias: string } }
        resolver.profiles.set(parsed.profile.alias, raw)
      },
      free: () => {
        chainRegistryFreeMock(resolver.id)
      },
    }))
    canonicalProfileJsonMock.mockImplementation((raw: string) => encoder.encode(canonicalJson(JSON.parse(raw))))
    verifySignedProfileMock.mockReturnValue(true)

    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('unexpected direct fetch')
    })
  })

  afterEach(() => {
    fetchSpy.mockRestore()
    vi.useRealTimers()
  })

  it('returns frozen committed identity and receiver pins for the valid fixture', async () => {
    const { rawSigned } = setupFixture()

    const result = await discoverSatspathProfile(`₿${ALIAS.toUpperCase()}.`, AMOUNT_SATS)

    expect(result).toEqual({
      identityPin: IDENTITY_PIN,
      receiverPin: RECEIVER_PIN,
      expiresAt: NOW + 300,
    })
    expect(Object.isFrozen(result)).toBe(true)
    expect(initWasmMock).toHaveBeenCalledTimes(1)
    expect(sdkDefaultMock).not.toHaveBeenCalled()
    expect(bip353ResolveMock).toHaveBeenCalledWith(ALIAS)
    expect(chainResolveMock).toHaveBeenCalledWith(ALIAS)
    expect(verifySignedProfileMock).toHaveBeenCalledWith(rawSigned)
    expect(bip353FreeMock).toHaveBeenCalledTimes(1)
    expect(chainFreeMock).toHaveBeenCalledTimes(1)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('requires a fresh exact DNSSEC answer for each payment destination without fallback', async () => {
    const uri = { bitcoin_uri: 'bitcoin:address' }
    bip353ResolveMock.mockResolvedValueOnce(makeDnsJson('', uri))
    expect(await verifiedPaymentRecord(ALIAS)).toEqual({ bitcoinUri: uri.bitcoin_uri, dnsExpiresAt: NOW + 300 })
    for (const change of [
      { dnssec_validated: false },
      { ttl_seconds: 0 },
      { warnings: ['unexpected'] },
      { name: { user: 'other' } },
      { resolved_at: NOW - 400 },
    ]) {
      bip353ResolveMock.mockResolvedValueOnce(makeDnsJson('', { ...uri, ...change }))
      expect(await verifiedPaymentRecord(ALIAS)).toBeNull()
    }
    expect(bip353FreeMock).toHaveBeenCalledTimes(6)
  })

  it('verifies a display name directly from DNSSEC without requesting an operator quote', async () => {
    const uri = { bitcoin_uri: 'bitcoin:?ark=example-address' }
    bip353ResolveMock.mockResolvedValueOnce(makeDnsJson('', uri))
    expect(await resolveDisplayAlias(ALIAS, () => true)).toEqual({
      alias: ALIAS,
      address: 'example-address',
      expiresAt: NOW + 300,
    })
    for (const change of [
      { dnssec_validated: false },
      { ttl_seconds: 0 },
      { warnings: ['unexpected'] },
      { name: { user: 'other' } },
      { resolved_at: NOW - 400 },
    ]) {
      bip353ResolveMock.mockResolvedValueOnce(makeDnsJson('', { ...uri, ...change }))
      expect(await resolveDisplayAlias(ALIAS, () => true)).toBeNull()
    }
    expect(bip353FreeMock).toHaveBeenCalledTimes(6)
  })

  it('reads Ark from a single signed lab28 TXT only for display and rejects ambiguous values', async () => {
    const alias = 'alice@satspath.com'
    const uri =
      'bitcoin:tb1p2zffkaxp5py4fdutfdsrt6t6tcrc5ks09rkfd428hlhf4n5q8tqqeygjde?lno=lno1qgs0v8hw8d368q9yw7sx8tejk2aujlyll8cp7tzzyh5h8xyppqqqqqq2rffkjemwv46zqmrpvgersgpdyphx7grsv9uk6etww3e3vggz0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vq&ark=tark1qpgf9xm5cxsyj49h3d9kqd0f0f0q0zj6pu5we9k4g7l7axkwsqavq5yjnd6vrgzf2jmckjmqxh5h5hs83fdq728vjm2500lwnt8gqwkq4hyd0h'
    const ark = uri.split('&ark=')[1]
    for (const bitcoin_uri of [uri, uri + '&ark=' + ark, uri.replace('tb1', 'bc1'), uri.slice(0, -1) + 'q']) {
      bip353ResolveMock.mockResolvedValueOnce(
        makeDnsJson('', {
          bitcoin_uri,
          name: {
            user: 'alice',
            domain: 'satspath.com',
            dns_name: 'alice.user._bitcoin-payment.satspath.com',
            display: alias,
          },
        }),
      )
      const result = await resolveDisplayAlias(alias, () => true)
      expect(result).toEqual(bitcoin_uri === uri ? { alias, address: ark, expiresAt: NOW + 300 } : null)
    }
    const noBtcUri = `bitcoin:?lno=${uri.split('lno=')[1]}`
    bip353ResolveMock.mockResolvedValueOnce(
      makeDnsJson('', {
        bitcoin_uri: noBtcUri,
        name: {
          user: 'alice',
          domain: 'satspath.com',
          dns_name: 'alice.user._bitcoin-payment.satspath.com',
          display: alias,
        },
      }),
    )
    expect(await resolveDisplayAlias(alias, () => true)).toEqual({ alias, address: ark, expiresAt: NOW + 300 })
    expect(bip353ResolveMock).toHaveBeenCalledTimes(5)
  })

  it('reads the separate Ark record of a hosted alias only when the standard name fails', async () => {
    const alias = 'alice@daemon.satspath.com'
    const record = (domain: string, dnsUser = 'alice') =>
      makeDnsJson('', {
        bitcoin_uri: 'bitcoin:?ark=example-address',
        name: {
          user: 'alice',
          domain,
          dns_name: `${dnsUser}.user._bitcoin-payment.${domain}`,
          display: `₿alice@${domain}`,
        },
      })
    const found = { alias, address: 'example-address', expiresAt: NOW + 300 }

    bip353ResolveMock.mockResolvedValueOnce(record('daemon.ark.satspath.com'))
    expect(await resolveDisplayAlias(alias, () => true, true)).toEqual(found)
    expect(bip353ResolveMock.mock.calls).toEqual([['alice@daemon.ark.satspath.com']])
    bip353ResolveMock.mockClear()
    bip353ResolveMock
      .mockResolvedValueOnce(record('daemon.ark.satspath.com', 'bob'))
      .mockResolvedValueOnce(record('daemon.satspath.com'))
    expect(await resolveDisplayAlias(alias, () => true, true)).toEqual(found)
    expect(bip353ResolveMock.mock.calls).toEqual([['alice@daemon.ark.satspath.com'], [alias]])
    bip353ResolveMock.mockClear()
    bip353ResolveMock.mockResolvedValueOnce(record('daemon.satspath.com'))
    expect(await resolveDisplayAlias(alias, () => true)).toEqual(found)
    expect(bip353ResolveMock.mock.calls).toEqual([[alias]])

    bip353ResolveMock.mockRejectedValueOnce(new Error('missing'))
    bip353ResolveMock.mockResolvedValueOnce(record('daemon.ark.satspath.com'))
    expect(await resolveDisplayAlias(alias, () => true)).toEqual(found)
    expect(bip353ResolveMock).toHaveBeenLastCalledWith('alice@daemon.ark.satspath.com')

    // Falls back to legacy ark.daemon.satspath.com when daemon.ark.satspath.com is absent.
    bip353ResolveMock
      .mockRejectedValueOnce(new Error('missing'))
      .mockRejectedValueOnce(new Error('missing'))
      .mockResolvedValueOnce(record('ark.daemon.satspath.com'))
    expect(await resolveDisplayAlias(alias, () => true)).toEqual(found)
    expect(bip353ResolveMock).toHaveBeenLastCalledWith('alice@ark.daemon.satspath.com')

    // The standard name can hold the owner's own payment instructions (BIP-353) instead.
    for (const bitcoin_uri of [
      'bitcoin:bc1qexample',
      'bitcoin:?lno=lno1example',
      'bitcoin:bc1qexample?lno=lno1example',
    ]) {
      const owned = JSON.stringify({ ...JSON.parse(record('daemon.satspath.com')), bitcoin_uri })
      bip353ResolveMock.mockResolvedValueOnce(owned).mockResolvedValueOnce(record('daemon.ark.satspath.com'))
      expect(await resolveDisplayAlias(alias, () => true)).toEqual(found)
    }

    for (const wrong of [record('daemon.satspath.com'), record('daemon.ark.satspath.com', 'bob')]) {
      bip353ResolveMock.mockRejectedValueOnce(new Error('missing')).mockResolvedValueOnce(wrong)
      expect(await resolveDisplayAlias(alias, () => true)).toBeNull()
    }

    bip353ResolveMock.mockClear()
    bip353ResolveMock.mockRejectedValueOnce(new Error('missing'))
    await expect(resolveDisplayAlias(ALIAS, () => true)).rejects.toThrow('missing')
    expect(bip353ResolveMock).toHaveBeenCalledTimes(1)
  })

  it('accepts a canonical two-field envelope digest regardless of input key order or whitespace', async () => {
    const profile = cloneProfile()
    const envelopeHash = sha256Hex(makeEnvelopeJson(profile))
    const reorderedRaw = `{\n  "signature": "${VALID_SIG}",\n  "profile": ${JSON.stringify(profile, null, 2)}\n}`

    bip353ResolveMock.mockResolvedValue(
      makeDnsJson(envelopeHash, {
        bitcoin_uri: `bitcoin:?sp-profile-hash=${envelopeHash.toUpperCase()}`,
      }),
    )
    chainResolveMock.mockResolvedValue(reorderedRaw)

    expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toEqual({
      identityPin: IDENTITY_PIN,
      receiverPin: RECEIVER_PIN,
      expiresAt: NOW + 300,
    })
  })

  it('accepts a Node Buffer returned by canonical_profile_json', async () => {
    const profile = cloneProfile()
    const canonicalStr = canonicalJson(profile)
    bip353ResolveMock.mockResolvedValue(makeDnsJson(sha256Hex(canonicalStr)))
    chainResolveMock.mockResolvedValue(JSON.stringify({ profile, signature: VALID_SIG }))
    canonicalProfileJsonMock.mockReturnValue(Buffer.from(canonicalStr, 'utf8'))

    expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toEqual({
      identityPin: IDENTITY_PIN,
      receiverPin: RECEIVER_PIN,
      expiresAt: NOW + 300,
    })
  })

  it('caps expiresAt at the earliest of DNSSEC expiry and profile expiry', async () => {
    const soonerProfile = cloneProfile({ expires_at: NOW + 120 })
    setupFixture(soonerProfile)
    expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toEqual({
      identityPin: IDENTITY_PIN,
      receiverPin: RECEIVER_PIN,
      expiresAt: NOW + 120,
    })

    const laterProfile = cloneProfile({ expires_at: NOW + 600 })
    setupFixture(laterProfile)
    expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toEqual({
      identityPin: IDENTITY_PIN,
      receiverPin: RECEIVER_PIN,
      expiresAt: NOW + 300,
    })
  })

  it('rejects tampered profile bytes, tampered signatures, and invalid SDK verification', async () => {
    const profile = cloneProfile()
    const originalHash = sha256Hex(canonicalJson(profile))
    const tamperedProfile = cloneProfile({ updated_at: 1_700_000_001 })

    // Profile mutated relative to DNSSEC hash even if SDK signature check returns true.
    bip353ResolveMock.mockResolvedValue(makeDnsJson(originalHash))
    chainResolveMock.mockResolvedValue(JSON.stringify({ profile: tamperedProfile, signature: VALID_SIG }))
    verifySignedProfileMock.mockReturnValue(true)
    expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toBeUndefined()

    // Signature mutated relative to envelope hash even if SDK signature check returns true.
    const envHash = sha256Hex(makeEnvelopeJson(profile))
    const flippedSig = `${VALID_SIG.slice(0, -1)}${VALID_SIG.endsWith('c') ? 'd' : 'c'}`
    bip353ResolveMock.mockResolvedValue(makeDnsJson(envHash))
    chainResolveMock.mockResolvedValue(JSON.stringify({ profile, signature: flippedSig }))
    expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toBeUndefined()

    // SDK verify_signed_profile returns false despite matching hash.
    setupFixture(profile)
    verifySignedProfileMock.mockReturnValue(false)
    expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toBeUndefined()

    // SDK verify_signed_profile throws despite matching hash.
    verifySignedProfileMock.mockImplementation(() => {
      throw new Error('bad sig')
    })
    expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toBeUndefined()

    // Empty canonical output or non-Uint8Array output fails closed.
    verifySignedProfileMock.mockReturnValue(true)
    canonicalProfileJsonMock.mockReturnValue(new Uint8Array())
    expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toBeUndefined()
    canonicalProfileJsonMock.mockReturnValue('not-bytes')
    expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toBeUndefined()

    // Malformed signature hex fails closed.
    chainResolveMock.mockResolvedValue(JSON.stringify({ profile, signature: 'deadbeef' }))
    canonicalProfileJsonMock.mockImplementation((raw: string) => encoder.encode(canonicalJson(JSON.parse(raw))))
    expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toBeUndefined()
  })

  it('rejects non-standard envelopes for the second digest and unknown envelope keys outright', async () => {
    const profile = cloneProfile()
    const profileHash = sha256Hex(canonicalJson(profile))
    const twoFieldEnvelopeHash = sha256Hex(makeEnvelopeJson(profile))

    // hybrid_signature envelope must NOT match the two-field envelope digest.
    for (const hybridValue of [{ scheme: 'ml-dsa', sig: '00' }, null]) {
      bip353ResolveMock.mockResolvedValue(makeDnsJson(twoFieldEnvelopeHash))
      chainResolveMock.mockResolvedValue(
        JSON.stringify({ profile, signature: VALID_SIG, hybrid_signature: hybridValue }),
      )
      expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toBeUndefined()
    }

    // hybrid_signature envelope CAN match the profile-only canonical digest.
    bip353ResolveMock.mockResolvedValue(makeDnsJson(profileHash))
    chainResolveMock.mockResolvedValue(JSON.stringify({ profile, signature: VALID_SIG, hybrid_signature: null }))
    expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toEqual({
      identityPin: IDENTITY_PIN,
      receiverPin: RECEIVER_PIN,
      expiresAt: NOW + 300,
    })

    // Unknown top-level envelope field is rejected even if profile digest matches.
    bip353ResolveMock.mockResolvedValue(makeDnsJson(profileHash))
    chainResolveMock.mockResolvedValue(JSON.stringify({ profile, signature: VALID_SIG, extra: true }))
    expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toBeUndefined()
  })

  it('rejects invalid DNSSEC metadata, alias/dns_name mismatches, and stale or unbounded TTLs', async () => {
    const profile = cloneProfile()
    const hash = sha256Hex(canonicalJson(profile))
    chainResolveMock.mockResolvedValue(JSON.stringify({ profile, signature: VALID_SIG }))

    const badDnsResponses = [
      '',
      'not-json',
      makeDnsJson(hash, { dnssec_validated: false }),
      makeDnsJson(hash, { dnssec_validated: 'true' }),
      makeDnsJson(hash, { warnings: ['unsigned'] }),
      makeDnsJson(hash, { extra: true }),
      makeDnsJson(hash, {}, { user: 'Verified-Lightning' }),
      makeDnsJson(hash, {}, { user: 'bob' }),
      makeDnsJson(hash, {}, { domain: 'EXAMPLE.COM' }),
      makeDnsJson(hash, {}, { domain: 'example.com.' }),
      makeDnsJson(hash, {}, { display: 'bob@example.com' }),
      makeDnsJson(hash, {}, { dns_name: `${USER}._bitcoin-payment.${DOMAIN}` }),
      makeDnsJson(hash, {}, { dns_name: `bob.user._bitcoin-payment.${DOMAIN}` }),
      makeDnsJson(hash, {}, { dns_name: `${DNS_NAME}..` }),
      makeDnsJson(hash, { ttl_seconds: 0 }),
      makeDnsJson(hash, { ttl_seconds: -5 }),
      makeDnsJson(hash, { ttl_seconds: 1.5 }),
      makeDnsJson(hash, { ttl_seconds: 86_401 }),
      makeDnsJson(hash, { ttl_seconds: Number.MAX_SAFE_INTEGER }),
      makeDnsJson(hash, { ttl_seconds: '300' }),
      makeDnsJson(hash, { resolved_at: NOW + 1 }),
      makeDnsJson(hash, { resolved_at: 0 }),
      makeDnsJson(hash, { resolved_at: NOW - 300, ttl_seconds: 300 }),
      makeDnsJson(hash, { resolved_at: NOW - 301, ttl_seconds: 300 }),
    ]

    for (const rawDns of badDnsResponses) {
      bip353ResolveMock.mockResolvedValueOnce(rawDns)
      expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS), rawDns).toBeUndefined()
    }

    // Trailing single dot on DNS name is accepted.
    bip353ResolveMock.mockResolvedValueOnce(makeDnsJson(hash, {}, { dns_name: `${DNS_NAME.toUpperCase()}.` }))
    expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toEqual({
      identityPin: IDENTITY_PIN,
      receiverPin: RECEIVER_PIN,
      expiresAt: NOW + 300,
    })
  })

  it('fails closed when DNSSEC or profile expiry elapses during async resolution', async () => {
    const profile = cloneProfile({ expires_at: NOW + 20 })
    const hash = sha256Hex(canonicalJson(profile))

    // DNSSEC expires during BIP-353 resolution itself; ChainResolver must not be called.
    bip353ResolveMock.mockImplementationOnce(async () => {
      const json = makeDnsJson(hash, { resolved_at: NOW, ttl_seconds: 5 })
      vi.setSystemTime((NOW + 5) * 1000)
      return json
    })
    expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toBeUndefined()
    expect(chainResolveMock).not.toHaveBeenCalled()

    // DNSSEC expires during profile fetch.
    vi.setSystemTime(NOW * 1000)
    bip353ResolveMock.mockResolvedValueOnce(makeDnsJson(hash, { resolved_at: NOW, ttl_seconds: 5 }))
    chainResolveMock.mockImplementationOnce(async () => {
      vi.setSystemTime((NOW + 5) * 1000)
      return JSON.stringify({ profile, signature: VALID_SIG })
    })
    expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toBeUndefined()

    // Profile expires during profile fetch while DNSSEC is still fresh.
    vi.setSystemTime(NOW * 1000)
    bip353ResolveMock.mockResolvedValueOnce(makeDnsJson(hash, { resolved_at: NOW, ttl_seconds: 300 }))
    chainResolveMock.mockImplementationOnce(async () => {
      vi.setSystemTime((NOW + 20) * 1000)
      return JSON.stringify({ profile, signature: VALID_SIG })
    })
    expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toBeUndefined()
  })

  it('validates bitcoin URIs strictly and rejects arbitrary sp-profile URLs', async () => {
    const profile = cloneProfile()
    const hash = sha256Hex(canonicalJson(profile))
    chainResolveMock.mockResolvedValue(JSON.stringify({ profile, signature: VALID_SIG }))

    const validUris = [
      `bitcoin:?sp-profile-hash=${hash}`,
      `bitcoin:?amount=0.000025&sp-profile-hash=${hash}`,
      `bitcoin:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq?amount=0.00002500&sp-profile=https://${DOMAIN}/.well-known/satspath/${USER}&sp-profile-hash=${hash}`,
      `bitcoin:?sp-profile=https%3A%2F%2F${DOMAIN}%2F.well-known%2Fsatspath%2F${USER}.json&sp-profile-hash=${hash}&ark=ark1foo&lightning=${ALIAS}`,
    ]
    for (const uri of validUris) {
      bip353ResolveMock.mockResolvedValueOnce(makeDnsJson(hash, { bitcoin_uri: uri }))
      expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS), uri).toEqual({
        identityPin: IDENTITY_PIN,
        receiverPin: RECEIVER_PIN,
        expiresAt: NOW + 300,
      })
    }

    const badUris = [
      `bitcoin:?amount=0.00002500`,
      `bitcoin:?sp-profile=https://${DOMAIN}/.well-known/satspath/${USER}.json`,
      `bitcoin:?sp-profile-hash=${hash.slice(2)}`,
      `bitcoin:?sp-profile-hash=${hash}00`,
      `bitcoin:?sp-profile-hash=0x${hash}`,
      `bitcoin:?sp-profile-hash=${hash.slice(0, -1)}z`,
      `bitcoin:?sp-profile-hash=%${hash.slice(2)}`,
      `bitcoin:?amount=0.00002501&sp-profile-hash=${hash}`,
      `bitcoin:?amount=0.000025000&sp-profile-hash=${hash}`,
      `bitcoin:?amount=0.000025%30&sp-profile-hash=${hash}`,
      `bitcoin:?amount=0&sp-profile-hash=${hash}`,
      `bitcoin:?amount=1e-5&sp-profile-hash=${hash}`,
      `bitcoin:?req-unknown=1&sp-profile-hash=${hash}`,
      `bitcoin:?REQ-unknown=1&sp-profile-hash=${hash}`,
      `bitcoin:?sp-profile-hash=${hash}&sp-profile-hash=${hash}`,
      `bitcoin:?sp-profile-hash=${hash}&SP-PROFILE-HASH=${hash}`,
      `bitcoin:?amount=0.000025&Amount=0.000025&sp-profile-hash=${hash}`,
      `bitcoin:?flag&sp-profile-hash=${hash}`,
      `bitcoin:?=val&sp-profile-hash=${hash}`,
      `bitcoin:?foo=&sp-profile-hash=${hash}`,
      `bitcoin:?foo=a=b&sp-profile-hash=${hash}`,
      `bitcoin:?sp-profile-hash=${hash}&`,
      `bitcoin:?sp-profile-hash=${hash}&&label=hi`,
      `bitcoin:?sp-profile-hash=${hash}?extra=1`,
      `bitcoin:?sp-profile-hash=${hash}#frag`,
      `bitcoin:?label=%ZZ&sp-profile-hash=${hash}`,
      `bitcoin://addr?sp-profile-hash=${hash}`,
      `bitcoin:bc1q-bad?sp-profile-hash=${hash}`,
      `lightning:lnbc1foo?sp-profile-hash=${hash}`,
      `bitcoin:?sp-profile=http://${DOMAIN}/.well-known/satspath/${USER}.json&sp-profile-hash=${hash}`,
      `bitcoin:?sp-profile=https://evil.example/.well-known/satspath/${USER}.json&sp-profile-hash=${hash}`,
      `bitcoin:?sp-profile=https://${DOMAIN}/.well-known/satspath/other.json&sp-profile-hash=${hash}`,
      `bitcoin:?sp-profile=https://${DOMAIN}/profile.json&sp-profile-hash=${hash}`,
      `bitcoin:?sp-profile=https://${DOMAIN}/.well-known/satspath/${USER}.json?v=1&sp-profile-hash=${hash}`,
      `bitcoin:?sp-profile=https://${DOMAIN}/.well-known/satspath/${USER}.json/&sp-profile-hash=${hash}`,
      `bitcoin:?sp-profile=https://${DOMAIN}:443/.well-known/satspath/${USER}.json&sp-profile-hash=${hash}`,
      `bitcoin:?sp-profile=https://${DOMAIN}/.well-known/satspath/${USER}%2F..%2Fother.json&sp-profile-hash=${hash}`,
    ]
    for (const uri of badUris) {
      bip353ResolveMock.mockResolvedValueOnce(makeDnsJson(hash, { bitcoin_uri: uri }))
      expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS), uri).toBeUndefined()
    }
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('rejects revoked, mismatched alias, expired, invalid-key, and malformed profile fields', async () => {
    const invalidProfiles = [
      cloneProfile({ revoked: true }),
      cloneProfile({ revoked: 'false' }),
      cloneProfile({ revoked: null }),
      cloneProfile({ alias: 'bob@example.com' }),
      cloneProfile({ alias: ALIAS.toUpperCase() }),
      cloneProfile({ alias: `₿${ALIAS}` }),
      cloneProfile({ alias: ` ${ALIAS} ` }),
      cloneProfile({ identity_pubkey: `02${'00'.repeat(32)}` }),
      cloneProfile({ identity_pubkey: `02${'ff'.repeat(32)}` }),
      cloneProfile({ identity_pubkey: `04${OTHER_PUBKEY.slice(2)}${OTHER_PUBKEY.slice(2)}` }),
      cloneProfile({ identity_pubkey: OTHER_PUBKEY.slice(2) }),
      cloneProfile({ expires_at: NOW }),
      cloneProfile({ expires_at: NOW - 1 }),
      cloneProfile({ updated_at: NOW + 10, expires_at: NOW + 5 }),
      cloneProfile({ expires_at: null }),
      cloneProfile({ updated_at: NOW + 61 }),
      cloneProfile({ updated_at: 0 }),
      cloneProfile({ extra_field: true }),
      cloneProfile({ sequence: -1 }),
      cloneProfile({ pqc_required: 'no' }),
      cloneProfile({ preferences: [123] }),
      cloneProfile({ nonce: 123 }),
      cloneProfile({ method_verifications: {} }),
    ]

    for (const profile of invalidProfiles) {
      setupFixture(profile)
      expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toBeUndefined()
    }
  })

  it('returns only identityPin when there is no single unambiguous eligible Lightning Address method', async () => {
    const cases: unknown[][] = [
      [{ type: 'Onchain', label: 'BTC', network: 'Mainnet', address: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq' }],
      [{ type: 'Lightning', label: 'LNURL only', lnurl: 'lnurl1abc', receiver_pubkey: RECEIVER_PIN }],
      [{ type: 'Lightning', label: 'Missing receiver', lightning_address: ALIAS, receiver_pubkey: null }],
      [
        { type: 'Lightning', label: 'LN 1', lightning_address: ALIAS, receiver_pubkey: RECEIVER_PIN },
        { type: 'Lightning', label: 'LN 2', lightning_address: 'alice@blink.sv', receiver_pubkey: OTHER_PUBKEY },
      ],
      [
        { type: 'Lightning', label: 'LN 1', lightning_address: ALIAS, receiver_pubkey: RECEIVER_PIN },
        { type: 'Lightning', label: 'LN 2', lightning_address: ALIAS, receiver_pubkey: RECEIVER_PIN },
      ],
      [
        {
          type: 'Lightning',
          label: 'Ambiguous lnurl',
          lightning_address: ALIAS,
          lnurl: 'lnurl1abc',
          receiver_pubkey: RECEIVER_PIN,
        },
      ],
      [
        {
          type: 'Lightning',
          label: 'Ambiguous bolt12',
          lightning_address: ALIAS,
          bolt12: 'lno1abc',
          receiver_pubkey: RECEIVER_PIN,
        },
      ],
      [
        {
          type: 'Lightning',
          label: 'Bad receiver key',
          lightning_address: ALIAS,
          receiver_pubkey: `02${'ff'.repeat(32)}`,
        },
      ],
      [
        {
          type: 'Lightning',
          label: 'Bad address',
          lightning_address: 'not-an-address',
          receiver_pubkey: RECEIVER_PIN,
        },
      ],
      [{ type: 'Lightning', label: 'Extra key', lightning_address: ALIAS, receiver_pubkey: RECEIVER_PIN, extra: 1 }],
    ]

    for (const methods of cases) {
      setupFixture(cloneProfile({ methods }))
      const result = await discoverSatspathProfile(ALIAS, AMOUNT_SATS)
      expect(result).toEqual({ identityPin: IDENTITY_PIN, expiresAt: NOW + 300 })
      expect(result && 'receiverPin' in result).toBe(false)
    }

    // Valid single Lightning Address on a different provider domain with uppercase keys is normalized.
    setupFixture(
      cloneProfile({
        identity_pubkey: IDENTITY_PIN.toUpperCase(),
        methods: [
          { type: 'Onchain', label: 'BTC', network: 'Mainnet', address: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq' },
          {
            type: 'Lightning',
            label: 'Blink',
            lightning_address: 'alice@blink.sv',
            lnurl: null,
            bolt12: null,
            receiver_pubkey: RECEIVER_PIN.toUpperCase(),
          },
        ],
      }),
    )
    expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toEqual({
      identityPin: IDENTITY_PIN,
      receiverPin: RECEIVER_PIN,
      expiresAt: NOW + 300,
    })
  })

  it('rejects invalid inputs before loading WASM and never logs errors from failing resolvers', async () => {
    for (const badAlias of ['', 'invalid', 'a@localhost']) {
      expect(await discoverSatspathProfile(badAlias, AMOUNT_SATS)).toBeUndefined()
    }
    for (const badAmount of [0, -1, 1.5, Number.NaN, SATSPATH_MAX_SATS + 1]) {
      expect(await discoverSatspathProfile(ALIAS, badAmount)).toBeUndefined()
    }
    expect(initWasmMock).not.toHaveBeenCalled()

    const logSpy = vi.spyOn(console, 'log')
    const warnSpy = vi.spyOn(console, 'warn')
    const errorSpy = vi.spyOn(console, 'error')

    bip353ResolveMock.mockRejectedValueOnce(new Error(`boom ${ALIAS} ${IDENTITY_PIN}`))
    expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toBeUndefined()
    expect(bip353FreeMock).toHaveBeenCalledTimes(1)

    const profile = cloneProfile()
    bip353ResolveMock.mockResolvedValueOnce(makeDnsJson(sha256Hex(canonicalJson(profile))))
    chainResolveMock.mockRejectedValueOnce(new Error(`boom ${RECEIVER_PIN}`))
    expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toBeUndefined()
    expect(chainFreeMock).toHaveBeenCalledTimes(1)

    expect(logSpy).not.toHaveBeenCalled()
    expect(warnSpy).not.toHaveBeenCalled()
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('skips document compilation for iPhone alias checks and still rejects unsigned answers', async () => {
    vi.resetModules()
    const fresh = await import('../../lib/satspathProfile')
    const { isolatedVerification } = await import('../../lib/satspathWasm')
    vi.stubGlobal('location', { origin: 'https://daemon.satspath.com' })
    const ua = vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('iPhone')
    try {
      vi.mocked(isolatedVerification).mockResolvedValueOnce(makeDnsJson('', { dnssec_validated: false }))
      expect(await fresh.resolveDisplayAlias(ALIAS, () => true)).toBeNull()
      expect(isolatedVerification).toHaveBeenCalledWith('alias', ALIAS)
      expect(initWasmMock).not.toHaveBeenCalled()
    } finally {
      ua.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('checks worker DNSSEC proofs after WebKit denies document instantiation', async () => {
    vi.resetModules()
    const fresh = await import('../../lib/satspathProfile')
    const { isolatedVerification } = await import('../../lib/satspathWasm')
    const uri = { bitcoin_uri: 'bitcoin:?ark=example-address' }
    for (const trusted of [true, false]) {
      initWasmMock.mockRejectedValueOnce(new WebAssembly.CompileError('CSP'))
      vi.mocked(isolatedVerification).mockResolvedValueOnce(makeDnsJson('', { ...uri, dnssec_validated: trusted }))
      const result = await fresh.resolveDisplayAlias(ALIAS, () => true)
      expect(result?.address).toBe(trusted ? 'example-address' : undefined)
    }
    expect(isolatedVerification).toHaveBeenCalledWith('alias', ALIAS)
    expect(bip353ResolveMock).not.toHaveBeenCalled()
  })

  it('retries SDK initialization after a transient initSatsPathWasm failure', async () => {
    vi.resetModules()
    const fresh = await import('../../lib/satspathProfile')
    const profile = cloneProfile()
    const hash = sha256Hex(canonicalJson(profile))

    initWasmMock.mockRejectedValueOnce(new Error('transient wasm failure'))
    expect(await fresh.discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toBeUndefined()

    bip353ResolveMock.mockResolvedValueOnce(makeDnsJson(hash))
    chainResolveMock.mockResolvedValueOnce(JSON.stringify({ profile, signature: VALID_SIG }))
    expect(await fresh.discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toEqual({
      identityPin: IDENTITY_PIN,
      receiverPin: RECEIVER_PIN,
      expiresAt: NOW + 300,
    })
    expect(initWasmMock).toHaveBeenCalledTimes(2)
  })

  it('returns a non-enumerable loadAdapter that pins the exact committed profile per fresh resolver', async () => {
    const originalChainResolver = satspathSdk.ChainResolver
    const { rawSigned } = setupFixture()
    const result = await discoverSatspathProfile(ALIAS, AMOUNT_SATS)
    expect(result).toBeDefined()
    if (!result?.loadAdapter) throw new Error('expected loadAdapter')

    const expectedPins = { identityPin: IDENTITY_PIN, receiverPin: RECEIVER_PIN, expiresAt: NOW + 300 }
    expect(Object.isFrozen(result)).toBe(true)
    expect(Object.keys(result)).toEqual(['identityPin', 'receiverPin', 'expiresAt'])
    expect(Object.getOwnPropertyDescriptor(result, 'loadAdapter')).toMatchObject({
      enumerable: false,
      writable: false,
      configurable: false,
    })
    expect(JSON.parse(JSON.stringify(result))).toEqual(expectedPins)
    expect(structuredClone(result)).toEqual(expectedPins)
    expect({ ...result }).toEqual(expectedPins)

    // Simulate a profile swap on any subsequent network re-fetch.
    const swappedRaw = JSON.stringify({
      profile: cloneProfile({ updated_at: 1_700_000_099 }),
      signature: VALID_SIG,
    })
    chainResolveMock.mockResolvedValue(swappedRaw)

    const events: string[] = []
    chainAddProfileMock.mockImplementationOnce((raw: string, id: number) => {
      events.push(`add:${id}:${raw === rawSigned}`)
    })
    chainRegistryFreeMock.mockImplementationOnce((id: number) => {
      events.push(`regFree:${id}`)
    })
    chainFreeMock.mockImplementation((id: number) => {
      events.push(`resFree:${id}`)
    })
    const expectedLnHandoff = {
      alias: ALIAS,
      amount_sats: AMOUNT_SATS,
      network: 'signet',
      rail: 'lightning',
      payment_uri: lightning.invoice,
      proof: { source: 'signed_profile', identity_pubkey: IDENTITY_PIN, expires_at: NOW + 180 },
    }
    chainPrepareLightningMock.mockImplementationOnce(
      async (_req: unknown, _idPin: string, _rxPin: string, profiles: Map<string, string>) => {
        events.push(`lnPrepare:${profiles.get(ALIAS) === rawSigned}`)
        return expectedLnHandoff
      },
    )
    const expectedOnchainHandoff = {
      alias: ALIAS,
      amount_sats: AMOUNT_SATS,
      network: 'signet',
      rail: 'onchain',
      payment_uri: 'bitcoin:tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx?amount=0.00002500',
      proof: { source: 'signed_profile', identity_pubkey: IDENTITY_PIN, expires_at: NOW + 180 },
    }
    chainPrepareProfileMock.mockImplementationOnce(
      async (_req: unknown, _idPin: string, profiles: Map<string, string>) => {
        expect(profiles.get(ALIAS)).toBe(rawSigned)
        expect(profiles.get(ALIAS)).not.toBe(swappedRaw)
        return expectedOnchainHandoff
      },
    )

    const adapter = await result.loadAdapter()
    expect(
      await adapter.prepare({
        rail: 'lightning',
        alias: ALIAS,
        amountSats: AMOUNT_SATS,
        network: 'signet',
        identityPin: IDENTITY_PIN,
        receiverPin: RECEIVER_PIN,
        requestInvoice: true,
      }),
    ).toEqual(expectedLnHandoff)

    expect(events).toEqual(['add:2:true', 'regFree:2', 'lnPrepare:true', 'resFree:2'])
    expect(chainAddProfileMock).toHaveBeenCalledWith(rawSigned, 2)

    expect(
      await adapter.prepare({
        rail: 'onchain',
        alias: ALIAS,
        amountSats: AMOUNT_SATS,
        network: 'signet',
        identityPin: IDENTITY_PIN,
      }),
    ).toEqual(expectedOnchainHandoff)

    expect(chainState.instances).toHaveLength(3)
    expect(chainState.instances.every((instance) => instance.freed)).toBe(true)
    expect(chainAddProfileMock).toHaveBeenNthCalledWith(2, rawSigned, 3)
    expect(chainRegistryFreeMock).toHaveBeenCalledWith(3)
    expect(satspathSdk.ChainResolver).toBe(originalChainResolver)
  })

  it('keeps distinct committed profiles isolated across separate discoveries', async () => {
    const first = setupFixture(cloneProfile({ sequence: 1 }))
    const firstResult = await discoverSatspathProfile(ALIAS, AMOUNT_SATS)
    const second = setupFixture(cloneProfile({ sequence: 2 }))
    const secondResult = await discoverSatspathProfile(ALIAS, AMOUNT_SATS)
    if (!firstResult?.loadAdapter || !secondResult?.loadAdapter) throw new Error('expected loadAdapter')

    const seen: string[] = []
    chainPrepareProfileMock.mockImplementation(async (_req: unknown, _idPin: string, profiles: Map<string, string>) => {
      seen.push(profiles.get(ALIAS) ?? '')
      return {
        alias: ALIAS,
        amount_sats: AMOUNT_SATS,
        network: 'signet',
        rail: 'onchain',
        payment_uri: 'bitcoin:tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx?amount=0.00002500',
        proof: { source: 'signed_profile', identity_pubkey: IDENTITY_PIN, expires_at: NOW + 180 },
      }
    })

    const req = {
      rail: 'onchain' as const,
      alias: ALIAS,
      amountSats: AMOUNT_SATS,
      network: 'signet' as const,
      identityPin: IDENTITY_PIN,
    }
    await (await firstResult.loadAdapter()).prepare(req)
    await (await secondResult.loadAdapter()).prepare(req)

    expect(seen).toEqual([first.rawSigned, second.rawSigned])
    expect(chainState.instances.every((instance) => instance.freed)).toBe(true)
  })

  it('frees the registry and resolver on scoped ChainResolver construction errors', async () => {
    setupFixture()
    const result = await discoverSatspathProfile(ALIAS, AMOUNT_SATS)
    if (!result?.loadAdapter) throw new Error('expected loadAdapter')
    const adapter = await result.loadAdapter()
    const req = {
      rail: 'onchain' as const,
      alias: ALIAS,
      amountSats: AMOUNT_SATS,
      network: 'signet' as const,
      identityPin: IDENTITY_PIN,
    }

    // add_profile throws: registry and resolver must each be freed once.
    chainFreeMock.mockClear()
    chainRegistryFreeMock.mockClear()
    chainLocalRegistryGetterMock.mockImplementationOnce((resolver: { id: number }) => ({
      add_profile: () => {
        throw new Error('add failed')
      },
      free: () => {
        chainRegistryFreeMock(resolver.id)
      },
    }))
    await expect(adapter.prepare(req)).rejects.toThrow()
    expect(chainRegistryFreeMock).toHaveBeenCalledTimes(1)
    expect(chainRegistryFreeMock).toHaveBeenCalledWith(2)
    expect(chainFreeMock).toHaveBeenCalledTimes(1)
    expect(chainFreeMock).toHaveBeenCalledWith(2)

    // local_registry getter throws: resolver must still be freed once, no registry free.
    chainFreeMock.mockClear()
    chainRegistryFreeMock.mockClear()
    chainLocalRegistryGetterMock.mockImplementationOnce(() => {
      throw new Error('getter failed')
    })
    await expect(adapter.prepare(req)).rejects.toThrow()
    expect(chainRegistryFreeMock).not.toHaveBeenCalled()
    expect(chainFreeMock).toHaveBeenCalledTimes(1)
    expect(chainFreeMock).toHaveBeenCalledWith(3)

    // local_registry getter returns null: resolver must still be freed once, no registry free.
    chainFreeMock.mockClear()
    chainRegistryFreeMock.mockClear()
    chainLocalRegistryGetterMock.mockReturnValueOnce(null)
    await expect(adapter.prepare(req)).rejects.toThrow()
    expect(chainRegistryFreeMock).not.toHaveBeenCalled()
    expect(chainFreeMock).toHaveBeenCalledTimes(1)
    expect(chainFreeMock).toHaveBeenCalledWith(4)
  })

  it('provides loadAdapter on identityPin-only discoveries and enforces expiry', async () => {
    const onchainOnly = cloneProfile({
      methods: [
        {
          type: 'Onchain',
          label: 'BTC',
          network: 'Mainnet',
          address: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq',
        },
      ],
    })
    setupFixture(onchainOnly)
    const result = await discoverSatspathProfile(ALIAS, AMOUNT_SATS)
    expect(result).toEqual({ identityPin: IDENTITY_PIN, expiresAt: NOW + 300 })
    if (!result?.loadAdapter) throw new Error('expected loadAdapter')

    const adapter = await result.loadAdapter()
    vi.setSystemTime((NOW + 300) * 1000)

    await expect(result.loadAdapter()).rejects.toThrow(/expired/i)
    await expect(
      adapter.prepare({
        rail: 'onchain',
        alias: ALIAS,
        amountSats: AMOUNT_SATS,
        network: 'signet',
        identityPin: IDENTITY_PIN,
      }),
    ).rejects.toThrow(/expired/i)
    expect(chainState.instances).toHaveLength(1)
  })

  it('stops discovery when isCurrent becomes false before init, after init, after DNS, or after fetch', async () => {
    const { rawSigned } = setupFixture()

    // Cancelled before SDK init: does not initialize WASM or invoke resolvers.
    vi.resetModules()
    const fresh = await import('../../lib/satspathProfile')
    expect(await fresh.discoverSatspathProfile(ALIAS, AMOUNT_SATS, () => false)).toBeUndefined()
    expect(initWasmMock).not.toHaveBeenCalled()
    expect(bip353ResolveMock).not.toHaveBeenCalled()

    // Cancelled during SDK init: does not invoke DNS resolution.
    let active = true
    initWasmMock.mockImplementationOnce(async () => {
      active = false
    })
    expect(await fresh.discoverSatspathProfile(ALIAS, AMOUNT_SATS, () => active)).toBeUndefined()
    expect(initWasmMock).toHaveBeenCalledTimes(1)
    expect(bip353ResolveMock).not.toHaveBeenCalled()

    // Cancelled during DNS resolution: frees BIP-353 resolver and skips profile fetch.
    active = true
    const profile = cloneProfile()
    const hash = sha256Hex(canonicalJson(profile))
    bip353ResolveMock.mockImplementationOnce(async () => {
      active = false
      return makeDnsJson(hash)
    })
    expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS, () => active)).toBeUndefined()
    expect(bip353FreeMock).toHaveBeenCalledTimes(1)
    expect(chainResolveMock).not.toHaveBeenCalled()

    // Cancelled during profile fetch: frees ChainResolver and skips verification.
    active = true
    bip353ResolveMock.mockResolvedValueOnce(makeDnsJson(hash))
    chainResolveMock.mockImplementationOnce(async () => {
      active = false
      return rawSigned
    })
    verifySignedProfileMock.mockClear()
    expect(await discoverSatspathProfile(ALIAS, AMOUNT_SATS, () => active)).toBeUndefined()
    expect(chainFreeMock).toHaveBeenCalledTimes(1)
    expect(verifySignedProfileMock).not.toHaveBeenCalled()
  })

  it('attaches non-enumerable requestHostedInvoice only for exact canonical hosted lnProfile shapes', async () => {
    const hostedNonce = '0123456789abcdef0123456789abcdef'
    const lowerSig = VALID_SIG.toLowerCase()
    const makeHostedProfile = (alias: string, overrides: Record<string, unknown> = {}) => ({
      alias,
      identity_pubkey: IDENTITY_PIN.toLowerCase(),
      methods: [
        {
          bolt12: null,
          label: 'Arkade LNURL v1',
          lightning_address: alias,
          lnurl: null,
          receiver_pubkey: null,
          type: 'Lightning',
        },
      ],
      nonce: hostedNonce,
      pqc_required: false,
      revoked: false,
      sequence: 1,
      updated_at: NOW,
      ...overrides,
    })
    const makeHostedDns = (alias: string, hash: string) => {
      const [user, domain] = alias.split('@')
      return JSON.stringify({
        name: {
          user,
          domain,
          dns_name: `${user}.user._bitcoin-payment.${domain}`,
          display: `₿${alias}`,
        },
        bitcoin_uri: `bitcoin:?sp-profile-hash=${hash}`,
        dnssec_validated: true,
        ttl_seconds: 300,
        resolved_at: NOW,
        warnings: [],
      })
    }

    // The commitment also resolves from the separate Ark record.
    {
      const alias = 'alice@daemon.satspath.com'
      const profile = makeHostedProfile(alias)
      bip353ResolveMock.mockRejectedValueOnce(new Error('missing'))
      bip353ResolveMock.mockResolvedValueOnce(
        makeHostedDns('alice@daemon.ark.satspath.com', sha256Hex(canonicalJson(profile))),
      )
      chainResolveMock.mockResolvedValueOnce(JSON.stringify({ profile, signature: lowerSig }))
      const discovered = await discoverSatspathProfile(alias, AMOUNT_SATS)
      expect(typeof discovered?.requestHostedInvoice).toBe('function')
      expect(chainResolveMock).toHaveBeenLastCalledWith(alias)
    }

    for (const alias of ['alice@daemon.satspath.com', 'alice@satspath.com']) {
      const profile = makeHostedProfile(alias)
      const canonical = canonicalJson(profile)
      const hash = sha256Hex(canonical)
      bip353ResolveMock.mockResolvedValueOnce(makeHostedDns(alias, hash))
      chainResolveMock.mockResolvedValueOnce(JSON.stringify({ profile, signature: lowerSig }))

      const discovered = await discoverSatspathProfile(alias, AMOUNT_SATS)
      expect(discovered).toEqual({ identityPin: IDENTITY_PIN.toLowerCase(), expiresAt: NOW + 300 })
      expect(Object.keys(discovered ?? {})).toEqual(['identityPin', 'expiresAt'])
      expect(JSON.parse(JSON.stringify(discovered))).toEqual({
        identityPin: IDENTITY_PIN.toLowerCase(),
        expiresAt: NOW + 300,
      })
      expect(structuredClone(discovered)).toEqual({
        identityPin: IDENTITY_PIN.toLowerCase(),
        expiresAt: NOW + 300,
      })
      expect(Object.getOwnPropertyDescriptor(discovered!, 'requestHostedInvoice')).toMatchObject({
        enumerable: false,
        writable: false,
        configurable: false,
      })
      expect(typeof discovered?.requestHostedInvoice).toBe('function')
    }

    // Envelope hash (instead of canonical profile hash) must NOT attach requestHostedInvoice.
    {
      const alias = 'alice@daemon.satspath.com'
      const profile = makeHostedProfile(alias)
      const envHash = sha256Hex(makeEnvelopeJson(profile, lowerSig))
      bip353ResolveMock.mockResolvedValueOnce(makeHostedDns(alias, envHash))
      chainResolveMock.mockResolvedValueOnce(JSON.stringify({ profile, signature: lowerSig }))
      const discovered = await discoverSatspathProfile(alias, AMOUNT_SATS)
      expect(discovered).toEqual({ identityPin: IDENTITY_PIN.toLowerCase(), expiresAt: NOW + 300 })
      expect(discovered?.requestHostedInvoice).toBeUndefined()
    }

    // 3-field envelope with hybrid_signature, uppercase signature, legacy names, and extra profile fields must NOT attach.
    const rejectedCases: {
      alias: string
      profile?: Record<string, unknown>
      envelopeExtra?: Record<string, unknown>
      signature?: string
    }[] = [
      { alias: 'alice@daemon.satspath.com', envelopeExtra: { hybrid_signature: null } },
      { alias: 'alice@daemon.satspath.com', signature: lowerSig.toUpperCase() },
      { alias: 'chello@daemon.satspath.com' },
      { alias: 'chello@satspath.com' },
      { alias: 'mutinynet-ark@satspath.com' },
      { alias: 'signet-onchain@satspath.com' },
      { alias: 'alice@example.com' },
      {
        alias: 'alice@daemon.satspath.com',
        profile: makeHostedProfile('alice@daemon.satspath.com', { expires_at: NOW + 600 }),
      },
      { alias: 'alice@daemon.satspath.com', profile: makeHostedProfile('alice@daemon.satspath.com', { sequence: 0 }) },
    ]
    for (const tc of rejectedCases) {
      const profile = tc.profile ?? makeHostedProfile(tc.alias)
      const hash = sha256Hex(canonicalJson(profile))
      bip353ResolveMock.mockResolvedValueOnce(makeHostedDns(tc.alias, hash))
      chainResolveMock.mockResolvedValueOnce(
        JSON.stringify({ profile, signature: tc.signature ?? lowerSig, ...tc.envelopeExtra }),
      )
      const discovered = await discoverSatspathProfile(tc.alias, AMOUNT_SATS)
      expect(discovered?.requestHostedInvoice, tc.alias).toBeUndefined()
    }
  })

  it('captures the discovery amount in requestHostedInvoice and rejects changed amounts before fetching', async () => {
    const alias = 'alice@daemon.satspath.com'
    const lowerSig = VALID_SIG.toLowerCase()
    const profile = {
      alias,
      identity_pubkey: IDENTITY_PIN.toLowerCase(),
      methods: [
        {
          bolt12: null,
          label: 'Arkade LNURL v1',
          lightning_address: alias,
          lnurl: null,
          receiver_pubkey: null,
          type: 'Lightning',
        },
      ],
      nonce: '0123456789abcdef0123456789abcdef',
      pqc_required: false,
      revoked: false,
      sequence: 1,
      updated_at: NOW,
    }
    const hash = sha256Hex(canonicalJson(profile))
    bip353ResolveMock.mockResolvedValueOnce(
      JSON.stringify({
        name: {
          user: 'alice',
          domain: 'daemon.satspath.com',
          dns_name: 'alice.user._bitcoin-payment.daemon.satspath.com',
          display: `₿${alias}`,
        },
        bitcoin_uri: `bitcoin:?sp-profile-hash=${hash}`,
        dnssec_validated: true,
        ttl_seconds: 300,
        resolved_at: NOW,
        warnings: [],
      }),
    )
    chainResolveMock.mockResolvedValueOnce(JSON.stringify({ profile, signature: lowerSig }))

    const discovered = await discoverSatspathProfile(alias, AMOUNT_SATS)
    expect(discovered?.requestHostedInvoice).toBeTypeOf('function')

    for (const badAmount of [AMOUNT_SATS + 1, AMOUNT_SATS - 1, 0, -1, 1.5, Number.NaN]) {
      expect(
        await discovered!.requestHostedInvoice!({
          amountSats: badAmount,
          walletNetwork: 'bitcoin',
          operatorUrl: 'https://arkade.computer',
          requestInvoice: true,
        }),
      ).toEqual({ ok: false, code: 'amount_mismatch' })
    }
    expect(fetchSpy).not.toHaveBeenCalled()

    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 500 }))
    const matching = await discovered!.requestHostedInvoice!({
      amountSats: AMOUNT_SATS,
      walletNetwork: 'bitcoin',
      operatorUrl: 'https://arkade.computer',
      requestInvoice: true,
    })
    expect(matching).toEqual({ ok: false, code: 'resolution_failed' })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://daemon.satspath.com/api/aliases/invoice',
      expect.objectContaining({
        method: 'POST',
        mode: 'same-origin',
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'origin',
        cache: 'no-store',
      }),
    )
  })

  it('uses isolated hosted discovery on CompileError at the trusted origin without loadAdapter', async () => {
    vi.resetModules()
    const fresh = await import('../../lib/satspathProfile')
    const { isolatedVerification } = await import('../../lib/satspathWasm')
    vi.stubGlobal('location', { origin: 'https://daemon.satspath.com' })

    const makeHostedProfile = (alias: string) => ({
      alias,
      identity_pubkey: IDENTITY_PIN.toLowerCase(),
      methods: [
        {
          bolt12: null,
          label: 'Arkade LNURL v1',
          lightning_address: alias,
          lnurl: null,
          receiver_pubkey: null,
          type: 'Lightning',
        },
      ],
      nonce: '0123456789abcdef0123456789abcdef',
      pqc_required: false,
      revoked: false,
      sequence: 1,
      updated_at: NOW,
    })
    const makeHostedDns = (alias: string, hash: string) => {
      const [user, domain] = alias.split('@')
      return JSON.stringify({
        name: {
          user,
          domain,
          dns_name: `${user}.user._bitcoin-payment.${domain}`,
          display: `₿${alias}`,
        },
        bitcoin_uri: `bitcoin:?sp-profile-hash=${hash}`,
        dnssec_validated: true,
        ttl_seconds: 300,
        resolved_at: NOW,
        warnings: [],
      })
    }

    try {
      for (const alias of ['alice@daemon.satspath.com', 'alice@satspath.com']) {
        const [user, domain] = alias.split('@')
        const profile = makeHostedProfile(alias)
        const canonicalBytes = encoder.encode(canonicalJson(profile))
        const hash = sha256Hex(canonicalBytes)
        const rawSigned = JSON.stringify({ profile, signature: VALID_SIG.toLowerCase() })
        const profileUrl = `https://${domain}/.well-known/satspath/${user}`

        initWasmMock.mockRejectedValueOnce(new WebAssembly.CompileError('CSP'))
        vi.mocked(isolatedVerification).mockReset()
        vi.mocked(isolatedVerification)
          .mockResolvedValueOnce(makeHostedDns(alias, hash))
          .mockResolvedValueOnce(canonicalBytes)
        fetchSpy.mockResolvedValueOnce(
          new Response(rawSigned, {
            status: 200,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          }),
        )

        const discovered = await fresh.discoverSatspathProfile(alias, AMOUNT_SATS)
        expect(discovered).toEqual({ identityPin: IDENTITY_PIN.toLowerCase(), expiresAt: NOW + 300 })
        expect(Object.isFrozen(discovered)).toBe(true)
        expect(Object.keys(discovered ?? {})).toEqual(['identityPin', 'expiresAt'])
        expect(discovered?.loadAdapter).toBeUndefined()
        expect('loadAdapter' in discovered!).toBe(false)
        expect('receiverPin' in discovered!).toBe(false)
        expect(Object.getOwnPropertyDescriptor(discovered!, 'requestHostedInvoice')).toMatchObject({
          enumerable: false,
          writable: false,
          configurable: false,
        })
        expect(isolatedVerification).toHaveBeenNthCalledWith(1, 'alias', alias)
        expect(isolatedVerification).toHaveBeenNthCalledWith(2, 'verifiedProfileBytes', rawSigned)
        expect(fetchSpy).toHaveBeenLastCalledWith(
          profileUrl,
          expect.objectContaining({
            method: 'GET',
            credentials: 'omit',
            cache: 'no-store',
            referrerPolicy: 'no-referrer',
            redirect: 'error',
            headers: { Accept: 'application/json' },
          }),
        )

        const callsBefore = fetchSpy.mock.calls.length
        expect(
          await discovered!.requestHostedInvoice!({
            amountSats: AMOUNT_SATS + 1,
            walletNetwork: 'bitcoin',
            operatorUrl: 'https://arkade.computer',
            requestInvoice: true,
          }),
        ).toEqual({ ok: false, code: 'amount_mismatch' })
        expect(fetchSpy).toHaveBeenCalledTimes(callsBefore)
      }
      expect(bip353ResolveMock).not.toHaveBeenCalled()
      expect(chainResolveMock).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('skips document WASM on iOS at daemon.satspath.com only for eligible hosted aliases', async () => {
    vi.resetModules()
    const fresh = await import('../../lib/satspathProfile')
    const { isolatedVerification } = await import('../../lib/satspathWasm')
    vi.stubGlobal('location', { origin: 'https://daemon.satspath.com' })
    const ua = vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('iPhone')

    const alias = 'alice@daemon.satspath.com'
    const profile = {
      alias,
      identity_pubkey: IDENTITY_PIN.toLowerCase(),
      methods: [
        {
          bolt12: null,
          label: 'Arkade LNURL v1',
          lightning_address: alias,
          lnurl: null,
          receiver_pubkey: null,
          type: 'Lightning',
        },
      ],
      nonce: '0123456789abcdef0123456789abcdef',
      pqc_required: false,
      revoked: false,
      sequence: 1,
      updated_at: NOW,
    }
    const canonicalBytes = encoder.encode(canonicalJson(profile))
    const hash = sha256Hex(canonicalBytes)
    const rawSigned = JSON.stringify({ profile, signature: VALID_SIG.toLowerCase() })

    try {
      vi.mocked(isolatedVerification).mockReset()
      vi.mocked(isolatedVerification)
        .mockResolvedValueOnce(
          JSON.stringify({
            name: {
              user: 'alice',
              domain: 'daemon.satspath.com',
              dns_name: 'alice.user._bitcoin-payment.daemon.satspath.com',
              display: `₿${alias}`,
            },
            bitcoin_uri: `bitcoin:?sp-profile-hash=${hash}`,
            dnssec_validated: true,
            ttl_seconds: 300,
            resolved_at: NOW,
            warnings: [],
          }),
        )
        .mockResolvedValueOnce(canonicalBytes)
      fetchSpy.mockResolvedValueOnce(
        new Response(rawSigned, { status: 200, headers: { 'content-type': 'application/json' } }),
      )

      const discovered = await fresh.discoverSatspathProfile(alias, AMOUNT_SATS)
      expect(discovered).toEqual({ identityPin: IDENTITY_PIN.toLowerCase(), expiresAt: NOW + 300 })
      expect(discovered?.loadAdapter).toBeUndefined()
      expect(discovered?.requestHostedInvoice).toBeTypeOf('function')
      expect(initWasmMock).not.toHaveBeenCalled()
      expect(isolatedVerification).toHaveBeenNthCalledWith(1, 'alias', alias)
      expect(isolatedVerification).toHaveBeenNthCalledWith(2, 'verifiedProfileBytes', rawSigned)

      // Non-hosted alias must not take the isolated fallback even on iOS CompileError.
      vi.mocked(isolatedVerification).mockReset()
      initWasmMock.mockRejectedValueOnce(new WebAssembly.CompileError('CSP'))
      expect(await fresh.discoverSatspathProfile(ALIAS, AMOUNT_SATS)).toBeUndefined()
      expect(initWasmMock).toHaveBeenCalledTimes(1)
      expect(isolatedVerification).not.toHaveBeenCalled()
    } finally {
      ua.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('rejects untrusted origins, legacy aliases, malformed DNS, oversized/timed-out fetches, and bad signatures in isolated fallback', async () => {
    vi.resetModules()
    const fresh = await import('../../lib/satspathProfile')
    const { isolatedVerification } = await import('../../lib/satspathWasm')

    const alias = 'alice@daemon.satspath.com'
    const lowerSig = VALID_SIG.toLowerCase()
    const makeHostedProfile = (targetAlias: string, overrides: Record<string, unknown> = {}) => ({
      alias: targetAlias,
      identity_pubkey: IDENTITY_PIN.toLowerCase(),
      methods: [
        {
          bolt12: null,
          label: 'Arkade LNURL v1',
          lightning_address: targetAlias,
          lnurl: null,
          receiver_pubkey: null,
          type: 'Lightning',
        },
      ],
      nonce: '0123456789abcdef0123456789abcdef',
      pqc_required: false,
      revoked: false,
      sequence: 1,
      updated_at: NOW,
      ...overrides,
    })
    const makeHostedDns = (targetAlias: string, hash: string, overrides: Record<string, unknown> = {}) => {
      const [user, domain] = targetAlias.split('@')
      return JSON.stringify({
        name: {
          user,
          domain,
          dns_name: `${user}.user._bitcoin-payment.${domain}`,
          display: `₿${targetAlias}`,
        },
        bitcoin_uri: `bitcoin:?sp-profile-hash=${hash}`,
        dnssec_validated: true,
        ttl_seconds: 300,
        resolved_at: NOW,
        warnings: [],
        ...overrides,
      })
    }

    // Untrusted document origin must not use isolated fallback.
    vi.stubGlobal('location', { origin: 'https://evil.example' })
    try {
      vi.mocked(isolatedVerification).mockReset()
      initWasmMock.mockRejectedValueOnce(new WebAssembly.CompileError('CSP'))
      expect(await fresh.discoverSatspathProfile(alias, AMOUNT_SATS)).toBeUndefined()
      expect(isolatedVerification).not.toHaveBeenCalled()
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }

    vi.stubGlobal('location', { origin: 'https://daemon.satspath.com' })
    try {
      // Non-CompileError never enters fallback.
      vi.mocked(isolatedVerification).mockReset()
      initWasmMock.mockRejectedValueOnce(new Error('network'))
      expect(await fresh.discoverSatspathProfile(alias, AMOUNT_SATS)).toBeUndefined()
      expect(isolatedVerification).not.toHaveBeenCalled()

      // Legacy special names and non-managed domains never enter fallback.
      for (const disallowed of [
        'chello@daemon.satspath.com',
        'chello@satspath.com',
        'mutinynet-ark@satspath.com',
        'signet-onchain@satspath.com',
        'alice@example.com',
      ]) {
        vi.mocked(isolatedVerification).mockReset()
        initWasmMock.mockRejectedValueOnce(new WebAssembly.CompileError('CSP'))
        expect(await fresh.discoverSatspathProfile(disallowed, AMOUNT_SATS), disallowed).toBeUndefined()
        expect(isolatedVerification).not.toHaveBeenCalled()
        expect(fetchSpy).not.toHaveBeenCalled()
      }

      const profile = makeHostedProfile(alias)
      const canonicalBytes = encoder.encode(canonicalJson(profile))
      const hash = sha256Hex(canonicalBytes)
      const rawSigned = JSON.stringify({ profile, signature: lowerSig })

      // Malformed / unsigned / stale DNS rejects before fetching profile or calling verifiedProfileBytes.
      for (const badDns of [
        'not-json',
        makeHostedDns(alias, hash, { dnssec_validated: false }),
        makeHostedDns(alias, hash, { ttl_seconds: 0 }),
        makeHostedDns(alias, hash, { warnings: ['bad'] }),
        makeHostedDns(alias, hash, { bitcoin_uri: 'bitcoin:?ark=ark1foo' }),
        makeHostedDns(alias, hash, { bitcoin_uri: `bitcoin:?amount=0.00002501&sp-profile-hash=${hash}` }),
      ]) {
        vi.mocked(isolatedVerification).mockReset()
        fetchSpy.mockClear()
        initWasmMock.mockRejectedValueOnce(new WebAssembly.CompileError('CSP'))
        vi.mocked(isolatedVerification).mockResolvedValueOnce(badDns)
        expect(await fresh.discoverSatspathProfile(alias, AMOUNT_SATS), badDns).toBeUndefined()
        expect(fetchSpy).not.toHaveBeenCalled()
        expect(isolatedVerification).toHaveBeenCalledTimes(1)
      }

      // Bad HTTP responses (non-200, wrong content-type, redirected, oversized content-length, oversized stream, invalid UTF-8).
      const oversizedStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(4096).fill(0x20))
          controller.enqueue(new Uint8Array(4097).fill(0x20))
          controller.close()
        },
      })
      const badResponses: Response[] = [
        new Response(rawSigned, { status: 404, headers: { 'content-type': 'application/json' } }),
        new Response(rawSigned, { status: 200, headers: { 'content-type': 'text/plain' } }),
        new Response(rawSigned, {
          status: 200,
          headers: { 'content-type': 'application/json', 'content-length': '8193' },
        }),
        new Response(oversizedStream, { status: 200, headers: { 'content-type': 'application/json' } }),
        new Response(new Uint8Array([0xff, 0xfe]), { status: 200, headers: { 'content-type': 'application/json' } }),
        new Response('', { status: 200, headers: { 'content-type': 'application/json' } }),
      ]
      for (const badResponse of badResponses) {
        vi.mocked(isolatedVerification).mockReset()
        initWasmMock.mockRejectedValueOnce(new WebAssembly.CompileError('CSP'))
        vi.mocked(isolatedVerification).mockResolvedValueOnce(makeHostedDns(alias, hash))
        fetchSpy.mockResolvedValueOnce(badResponse)
        expect(await fresh.discoverSatspathProfile(alias, AMOUNT_SATS)).toBeUndefined()
        expect(isolatedVerification).toHaveBeenCalledTimes(1)
      }

      // Redirected response is rejected.
      vi.mocked(isolatedVerification).mockReset()
      initWasmMock.mockRejectedValueOnce(new WebAssembly.CompileError('CSP'))
      vi.mocked(isolatedVerification).mockResolvedValueOnce(makeHostedDns(alias, hash))
      const redirectedResp = new Response(rawSigned, { status: 200, headers: { 'content-type': 'application/json' } })
      Object.defineProperty(redirectedResp, 'redirected', { value: true })
      fetchSpy.mockResolvedValueOnce(redirectedResp)
      expect(await fresh.discoverSatspathProfile(alias, AMOUNT_SATS)).toBeUndefined()
      expect(isolatedVerification).toHaveBeenCalledTimes(1)

      // Hung fetch times out at the 10s deadline.
      vi.mocked(isolatedVerification).mockReset()
      initWasmMock.mockRejectedValueOnce(new WebAssembly.CompileError('CSP'))
      vi.mocked(isolatedVerification).mockResolvedValueOnce(makeHostedDns(alias, hash))
      fetchSpy.mockImplementationOnce(() => new Promise(() => {}))
      const timeoutPromise = fresh.discoverSatspathProfile(alias, AMOUNT_SATS)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(await timeoutPromise).toBeUndefined()
      expect(isolatedVerification).toHaveBeenCalledTimes(1)

      // Non-hosted shapes, 3-field envelope, uppercase signature, revoked profile reject before verifiedProfileBytes.
      const rejectedPayloads = [
        JSON.stringify({ profile, signature: lowerSig, hybrid_signature: null }),
        JSON.stringify({ profile, signature: lowerSig.toUpperCase() }),
        JSON.stringify({ profile: makeHostedProfile(alias, { expires_at: NOW + 600 }), signature: lowerSig }),
        JSON.stringify({ profile: makeHostedProfile(alias, { revoked: true }), signature: lowerSig }),
        JSON.stringify({
          profile: makeHostedProfile(alias, {
            methods: [{ type: 'Lightning', label: 'Std', lightning_address: alias, receiver_pubkey: RECEIVER_PIN }],
          }),
          signature: lowerSig,
        }),
      ]
      for (const payload of rejectedPayloads) {
        vi.mocked(isolatedVerification).mockReset()
        initWasmMock.mockRejectedValueOnce(new WebAssembly.CompileError('CSP'))
        vi.mocked(isolatedVerification).mockResolvedValueOnce(makeHostedDns(alias, hash))
        fetchSpy.mockResolvedValueOnce(
          new Response(payload, { status: 200, headers: { 'content-type': 'application/json' } }),
        )
        expect(await fresh.discoverSatspathProfile(alias, AMOUNT_SATS), payload).toBeUndefined()
        expect(isolatedVerification).toHaveBeenCalledTimes(1)
      }

      // Worker signature failure, non-Uint8Array reply, empty reply, wrong hash, and envelope-only hash all fail closed.
      const envHash = sha256Hex(makeEnvelopeJson(profile, lowerSig))
      const workerFailures: { dnsHash: string; setup: () => void }[] = [
        {
          dnsHash: hash,
          setup: () => vi.mocked(isolatedVerification).mockRejectedValueOnce(new Error('bad sig')),
        },
        {
          dnsHash: hash,
          setup: () => vi.mocked(isolatedVerification).mockResolvedValueOnce(false),
        },
        {
          dnsHash: hash,
          setup: () => vi.mocked(isolatedVerification).mockResolvedValueOnce(new Uint8Array()),
        },
        {
          dnsHash: '0'.repeat(64),
          setup: () => vi.mocked(isolatedVerification).mockResolvedValueOnce(canonicalBytes),
        },
        {
          dnsHash: envHash,
          setup: () => vi.mocked(isolatedVerification).mockResolvedValueOnce(canonicalBytes),
        },
      ]
      for (const tc of workerFailures) {
        vi.mocked(isolatedVerification).mockReset()
        initWasmMock.mockRejectedValueOnce(new WebAssembly.CompileError('CSP'))
        vi.mocked(isolatedVerification).mockResolvedValueOnce(makeHostedDns(alias, tc.dnsHash))
        tc.setup()
        fetchSpy.mockResolvedValueOnce(
          new Response(rawSigned, { status: 200, headers: { 'content-type': 'application/json' } }),
        )
        expect(await fresh.discoverSatspathProfile(alias, AMOUNT_SATS)).toBeUndefined()
      }
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
