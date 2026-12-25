import { beforeEach, describe, expect, it, vi } from 'vitest'

const { initWasmMock, sdkDefaultMock, createWalletAdapterMock, adapterPrepareMock } = vi.hoisted(() => ({
  initWasmMock: vi.fn(async () => undefined),
  sdkDefaultMock: vi.fn(async () => undefined),
  createWalletAdapterMock: vi.fn(),
  adapterPrepareMock: vi.fn(),
}))

vi.mock('../../lib/satspathWasm', () => ({
  initSatsPathWasm: initWasmMock,
  isolatedVerification: vi.fn(),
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
  arkRecordAlias,
  btcRecordAlias,
  canonicalizeSatspathAlias,
  legacyArkRecordAlias,
  expectedSatspathResponseNetwork,
  isValidOnchainAddressForNetwork,
  loadSatspathAdapter,
  matchesArkOperator,
  normalizeIdentityPin,
  parseStrictOnchainPaymentUri,
  parseWholeSats,
  resolveSatspath,
  resolveSatspathOnchain,
  SATSPATH_MAX_SATS,
  scheduleProofExpiry,
  validateSatspathBinding,
  verifySatspathHandoff,
  walletToSatspathNetwork,
  type SatspathAdapterLike,
  type SatspathVerification,
  type SatspathWalletNetwork,
} from '../../lib/satspath'

import lightning from '../fixtures/sdk-signed-lightning.json'
import {
  arkHandoff,
  arkDestination,
  mainnetArkDestination,
  mainnetArkHandoff,
  operatorPin,
  aspOrigin,
  lnHandoff,
  lnQuote,
} from '../fixtures/satspath'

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
  rail: 'onchain',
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
    expect(walletToSatspathNetwork('bitcoin', 'ark')).toBe('mainnet')
    expect(walletToSatspathNetwork('testnet')).toBe('testnet')
    expect(walletToSatspathNetwork('testnet', 'ark')).toBe('testnet')
    expect(walletToSatspathNetwork('signet')).toBe('signet')
    expect(walletToSatspathNetwork('signet', 'ark')).toBe('signet')
    expect(walletToSatspathNetwork('regtest')).toBe('regtest')
    expect(walletToSatspathNetwork('regtest', 'ark')).toBe('regtest')
    expect(walletToSatspathNetwork('mutinynet', 'ark')).toBe('mutinynet')
    expect(expectedSatspathResponseNetwork('mainnet')).toBe('bitcoin')

    const walletNetExcludesMainnet: Extract<SatspathWalletNetwork, 'mainnet'> extends never ? true : false = true
    expect(walletNetExcludesMainnet).toBe(true)

    for (const unsupported of ['mutinynet', 'testnet4', 'mainnet', '', undefined, 'unknown']) {
      expect(walletToSatspathNetwork(unsupported)).toBeNull()
    }
    for (const unsupported of ['testnet4', 'mainnet', '', undefined, 'unknown']) {
      expect(walletToSatspathNetwork(unsupported, 'ark')).toBeNull()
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
        rail: 'onchain',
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

  it('limits WebKit DNSSEC preparation to hosted names and the pinned operator', async () => {
    vi.resetModules()
    const { isolatedVerification } = await import('../../lib/satspathWasm')
    const { MAINNET_OPERATOR } = await import('../../lib/aliasClaim')
    const fresh = await import('../../lib/satspath')
    initWasmMock.mockRejectedValueOnce(new WebAssembly.CompileError('CSP'))
    const adapter = await fresh.loadSatspathAdapter()
    const req = {
      rail: 'ark',
      network: 'mainnet',
      alias: 'alice@satspath.com',
      amountSats: 1000,
      aspOrigin: 'https://arkade.computer',
      operatorPin: MAINNET_OPERATOR,
    } as const
    await adapter.prepare(req)
    expect(isolatedVerification).toHaveBeenCalledWith('prepare', JSON.stringify(req))
    for (const change of [{ alias: 'alice@example.com' }, { aspOrigin: 'https://example.com' }, { operatorPin: '' }]) {
      await expect(adapter.prepare({ ...req, ...change })).rejects.toThrow()
    }
    expect(isolatedVerification).toHaveBeenCalledTimes(1)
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

describe('Verified SatsPath off-chain handoffs', () => {
  const common = { nowSec: NOW, operatorUrl: aspOrigin, onchainAllowed: false, offchainAllowed: true }
  const ln = {
    ...common,
    rail: 'lightning' as const,
    walletNetwork: 'signet',
    alias: lightning.signed.profile.alias,
    amountSatsText: '2500',
    requestInvoice: true,
    identityPin: lightning.signed.profile.identity_pubkey,
    receiverPin: lightning.receiver,
  }
  const ark = {
    ...common,
    rail: 'ark' as const,
    walletNetwork: 'mutinynet',
    alias: 'alice@example.com',
    amountSatsText: '21000',
    operatorSigner: operatorPin.slice(2),
    operatorPin,
  }

  it('requires deliberate invoice consent and independent keys before loading the resolver', async () => {
    const load = vi.fn()
    for (const change of [
      { requestInvoice: false },
      { receiverPin: '' },
      { identityPin: undefined },
      { offchainAllowed: false },
      { walletNetwork: 'mutinynet' },
      { walletNetwork: 'testnet' },
    ]) {
      expect((await resolveSatspath({ ...ln, ...change }, load)).ok).toBe(false)
    }
    expect(load).not.toHaveBeenCalled()
  })

  it('requires an exact, nonexpired Signet invoice and restricts the quote to that payment', async () => {
    const valid = lnHandoff(NOW + 300)
    const prepare = vi.fn().mockResolvedValue(valid)
    const load = async () => ({ prepare })
    const result = await resolveSatspath(ln, load)
    if (!result.ok) throw new Error(result.code)
    expect(prepare).toHaveBeenCalledWith({
      rail: 'lightning',
      network: 'signet',
      amountSats: 2500,
      alias: ln.alias,
      identityPin: ln.identityPin,
      receiverPin: ln.receiverPin,
      requestInvoice: true,
    })
    const quote = lnQuote()
    const context = { ...common, network: 'signet', invoice: lightning.invoice, satoshis: 2500, pendingLnSend: quote }
    const check = (change: Partial<typeof quote> & { validUntil?: number }) =>
      validateSatspathBinding(result.verification, { ...context, pendingLnSend: { ...quote, ...change } }, NOW)
    expect(check({})).toBeNull()
    for (const change of [
      { amount: 2499, total: 2507 },
      { total: 2509 },
      { fee: -1, total: 2499 },
      { validUntil: NOW },
      { railId: 'onchain' },
      { meta: { paymentHash: 'ff'.repeat(32) } },
    ]) {
      expect(check(change)).toBe('invalid_quote')
    }
    expect(validateSatspathBinding(result.verification, { ...context, arkAddress: arkDestination }, NOW)).toBe(
      'method_mismatch',
    )
    expect(validateSatspathBinding(result.verification, context, NOW + 300)).toBe('expired_proof')
    for (const bad of [
      { payment_uri: 'lightning:' + lightning.invoice },
      { payment_uri: 'not-an-invoice' },
      { proof: { ...valid.proof, expires_at: null } },
      { proof: { ...valid.proof, expires_at: NOW + 59 } },
      { rail: 'ark' },
      { proof: { ...valid.proof, identity_pubkey: PIN_B } },
    ]) {
      prepare.mockResolvedValueOnce({ ...valid, ...bad })
      expect((await resolveSatspath(ln, load)).ok).toBe(false)
    }
    prepare.mockResolvedValueOnce({ ...valid, amount_sats: 2501 })
    expect((await resolveSatspath({ ...ln, amountSatsText: '2501' }, load)).ok).toBe(false)
    prepare.mockResolvedValueOnce({ ...valid, network: 'bitcoin' })
    expect((await resolveSatspath({ ...ln, walletNetwork: 'bitcoin' }, load)).ok).toBe(false)
  })

  it('refuses unsupported Ark networks, untrusted origins and signer mismatches before resolution', async () => {
    const load = vi.fn()
    for (const change of [
      { walletNetwork: 'mainnet' },
      { walletNetwork: 'testnet4' },
      { operatorSigner: PIN_A },
      { operatorPin: '' },
      { operatorPin: operatorPin.slice(2) },
      { identityPin: PIN_A },
      { offchainAllowed: false },
      ...['http://operator.example', aspOrigin + '/path', aspOrigin + '?bad=1', 'https://user@operator.example'].map(
        (operatorUrl) => ({ operatorUrl }),
      ),
    ]) {
      expect((await resolveSatspath({ ...ark, ...change }, load)).ok).toBe(false)
    }
    expect(load).not.toHaveBeenCalled()
  })

  it('enforces canonical ark1 only for bitcoin and tark1 only for supported test networks', () => {
    expect(matchesArkOperator(mainnetArkDestination, operatorPin, 'bitcoin')).toBe(true)
    expect(matchesArkOperator(arkDestination, operatorPin, 'bitcoin')).toBe(false)
    expect(matchesArkOperator(mainnetArkDestination.toUpperCase(), operatorPin, 'bitcoin')).toBe(false)
    expect(matchesArkOperator(mainnetArkDestination, PIN_B, 'bitcoin')).toBe(false)
    expect(matchesArkOperator(mainnetArkDestination, operatorPin.slice(2), 'bitcoin')).toBe(false)
    expect(matchesArkOperator(mainnetArkDestination, operatorPin, 'mainnet' as SatspathWalletNetwork)).toBe(false)

    for (const testNet of ['mutinynet', 'testnet', 'signet', 'regtest'] as const) {
      expect(matchesArkOperator(arkDestination, operatorPin, testNet), testNet).toBe(true)
      expect(matchesArkOperator(mainnetArkDestination, operatorPin, testNet), testNet).toBe(false)
    }
  })

  it('maps bitcoin to adapter mainnet, verifies ark1 results as bitcoin, and rejects cross-network drift', async () => {
    const mainnetArk = { ...ark, walletNetwork: 'bitcoin' }
    const valid = mainnetArkHandoff(NOW + 180)
    const prepare = vi.fn().mockResolvedValue(valid)
    const load = async () => ({ prepare })

    const result = await resolveSatspath(mainnetArk, load)
    if (!result.ok) throw new Error(result.code)
    expect(prepare).toHaveBeenCalledWith({
      rail: 'ark',
      network: 'mainnet',
      alias: mainnetArk.alias,
      amountSats: 21_000,
      aspOrigin,
      operatorPin,
    })
    expect(result.verification).toMatchObject({
      rail: 'ark',
      network: 'bitcoin',
      address: mainnetArkDestination,
      amountSats: 21_000,
      operatorPin,
      operatorUrl: aspOrigin,
      proofSource: 'dnssec',
    })

    const context = {
      ...common,
      network: 'bitcoin',
      operatorSigner: operatorPin,
      arkAddress: mainnetArkDestination,
      satoshis: 21_000,
    }
    expect(validateSatspathBinding(result.verification, context, NOW)).toBeNull()
    expect(
      validateSatspathBinding(result.verification, { ...context, operatorSigner: operatorPin.slice(2) }, NOW),
    ).toBeNull()
    expect(validateSatspathBinding(result.verification, { ...context, arkAddress: arkDestination }, NOW)).toBe(
      'address_mismatch',
    )
    expect(validateSatspathBinding(result.verification, { ...context, network: 'mutinynet' }, NOW)).toBe(
      'network_mismatch',
    )
    expect(
      validateSatspathBinding(
        { ...result.verification, address: arkDestination },
        { ...context, arkAddress: arkDestination },
        NOW,
      ),
    ).toBe('address_mismatch')
    expect(validateSatspathBinding(result.verification, { ...context, operatorSigner: PIN_A }, NOW)).toBe(
      'invalid_operator_pin',
    )
    expect(
      validateSatspathBinding(result.verification, { ...context, operatorUrl: 'http://operator.example' }, NOW),
    ).toBe('provider_mismatch')
    expect(validateSatspathBinding(result.verification, { ...context, satoshis: 21_001 }, NOW)).toBe('amount_mismatch')
    expect(validateSatspathBinding(result.verification, { ...context, offchainAllowed: false }, NOW)).toBe(
      'offchain_not_allowed',
    )
    expect(validateSatspathBinding(result.verification, context, NOW + 180)).toBe('expired_proof')

    // Reject mainnet/testnet cross-network handoffs in both directions and malformed URIs.
    prepare.mockResolvedValueOnce(arkHandoff(NOW + 180))
    expect(await resolveSatspath(mainnetArk, load)).toEqual({ ok: false, code: 'network_mismatch' })

    prepare.mockResolvedValueOnce({ ...valid, network: 'mainnet' })
    expect(await resolveSatspath(mainnetArk, load)).toEqual({ ok: false, code: 'network_mismatch' })

    for (const payment_uri of [
      valid.payment_uri.replace(mainnetArkDestination, arkDestination),
      valid.payment_uri.replace(mainnetArkDestination, mainnetArkDestination.toUpperCase()),
      `bitcoin:${MAINNET_ADDR}?ark=${mainnetArkDestination}&amount=0.00021000`,
      valid.payment_uri + '&amount=0.00021000',
      valid.payment_uri + '&lightning=other',
      valid.payment_uri.replace('?ark=', '?%61rk='),
      valid.payment_uri.replace('21000', '21001'),
    ]) {
      prepare.mockResolvedValueOnce({ ...valid, payment_uri })
      expect(await resolveSatspath(mainnetArk, load), payment_uri).toEqual({ ok: false, code: 'invalid_ark_address' })
    }

    prepare.mockResolvedValueOnce({ ...valid, proof: { ...valid.proof, expires_at: null } })
    expect(await resolveSatspath(mainnetArk, load)).toEqual({ ok: false, code: 'verification_failed' })

    prepare.mockResolvedValueOnce({ ...valid, proof: { ...valid.proof, expires_at: NOW } })
    expect(await resolveSatspath(mainnetArk, load)).toEqual({ ok: false, code: 'expired_proof' })

    prepare.mockResolvedValueOnce({ ...valid, proof: { ...valid.proof, dns_name: 'wrong.example.com' } })
    expect(await resolveSatspath(mainnetArk, load)).toEqual({ ok: false, code: 'verification_failed' })

    // Reverse direction: test network handoff must reject an ark1 destination.
    for (const testNet of ['mutinynet', 'testnet', 'signet', 'regtest'] as const) {
      prepare.mockResolvedValueOnce({
        ...arkHandoff(NOW + 180),
        network: testNet,
        payment_uri: valid.payment_uri,
      })
      expect(await resolveSatspath({ ...ark, walletNetwork: testNet }, load), testNet).toEqual({
        ok: false,
        code: 'invalid_ark_address',
      })
    }
  })

  it('checks the DNS name, exact Ark destination, eligible ASP and operator at every step', async () => {
    const valid = arkHandoff(NOW + 180)
    const prepare = vi.fn().mockResolvedValue(valid)
    const load = async () => ({ prepare })
    const result = await resolveSatspath(ark, load)
    if (!result.ok) throw new Error(result.code)
    expect(prepare).toHaveBeenCalledWith({
      rail: 'ark',
      network: 'mutinynet',
      alias: ark.alias,
      amountSats: 21000,
      aspOrigin,
      operatorPin,
    })
    const context = {
      ...common,
      network: 'mutinynet',
      operatorSigner: operatorPin,
      arkAddress: arkDestination,
      satoshis: 21_000,
    }
    expect(validateSatspathBinding(result.verification, context, NOW)).toBeNull()
    for (const change of [
      { invoice: lightning.invoice },
      { lnUrl: 'pay@example.com' },
      { network: 'signet' },
      { operatorSigner: PIN_A },
      { offchainAllowed: false },
      { arkAddress: 'tark1invalid' },
      { arkAddress: mainnetArkDestination },
      { satoshis: 20999 },
    ]) {
      expect(validateSatspathBinding(result.verification, { ...context, ...change }, NOW)).not.toBeNull()
    }
    expect(
      validateSatspathBinding(
        { ...result.verification, address: mainnetArkDestination },
        { ...context, arkAddress: mainnetArkDestination },
        NOW,
      ),
    ).toBe('address_mismatch')
    for (const payment_uri of [
      valid.payment_uri + '&amount=0.00021000',
      valid.payment_uri + '&lightning=other',
      valid.payment_uri.replace('?ark=', '?%61rk='),
      valid.payment_uri.replace('21000', '21001'),
      valid.payment_uri.replace(arkDestination, 'tark1bad'),
      valid.payment_uri.replace(arkDestination, mainnetArkDestination),
    ]) {
      prepare.mockResolvedValueOnce({ ...valid, payment_uri })
      expect((await resolveSatspath(ark, load)).ok).toBe(false)
    }
    expect((await resolveSatspath({ ...ark, operatorPin: PIN_B, operatorSigner: PIN_B }, load)).ok).toBe(false)
    prepare.mockResolvedValueOnce({ ...valid, proof: { ...valid.proof, dns_name: 'wrong.example.com' } })
    expect((await resolveSatspath(ark, load)).ok).toBe(false)
  })
})

it.each(['daemon.satspath.com', 'satspath.com'])(
  'binds the %s Bitcoin proof to the exact companion and preserves the requested alias',
  async (host) => {
    const input = {
      alias: 'alex@' + host,
      amountSatsText: '21000',
      walletNetwork: 'bitcoin' as const,
      operatorUrl: OPERATOR_URL,
      onchainAllowed: true,
      nowSec: NOW,
    }
    const dnsName = 'alex.user._bitcoin-payment.btc.' + host
    const prepare = vi.fn(async () =>
      dnssecHandoff({
        alias: 'alex@btc.' + host,
        proof: { source: 'dnssec', dns_name: dnsName, expires_at: NOW + 300 },
      }),
    )
    const load = async () => ({ prepare })
    expect(await resolveSatspathOnchain(input, load)).toMatchObject({
      ok: true,
      verification: { alias: input.alias, proofSubject: dnsName, address: MAINNET_ADDR },
    })
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ alias: 'alex@btc.' + host }))
    expect((await resolveSatspathOnchain({ ...input, alias: 'bob@' + host }, load)).ok).toBe(false)
  },
)

it.each([
  'chello@satspath.com',
  'mutinynet-ark@satspath.com',
  'signet-onchain@satspath.com',
  'chello@daemon.satspath.com',
])('preserves the original DNS name for %s', async (alias) => {
  const prepare = vi.fn(async () => dnssecHandoff())
  await resolveSatspathOnchain(
    {
      alias,
      amountSatsText: '21000',
      walletNetwork: 'bitcoin',
      operatorUrl: OPERATOR_URL,
      onchainAllowed: true,
      nowSec: NOW,
    },
    async () => ({ prepare }),
  )
  expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ alias }))
})

