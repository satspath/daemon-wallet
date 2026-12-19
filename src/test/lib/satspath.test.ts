import { beforeEach, describe, expect, it, vi } from 'vitest'

const { initWasmMock, sdkDefaultMock, createWalletAdapterMock, adapterPrepareMock } = vi.hoisted(() => ({
  initWasmMock: vi.fn(async () => undefined),
  sdkDefaultMock: vi.fn(async () => undefined),
  createWalletAdapterMock: vi.fn(),
  adapterPrepareMock: vi.fn(),
}))

vi.mock('../../lib/satspathWasm', () => ({
  initSatsPathWasm: initWasmMock,
}))

vi.mock('@satspath/wasm/signed-profile', () => ({
  default: sdkDefaultMock,
  Bip353Resolver: class {},
  ChainResolver: class {},
  inspect_wallet_receivers: vi.fn(),
}))

vi.mock('@satspath/wasm/wallet', () => ({
  createWalletAdapter: createWalletAdapterMock,
}))

import {
  canonicalizeSatspathAlias,
  expectedSatspathResponseNetwork,
  isValidOnchainAddressForNetwork,
  loadSatspathAdapter,
  normalizeIdentityPin,
  parseStrictOnchainPaymentUri,
  parseWholeSats,
  resolveSatspathOnchain,
  SATSPATH_MAX_SATS,
  scheduleProofExpiry,
  validateSatspathBinding,
  verifySatspathHandoff,
  walletToSatspathNetwork,
  type SatspathAdapterLike,
  type SatspathVerification,
} from '../../lib/satspath'

const NOW = 1_750_000_000
const MAINNET_ADDR = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'
const TESTNET_ADDR = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'
const REGTEST_ADDR = 'bcrt1qv9zftxjdep9x3sq85aguvd3d4n7dj4ytnf4ez7'
const REGTEST_OTHER = 'bcrt1pq6gt72nxevsxk5fwl3h2sx56jeah6qfzh98mksxyakkg5l0q65gsa27khh'
const AMBIGUOUS_LEGACY_ADDR = 'mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn'
const PIN_A = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
const PIN_B = '03c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5'
const OPERATOR_URL = 'https://operator.example'

const dnssecHandoff = (overrides: Record<string, unknown> = {}) => ({
  alias: '₿alex@example.com',
  amount_sats: 21_000,
  network: 'bitcoin',
  rail: 'onchain',
  payment_uri: `bitcoin:${MAINNET_ADDR}?amount=0.00021000`,
  proof: {
    source: 'dnssec',
    dns_name: 'alex.user._bitcoin-payment.example.com',
    expires_at: NOW + 300,
  },
  ...overrides,
})

const profileHandoff = (overrides: Record<string, unknown> = {}) => ({
  alias: 'alex@example.com',
  amount_sats: 21_000,
  network: 'regtest',
  rail: 'onchain',
  payment_uri: `bitcoin:${REGTEST_ADDR}?amount=0.00021000`,
  proof: {
    source: 'signed_profile',
    identity_pubkey: PIN_A,
    expires_at: NOW + 300,
  },
  ...overrides,
})

const validBinding = (overrides: Partial<SatspathVerification> = {}): SatspathVerification => ({
  alias: 'alex@example.com',
  displayAlias: '₿alex@example.com',
  address: REGTEST_ADDR,
  amountSats: 21_000,
  network: 'regtest',
  proofSource: 'dnssec',
  proofSubject: 'alex.user._bitcoin-payment.example.com',
  expiresAt: NOW + 300,
  verifiedAt: NOW,
  operatorUrl: OPERATOR_URL,
  ...overrides,
})