it.each(['satspath.com', 'daemon.satspath.com'])(
  'resolves direct @btc.%s aliases without double-prefixing @btc.btc.',
  async (host) => {
    const alias = 'alice@btc.' + host
    const dnsName = 'alice.user._bitcoin-payment.btc.' + host
    const prepare = vi.fn(async () =>
      dnssecHandoff({
        alias,
        proof: { source: 'dnssec', dns_name: dnsName, expires_at: NOW + 300 },
      }),
    )
    const load = async () => ({ prepare })
    const input = {
      alias,
      amountSatsText: '21000',
      walletNetwork: 'bitcoin' as const,
      operatorUrl: OPERATOR_URL,
      onchainAllowed: true,
      nowSec: NOW,
    }
    expect(await resolveSatspathOnchain(input, load)).toMatchObject({
      ok: true,
      verification: { alias, proofSubject: dnsName, address: MAINNET_ADDR },
    })
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ alias }))
    expect(prepare).not.toHaveBeenCalledWith(expect.objectContaining({ alias: 'alice@btc.btc.' + host }))
    prepare.mockResolvedValueOnce(
      dnssecHandoff({
        alias,
        proof: { source: 'dnssec', dns_name: 'alice.user._bitcoin-payment.btc.btc.' + host, expires_at: NOW + 300 },
      }),
    )
    expect((await resolveSatspathOnchain(input, load)).ok).toBe(false)
  },
)

describe('separate Ark DNS record', () => {
  const input = (alias: string) => ({
    rail: 'ark' as const,
    alias,
    amountSatsText: '21000',
    walletNetwork: 'bitcoin',
    operatorUrl: aspOrigin,
    operatorSigner: operatorPin.slice(2),
    operatorPin,
    onchainAllowed: true,
    offchainAllowed: true,
    nowSec: NOW,
  })
  const expectedArk = (host: string) =>
    host === 'daemon.satspath.com' ? 'alice@daemon.ark.satspath.com' : 'alice@ark.' + host
  const expectedArkDns = (host: string) =>
    host === 'daemon.satspath.com'
      ? 'alice.user._bitcoin-payment.daemon.ark.satspath.com'
      : 'alice.user._bitcoin-payment.ark.' + host
  const handoffFor = (record: string, dnsName = record.replace('@', '.user._bitcoin-payment.')) => ({
    ...mainnetArkHandoff(NOW + 180),
    alias: record,
    proof: { source: 'dnssec', dns_name: dnsName, expires_at: NOW + 180 },
  })

  it('maps managed hosted aliases to the consolidated ark.satspath.com and btc. branches', () => {
    expect(arkRecordAlias('alice@satspath.com')).toBe('alice@ark.satspath.com')
    expect(arkRecordAlias('alice@daemon.satspath.com')).toBe('alice@daemon.ark.satspath.com')
    expect(legacyArkRecordAlias('alice@daemon.satspath.com')).toBe('alice@ark.daemon.satspath.com')
    expect(legacyArkRecordAlias('alice@satspath.com')).toBeUndefined()
    expect(btcRecordAlias('alice@satspath.com')).toBe('alice@btc.satspath.com')
    expect(btcRecordAlias('alice@daemon.satspath.com')).toBe('alice@btc.daemon.satspath.com')
    expect(arkRecordAlias('alice@example.com')).toBeUndefined()
    expect(btcRecordAlias('chello@satspath.com')).toBeUndefined()
  })

  it.each(['satspath.com', 'daemon.satspath.com'])(
    'reads consolidated Ark branch for %s only after the standard name fails',
    async (host) => {
      const alias = 'alice@' + host
      const splitAlias = expectedArk(host)
      const splitDns = expectedArkDns(host)
      const prepare = vi.fn(async (request: { alias: string }) => {
        if (request.alias === alias) throw new Error('missing')
        return handoffFor(request.alias)
      })
      const result = await resolveSatspath(input(alias), async () => ({ prepare }) as never)
      expect(prepare.mock.calls.map(([request]) => request.alias)).toEqual([alias, splitAlias])
      expect(result).toMatchObject({
        ok: true,
        verification: { alias, displayAlias: alias, proofSubject: splitDns },
      })
      if (!result.ok) throw new Error(result.code)
      const context = {
        arkAddress: mainnetArkDestination,
        satoshis: 21_000,
        network: 'bitcoin',
        operatorUrl: aspOrigin,
        operatorSigner: operatorPin.slice(2),
        offchainAllowed: true,
      }
      expect(validateSatspathBinding(result.verification, context, NOW)).toBeNull()
      if (host === 'daemon.satspath.com') {
        expect(
          validateSatspathBinding(
            { ...result.verification, proofSubject: 'alice.user._bitcoin-payment.ark.daemon.satspath.com' },
            context,
            NOW,
          ),
        ).toBeNull()
      }
      for (const proofSubject of [
        'bob.user._bitcoin-payment.ark.' + host,
        'alice.user._bitcoin-payment.btc.' + host,
        'alice.user._bitcoin-payment.ark.example.com',
      ]) {
        expect(validateSatspathBinding({ ...result.verification, proofSubject }, context, NOW)).toBe('method_mismatch')
      }
    },
  )

  it('falls back to legacy ark.daemon.satspath.com if both standard and daemon.ark fail', async () => {
    const alias = 'alice@daemon.satspath.com'
    const prepare = vi.fn(async (request: { alias: string }) => {
      if (request.alias !== 'alice@ark.daemon.satspath.com') throw new Error('missing')
      return handoffFor(request.alias)
    })
    const result = await resolveSatspath(input(alias), async () => ({ prepare }) as never)
    expect(prepare.mock.calls.map(([request]) => request.alias)).toEqual([
      alias,
      'alice@daemon.ark.satspath.com',
      'alice@ark.daemon.satspath.com',
    ])
    expect(result).toMatchObject({
      ok: true,
      verification: {
        alias,
        displayAlias: alias,
        proofSubject: 'alice.user._bitcoin-payment.ark.daemon.satspath.com',
      },
    })
  })

  it('falls back to transition ark. record when SDK rejects a unified TXT record', async () => {
    const alias = 'alice@daemon.satspath.com'
    const prepare = vi.fn(async (request: { alias: string }) => {
      if (request.alias === alias) throw new Error('SatsPath adapter error (ark:prepare)')
      return handoffFor(request.alias)
    })
    const result = await resolveSatspath(input(alias), async () => ({ prepare }) as never)
    expect(prepare.mock.calls.map(([request]) => request.alias)).toEqual([alias, 'alice@daemon.ark.satspath.com'])
    expect(result).toMatchObject({
      ok: true,
      verification: {
        alias,
        displayAlias: alias,
        proofSubject: 'alice.user._bitcoin-payment.daemon.ark.satspath.com',
      },
    })
  })

  it('keeps using the standard record when it exists, and never retries a rejected proof', async () => {
    const alias = 'alice@satspath.com'
    const prepare = vi.fn(async () => handoffFor(alias) as unknown)
    const load = async () => ({ prepare }) as never
    expect((await resolveSatspath(input(alias), load)).ok).toBe(true)
    prepare.mockResolvedValueOnce(handoffFor(alias, 'bob.user._bitcoin-payment.satspath.com'))
    expect((await resolveSatspath(input(alias), load)).ok).toBe(false)
    expect(prepare).toHaveBeenCalledTimes(2)
  })

  it('rejects a separate record proven for another name', async () => {
    const prepare = vi
      .fn()
      .mockRejectedValueOnce(new Error('missing'))
      .mockResolvedValueOnce(handoffFor('alice@ark.satspath.com', 'bob.user._bitcoin-payment.ark.satspath.com'))
    expect((await resolveSatspath(input('alice@satspath.com'), async () => ({ prepare }))).ok).toBe(false)
  })

  it('does not look for a separate record outside managed aliases or after cancellation', async () => {
    const prepare = vi.fn().mockRejectedValue(new Error('missing'))
    const load = async () => ({ prepare })
    for (const alias of ['alice@example.com', 'chello@satspath.com']) await resolveSatspath(input(alias), load)
    expect(prepare).toHaveBeenCalledTimes(2)
    let current = true
    prepare.mockImplementationOnce(async () => {
      current = false
      throw new Error('missing')
    })
    await resolveSatspath({ ...input('alice@satspath.com'), isCurrent: () => current }, load)
    expect(prepare).toHaveBeenCalledTimes(3)
  })
})