describe('SatsPath network and input validation', () => {
  it('maps supported wallet networks strictly and rejects unsupported ones', () => {
    expect(walletToSatspathNetwork('bitcoin')).toBe('mainnet')
    expect(walletToSatspathNetwork('testnet')).toBe('testnet')
    expect(walletToSatspathNetwork('signet')).toBe('signet')
    expect(walletToSatspathNetwork('regtest')).toBe('regtest')
    expect(expectedSatspathResponseNetwork('mainnet')).toBe('bitcoin')

    for (const unsupported of ['mutinynet', 'testnet4', 'mainnet', '', undefined, 'unknown']) {
      expect(walletToSatspathNetwork(unsupported)).toBeNull()
    }
  })

  it('canonicalizes valid aliases and rejects malformed inputs', () => {
    expect(canonicalizeSatspathAlias('  Alex@Example.COM  ')).toBe('alex@example.com')
    expect(canonicalizeSatspathAlias('₿alex@example.com.')).toBe('alex@example.com')
    expect(canonicalizeSatspathAlias('alex.b+1_2-3@sub.example.com')).toBe('alex.b+1_2-3@sub.example.com')

    for (const bad of [
      '',
      'alex',
      'alex@',
      '@example.com',
      'a@b@example.com',
      'alex@localhost',
      'alex bob@example.com',
      'alex@exa_mple.com',
      'alex@-example.com',
      '.alex@example.com',
      'alex..b@example.com',
      'álëx@example.com',
      '₿₿alex@example.com',
    ]) {
      expect(canonicalizeSatspathAlias(bad)).toBeNull()
    }
  })

  it('parses strictly positive whole sats within supply bounds', () => {
    expect(parseWholeSats('1')).toBe(1)
    expect(parseWholeSats(' 21000 ')).toBe(21_000)
    expect(parseWholeSats(String(SATSPATH_MAX_SATS))).toBe(SATSPATH_MAX_SATS)

    for (const bad of ['', '0', '-1', '+10', '1.5', '1.0', '1e3', '1,000', String(SATSPATH_MAX_SATS + 1), 'abc']) {
      expect(parseWholeSats(bad)).toBeNull()
    }
  })

  it('accepts only optional 33-byte compressed hex identity pins', () => {
    expect(normalizeIdentityPin(undefined)).toEqual({ ok: true, value: undefined })
    expect(normalizeIdentityPin('   ')).toEqual({ ok: true, value: undefined })
    expect(normalizeIdentityPin(PIN_A.toUpperCase())).toEqual({ ok: true, value: PIN_A })

    for (const bad of [PIN_A.slice(2), `04${PIN_A.slice(2)}${PIN_A.slice(2)}`, 'nsec1abc', '02zzzz']) {
      expect(normalizeIdentityPin(bad)).toEqual({ ok: false })
    }
  })
})

describe('parseStrictOnchainPaymentUri', () => {
  it('accepts exact single-amount on-chain BIP-21 URIs for the active network', () => {
    expect(parseStrictOnchainPaymentUri(`bitcoin:${MAINNET_ADDR}?amount=0.00021000`, 21_000, 'bitcoin')).toBe(
      MAINNET_ADDR,
    )
    expect(parseStrictOnchainPaymentUri(`bitcoin:${TESTNET_ADDR}?amount=0.00021`, 21_000, 'testnet')).toBe(TESTNET_ADDR)
    expect(parseStrictOnchainPaymentUri(`bitcoin:${TESTNET_ADDR}?amount=0.00021000`, 21_000, 'signet')).toBe(
      TESTNET_ADDR,
    )
    expect(parseStrictOnchainPaymentUri(`bitcoin:${REGTEST_ADDR}?amount=0.00021000`, 21_000, 'regtest')).toBe(
      REGTEST_ADDR,
    )
  })

  it('rejects wrong networks, ambiguous legacy addresses, wrong amounts, and extra-rail URIs', () => {
    expect(isValidOnchainAddressForNetwork(AMBIGUOUS_LEGACY_ADDR, 'testnet')).toBe(false)
    expect(isValidOnchainAddressForNetwork(AMBIGUOUS_LEGACY_ADDR, 'regtest')).toBe(false)

    const cases: [string, number, 'bitcoin' | 'testnet' | 'signet' | 'regtest'][] = [
      [`bitcoin:${REGTEST_ADDR}?amount=0.00021000`, 21_000, 'bitcoin'],
      [`bitcoin:${MAINNET_ADDR}?amount=0.00021000`, 21_000, 'regtest'],
      [`bitcoin:${TESTNET_ADDR}?amount=0.00021000`, 21_000, 'bitcoin'],
      [`bitcoin:${AMBIGUOUS_LEGACY_ADDR}?amount=0.00021000`, 21_000, 'testnet'],
      [`bitcoin:${AMBIGUOUS_LEGACY_ADDR}?amount=0.00021000`, 21_000, 'regtest'],
      [`bitcoin:${MAINNET_ADDR}?amount=0.00021001`, 21_000, 'bitcoin'],
      [`bitcoin:${MAINNET_ADDR}`, 21_000, 'bitcoin'],
      [`bitcoin:${MAINNET_ADDR}?amount=0.00021000&ark=ark1foo`, 21_000, 'bitcoin'],
      [`bitcoin:${MAINNET_ADDR}?amount=0.00021000&lightning=lnbc1foo`, 21_000, 'bitcoin'],
      [`bitcoin:${MAINNET_ADDR}?amount=0.00021000&sp=sp1foo`, 21_000, 'bitcoin'],
      [`bitcoin:${MAINNET_ADDR}?amount=0.00021000&assetid=abc`, 21_000, 'bitcoin'],
      [`bitcoin:${MAINNET_ADDR}?amount=0.00021000&label=hi`, 21_000, 'bitcoin'],
      [`bitcoin:${MAINNET_ADDR}?amount=0.00021000&amount=0.00021000`, 21_000, 'bitcoin'],
      [`bitcoin:${MAINNET_ADDR}?amount=0.00021000#frag`, 21_000, 'bitcoin'],
      [`bitcoin:${MAINNET_ADDR}?%61mount=0.00021000`, 21_000, 'bitcoin'],
      [`lightning:lnbc1foo`, 21_000, 'bitcoin'],
      [`bitcoin://user@${MAINNET_ADDR}?amount=0.00021000`, 21_000, 'bitcoin'],
      [`bitcoin:${MAINNET_ADDR}?amount=0.000210000`, 21_000, 'bitcoin'],
    ]

    for (const [uri, amount, network] of cases) {
      expect(parseStrictOnchainPaymentUri(uri, amount, network), uri).toBeNull()
    }
  })
})

describe('verifySatspathHandoff', () => {
  it('accepts valid DNSSEC mainnet->bitcoin handoffs with trailing dot DNS name', () => {
    const result = verifySatspathHandoff(
      dnssecHandoff({
        proof: {
          source: 'dnssec',
          dns_name: 'ALEX.user._bitcoin-payment.EXAMPLE.com.',
          expires_at: NOW + 60,
        },
      }),
      {
        canonicalAlias: 'alex@example.com',
        amountSats: 21_000,
        walletNetwork: 'bitcoin',
        identityPin: undefined,
        operatorUrl: OPERATOR_URL,
      },
      NOW,
    )

    expect(result).toEqual({
      ok: true,
      verification: {
        alias: 'alex@example.com',
        displayAlias: '₿alex@example.com',
        address: MAINNET_ADDR,
        amountSats: 21_000,
        network: 'bitcoin',
        proofSource: 'dnssec',
        proofSubject: 'alex.user._bitcoin-payment.example.com',
        expiresAt: NOW + 60,
        verifiedAt: NOW,
        operatorUrl: OPERATOR_URL,
      },
    })
  })

  it('accepts valid pinned signed profile handoffs with finite or null expiry', () => {
    for (const expires_at of [NOW + 60, null]) {
      const result = verifySatspathHandoff(
        profileHandoff({
          proof: { source: 'signed_profile', identity_pubkey: PIN_A.toUpperCase(), expires_at },
        }),
        {
          canonicalAlias: 'alex@example.com',
          amountSats: 21_000,
          walletNetwork: 'regtest',
          identityPin: PIN_A,
          operatorUrl: OPERATOR_URL,
        },
        NOW,
      )
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.verification.proofSource).toBe('signed_profile')
        expect(result.verification.proofSubject).toBe(PIN_A)
        expect(result.verification.expiresAt).toBe(expires_at)
      }
    }
  })

  it('fails closed on mismatched fields, extra properties, wrong proof source, and expired proofs', () => {
    const dnsExpected = {
      canonicalAlias: 'alex@example.com',
      amountSats: 21_000,
      walletNetwork: 'bitcoin' as const,
      identityPin: undefined,
      operatorUrl: OPERATOR_URL,
    }
    expect(verifySatspathHandoff(dnssecHandoff({ alias: 'bob@example.com' }), dnsExpected, NOW)).toEqual({
      ok: false,
      code: 'verification_failed',
    })
    expect(verifySatspathHandoff(dnssecHandoff({ amount_sats: 21_001 }), dnsExpected, NOW)).toEqual({
      ok: false,
      code: 'amount_mismatch',
    })
    expect(verifySatspathHandoff(dnssecHandoff({ rail: 'lightning' }), dnsExpected, NOW)).toEqual({
      ok: false,
      code: 'method_mismatch',
    })
    expect(verifySatspathHandoff(dnssecHandoff({ network: 'testnet' }), dnsExpected, NOW)).toEqual({
      ok: false,
      code: 'network_mismatch',
    })
    expect(verifySatspathHandoff({ ...dnssecHandoff(), extra: true }, dnsExpected, NOW)).toEqual({
      ok: false,
      code: 'verification_failed',
    })
    expect(
      verifySatspathHandoff(
        dnssecHandoff({
          proof: { source: 'dnssec', dns_name: 'bob.user._bitcoin-payment.example.com', expires_at: NOW + 60 },
        }),
        dnsExpected,
        NOW,
      ),
    ).toEqual({ ok: false, code: 'verification_failed' })
    expect(
      verifySatspathHandoff(
        dnssecHandoff({
          proof: { source: 'dnssec', dns_name: 'alex.user._bitcoin-payment.example.com', expires_at: NOW },
        }),
        dnsExpected,
        NOW,
      ),
    ).toEqual({ ok: false, code: 'expired_proof' })
    expect(
      verifySatspathHandoff(
        dnssecHandoff({
          proof: { source: 'signed_profile', identity_pubkey: PIN_A, expires_at: NOW + 60 },
        }),
        dnsExpected,
        NOW,
      ),
    ).toEqual({ ok: false, code: 'verification_failed' })
    expect(
      verifySatspathHandoff(
        profileHandoff({
          proof: { source: 'signed_profile', identity_pubkey: PIN_B, expires_at: NOW + 60 },
        }),
        {
          canonicalAlias: 'alex@example.com',
          amountSats: 21_000,
          walletNetwork: 'regtest',
          identityPin: PIN_A,
          operatorUrl: OPERATOR_URL,
        },
        NOW,
      ),
    ).toEqual({ ok: false, code: 'verification_failed' })
  })
})

describe('loadSatspathAdapter and resolveSatspathOnchain', () => {
  beforeEach(() => {
    initWasmMock.mockClear()
    sdkDefaultMock.mockClear()
    createWalletAdapterMock.mockReset()
    adapterPrepareMock.mockReset()
  })

  it('initializes WASM via initSatsPathWasm before creating the adapter', async () => {
    const order: string[] = []
    initWasmMock.mockImplementationOnce(async () => {
      order.push('initSatsPathWasm')
    })
    createWalletAdapterMock.mockImplementationOnce(() => {
      order.push('createWalletAdapter')
      return { prepare: adapterPrepareMock }
    })

    const adapter = await loadSatspathAdapter()
    expect(order).toEqual(['initSatsPathWasm', 'createWalletAdapter'])
    expect(sdkDefaultMock).not.toHaveBeenCalled()
    expect(adapter).toBeDefined()
  })

  it('calls adapter.prepare without identityPin key for DNSSEC and with identityPin for signed profile', async () => {
    const prepare = vi.fn<SatspathAdapterLike['prepare']>(async (req) =>
      'identityPin' in req ? profileHandoff() : dnssecHandoff(),
    )
    const load = vi.fn(async () => ({ prepare }))

    const dnsRes = await resolveSatspathOnchain(
      {
        alias: 'alex@example.com',
        amountSatsText: '21000',
        walletNetwork: 'bitcoin',
        operatorUrl: OPERATOR_URL,
        onchainAllowed: true,
        nowSec: NOW,
      },
      load,
    )
    expect(dnsRes.ok).toBe(true)
    expect(prepare).toHaveBeenLastCalledWith({
      rail: 'onchain',
      alias: 'alex@example.com',
      amountSats: 21_000,
      network: 'mainnet',
    })
    expect('identityPin' in prepare.mock.calls[0][0]).toBe(false)

    const profileRes = await resolveSatspathOnchain(
      {
        alias: 'Alex@Example.com',
        amountSatsText: '21000',
        identityPin: PIN_A.toUpperCase(),
        walletNetwork: 'regtest',
        operatorUrl: OPERATOR_URL,
        onchainAllowed: true,
        nowSec: NOW,
      },
      load,
    )
    expect(profileRes.ok).toBe(true)
    expect(prepare).toHaveBeenLastCalledWith({
      rail: 'onchain',
      alias: 'alex@example.com',
      amountSats: 21_000,
      network: 'regtest',
      identityPin: PIN_A,
    })
  })

  it('fails closed without loading the SDK on unsupported network or disallowed on-chain sends', async () => {
    const load = vi.fn(async () => ({ prepare: vi.fn() }))

    expect(
      await resolveSatspathOnchain(
        {
          alias: 'alex@example.com',
          amountSatsText: '21000',
          walletNetwork: 'mutinynet',
          operatorUrl: OPERATOR_URL,
          onchainAllowed: true,
        },
        load,
      ),
    ).toEqual({ ok: false, code: 'unsupported_network' })

    expect(
      await resolveSatspathOnchain(
        {
          alias: 'alex@example.com',
          amountSatsText: '21000',
          walletNetwork: 'regtest',
          operatorUrl: OPERATOR_URL,
          onchainAllowed: false,
        },
        load,
      ),
    ).toEqual({ ok: false, code: 'onchain_not_allowed' })

    expect(load).not.toHaveBeenCalled()
  })

  it('returns neutral error codes without leaking aliases, pins, or raw SDK errors', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    const res = await resolveSatspathOnchain(
      {
        alias: 'secret-alex@example.com',
        amountSatsText: '21000',
        identityPin: PIN_A,
        walletNetwork: 'regtest',
        operatorUrl: OPERATOR_URL,
        onchainAllowed: true,
      },
      async () => ({
        prepare: async () => {
          throw new Error(`boom secret-alex@example.com ${PIN_A}`)
        },
      }),
    )

    expect(res).toEqual({ ok: false, code: 'resolution_failed' })
    expect(consoleErrorSpy).not.toHaveBeenCalled()
    expect(consoleLogSpy).not.toHaveBeenCalled()
    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })
})

describe('validateSatspathBinding', () => {
  it('accepts exact binding and rejects expiry, network/provider switches, edits, and non-onchain state', () => {
    const binding = validBinding()
    const okCtx = { address: REGTEST_ADDR, satoshis: 21_000, network: 'regtest', operatorUrl: OPERATOR_URL }

    expect(validateSatspathBinding(binding, okCtx, NOW)).toBeNull()
    expect(validateSatspathBinding(binding, okCtx, NOW + 300)).toBe('expired_proof')
    expect(validateSatspathBinding(binding, { ...okCtx, network: 'bitcoin' }, NOW)).toBe('network_mismatch')
    expect(validateSatspathBinding(binding, { ...okCtx, operatorUrl: 'https://other.example' }, NOW)).toBe(
      'provider_mismatch',
    )
    expect(validateSatspathBinding(binding, { ...okCtx, address: REGTEST_OTHER }, NOW)).toBe('address_mismatch')
    expect(validateSatspathBinding(binding, { ...okCtx, satoshis: 20_500 }, NOW)).toBe('amount_mismatch')
    expect(validateSatspathBinding(binding, { ...okCtx, hasNonOnchainTarget: true }, NOW)).toBe('method_mismatch')
    expect(validateSatspathBinding(binding, { ...okCtx, isAssetSend: true }, NOW)).toBe('method_mismatch')
    expect(validateSatspathBinding(binding, { ...okCtx, hasAppIntent: true }, NOW)).toBe('method_mismatch')
  })
})

describe('scheduleProofExpiry', () => {
  it('chains timeouts past the 32-bit cap and respects cleanup', async () => {
    vi.useFakeTimers()
    try {
      const onExpire = vi.fn()
      const thirtyDaysSec = 30 * 86_400
      const expiresAt = Math.floor(Date.now() / 1000) + thirtyDaysSec
      const cancel = scheduleProofExpiry(expiresAt, onExpire)

      await vi.advanceTimersByTimeAsync(2_147_483_647)
      expect(onExpire).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(thirtyDaysSec * 1000 - 2_147_483_647 + 1_000)
      expect(onExpire).toHaveBeenCalledTimes(1)
      cancel()

      const cancelled = vi.fn()
      const stop = scheduleProofExpiry(Math.floor(Date.now() / 1000) + 60, cancelled)
      stop()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(cancelled).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})
