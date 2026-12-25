import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ArkAddress,
  type IWallet,
  type PaymentOption,
  type PaymentRail,
  type PaymentRouter,
  type RouteQuote,
} from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import type { PrepareRequest } from '@satspath/wasm/wallet'

const { discoverProfileMock, chooseLowestFeePreviewSpy, arkRailMock } = vi.hoisted(() => ({
  discoverProfileMock: vi.fn(),
  chooseLowestFeePreviewSpy: vi.fn(),
  arkRailMock: { override: undefined as (() => PaymentRail) | undefined },
}))

vi.mock('../../lib/satspathProfile', () => ({
  discoverSatspathProfile: discoverProfileMock,
}))

vi.mock('@satspath/wasm/wallet', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@satspath/wasm/wallet')>()
  return {
    ...actual,
    chooseLowestFeePreview: (...args: Parameters<typeof actual.chooseLowestFeePreview>) => {
      chooseLowestFeePreviewSpy(...args)
      return actual.chooseLowestFeePreview(...args)
    },
  }
})

vi.mock('@arkade-os/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@arkade-os/sdk')>()
  return {
    ...actual,
    arkRail: () => (arkRailMock.override ? arkRailMock.override() : actual.arkRail()),
  }
})

import { selectSatspathRoute, type SatspathAutoInput } from '../../lib/satspathAuto'
import { maxCollaborativeExit } from '../../lib/operator'
import { decodeInvoice } from '../../lib/bolt11'
import { SATSPATH_MAX_SATS, type SatspathAdapterLike } from '../../lib/satspath'
import {
  createSendRouter,
  ASSET_RAIL,
  LIGHTNING_RAIL,
  ONCHAIN_SWAP_RAIL,
  PRICING_BUDGET_MS,
  WALLET_EXIT_RAIL,
} from '../../lib/sendRouter'
import lightning from '../fixtures/sdk-signed-lightning.json'
import regtestLightning from '../fixtures/regtest-lightning.json'
import { buildTestBolt11 } from '../fixtures/hostedInvoice'
import { createHostedLightningRequester, hostedInvoiceSigningHash } from '../../lib/hostedLightning'
import {
  arkDestination,
  arkHandoff,
  aspOrigin,
  lnHandoff,
  lnQuote,
  mainnetArkDestination,
  mainnetArkHandoff,
  operatorPin,
} from '../fixtures/satspath'

const NOW = 1_750_000_000
const MAINNET_ADDR = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'
const TESTNET_ADDR = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'
const REGTEST_ADDR = 'bcrt1qv9zftxjdep9x3sq85aguvd3d4n7dj4ytnf4ez7'
const REGTEST_OTHER = 'bcrt1pq6gt72nxevsxk5fwl3h2sx56jeah6qfzh98mksxyakkg5l0q65gsa27khh'
const PIN_A = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
const PIN_B = '03c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5'
const LN_ALIAS = lightning.signed.profile.alias
const LN_DNS_NAME = 'verified-lightning.user._bitcoin-payment.example.com'

const neverSend = async (): Promise<never> => {
  throw new Error('Unexpected payment attempt')
}

const makeWallet = (): { wallet: IWallet; sendSpy: ReturnType<typeof vi.fn> } => {
  const sendSpy = vi.fn(neverSend)
  return { wallet: { send: sendSpy } as unknown as IWallet, sendSpy }
}

const makeQuote = (overrides: Partial<RouteQuote> = {}): RouteQuote => ({
  railId: WALLET_EXIT_RAIL,
  amount: 2500,
  fee: 500,
  total: 3000,
  send: vi.fn(neverSend),
  ...overrides,
})

const makeRouter = (
  optionsHandler: (req: { raw: string; amount?: number }) => Promise<PaymentOption[]>,
): PaymentRouter =>
  ({
    options: vi.fn(optionsHandler),
  }) as unknown as PaymentRouter

const optionFor = (railId: string, quote: () => Promise<RouteQuote>): PaymentOption => ({
  railId,
  quote: vi.fn(quote),
})

const signetOnchainHandoff = (expiry = NOW + 300) => ({
  alias: LN_ALIAS,
  rail: 'onchain',
  amount_sats: 2500,
  network: 'signet',
  payment_uri: `bitcoin:${TESTNET_ADDR}?amount=0.00002500`,
  proof: { source: 'dnssec', dns_name: LN_DNS_NAME, expires_at: expiry },
})

const signetOnchainProfileHandoff = (expiry: number | null = null, identityPubkey = PIN_A) => ({
  alias: LN_ALIAS,
  rail: 'onchain',
  amount_sats: 2500,
  network: 'signet',
  payment_uri: `bitcoin:${TESTNET_ADDR}?amount=0.00002500`,
  proof: { source: 'signed_profile', identity_pubkey: identityPubkey, expires_at: expiry },
})

const signetArkHandoff = (expiry = NOW + 300) => ({
  alias: LN_ALIAS,
  rail: 'ark',
  amount_sats: 2500,
  network: 'signet',
  payment_uri: `bitcoin:?ark=${arkDestination}&amount=0.00002500`,
  proof: { source: 'dnssec', dns_name: LN_DNS_NAME, expires_at: expiry },
})

const mainnetOnchainHandoff = (expiry = NOW + 300) => ({
  alias: 'alice@example.com',
  rail: 'onchain',
  amount_sats: 21_000,
  network: 'bitcoin',
  payment_uri: `bitcoin:${MAINNET_ADDR}?amount=0.00021000`,
  proof: { source: 'dnssec', dns_name: 'alice.user._bitcoin-payment.example.com', expires_at: expiry },
})

const lnProfile = (overrides: Record<string, unknown> = {}) => ({
  identityPin: lightning.signed.profile.identity_pubkey,
  receiverPin: lightning.receiver,
  expiresAt: NOW + 300,
  ...overrides,
})

const withProfileAdapter = (profile: Record<string, unknown>, loadAdapter: unknown): Record<string, unknown> => {
  Object.defineProperty(profile, 'loadAdapter', {
    value: loadAdapter,
    enumerable: false,
    writable: false,
    configurable: false,
  })
  return profile
}

const makeAdapterLoader = (
  prepareImpl: (req: PrepareRequest) => Promise<unknown>,
): { loadAdapter: () => Promise<SatspathAdapterLike>; prepare: ReturnType<typeof vi.fn> } => {
  const prepare = vi.fn(prepareImpl)
  return {
    prepare,
    loadAdapter: vi.fn(async () => ({ prepare })),
  }
}

const baseInput = (overrides: Partial<SatspathAutoInput> = {}): SatspathAutoInput => {
  const { wallet } = makeWallet()
  return {
    alias: LN_ALIAS,
    amountSatsText: '2500',
    walletNetwork: 'signet',
    operatorUrl: aspOrigin,
    operatorSigner: operatorPin,
    onchainAllowed: true,
    offchainAllowed: true,
    requestInvoice: true,
    availableBalance: 100_000,
    ownArkAddress: arkDestination,
    wallet,
    getRouter: async () => makeRouter(async () => []),
    isCurrent: () => true,
    ...overrides,
  }
}

describe('selectSatspathRoute', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW * 1000)
    discoverProfileMock.mockReset()
    chooseLowestFeePreviewSpy.mockReset()
    arkRailMock.override = undefined
  })

  afterEach(() => {
    arkRailMock.override = undefined
    vi.useRealTimers()
  })

  it('competes Ark, Lightning, and On-chain via real chooseLowestFeePreview with exact msat fees', async () => {
    discoverProfileMock.mockResolvedValue(lnProfile())
    const { wallet, sendSpy } = makeWallet()
    const lnRouteQuote = { ...lnQuote(), send: vi.fn(neverSend) }
    const onchainSwapQuote = makeQuote({ railId: ONCHAIN_SWAP_RAIL, fee: 400, total: 2900 })
    const onchainExitQuote = makeQuote({ railId: WALLET_EXIT_RAIL, fee: 500, total: 3000 })
    const router = makeRouter(async (req) => {
      if (req.raw === lightning.invoice) return [optionFor(LIGHTNING_RAIL, async () => lnRouteQuote)]
      if (req.raw === TESTNET_ADDR) {
        return [
          optionFor(ONCHAIN_SWAP_RAIL, async () => onchainSwapQuote),
          optionFor(WALLET_EXIT_RAIL, async () => onchainExitQuote),
        ]
      }
      return []
    })
    const { loadAdapter, prepare } = makeAdapterLoader(async (req) => {
      if (req.rail === 'ark') return signetArkHandoff(NOW + 300)
      if (req.rail === 'lightning') return lnHandoff(NOW + 300)
      return signetOnchainHandoff(NOW + 300)
    })

    const result = await selectSatspathRoute(
      baseInput({
        alias: `  ₿${LN_ALIAS.toUpperCase()}.  `,
        amountSatsText: ' 02500 ',
        wallet,
        getRouter: async () => router,
        loadAdapter,
      }),
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.verification).toMatchObject({
      rail: 'ark',
      alias: LN_ALIAS,
      address: arkDestination,
      amountSats: 2500,
      network: 'signet',
      proofSource: 'dnssec',
      operatorPin,
      autoFeeSats: 0,
      expiresAt: NOW + 60,
    })
    expect(result.verification.autoOnchainRailId).toBeUndefined()
    expect(result.pendingLnSend).toBeUndefined()
    expect(result.comparedRails).toEqual(['ark', 'lightning', 'onchain'])
    expect(discoverProfileMock).toHaveBeenCalledTimes(1)
    expect(discoverProfileMock).toHaveBeenCalledWith(LN_ALIAS, 2500, expect.any(Function))
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ rail: 'ark', alias: LN_ALIAS, amountSats: 2500 }))
    expect(chooseLowestFeePreviewSpy).toHaveBeenCalledWith({
      amountSats: 2500,
      recipient: LN_ALIAS,
      network: 'signet',
      nowSec: NOW,
      quotes: [
        {
          rail: 'ark',
          network: 'signet',
          recipient: LN_ALIAS,
          amountSats: 2500,
          senderSupported: true,
          recipientSupported: true,
          ownershipCurrent: true,
          expiresAt: NOW + 60,
          feeMsat: 0,
        },
        {
          rail: 'lightning',
          network: 'signet',
          recipient: LN_ALIAS,
          amountSats: 2500,
          senderSupported: true,
          recipientSupported: true,
          ownershipCurrent: true,
          expiresAt: NOW + 60,
          feeMsat: 8_000,
        },
        {
          rail: 'onchain',
          network: 'signet',
          recipient: LN_ALIAS,
          amountSats: 2500,
          senderSupported: true,
          recipientSupported: true,
          ownershipCurrent: true,
          expiresAt: NOW + 60,
          feeMsat: 400_000,
        },
      ],
    })
    expect(sendSpy).not.toHaveBeenCalled()
    expect(lnRouteQuote.send).not.toHaveBeenCalled()
    expect(onchainSwapQuote.send).not.toHaveBeenCalled()
    expect(onchainExitQuote.send).not.toHaveBeenCalled()
  })

  it('picks Lightning via lnSendRequest, clips to quote.validUntil, and preserves exact pendingLnSend object', async () => {
    discoverProfileMock.mockResolvedValue(lnProfile({ expiresAt: NOW + 300 }))
    const exactLnQuote = { ...lnQuote(), validUntil: NOW + 25, send: vi.fn(neverSend) }
    const router = makeRouter(async (req) => {
      if (req.raw === lightning.invoice) {
        expect(req).toEqual({ raw: lightning.invoice })
        return [optionFor(LIGHTNING_RAIL, async () => exactLnQuote)]
      }
      if (req.raw === TESTNET_ADDR) {
        return [
          optionFor(ONCHAIN_SWAP_RAIL, async () => makeQuote({ railId: ONCHAIN_SWAP_RAIL, fee: 300, total: 2800 })),
          optionFor(WALLET_EXIT_RAIL, async () => makeQuote({ railId: WALLET_EXIT_RAIL, fee: 500, total: 3000 })),
        ]
      }
      return []
    })
    const { loadAdapter } = makeAdapterLoader(async (req) => {
      if (req.rail === 'ark') throw new Error('ark unavailable')
      if (req.rail === 'lightning') return lnHandoff(NOW + 300)
      return signetOnchainHandoff(NOW + 300)
    })

    const result = await selectSatspathRoute(baseInput({ getRouter: async () => router, loadAdapter }))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.verification).toMatchObject({
      rail: 'lightning',
      address: lightning.invoice,
      amountSats: 2500,
      autoFeeSats: 8,
      expiresAt: NOW + 25,
      receiverPin: lightning.receiver,
      proofSource: 'signed_profile',
      proofSubject: lightning.signed.profile.identity_pubkey,
    })
    expect(result.verification.autoOnchainRailId).toBeUndefined()
    expect(result.pendingLnSend).toBe(exactLnQuote)
    expect(result.comparedRails).toEqual(['lightning', 'onchain'])
    expect(exactLnQuote.send).not.toHaveBeenCalled()
  })

  it('evaluates both on-chain rails and picks cheapest valid rather than first', async () => {
    const { loadAdapter } = makeAdapterLoader(async () => signetOnchainHandoff(NOW + 300))

    // First option (swap) is more expensive than second option (exit).
    const exitCheaper = makeRouter(async () => [
      optionFor(ASSET_RAIL, async () => makeQuote({ railId: ASSET_RAIL, fee: 1, total: 2501 })),
      optionFor(ONCHAIN_SWAP_RAIL, async () => makeQuote({ railId: ONCHAIN_SWAP_RAIL, fee: 700, total: 3200 })),
      optionFor(WALLET_EXIT_RAIL, async () => makeQuote({ railId: WALLET_EXIT_RAIL, fee: 400, total: 2900 })),
    ])
    const res1 = await selectSatspathRoute(
      baseInput({ offchainAllowed: false, requestInvoice: false, getRouter: async () => exitCheaper, loadAdapter }),
    )
    expect(res1.ok).toBe(true)
    if (res1.ok) {
      expect(res1.verification.autoFeeSats).toBe(400)
      expect(res1.verification.autoOnchainRailId).toBe(WALLET_EXIT_RAIL)
    }

    // First option (swap) is cheaper than second option (exit).
    const swapCheaper = makeRouter(async () => [
      optionFor(WALLET_EXIT_RAIL, async () => makeQuote({ railId: WALLET_EXIT_RAIL, fee: 500, total: 3000 })),
      optionFor(ONCHAIN_SWAP_RAIL, async () => makeQuote({ railId: ONCHAIN_SWAP_RAIL, fee: 250, total: 2750 })),
    ])
    const res2 = await selectSatspathRoute(
      baseInput({ offchainAllowed: false, requestInvoice: false, getRouter: async () => swapCheaper, loadAdapter }),
    )
    expect(res2.ok).toBe(true)
    if (res2.ok) {
      expect(res2.verification.autoFeeSats).toBe(250)
      expect(res2.verification.autoOnchainRailId).toBe(ONCHAIN_SWAP_RAIL)
    }

    // First option (swap) quotes short amount, spoofed railId, or throws; exit wins.
    for (const badSwapOption of [
      optionFor(ONCHAIN_SWAP_RAIL, async () =>
        makeQuote({ railId: ONCHAIN_SWAP_RAIL, amount: 2499, fee: 10, total: 2509 }),
      ),
      optionFor(ONCHAIN_SWAP_RAIL, async () => makeQuote({ railId: WALLET_EXIT_RAIL, fee: 10, total: 2510 })),
      optionFor(ONCHAIN_SWAP_RAIL, async () => Promise.reject(new Error('solver offline'))),
    ]) {
      const router = makeRouter(async () => [
        badSwapOption,
        optionFor(WALLET_EXIT_RAIL, async () => makeQuote({ railId: WALLET_EXIT_RAIL, fee: 450, total: 2950 })),
      ])
      const res = await selectSatspathRoute(
        baseInput({ offchainAllowed: false, requestInvoice: false, getRouter: async () => router, loadAdapter }),
      )
      expect(res.ok).toBe(true)
      if (res.ok) expect(res.verification.autoFeeSats).toBe(450)
    }
  })

  it('maps bitcoin to mainnet for adapter and selector while returning bitcoin verification', async () => {
    const { loadAdapter, prepare } = makeAdapterLoader(async (req) => {
      if (req.rail === 'ark') return mainnetArkHandoff(NOW + 300)
      return mainnetOnchainHandoff(NOW + 300)
    })
    const router = makeRouter(async () => [
      optionFor(WALLET_EXIT_RAIL, async () =>
        makeQuote({ railId: WALLET_EXIT_RAIL, amount: 21_000, fee: 600, total: 21_600 }),
      ),
    ])

    const result = await selectSatspathRoute(
      baseInput({
        alias: 'alice@example.com',
        amountSatsText: '21000',
        walletNetwork: 'bitcoin',
        ownArkAddress: mainnetArkDestination,
        requestInvoice: false,
        getRouter: async () => router,
        loadAdapter,
      }),
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.verification.rail).toBe('ark')
    expect(result.verification.network).toBe('bitcoin')
    expect(result.verification.address).toBe(mainnetArkDestination)
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ rail: 'ark', network: 'mainnet' }))
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ rail: 'onchain', network: 'mainnet' }))
    expect(chooseLowestFeePreviewSpy).toHaveBeenCalledWith(expect.objectContaining({ network: 'mainnet' }))
    expect(discoverProfileMock).not.toHaveBeenCalled()
  })

  it('falls back to DNSSEC-committed signed profile on on-chain DNS failure and clips null expiry', async () => {
    discoverProfileMock.mockResolvedValue({ identityPin: PIN_A, expiresAt: NOW + 42 })
    const { loadAdapter, prepare } = makeAdapterLoader(async (req) => {
      if (req.rail === 'onchain' && !req.identityPin) throw new Error('dnssec failed')
      if (req.rail === 'onchain' && req.identityPin === PIN_A) return signetOnchainProfileHandoff(null, PIN_A)
      throw new Error('unexpected rail')
    })
    const router = makeRouter(async () => [
      optionFor(WALLET_EXIT_RAIL, async () => makeQuote({ railId: WALLET_EXIT_RAIL, fee: 350, total: 2850 })),
    ])

    const result = await selectSatspathRoute(
      baseInput({ offchainAllowed: false, requestInvoice: false, getRouter: async () => router, loadAdapter }),
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.verification).toMatchObject({
      rail: 'onchain',
      proofSource: 'signed_profile',
      proofSubject: PIN_A,
      autoFeeSats: 350,
      expiresAt: NOW + 42,
    })
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ rail: 'onchain', identityPin: PIN_A }))
  })

  it('skips signed on-chain fallback when DNSSEC-committed profile is stale', async () => {
    discoverProfileMock.mockResolvedValue({ identityPin: PIN_A, expiresAt: NOW })
    const { loadAdapter, prepare } = makeAdapterLoader(async () => {
      throw new Error('dnssec failed')
    })

    const result = await selectSatspathRoute(baseInput({ offchainAllowed: false, requestInvoice: false, loadAdapter }))

    expect(result).toEqual({ ok: false, code: 'resolution_failed' })
    expect(prepare).toHaveBeenCalledTimes(1)
  })

  it('skips profile discovery when requestInvoice is false and DNSSEC succeeds', async () => {
    const { loadAdapter } = makeAdapterLoader(async (req) => {
      if (req.rail === 'onchain') return signetOnchainHandoff(NOW + 300)
      throw new Error('ark down')
    })
    const router = makeRouter(async () => [
      optionFor(WALLET_EXIT_RAIL, async () => makeQuote({ railId: WALLET_EXIT_RAIL, fee: 300, total: 2800 })),
    ])

    const result = await selectSatspathRoute(
      baseInput({ requestInvoice: false, getRouter: async () => router, loadAdapter }),
    )

    expect(result.ok).toBe(true)
    expect(discoverProfileMock).not.toHaveBeenCalled()
  })

  it('refuses LN invoice requests without consent, network support, offchain permission, or fresh pins', async () => {
    const { loadAdapter, prepare } = makeAdapterLoader(async (req) => {
      if (req.rail === 'onchain') {
        return { ...signetOnchainHandoff(NOW + 300), network: req.network === 'mainnet' ? 'bitcoin' : req.network }
      }
      if (req.rail === 'ark') throw new Error('ark down')
      return lnHandoff(NOW + 300)
    })
    const router = makeRouter(async () => [
      optionFor(WALLET_EXIT_RAIL, async () => makeQuote({ railId: WALLET_EXIT_RAIL, fee: 300, total: 2800 })),
    ])

    // No invoice consent, offchain disallowed, or testnet (no LN solver discovery).
    for (const override of [{ requestInvoice: false }, { offchainAllowed: false }, { walletNetwork: 'testnet' }]) {
      prepare.mockClear()
      discoverProfileMock.mockClear()
      const res = await selectSatspathRoute(baseInput({ ...override, getRouter: async () => router, loadAdapter }))
      expect(res.ok).toBe(true)
      expect(prepare.mock.calls.some(([req]) => req.rail === 'lightning')).toBe(false)
      expect(discoverProfileMock).not.toHaveBeenCalled()
    }

    // Absent, missing receiverPin, stale, or sub-60s DNSSEC commitment expiry.
    for (const profile of [
      undefined,
      { identityPin: lightning.signed.profile.identity_pubkey, expiresAt: NOW + 300 },
      lnProfile({ expiresAt: NOW }),
      lnProfile({ expiresAt: NOW + 59 }),
      lnProfile({ receiverPin: 'not-a-pin' }),
    ]) {
      prepare.mockClear()
      discoverProfileMock.mockResolvedValueOnce(profile)
      const res = await selectSatspathRoute(baseInput({ getRouter: async () => router, loadAdapter }))
      expect(res.ok).toBe(true)
      expect(prepare.mock.calls.some(([req]) => req.rail === 'lightning')).toBe(false)
    }
  })

  it('allows a cold Ark operator lookup beyond the quote budget and rejects late results', async () => {
    for (const delay of [11_000, 21_000]) {
      const { loadAdapter } = makeAdapterLoader(async () => {
        await new Promise((resolve) => setTimeout(resolve, delay))
        return signetArkHandoff(NOW + 300)
      })
      const pending = selectSatspathRoute(baseInput({ onchainAllowed: false, requestInvoice: false, loadAdapter }))
      await vi.advanceTimersByTimeAsync(delay)
      expect((await pending).ok).toBe(delay < 20_000)
    }
  })

  it('enforces compressed vs x-only operatorSigner, HTTPS origin, ownArkAddress, and zero-fee Ark quotes', async () => {
    // Compressed signer tries only that exact key.
    const compressedLoader = makeAdapterLoader(async (req) => {
      if (req.rail === 'ark') {
        expect(req.operatorPin).toBe(operatorPin)
        return signetArkHandoff(NOW + 300)
      }
      throw new Error('other down')
    })
    const compressedRes = await selectSatspathRoute(
      baseInput({ onchainAllowed: false, requestInvoice: false, loadAdapter: compressedLoader.loadAdapter }),
    )
    expect(compressedRes.ok).toBe(true)
    expect(compressedLoader.prepare).toHaveBeenCalledTimes(1)

    // X-only signer tries 02 prefix first, then succeeds with 03 prefix under SDK verification.
    const xOnlyLoader = makeAdapterLoader(async (req) => {
      if (req.rail === 'ark') {
        if (req.operatorPin === `02${operatorPin.slice(2)}`) throw new Error('wrong parity')
        if (req.operatorPin === operatorPin) return signetArkHandoff(NOW + 300)
      }
      throw new Error('unexpected')
    })
    const xOnlyRes = await selectSatspathRoute(
      baseInput({
        operatorSigner: operatorPin.slice(2),
        onchainAllowed: false,
        requestInvoice: false,
        loadAdapter: xOnlyLoader.loadAdapter,
      }),
    )
    expect(xOnlyRes.ok).toBe(true)
    if (xOnlyRes.ok) expect(xOnlyRes.verification.operatorPin).toBe(operatorPin)
    expect(xOnlyLoader.prepare.mock.calls.map(([req]) => (req as { operatorPin: string }).operatorPin)).toEqual([
      `02${operatorPin.slice(2)}`,
      operatorPin,
    ])

    // Missing ownArkAddress, wrong-operator ownArkAddress, wrong-network ownArkAddress, HTTP URL.
    const { loadAdapter, prepare } = makeAdapterLoader(async (req) => {
      if (req.rail === 'onchain') return signetOnchainHandoff(NOW + 300)
      return signetArkHandoff(NOW + 300)
    })
    const onchainRouter = makeRouter(async () => [
      optionFor(WALLET_EXIT_RAIL, async () => makeQuote({ railId: WALLET_EXIT_RAIL, fee: 300, total: 2800 })),
    ])
    for (const badArkInput of [
      { ownArkAddress: undefined },
      { ownArkAddress: mainnetArkDestination },
      { operatorUrl: 'http://operator.example' },
      { operatorUrl: `${aspOrigin}/path` },
      { operatorSigner: PIN_B },
      { operatorSigner: 'bad-signer' },
    ]) {
      prepare.mockClear()
      const res = await selectSatspathRoute(
        baseInput({
          ...badArkInput,
          requestInvoice: false,
          getRouter: async () => onchainRouter,
          loadAdapter,
        }),
      )
      expect(res.ok).toBe(true)
      if (res.ok) expect(res.verification.rail).toBe('onchain')
      expect(prepare.mock.calls.some(([req]) => req.rail === 'ark')).toBe(false)
    }

    // Non-zero Ark fee is rejected (direct transfer supports zero extra fees only).
    arkRailMock.override = () => ({
      id: 'ark',
      match: () => true,
      available: () => true,
      quote: async (req) => ({
        railId: 'ark',
        amount: req.amount!,
        fee: 1,
        total: req.amount! + 1,
        send: vi.fn(neverSend),
      }),
    })
    const nonZeroRes = await selectSatspathRoute(
      baseInput({ requestInvoice: false, getRouter: async () => onchainRouter, loadAdapter }),
    )
    expect(nonZeroRes.ok).toBe(true)
    if (nonZeroRes.ok) expect(nonZeroRes.verification.rail).toBe('onchain')
  })

  it('breaks equal-fee ties deterministically across rails and within on-chain options', async () => {
    discoverProfileMock.mockResolvedValue(lnProfile())
    const zeroLnQuote = { ...lnQuote(), fee: 0, total: 2500 }
    const { loadAdapter } = makeAdapterLoader(async (req) => {
      if (req.rail === 'ark') {
        await new Promise((resolve) => setTimeout(resolve, 25))
        return signetArkHandoff(NOW + 300)
      }
      if (req.rail === 'lightning') return lnHandoff(NOW + 300)
      throw new Error('onchain down')
    })
    const router = makeRouter(async () => [optionFor(LIGHTNING_RAIL, async () => zeroLnQuote)])

    const promise = selectSatspathRoute(baseInput({ getRouter: async () => router, loadAdapter }))
    await vi.advanceTimersByTimeAsync(25)
    const tieRes = await promise
    expect(tieRes.ok).toBe(true)
    if (tieRes.ok) {
      expect(tieRes.verification.rail).toBe('ark')
      expect(tieRes.comparedRails).toEqual(['ark', 'lightning'])
    }

    // Equal on-chain fee prefers longer expiry, then WALLET_EXIT_RAIL over ONCHAIN_SWAP_RAIL.
    const onchainLoader = makeAdapterLoader(async () => signetOnchainHandoff(NOW + 300))
    const onchainTieRouter = makeRouter(async () => [
      optionFor(ONCHAIN_SWAP_RAIL, async () =>
        makeQuote({ railId: ONCHAIN_SWAP_RAIL, fee: 300, total: 2800, validUntil: NOW + 20 }),
      ),
      optionFor(WALLET_EXIT_RAIL, async () =>
        makeQuote({ railId: WALLET_EXIT_RAIL, fee: 300, total: 2800, validUntil: NOW + 45 }),
      ),
    ])
    const onchainTieRes = await selectSatspathRoute(
      baseInput({
        offchainAllowed: false,
        requestInvoice: false,
        getRouter: async () => onchainTieRouter,
        loadAdapter: onchainLoader.loadAdapter,
      }),
    )
    expect(onchainTieRes.ok).toBe(true)
    if (onchainTieRes.ok) expect(onchainTieRes.verification.expiresAt).toBe(NOW + 45)

    // meta.expiresAt alone and conflicting with validUntil cap expiresAt to the earliest valid value.
    for (const [quoteMeta, expectedExpiry] of [
      [{ meta: { expiresAt: NOW + 18 } }, NOW + 18],
      [{ validUntil: NOW + 45, meta: { expiresAt: NOW + 18 } }, NOW + 18],
      [{ validUntil: NOW + 15, meta: { expiresAt: NOW + 45 } }, NOW + 15],
      [{ validUntil: NOW + 120, meta: { expiresAt: NOW + 90 } }, NOW + 60],
    ] as const) {
      const router = makeRouter(async () => [
        optionFor(WALLET_EXIT_RAIL, async () =>
          makeQuote({ railId: WALLET_EXIT_RAIL, fee: 350, total: 2850, ...quoteMeta }),
        ),
      ])
      const res = await selectSatspathRoute(
        baseInput({
          offchainAllowed: false,
          requestInvoice: false,
          getRouter: async () => router,
          loadAdapter: onchainLoader.loadAdapter,
        }),
      )
      expect(res.ok).toBe(true)
      if (res.ok) expect(res.verification.expiresAt).toBe(expectedExpiry)
    }

    // Invalid or expired meta.expiresAt is rejected.
    for (const badMeta of [
      { expiresAt: NOW },
      { expiresAt: NOW - 5 },
      { expiresAt: NOW + 10.5 },
      { expiresAt: 'invalid' },
      { expiresAt: null },
    ]) {
      const router = makeRouter(async () => [
        optionFor(WALLET_EXIT_RAIL, async () =>
          makeQuote({ railId: WALLET_EXIT_RAIL, fee: 350, total: 2850, meta: badMeta }),
        ),
      ])
      const res = await selectSatspathRoute(
        baseInput({
          offchainAllowed: false,
          requestInvoice: false,
          getRouter: async () => router,
          loadAdapter: onchainLoader.loadAdapter,
        }),
      )
      expect(res).toEqual({ ok: false, code: 'invalid_quote' })
    }
  })

  it('rejects invalid quotes, paymentHash mismatches, and insufficient funds', async () => {
    discoverProfileMock.mockResolvedValue(lnProfile())
    const { loadAdapter } = makeAdapterLoader(async (req) => {
      if (req.rail === 'lightning') return lnHandoff(NOW + 300)
      throw new Error('other down')
    })

    // Isolate LN by omitting operatorSigner so Ark is ineligible.
    for (const badQuote of [
      { ...lnQuote(), send: vi.fn(neverSend), meta: { paymentHash: 'ff'.repeat(32) } },
      { ...lnQuote(), send: vi.fn(neverSend), railId: WALLET_EXIT_RAIL },
      { ...lnQuote(), send: vi.fn(neverSend), total: 2509 },
      { ...lnQuote(), send: vi.fn(neverSend), fee: -1, total: 2499 },
      { ...lnQuote(), send: vi.fn(neverSend), fee: 10_000_000_000_000, total: 10_000_000_002_500 },
      { ...lnQuote(), send: vi.fn(neverSend), fee: Number.MAX_SAFE_INTEGER, total: Number.MAX_SAFE_INTEGER },
      { ...lnQuote(), send: vi.fn(neverSend), validUntil: NOW },
      { ...lnQuote(), send: vi.fn(neverSend), meta: { ...lnQuote().meta, expiresAt: NOW } },
      { ...lnQuote(), send: vi.fn(neverSend), meta: { ...lnQuote().meta, expiresAt: 'bad' } },
      {
        ...lnQuote(),
        send: vi.fn(neverSend),
        assets: { delivered: { assetId: 'a', amount: 1n }, spent: { assetId: 'b', amount: 1n } },
      },
    ]) {
      const router = makeRouter(async () => [optionFor(LIGHTNING_RAIL, async () => badQuote as unknown as RouteQuote)])
      const res = await selectSatspathRoute(
        baseInput({ onchainAllowed: false, operatorSigner: undefined, getRouter: async () => router, loadAdapter }),
      )
      expect(res).toEqual({ ok: false, code: 'invalid_quote' })
    }

    // Balance below amountSats fails early with insufficient_funds and zero calls.
    const untouchedLoad = vi.fn()
    const untouchedRouter = vi.fn()
    expect(
      await selectSatspathRoute(
        baseInput({ availableBalance: 2499, getRouter: untouchedRouter, loadAdapter: untouchedLoad }),
      ),
    ).toEqual({ ok: false, code: 'insufficient_funds' })
    expect(untouchedLoad).not.toHaveBeenCalled()
    expect(untouchedRouter).not.toHaveBeenCalled()

    // Balance fits Ark (2500) but not LN (2508) or On-chain (2900).
    const multiLoader = makeAdapterLoader(async (req) => {
      if (req.rail === 'ark') return signetArkHandoff(NOW + 300)
      if (req.rail === 'lightning') return lnHandoff(NOW + 300)
      return signetOnchainHandoff(NOW + 300)
    })
    const multiRouter = makeRouter(async (req) => {
      if (req.raw === lightning.invoice) return [optionFor(LIGHTNING_RAIL, async () => lnQuote())]
      return [optionFor(WALLET_EXIT_RAIL, async () => makeQuote({ fee: 400, total: 2900 }))]
    })
    const exactArkRes = await selectSatspathRoute(
      baseInput({ availableBalance: 2500, getRouter: async () => multiRouter, loadAdapter: multiLoader.loadAdapter }),
    )
    expect(exactArkRes.ok).toBe(true)
    if (exactArkRes.ok) {
      expect(exactArkRes.verification.rail).toBe('ark')
      expect(exactArkRes.comparedRails).toEqual(['ark'])
    }

    // insufficient_funds is prioritized over unrelated unavailable errors (Ark and on-chain down).
    const unaffordableRes = await selectSatspathRoute(
      baseInput({ availableBalance: 2505, getRouter: async () => multiRouter, loadAdapter }),
    )
    expect(unaffordableRes).toEqual({ ok: false, code: 'insufficient_funds' })
  })

  it('uses fresh completion time in resolveSatspath rather than a pre-await timestamp', async () => {
    const { loadAdapter } = makeAdapterLoader(async () => {
      // Proof appears live before await, but expires before prepare resolves.
      const handoff = signetOnchainHandoff(NOW + 5)
      vi.setSystemTime((NOW + 10) * 1000)
      return handoff
    })
    const res = await selectSatspathRoute(baseInput({ offchainAllowed: false, requestInvoice: false, loadAdapter }))
    expect(res).toEqual({ ok: false, code: 'expired_proof' })
  })

  it('uses DNSSEC-committed profile loadAdapter for signed routes and ordinary loadAdapter for DNS routes', async () => {
    const pinnedOnchain = makeAdapterLoader(async (req) => {
      if (req.rail === 'onchain' && req.identityPin === PIN_A) {
        return {
          alias: LN_ALIAS,
          rail: 'onchain',
          amount_sats: 2500,
          network: 'regtest',
          payment_uri: `bitcoin:${REGTEST_ADDR}?amount=0.00002500`,
          proof: { source: 'signed_profile', identity_pubkey: PIN_A, expires_at: null },
        }
      }
      throw new Error('unexpected pinned call')
    })
    const ordinaryOnchain = makeAdapterLoader(async (req) => {
      if (req.rail === 'onchain' && !req.identityPin) throw new Error('dnssec failed')
      if (req.rail === 'onchain' && req.identityPin === PIN_A) {
        // Different valid destination signed with the same key must NOT be used.
        return {
          alias: LN_ALIAS,
          rail: 'onchain',
          amount_sats: 2500,
          network: 'regtest',
          payment_uri: `bitcoin:${REGTEST_OTHER}?amount=0.00002500`,
          proof: { source: 'signed_profile', identity_pubkey: PIN_A, expires_at: null },
        }
      }
      throw new Error('ark down')
    })
    discoverProfileMock.mockResolvedValueOnce(
      withProfileAdapter({ identityPin: PIN_A, expiresAt: NOW + 120 }, pinnedOnchain.loadAdapter),
    )
    const regtestRouter = makeRouter(async (req) => {
      if (req.raw === REGTEST_ADDR) {
        return [optionFor(WALLET_EXIT_RAIL, async () => makeQuote({ railId: WALLET_EXIT_RAIL, fee: 320, total: 2820 }))]
      }
      return [optionFor(WALLET_EXIT_RAIL, async () => makeQuote({ railId: WALLET_EXIT_RAIL, fee: 1, total: 2501 }))]
    })
    const onchainRes = await selectSatspathRoute(
      baseInput({
        walletNetwork: 'regtest',
        offchainAllowed: false,
        requestInvoice: false,
        getRouter: async () => regtestRouter,
        loadAdapter: ordinaryOnchain.loadAdapter,
      }),
    )
    expect(onchainRes.ok).toBe(true)
    if (onchainRes.ok) {
      expect(onchainRes.verification).toMatchObject({
        rail: 'onchain',
        address: REGTEST_ADDR,
        proofSource: 'signed_profile',
        autoFeeSats: 320,
        autoOnchainRailId: WALLET_EXIT_RAIL,
        expiresAt: NOW + 60,
      })
    }
    expect(pinnedOnchain.prepare).toHaveBeenCalledTimes(1)
    expect(ordinaryOnchain.prepare.mock.calls.some(([req]) => req.rail === 'onchain' && Boolean(req.identityPin))).toBe(
      false,
    )

    // Lightning uses profile.loadAdapter; direct DNS Ark and DNS on-chain keep input.loadAdapter.
    const pinnedLn = makeAdapterLoader(async (req) => {
      if (req.rail === 'lightning') return lnHandoff(NOW + 300)
      throw new Error('pinned adapter must not handle DNS routes')
    })
    const ordinaryMulti = makeAdapterLoader(async (req) => {
      if (req.rail === 'ark') return signetArkHandoff(NOW + 300)
      if (req.rail === 'onchain' && !req.identityPin) return signetOnchainHandoff(NOW + 300)
      throw new Error('ordinary adapter must not handle signed LN route')
    })
    discoverProfileMock.mockResolvedValueOnce(withProfileAdapter(lnProfile(), pinnedLn.loadAdapter))
    const multiRouter = makeRouter(async (req) => {
      if (req.raw === lightning.invoice) {
        return [optionFor(LIGHTNING_RAIL, async () => ({ ...lnQuote(), send: vi.fn(neverSend) }))]
      }
      return [optionFor(WALLET_EXIT_RAIL, async () => makeQuote({ railId: WALLET_EXIT_RAIL, fee: 400, total: 2900 }))]
    })
    const multiRes = await selectSatspathRoute(
      baseInput({ getRouter: async () => multiRouter, loadAdapter: ordinaryMulti.loadAdapter }),
    )
    expect(multiRes.ok).toBe(true)
    if (multiRes.ok) {
      expect(multiRes.verification.rail).toBe('ark')
      expect(multiRes.comparedRails).toEqual(['ark', 'lightning', 'onchain'])
    }
    expect(pinnedLn.prepare.mock.calls.map(([req]) => req.rail)).toEqual(['lightning'])
    expect(ordinaryMulti.prepare.mock.calls.some(([req]) => req.rail === 'ark')).toBe(true)
    expect(ordinaryMulti.prepare.mock.calls.some(([req]) => req.rail === 'onchain' && !req.identityPin)).toBe(true)
    expect(ordinaryMulti.prepare.mock.calls.some(([req]) => req.rail === 'lightning')).toBe(false)

    // Non-function loadAdapter on profile fails validation.
    discoverProfileMock.mockResolvedValueOnce(withProfileAdapter(lnProfile(), 'not-a-function'))
    const badProfileRes = await selectSatspathRoute(
      baseInput({ onchainAllowed: false, operatorSigner: undefined, loadAdapter: ordinaryMulti.loadAdapter }),
    )
    expect(badProfileRes).toEqual({ ok: false, code: 'resolution_failed' })
  })

  it('bounds hanging rails independently and stops later requests after cancellation without logging', async () => {
    const logSpy = vi.spyOn(console, 'log')
    const warnSpy = vi.spyOn(console, 'warn')
    const errorSpy = vi.spyOn(console, 'error')

    // Hanging LN discovery and hanging on-chain quote cannot block Ark from winning.
    let profileIsActive: (() => boolean) | undefined
    discoverProfileMock.mockImplementation((_alias, _amount, isActive?: () => boolean) => {
      profileIsActive = isActive
      return new Promise(() => {})
    })
    const { loadAdapter } = makeAdapterLoader(async (req) => {
      if (req.rail === 'ark') return signetArkHandoff(NOW + 300)
      if (req.rail === 'onchain') return signetOnchainHandoff(NOW + 300)
      return lnHandoff(NOW + 300)
    })
    const hangingRouter = makeRouter(async () => [optionFor(WALLET_EXIT_RAIL, () => new Promise<RouteQuote>(() => {}))])
    const pending = selectSatspathRoute(baseInput({ getRouter: async () => hangingRouter, loadAdapter }))
    await vi.advanceTimersByTimeAsync(0)
    expect(profileIsActive?.()).toBe(true)
    await vi.advanceTimersByTimeAsync(PRICING_BUDGET_MS)
    expect(profileIsActive?.()).toBe(false)
    const result = await pending
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.verification.rail).toBe('ark')
      expect(result.comparedRails).toEqual(['ark'])
    }

    // Delayed loadAdapter that resolves after timeout must not invoke prepare().
    const latePrepare = vi.fn(async () => signetOnchainHandoff(NOW + 300))
    let resolveLateAdapter: ((adapter: SatspathAdapterLike) => void) | undefined
    const lateLoadAdapter = () =>
      new Promise<SatspathAdapterLike>((resolve) => {
        resolveLateAdapter = resolve
      })
    const latePending = selectSatspathRoute(
      baseInput({ offchainAllowed: false, requestInvoice: false, loadAdapter: lateLoadAdapter }),
    )
    await vi.advanceTimersByTimeAsync(PRICING_BUDGET_MS)
    expect(await latePending).toEqual({ ok: false, code: 'resolution_failed' })
    resolveLateAdapter?.({ prepare: latePrepare })
    await Promise.resolve()
    await Promise.resolve()
    expect(latePrepare).not.toHaveBeenCalled()

    // Synchronous throw in discoverSatspathProfile is isolated so Ark and on-chain still succeed.
    discoverProfileMock.mockImplementation(() => {
      throw new Error('sync discovery boom')
    })
    const fastRouter = makeRouter(async () => [
      optionFor(WALLET_EXIT_RAIL, async () => makeQuote({ railId: WALLET_EXIT_RAIL, fee: 400, total: 2900 })),
    ])
    const isolatedRes = await selectSatspathRoute(baseInput({ getRouter: async () => fastRouter, loadAdapter }))
    expect(isolatedRes.ok).toBe(true)
    if (isolatedRes.ok) {
      expect(isolatedRes.verification.rail).toBe('ark')
      expect(isolatedRes.comparedRails).toEqual(['ark', 'onchain'])
    }

    // Cancellation during failed DNSSEC prevents profile discovery and getRouter calls.
    discoverProfileMock.mockClear()
    let current = true
    const getRouterSpy = vi.fn(async () => hangingRouter)
    const cancelLoader = makeAdapterLoader(async () => {
      current = false
      throw new Error('dns failed secret-user@example.com')
    })
    const cancelledRes = await selectSatspathRoute(
      baseInput({
        offchainAllowed: false,
        requestInvoice: false,
        isCurrent: () => current,
        getRouter: getRouterSpy,
        loadAdapter: cancelLoader.loadAdapter,
      }),
    )
    expect(cancelledRes).toEqual({ ok: false, code: 'resolution_failed' })
    expect(discoverProfileMock).not.toHaveBeenCalled()
    expect(getRouterSpy).not.toHaveBeenCalled()

    // Already cancelled at entry makes zero calls.
    const zeroCalls = vi.fn()
    expect(
      await selectSatspathRoute(baseInput({ isCurrent: () => false, getRouter: zeroCalls, loadAdapter: zeroCalls })),
    ).toEqual({ ok: false, code: 'resolution_failed' })
    expect(zeroCalls).not.toHaveBeenCalled()

    expect(logSpy).not.toHaveBeenCalled()
    expect(warnSpy).not.toHaveBeenCalled()
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('rejects invalid inputs, unsupported networks, and supports mutinynet Ark-only auto routing', async () => {
    const loadSpy = vi.fn()
    expect(await selectSatspathRoute(baseInput({ alias: 'bad-alias', loadAdapter: loadSpy }))).toEqual({
      ok: false,
      code: 'invalid_alias',
    })
    for (const badAmount of ['', '0', '-5', '1.5', String(SATSPATH_MAX_SATS + 1)]) {
      expect(await selectSatspathRoute(baseInput({ amountSatsText: badAmount, loadAdapter: loadSpy }))).toEqual({
        ok: false,
        code: 'invalid_amount',
      })
    }
    for (const net of ['testnet4', 'mainnet', undefined]) {
      expect(await selectSatspathRoute(baseInput({ walletNetwork: net, loadAdapter: loadSpy }))).toEqual({
        ok: false,
        code: 'unsupported_network',
      })
    }
    expect(
      await selectSatspathRoute(baseInput({ onchainAllowed: false, offchainAllowed: false, loadAdapter: loadSpy })),
    ).toEqual({ ok: false, code: 'onchain_not_allowed' })
    expect(
      await selectSatspathRoute(
        baseInput({ walletNetwork: 'mutinynet', onchainAllowed: true, offchainAllowed: false, loadAdapter: loadSpy }),
      ),
    ).toEqual({ ok: false, code: 'offchain_not_allowed' })
    expect(loadSpy).not.toHaveBeenCalled()

    // Mutinynet runs Ark only (no on-chain or LN discovery).
    const mutinyLoader = makeAdapterLoader(async () => arkHandoff(NOW + 300))
    const mutinyRes = await selectSatspathRoute(
      baseInput({
        alias: 'alice@example.com',
        amountSatsText: '21000',
        walletNetwork: 'mutinynet',
        ownArkAddress: arkDestination,
        loadAdapter: mutinyLoader.loadAdapter,
      }),
    )
    expect(mutinyRes.ok).toBe(true)
    if (mutinyRes.ok) {
      expect(mutinyRes.verification.rail).toBe('ark')
      expect(mutinyRes.verification.network).toBe('mutinynet')
      expect(mutinyRes.comparedRails).toEqual(['ark'])
    }
    expect(mutinyLoader.prepare).toHaveBeenCalledTimes(1)
    expect(discoverProfileMock).not.toHaveBeenCalled()
  })

  it.each([
    ['LN only', false, 12, undefined, 'lightning', 12, ['lightning']],
    ['onchain only', false, undefined, 200, 'onchain', 200, ['onchain']],
    ['LN cheaper', false, 15, 200, 'lightning', 15, ['lightning', 'onchain']],
    ['BTC cheaper', false, 350, 120, 'onchain', 120, ['onchain', 'lightning']],
    ['LN/onchain tie without Ark', false, 120, 120, 'lightning', 120, ['lightning', 'onchain']],
    ['all active, Ark and LN zero', true, 0, 120, 'ark', 0, ['ark', 'lightning', 'onchain']],
  ] as const)('routes regtest alias (%s)', async (_name, ark, lnFee, onchainFee, winner, fee, compared) => {
    const decoded = decodeInvoice(regtestLightning.invoice)
    const now = decoded.timestamp + 5
    const expiry = now + 300
    vi.setSystemTime(now * 1000)

    discoverProfileMock.mockResolvedValue({
      identityPin: PIN_A,
      receiverPin: regtestLightning.receiver,
      expiresAt: expiry,
    })
    const { wallet, sendSpy } = makeWallet()
    const lnQ =
      lnFee === undefined
        ? undefined
        : makeQuote({
            railId: LIGHTNING_RAIL,
            fee: lnFee,
            total: 2500 + lnFee,
            meta: { paymentHash: decoded.paymentHash },
          })
    const onchainQ =
      onchainFee === undefined
        ? undefined
        : makeQuote({ railId: ONCHAIN_SWAP_RAIL, fee: onchainFee, total: 2500 + onchainFee })
    const router = makeRouter(async (req) => {
      if (lnQ && req.raw === regtestLightning.invoice) return [optionFor(LIGHTNING_RAIL, async () => lnQ)]
      if (onchainQ && req.raw === REGTEST_ADDR) return [optionFor(ONCHAIN_SWAP_RAIL, async () => onchainQ)]
      return []
    })
    const { loadAdapter, prepare } = makeAdapterLoader(async (req) => {
      if (req.rail === 'ark' && ark) return { ...signetArkHandoff(expiry), network: 'regtest' }
      if (req.rail === 'lightning' && lnQ) {
        const proof = { source: 'signed_profile', identity_pubkey: PIN_A, expires_at: expiry }
        return { ...lnHandoff(expiry), network: 'regtest', payment_uri: regtestLightning.invoice, proof }
      }
      if (req.rail === 'onchain' && onchainQ) {
        return {
          ...signetOnchainHandoff(expiry),
          network: 'regtest',
          payment_uri: `bitcoin:${REGTEST_ADDR}?amount=0.00002500`,
        }
      }
      throw new Error(`${req.rail} disabled`)
    })

    const ownArkAddress = new ArkAddress(hex.decode(operatorPin.slice(2)), hex.decode(PIN_A.slice(2)), 'tark').encode()
    const res = await selectSatspathRoute(
      baseInput({ walletNetwork: 'regtest', ownArkAddress, wallet, getRouter: async () => router, loadAdapter }),
    )

    const arkReq = { rail: 'ark', network: 'regtest', alias: LN_ALIAS, amountSats: 2500, operatorPin, aspOrigin }
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining(arkReq))
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.comparedRails).toEqual(compared)
    expect(res.verification).toMatchObject({
      rail: winner,
      alias: LN_ALIAS,
      network: 'regtest',
      address: winner === 'ark' ? arkDestination : winner === 'lightning' ? regtestLightning.invoice : REGTEST_ADDR,
      amountSats: 2500,
      autoFeeSats: fee,
      expiresAt: now + 60,
    })
    expect(res.verification.autoOnchainRailId).toBe(winner === 'onchain' ? ONCHAIN_SWAP_RAIL : undefined)
    if (lnQ) expect(router.options).toHaveBeenCalledWith({ raw: regtestLightning.invoice })
    expect(res.pendingLnSend).toBe(winner === 'lightning' ? lnQ : undefined)
    if (winner === 'lightning') expect(res.pendingLnSend?.meta?.paymentHash).toBe(decoded.paymentHash)
    expect(sendSpy).not.toHaveBeenCalled()
    if (lnQ) expect(lnQ.send).not.toHaveBeenCalled()
    if (onchainQ) expect(onchainQ.send).not.toHaveBeenCalled()
  })

  it('falls back to hosted bitcoin companion onchain record when Ark is disabled and no profile exists', async () => {
    const alias = 'alice@daemon.satspath.com'
    const companion = 'alice@btc.daemon.satspath.com'
    discoverProfileMock.mockResolvedValue(undefined)
    const { loadAdapter, prepare } = makeAdapterLoader(async (req) => {
      if (req.rail === 'ark') throw new Error('ark disabled')
      if (req.rail === 'onchain' && !req.identityPin && req.alias === companion && req.network === 'mainnet') {
        const handoff = mainnetOnchainHandoff(NOW + 300)
        const proof = { ...handoff.proof, dns_name: 'alice.user._bitcoin-payment.btc.daemon.satspath.com' }
        return { ...handoff, alias: companion, proof }
      }
      throw new Error(`unexpected ${req.rail}`)
    })
    const onchainQuote = makeQuote({ railId: WALLET_EXIT_RAIL, amount: 21_000, fee: 600, total: 21_600 })
    const router = makeRouter(async () => [optionFor(WALLET_EXIT_RAIL, async () => onchainQuote)])
    const res = await selectSatspathRoute(
      baseInput({
        alias,
        amountSatsText: '21000',
        walletNetwork: 'bitcoin',
        ownArkAddress: mainnetArkDestination,
        offchainAllowed: true,
        requestInvoice: true,
        getRouter: async () => router,
        loadAdapter,
      }),
    )
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.verification).toMatchObject({ rail: 'onchain', alias, network: 'bitcoin', address: MAINNET_ADDR })
    expect(res.comparedRails).toEqual(['onchain'])
    expect(prepare.mock.calls.some(([req]) => req.rail === 'lightning')).toBe(false)
    expect(discoverProfileMock).toHaveBeenCalledWith(alias, 21_000, expect.any(Function))
  })

  it.each([
    {
      alias: 'alice@satspath.com',
      arkAlias: 'alice@ark.satspath.com',
      arkDns: 'alice.user._bitcoin-payment.ark.satspath.com',
      btcAlias: 'alice@btc.satspath.com',
      btcDns: 'alice.user._bitcoin-payment.btc.satspath.com',
    },
    {
      alias: 'alice@daemon.satspath.com',
      arkAlias: 'alice@daemon.ark.satspath.com',
      arkDns: 'alice.user._bitcoin-payment.daemon.ark.satspath.com',
      btcAlias: 'alice@btc.daemon.satspath.com',
      btcDns: 'alice.user._bitcoin-payment.btc.daemon.satspath.com',
    },
  ])('resolves both split Ark and on-chain via the original alias $alias', async (tc) => {
    discoverProfileMock.mockResolvedValue(undefined)
    const { loadAdapter, prepare } = makeAdapterLoader(async (req) => {
      if (req.rail === 'ark' && req.alias === tc.alias) throw new Error('missing standard TXT')
      if (req.rail === 'ark' && req.alias === tc.arkAlias) {
        const handoff = mainnetArkHandoff(NOW + 300)
        return {
          ...handoff,
          alias: tc.arkAlias,
          proof: { source: 'dnssec', dns_name: tc.arkDns, expires_at: NOW + 300 },
        }
      }
      if (req.rail === 'onchain' && req.alias === tc.btcAlias) {
        const handoff = mainnetOnchainHandoff(NOW + 300)
        return {
          ...handoff,
          alias: tc.btcAlias,
          proof: { source: 'dnssec', dns_name: tc.btcDns, expires_at: NOW + 300 },
        }
      }
      throw new Error(`unexpected ${req.rail}:${req.alias}`)
    })
    const onchainQuote = makeQuote({ railId: WALLET_EXIT_RAIL, amount: 21_000, fee: 600, total: 21_600 })
    const router = makeRouter(async () => [optionFor(WALLET_EXIT_RAIL, async () => onchainQuote)])
    const res = await selectSatspathRoute(
      baseInput({
        alias: tc.alias,
        amountSatsText: '21000',
        walletNetwork: 'bitcoin',
        ownArkAddress: mainnetArkDestination,
        offchainAllowed: true,
        requestInvoice: false,
        getRouter: async () => router,
        loadAdapter,
      }),
    )
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.verification).toMatchObject({
      rail: 'ark',
      alias: tc.alias,
      displayAlias: tc.alias,
      proofSubject: tc.arkDns,
      address: mainnetArkDestination,
    })
    expect(res.comparedRails).toEqual(['ark', 'onchain'])
    expect(prepare.mock.calls.map(([req]) => [req.rail, req.alias])).toEqual(
      expect.arrayContaining([
        ['ark', tc.alias],
        ['ark', tc.arkAlias],
        ['onchain', tc.btcAlias],
      ]),
    )
  })

  describe('hosted Lightning auto-resolution', () => {
    const HOSTED = 'alice@daemon.satspath.com'
    const idSk = secp256k1.utils.randomSecretKey()
    const idPk = hex.encode(secp256k1.getPublicKey(idSk, true))
    const payeeSk = secp256k1.utils.randomSecretKey()
    const [hA, hB] = ['a', 'b'].map((s) => sha256(new TextEncoder().encode(s)))
    const opt = { hrp: 'lnbc210u', timestamp: NOW, expiry: 300, secretKey: payeeSk, includePayee: true }
    const [invA, invB] = [buildTestBolt11({ ...opt, paymentHash: hA }), buildTestBolt11({ ...opt, paymentHash: hB })]
    const withReq = (fn: unknown, exp = NOW + 300) =>
      Object.defineProperty({ identityPin: idPk, expiresAt: exp }, 'requestHostedInvoice', { value: fn })
    const inFor = (o: Partial<SatspathAutoInput> = {}) =>
      baseInput({
        alias: HOSTED,
        amountSatsText: '21000',
        walletNetwork: 'bitcoin',
        ownArkAddress: mainnetArkDestination,
        ...o,
      })
    const q = (railId: string, amount: number, fee: number, meta?: Record<string, unknown>) =>
      makeQuote({ railId, amount, fee, total: amount + fee, ...(meta ? { meta } : {}) })
    const off = () => makeAdapterLoader(async () => Promise.reject(new Error('disabled')))
    const btc = () => {
      const h = mainnetOnchainHandoff(NOW + 300)
      return {
        ...h,
        alias: 'alice@btc.daemon.satspath.com',
        proof: { ...h.proof, dns_name: 'alice.user._bitcoin-payment.btc.daemon.satspath.com' },
      }
    }
    const run = async <T>(signed: string, returned: string, exp: number, fn: () => Promise<T>): Promise<T> => {
      const req = createHostedLightningRequester({
        alias: HOSTED,
        profileHash: 'ab'.repeat(32),
        identityPin: idPk,
        expiresAt: exp,
      })
      discoverProfileMock.mockResolvedValueOnce(withReq(req, exp))
      const spy = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_u, init) => {
        const d = hostedInvoiceSigningHash({
          ...JSON.parse(String(init?.body)),
          invoice: signed,
          receiverPin: invA.receiverPin,
          expiresAt: NOW + 120,
        })
        const sig = hex.encode(secp256k1.sign(d, idSk, { prehash: false, format: 'compact', lowS: true }))
        return new Response(
          JSON.stringify({ invoice: returned, receiverPin: invA.receiverPin, expiresAt: NOW + 120, signature: sig }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      })
      try {
        return await fn()
      } finally {
        spy.mockRestore()
      }
    }

    it.each([
      [15, null, NOW + 90, 'lightning', ['lightning']],
      [20, 400, NOW + 300, 'lightning', ['lightning', 'onchain']],
      [500, 180, NOW + 300, 'onchain', ['onchain', 'lightning']],
    ] as const)(
      'prices hosted LN (%i) vs BTC (%s) with expiry %i -> %s',
      async (lnFee, btcFee, exp, winner, compared) => {
        const ln = q(LIGHTNING_RAIL, 21_000, lnFee, { paymentHash: hex.encode(hA) })
        const router = makeRouter(async (r) =>
          r.raw === invA.invoice
            ? [optionFor(LIGHTNING_RAIL, async () => ln)]
            : r.raw === MAINNET_ADDR && btcFee !== null
              ? [optionFor(WALLET_EXIT_RAIL, async () => q(WALLET_EXIT_RAIL, 21_000, btcFee))]
              : [],
        )
        const { loadAdapter, prepare } = makeAdapterLoader(async (r) =>
          btcFee !== null && r.rail === 'onchain' && !r.identityPin ? btc() : Promise.reject(new Error('disabled')),
        )
        const res = await run(invA.invoice, invA.invoice, exp, () =>
          selectSatspathRoute(inFor({ getRouter: async () => router, loadAdapter })),
        )
        expect(res).toMatchObject({
          ok: true,
          comparedRails: compared,
          verification: { rail: winner, autoFeeSats: winner === 'lightning' ? lnFee : btcFee, expiresAt: NOW + 60 },
        })
        if (winner === 'lightning' && res.ok)
          expect(res.verification).toMatchObject({
            address: invA.invoice,
            proofSource: 'signed_profile',
            proofSubject: idPk,
            receiverPin: invA.receiverPin,
          })
        if (res.ok) expect(res.pendingLnSend).toBe(winner === 'lightning' ? ln : undefined)
        expect(prepare.mock.calls.some(([r]) => r.rail === 'lightning')).toBe(false)
      },
    )

    it('rejects exact-invoice substitution before quoting', async () => {
      const router = makeRouter(async () => [])
      const res = await run(invA.invoice, invB.invoice, NOW + 300, () =>
        selectSatspathRoute(
          inFor({
            onchainAllowed: false,
            operatorSigner: undefined,
            getRouter: async () => router,
            loadAdapter: off().loadAdapter,
          }),
        ),
      )
      expect(res).toEqual({ ok: false, code: 'verification_failed' })
      expect(router.options).not.toHaveBeenCalled()
    })

    it.each([
      { network: 'bitcoin', consent: false, amount: '21000' },
      { network: 'signet', consent: true, amount: '2500' },
    ])('skips hosted invoices on $network with consent=$consent', async ({ network, consent, amount }) => {
      const requestInvoice = vi.fn()
      discoverProfileMock.mockResolvedValueOnce(withReq(requestInvoice))
      const router = makeRouter(async (r) => [
        optionFor(WALLET_EXIT_RAIL, async () => q(WALLET_EXIT_RAIL, r.amount ?? 0, 300)),
      ])
      const sig = {
        ...signetOnchainHandoff(NOW + 300),
        alias: HOSTED,
        proof: { source: 'dnssec', dns_name: 'alice.user._bitcoin-payment.daemon.satspath.com', expires_at: NOW + 300 },
      }
      const { loadAdapter } = makeAdapterLoader(async (r) =>
        r.rail === 'onchain' ? (r.network === 'mainnet' ? btc() : sig) : Promise.reject(new Error('disabled')),
      )
      const result = await selectSatspathRoute(
        inFor({
          amountSatsText: amount,
          walletNetwork: network,
          requestInvoice: consent,
          ownArkAddress: undefined,
          getRouter: async () => router,
          loadAdapter,
        }),
      )
      expect(result).toMatchObject({ ok: true, verification: { rail: 'onchain' } })
      if (consent) expect(discoverProfileMock).toHaveBeenCalledWith(HOSTED, Number(amount), expect.any(Function))
      else expect(discoverProfileMock).not.toHaveBeenCalled()
      expect(requestInvoice).not.toHaveBeenCalled()
    })

    it('aborts hosted invoice signal on pricing budget timeout', async () => {
      let sig: AbortSignal | undefined
      discoverProfileMock.mockResolvedValueOnce(
        withReq(({ signal }: { signal?: AbortSignal }) => ((sig = signal), new Promise(() => {}))),
      )
      const pending = selectSatspathRoute(inFor({ loadAdapter: off().loadAdapter }))
      await vi.advanceTimersByTimeAsync(0)
      expect(sig?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(PRICING_BUDGET_MS)
      expect(sig?.aborted).toBe(true)
      expect(await pending).toEqual({ ok: false, code: 'resolution_failed' })
    })
  })

  describe('hosted alias registry rails veto', () => {
    const HOSTED = 'alice@daemon.satspath.com'
    const DIGEST = 'ab'.repeat(32)
    const originalLocation = window.location
    const pilotLocation = {
      protocol: 'https:',
      hostname: 'daemon.satspath.com',
      origin: 'https://daemon.satspath.com',
      port: '',
    }
    const idSk = secp256k1.utils.randomSecretKey()
    const idPk = hex.encode(secp256k1.getPublicKey(idSk, true))
    const payeeSk = secp256k1.utils.randomSecretKey()
    const paymentHash = sha256(new TextEncoder().encode('rails-veto-ln'))
    const inv = buildTestBolt11({
      hrp: 'lnbc210u',
      timestamp: NOW,
      expiry: 300,
      secretKey: payeeSk,
      includePayee: true,
      paymentHash,
    })

    const setLocation = (value: Partial<Location>) => {
      Object.defineProperty(window, 'location', { configurable: true, value })
    }
    const railsResponse = (
      rails: { ark: boolean; lightning: boolean; onchain: boolean },
      opts: { alias?: string; revision?: number; pending?: boolean } = {},
    ) =>
      new Response(
        JSON.stringify({
          alias: opts.alias ?? HOSTED,
          digest: DIGEST,
          revision: opts.revision ?? 1,
          rails,
          pending: opts.pending ?? false,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    const hostedInvoiceResponse = (init?: RequestInit) => {
      const digest = hostedInvoiceSigningHash({
        ...JSON.parse(String(init?.body)),
        invoice: inv.invoice,
        receiverPin: inv.receiverPin,
        expiresAt: NOW + 120,
      })
      const signature = hex.encode(secp256k1.sign(digest, idSk, { prehash: false, format: 'compact', lowS: true }))
      return new Response(
        JSON.stringify({ invoice: inv.invoice, receiverPin: inv.receiverPin, expiresAt: NOW + 120, signature }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    const makeProfileWithHostedLn = (exp = NOW + 300) =>
      Object.defineProperty({ identityPin: idPk, expiresAt: exp }, 'requestHostedInvoice', {
        value: createHostedLightningRequester({
          alias: HOSTED,
          profileHash: 'cd'.repeat(32),
          identityPin: idPk,
          expiresAt: exp,
        }),
      })
    const mainnetInput = (o: Partial<SatspathAutoInput> = {}) =>
      baseInput({
        alias: HOSTED,
        amountSatsText: '21000',
        walletNetwork: 'bitcoin',
        ownArkAddress: mainnetArkDestination,
        ...o,
      })
    const dnsNameFor = (alias: string) => {
      const [name, domain] = alias.split('@')
      return `${name}.user._bitcoin-payment.${domain}`
    }
    const staleArkAndBtcLoader = () =>
      makeAdapterLoader(async (req) => {
        if (req.rail === 'ark') {
          const h = mainnetArkHandoff(NOW + 300)
          return { ...h, alias: HOSTED, proof: { ...h.proof, dns_name: dnsNameFor(HOSTED) } }
        }
        if (req.rail === 'onchain' && !req.identityPin) {
          const h = mainnetOnchainHandoff(NOW + 300)
          const isCompanion = req.alias === 'alice@btc.daemon.satspath.com'
          const onchainAlias = isCompanion ? req.alias : HOSTED
          return { ...h, alias: onchainAlias, proof: { ...h.proof, dns_name: dnsNameFor(onchainAlias) } }
        }
        throw new Error(`unexpected ${req.rail}`)
      })
    const btcAndLnRouter = () => {
      const ln = makeQuote({
        railId: LIGHTNING_RAIL,
        amount: 21_000,
        fee: 15,
        total: 21_015,
        meta: { paymentHash: hex.encode(paymentHash) },
      })
      const router = makeRouter(async (req) => {
        if (req.raw === inv.invoice) return [optionFor(LIGHTNING_RAIL, async () => ln)]
        if (req.raw === MAINNET_ADDR) {
          return [
            optionFor(WALLET_EXIT_RAIL, async () =>
              makeQuote({ railId: WALLET_EXIT_RAIL, amount: 21_000, fee: 400, total: 21_400 }),
            ),
          ]
        }
        return []
      })
      return { ln, router }
    }

    beforeEach(() => {
      setLocation(pilotLocation)
    })

    afterEach(() => {
      setLocation(originalLocation)
      vi.restoreAllMocks()
    })

    it('vetoes stale Ark DNS and BTC when registry allows only Lightning, without sending amount', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        if (String(url).startsWith('/api/aliases/rails')) {
          return railsResponse({ ark: false, lightning: true, onchain: false })
        }
        return hostedInvoiceResponse(init)
      })
      discoverProfileMock.mockResolvedValueOnce(makeProfileWithHostedLn())
      const { loadAdapter, prepare } = staleArkAndBtcLoader()
      const { ln, router } = btcAndLnRouter()

      const res = await selectSatspathRoute(mainnetInput({ getRouter: async () => router, loadAdapter }))

      expect(res.ok).toBe(true)
      if (!res.ok) return
      expect(res.verification).toMatchObject({
        rail: 'lightning',
        alias: HOSTED,
        address: inv.invoice,
        autoFeeSats: 15,
      })
      expect(res.pendingLnSend).toBe(ln)
      expect(res.comparedRails).toEqual(['lightning'])
      expect(prepare).not.toHaveBeenCalled()
      expect(fetchSpy.mock.calls[0]?.[0]).toBe(`/api/aliases/rails?alias=${encodeURIComponent(HOSTED)}`)
      expect(String(fetchSpy.mock.calls[0]?.[0])).not.toContain('amount')
      expect(fetchSpy.mock.calls[0]?.[1]).toMatchObject({
        method: 'GET',
        mode: 'same-origin',
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        signal: expect.any(AbortSignal),
      })
      expect(vi.getTimerCount()).toBe(0)
    })

    it('returns invoice_consent_required when registry allows only Lightning and requestInvoice is false', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        railsResponse({ ark: false, lightning: true, onchain: false }),
      )
      const { loadAdapter, prepare } = staleArkAndBtcLoader()
      const getRouter = vi.fn()

      for (const override of [{}, { operatorUrl: undefined, operatorSigner: undefined }]) {
        const res = await selectSatspathRoute(
          mainnetInput({ requestInvoice: false, ...override, getRouter, loadAdapter }),
        )
        expect(res).toEqual({ ok: false, code: 'invoice_consent_required' })
      }
      expect(prepare).not.toHaveBeenCalled()
      expect(discoverProfileMock).not.toHaveBeenCalled()
      expect(getRouter).not.toHaveBeenCalled()
    })

    it('never requests an invoice when registry disables Lightning and keeps zero-fee Ark first', async () => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(railsResponse({ ark: true, lightning: false, onchain: true }))
      const { loadAdapter, prepare } = staleArkAndBtcLoader()
      const { router } = btcAndLnRouter()

      const res = await selectSatspathRoute(mainnetInput({ getRouter: async () => router, loadAdapter }))

      expect(res.ok).toBe(true)
      if (!res.ok) return
      expect(res.verification.rail).toBe('ark')
      expect(res.comparedRails).toEqual(['ark', 'onchain'])
      expect(discoverProfileMock).not.toHaveBeenCalled()
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(prepare.mock.calls.some(([r]) => r.rail === 'lightning')).toBe(false)
    })

    it('does not fall back to stale Ark or BTC when Lightning is the only enabled rail and fails', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        railsResponse({ ark: false, lightning: true, onchain: false }),
      )
      discoverProfileMock.mockResolvedValueOnce(undefined)
      const { loadAdapter, prepare } = staleArkAndBtcLoader()
      const { router } = btcAndLnRouter()

      const res = await selectSatspathRoute(mainnetInput({ getRouter: async () => router, loadAdapter }))

      expect(res).toEqual({ ok: false, code: 'resolution_failed' })
      expect(prepare).not.toHaveBeenCalled()
    })

    it('aborts on pending registry state, all rails disabled, and unexpected registry errors', async () => {
      const { loadAdapter, prepare } = staleArkAndBtcLoader()
      const getRouter = vi.fn()
      const responses: (() => Promise<Response>)[] = [
        async () => railsResponse({ ark: false, lightning: true, onchain: false }, { pending: true }),
        async () => railsResponse({ ark: false, lightning: false, onchain: false }),
        async () => new Response('down', { status: 503 }),
        async () => new Response('error', { status: 500 }),
        async () => new Response('limited', { status: 429 }),
        async () => new Response('not-json', { status: 200, headers: { 'content-type': 'application/json' } }),
        async () => Promise.reject(new TypeError('network error')),
      ]

      for (const respond of responses) {
        vi.spyOn(globalThis, 'fetch').mockImplementationOnce(respond)
        const res = await selectSatspathRoute(mainnetInput({ getRouter, loadAdapter }))
        expect(res).toEqual({ ok: false, code: 'resolution_failed' })
      }
      expect(prepare).not.toHaveBeenCalled()
      expect(discoverProfileMock).not.toHaveBeenCalled()
      expect(getRouter).not.toHaveBeenCalled()
    })

    it('aborts registry GET after 3 seconds and clears timers', async () => {
      let signal: AbortSignal | undefined
      vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_url, init) => {
        signal = init?.signal ?? undefined
        return new Promise<Response>(() => {})
      })
      const { loadAdapter, prepare } = staleArkAndBtcLoader()
      const getRouter = vi.fn()

      const pending = selectSatspathRoute(mainnetInput({ getRouter, loadAdapter }))
      await vi.advanceTimersByTimeAsync(2_999)
      expect(signal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(signal?.aborted).toBe(true)
      expect(await pending).toEqual({ ok: false, code: 'resolution_failed' })
      expect(vi.getTimerCount()).toBe(0)
      expect(prepare).not.toHaveBeenCalled()
      expect(discoverProfileMock).not.toHaveBeenCalled()
      expect(getRouter).not.toHaveBeenCalled()
    })

    it('aborts selection when isCurrent becomes stale during registry GET', async () => {
      let current = true
      let signal: AbortSignal | undefined
      let resolveFetch!: (res: Response) => void
      vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_url, init) => {
        signal = init?.signal ?? undefined
        return new Promise<Response>((resolve) => {
          resolveFetch = resolve
        })
      })
      const { loadAdapter, prepare } = staleArkAndBtcLoader()
      const getRouter = vi.fn()

      const pending = selectSatspathRoute(mainnetInput({ isCurrent: () => current, getRouter, loadAdapter }))
      await vi.advanceTimersByTimeAsync(0)
      current = false
      resolveFetch(railsResponse({ ark: false, lightning: true, onchain: false }))

      expect(await pending).toEqual({ ok: false, code: 'resolution_failed' })
      expect(signal?.aborted).toBe(true)
      expect(prepare).not.toHaveBeenCalled()
      expect(discoverProfileMock).not.toHaveBeenCalled()
      expect(getRouter).not.toHaveBeenCalled()
    })

    it('preserves existing DNS+WASM routing when registry returns 404 (not_eligible)', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('not found', { status: 404 }))
      const { loadAdapter } = staleArkAndBtcLoader()
      const { router } = btcAndLnRouter()

      const res = await selectSatspathRoute(
        mainnetInput({ requestInvoice: false, getRouter: async () => router, loadAdapter }),
      )

      expect(res.ok).toBe(true)
      if (!res.ok) return
      expect(res.verification.rail).toBe('ark')
      expect(res.comparedRails).toEqual(['ark', 'onchain'])
    })

    it('skips registry GET for non-hosted domains, legacy labels, non-bitcoin networks, and other origins', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected registry GET'))
      const { loadAdapter } = makeAdapterLoader(async (req) => {
        if (req.rail === 'ark') {
          const h = req.network === 'mainnet' ? mainnetArkHandoff(NOW + 300) : arkHandoff(NOW + 300)
          return {
            ...h,
            alias: req.alias,
            amount_sats: req.amountSats,
            network: req.network === 'mainnet' ? 'bitcoin' : req.network,
            proof: { ...h.proof, dns_name: dnsNameFor(req.alias) },
          }
        }
        throw new Error(`unexpected ${req.rail}`)
      })

      for (const override of [
        { alias: 'alice@example.com' },
        { alias: 'chello@daemon.satspath.com' },
        { walletNetwork: 'signet', ownArkAddress: arkDestination },
        { walletNetwork: 'mutinynet', ownArkAddress: arkDestination },
        { walletNetwork: 'regtest', ownArkAddress: arkDestination },
      ]) {
        const res = await selectSatspathRoute(
          mainnetInput({ onchainAllowed: false, requestInvoice: false, ...override, loadAdapter }),
        )
        expect(res.ok).toBe(true)
      }

      for (const loc of [
        { protocol: 'http:', hostname: 'localhost', origin: 'http://localhost:3000', port: '3000' },
        {
          protocol: 'https:',
          hostname: 'preview.daemon.satspath.com',
          origin: 'https://preview.daemon.satspath.com',
          port: '',
        },
        {
          protocol: 'https:',
          hostname: 'daemon.satspath.com',
          origin: 'https://daemon.satspath.com:8443',
          port: '8443',
        },
      ]) {
        setLocation(loc)
        const res = await selectSatspathRoute(
          mainnetInput({ onchainAllowed: false, requestInvoice: false, loadAdapter }),
        )
        expect(res.ok).toBe(true)
      }

      // Cheap balance check runs before GET.
      setLocation(pilotLocation)
      expect(await selectSatspathRoute(mainnetInput({ availableBalance: 1, loadAdapter }))).toEqual({
        ok: false,
        code: 'insufficient_funds',
      })
      expect(fetchSpy).not.toHaveBeenCalled()
    })
  })

  describe('sendMax mode', () => {
    const HOSTED = 'alice@daemon.satspath.com'
    const HOSTED_BTC_ALIAS = 'alice@btc.daemon.satspath.com'
    const HOSTED_BTC_DNS = 'alice.user._bitcoin-payment.btc.daemon.satspath.com'
    const RAILS_DIGEST = 'ab'.repeat(32)
    const idSk = secp256k1.utils.randomSecretKey()
    const idPk = hex.encode(secp256k1.getPublicKey(idSk, true))
    const payeeSk = secp256k1.utils.randomSecretKey()
    const BALANCE = 1611

    type HostedInv = ReturnType<typeof makeHostedInvoice>

    const makeHostedInvoice = (amountSats: number, tag: string) => {
      const paymentHash = sha256(new TextEncoder().encode(`max-${amountSats}-${tag}`))
      const built = buildTestBolt11({
        hrp: `lnbc${amountSats * 10}n`,
        timestamp: NOW,
        expiry: 300,
        secretKey: payeeSk,
        includePayee: true,
        paymentHash,
      })
      return { ...built, paymentHashHex: hex.encode(paymentHash), amountSats }
    }

    const withHostedReq = (exp = NOW + 300) =>
      Object.defineProperty({ identityPin: idPk, expiresAt: exp }, 'requestHostedInvoice', {
        value: createHostedLightningRequester({
          alias: HOSTED,
          profileHash: 'cd'.repeat(32),
          identityPin: idPk,
          expiresAt: exp,
        }),
      })

    const lnQuoteFor = (inv: HostedInv, fee: number, overrides: Partial<RouteQuote> = {}) =>
      makeQuote({
        railId: LIGHTNING_RAIL,
        amount: inv.amountSats,
        fee,
        total: inv.amountSats + fee,
        meta: { paymentHash: inv.paymentHashHex },
        ...overrides,
      })

    const lnRouterFor = (entries: [HostedInv, () => Promise<RouteQuote> | RouteQuote][]) =>
      makeRouter(async (req) => {
        const match = entries.find(([inv]) => inv.invoice === req.raw)
        return match ? [optionFor(LIGHTNING_RAIL, async () => match[1]())] : []
      })

    const mockHostedFetch = (byAmount: Map<number, HostedInv>) =>
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body))
        const inv = byAmount.get(body.amountSats)
        if (!inv) return new Response('missing invoice', { status: 404 })
        const expiresAt = NOW + 120
        const digest = hostedInvoiceSigningHash({
          ...body,
          invoice: inv.invoice,
          receiverPin: inv.receiverPin,
          expiresAt,
        })
        const signature = hex.encode(secp256k1.sign(digest, idSk, { prehash: false, format: 'compact', lowS: true }))
        return new Response(
          JSON.stringify({ invoice: inv.invoice, receiverPin: inv.receiverPin, expiresAt, signature }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      })

    const maxInput = (overrides: Partial<SatspathAutoInput> = {}) =>
      baseInput({
        alias: HOSTED,
        amountSatsText: String(BALANCE),
        walletNetwork: 'bitcoin',
        ownArkAddress: mainnetArkDestination,
        availableBalance: BALANCE,
        sendMax: true,
        ...overrides,
      })

    const disabledLoader = () => makeAdapterLoader(async () => Promise.reject(new Error('disabled')))

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('deducts fee for 1611 sat LN-only hosted alias with fresh invoices while manual mode rejects 1611', async () => {
      const inv1611 = makeHostedInvoice(1611, 'a')
      const inv1603 = makeHostedInvoice(1603, 'b')
      mockHostedFetch(
        new Map([
          [1611, inv1611],
          [1603, inv1603],
        ]),
      )
      discoverProfileMock.mockImplementation(async () => withHostedReq())

      const quote1611 = lnQuoteFor(inv1611, 8)
      const quote1603 = lnQuoteFor(inv1603, 8)
      const router = lnRouterFor([
        [inv1611, () => quote1611],
        [inv1603, () => quote1603],
      ])
      const { loadAdapter } = disabledLoader()

      // Same input manually must remain receiver-exact and fail insufficient_funds.
      const manualRes = await selectSatspathRoute(
        maxInput({ sendMax: false, getRouter: async () => router, loadAdapter }),
      )
      expect(manualRes).toEqual({ ok: false, code: 'insufficient_funds' })

      discoverProfileMock.mockClear()
      const maxRes = await selectSatspathRoute(maxInput({ getRouter: async () => router, loadAdapter }))
      expect(maxRes.ok).toBe(true)
      if (!maxRes.ok) return
      expect(maxRes.verification).toMatchObject({
        rail: 'lightning',
        alias: HOSTED,
        address: inv1603.invoice,
        amountSats: 1603,
        autoFeeSats: 8,
      })
      expect(maxRes.verification.amountSats + (maxRes.verification.autoFeeSats ?? 0)).toBe(BALANCE)
      expect(maxRes.pendingLnSend).toBe(quote1603)
      expect(maxRes.pendingLnSend?.meta?.paymentHash).toBe(inv1603.paymentHashHex)
      expect(inv1603.invoice).not.toBe(inv1611.invoice)
      expect(inv1603.paymentHashHex).not.toBe(inv1611.paymentHashHex)
      expect(discoverProfileMock).toHaveBeenCalledTimes(2)
      expect(discoverProfileMock.mock.calls.map((c) => c[1])).toEqual([1611, 1603])
      expect(quote1611.send).not.toHaveBeenCalled()
      expect(quote1603.send).not.toHaveBeenCalled()
    })

    it('retries when fee changes up to 4 attempts, stops on cycles, exhaustion, and zero fee on retry', async () => {
      const setupSequence = (seq: [number, number][]) => {
        const invoices = new Map<number, HostedInv>()
        const entries: [HostedInv, () => RouteQuote][] = []
        seq.forEach(([amount, fee], idx) => {
          const inv = makeHostedInvoice(amount, `s${idx}`)
          invoices.set(amount, inv)
          entries.push([inv, () => lnQuoteFor(inv, fee)])
        })
        const fetchSpy = mockHostedFetch(invoices)
        discoverProfileMock.mockImplementation(async () => withHostedReq())
        return { router: lnRouterFor(entries), fetchSpy }
      }

      const { loadAdapter } = disabledLoader()

      // Converges on 4th attempt: 8 -> 10 -> 12 -> 12.
      const ok4 = setupSequence([
        [1611, 8],
        [1603, 10],
        [1601, 12],
        [1599, 12],
      ])
      discoverProfileMock.mockClear()
      const res4 = await selectSatspathRoute(maxInput({ getRouter: async () => ok4.router, loadAdapter }))
      expect(res4.ok).toBe(true)
      if (res4.ok) {
        expect(res4.verification.amountSats).toBe(1599)
        expect(res4.verification.autoFeeSats).toBe(12)
        expect(res4.verification.amountSats + (res4.verification.autoFeeSats ?? 0)).toBe(BALANCE)
      }
      expect(discoverProfileMock).toHaveBeenCalledTimes(4)
      ok4.fetchSpy.mockRestore()

      // Exhausts 4 attempts: 8 -> 10 -> 12 -> 14.
      const exhaust = setupSequence([
        [1611, 8],
        [1603, 10],
        [1601, 12],
        [1599, 14],
      ])
      discoverProfileMock.mockClear()
      expect(await selectSatspathRoute(maxInput({ getRouter: async () => exhaust.router, loadAdapter }))).toEqual({
        ok: false,
        code: 'invalid_quote',
      })
      expect(discoverProfileMock).toHaveBeenCalledTimes(4)
      exhaust.fetchSpy.mockRestore()

      // Stops immediately on cycle: 8 -> 10 -> 8 (1603 already tried).
      const cycle = setupSequence([
        [1611, 8],
        [1603, 10],
        [1601, 8],
      ])
      discoverProfileMock.mockClear()
      expect(await selectSatspathRoute(maxInput({ getRouter: async () => cycle.router, loadAdapter }))).toEqual({
        ok: false,
        code: 'invalid_quote',
      })
      expect(discoverProfileMock).toHaveBeenCalledTimes(3)
      cycle.fetchSpy.mockRestore()

      // Stops when fee drops to 0 on retry (1603 + 0 !== 1611).
      const zeroRetry = setupSequence([
        [1611, 8],
        [1603, 0],
      ])
      discoverProfileMock.mockClear()
      expect(await selectSatspathRoute(maxInput({ getRouter: async () => zeroRetry.router, loadAdapter }))).toEqual({
        ok: false,
        code: 'invalid_quote',
      })
      expect(discoverProfileMock).toHaveBeenCalledTimes(2)
      zeroRetry.fetchSpy.mockRestore()
    })

    it('prefers zero-cost Ark immediately on attempt 1 with no retries', async () => {
      discoverProfileMock.mockResolvedValue(withHostedReq())
      const inv1611 = makeHostedInvoice(1611, 'ark')
      mockHostedFetch(new Map([[1611, inv1611]]))
      const { loadAdapter, prepare } = makeAdapterLoader(async (req) => {
        if (req.rail === 'ark') {
          const h = mainnetArkHandoff(NOW + 300)
          return {
            ...h,
            alias: HOSTED,
            amount_sats: req.amountSats,
            payment_uri: `bitcoin:?ark=${mainnetArkDestination}&amount=${(req.amountSats / 1e8).toFixed(8)}`,
            proof: { ...h.proof, dns_name: 'alice.user._bitcoin-payment.daemon.satspath.com' },
          }
        }
        if (req.rail === 'onchain' && !req.identityPin) {
          const h = mainnetOnchainHandoff(NOW + 300)
          const onchainAlias = req.alias === HOSTED_BTC_ALIAS ? HOSTED_BTC_ALIAS : HOSTED
          const dnsName =
            onchainAlias === HOSTED_BTC_ALIAS ? HOSTED_BTC_DNS : 'alice.user._bitcoin-payment.daemon.satspath.com'
          return {
            ...h,
            alias: onchainAlias,
            amount_sats: req.amountSats,
            payment_uri: `bitcoin:${MAINNET_ADDR}?amount=${(req.amountSats / 1e8).toFixed(8)}`,
            proof: { ...h.proof, dns_name: dnsName },
          }
        }
        throw new Error(`unexpected ${req.rail}`)
      })
      const router = makeRouter(async (req) => {
        if (req.raw === inv1611.invoice) return [optionFor(LIGHTNING_RAIL, async () => lnQuoteFor(inv1611, 8))]
        if (req.raw === MAINNET_ADDR) {
          return [
            optionFor(WALLET_EXIT_RAIL, async () =>
              makeQuote({ railId: WALLET_EXIT_RAIL, amount: 1611, fee: 400, total: 2011 }),
            ),
          ]
        }
        return []
      })

      const res = await selectSatspathRoute(maxInput({ getRouter: async () => router, loadAdapter }))
      expect(res.ok).toBe(true)
      if (!res.ok) return
      expect(res.verification).toMatchObject({ rail: 'ark', amountSats: 1611, autoFeeSats: 0 })
      expect(res.verification.amountSats + (res.verification.autoFeeSats ?? 0)).toBe(BALANCE)
      expect(res.comparedRails).toEqual(['ark', 'lightning', 'onchain'])
      expect(prepare.mock.calls.filter(([r]) => r.rail === 'ark')).toHaveLength(1)
      expect(prepare.mock.calls.filter(([r]) => r.rail === 'onchain')).toEqual([
        [expect.objectContaining({ rail: 'onchain', alias: HOSTED_BTC_ALIAS, amountSats: 1611 })],
      ])
      expect(discoverProfileMock).toHaveBeenCalledTimes(1)
    })

    it('re-resolves the net regtest amount when the real exit planner refuses balance plus fees', async () => {
      const { loadAdapter, prepare } = makeAdapterLoader(async (req) => ({
        ...signetOnchainHandoff(),
        network: 'regtest',
        amount_sats: req.amountSats,
        payment_uri: `bitcoin:${REGTEST_ADDR}?amount=${(req.amountSats / 1e8).toFixed(8)}`,
      }))
      const wallet = {
        ...makeWallet().wallet,
        getSpendableVtxos: vi.fn().mockResolvedValue([{ value: BALANCE, createdAt: new Date() }]),
      }
      const intentFee = () => ({ offchainInput: '11.0' })
      const outputFee = () => 100
      const maxExitSats = vi.fn(async () => (await maxCollaborativeExit(wallet, intentFee(), 330)) - outputFee())
      const router = createSendRouter({ wallet, intentFee, outputFee, dust: () => 330, satspathExact: true })
      const input = baseInput({
        wallet,
        loadAdapter,
        walletNetwork: 'regtest',
        offchainAllowed: false,
        amountSatsText: String(BALANCE),
        availableBalance: BALANCE,
        maxExitSats,
        getRouter: async () => router,
      })
      expect(await selectSatspathRoute(input)).toMatchObject({ ok: false })
      expect(maxExitSats).not.toHaveBeenCalled()
      prepare.mockClear()
      expect(await selectSatspathRoute({ ...input, sendMax: true })).toMatchObject({
        ok: true,
        verification: { amountSats: 1500, autoFeeSats: 111, autoOnchainRailId: WALLET_EXIT_RAIL },
      })
      expect(prepare.mock.calls.map(([req]) => req.amountSats)).toEqual([BALANCE, 1500])
    })

    it('supports on-chain swap/exit max selection picking cheapest valid option', async () => {
      const { loadAdapter, prepare } = makeAdapterLoader(async (req) => ({
        ...signetOnchainHandoff(NOW + 300),
        amount_sats: req.amountSats,
        payment_uri: `bitcoin:${TESTNET_ADDR}?amount=${(req.amountSats / 1e8).toFixed(8)}`,
      }))
      const router = makeRouter(async (req) => [
        optionFor(WALLET_EXIT_RAIL, async () =>
          makeQuote({ railId: WALLET_EXIT_RAIL, amount: req.amount!, fee: 500, total: req.amount! + 500 }),
        ),
        optionFor(ONCHAIN_SWAP_RAIL, async () =>
          makeQuote({ railId: ONCHAIN_SWAP_RAIL, amount: req.amount!, fee: 350, total: req.amount! + 350 }),
        ),
      ])

      const res = await selectSatspathRoute(
        baseInput({
          amountSatsText: String(BALANCE),
          availableBalance: BALANCE,
          offchainAllowed: false,
          requestInvoice: false,
          sendMax: true,
          getRouter: async () => router,
          loadAdapter,
        }),
      )
      expect(res.ok).toBe(true)
      if (!res.ok) return
      expect(res.verification).toMatchObject({
        rail: 'onchain',
        amountSats: 1261,
        autoFeeSats: 350,
        autoOnchainRailId: ONCHAIN_SWAP_RAIL,
      })
      expect(res.verification.amountSats + (res.verification.autoFeeSats ?? 0)).toBe(BALANCE)
      expect(prepare.mock.calls.map(([r]) => r.amountSats)).toEqual([1611, 1261])
    })

    it('rejects overfee, invalid/malformed quotes, mismatched budget, and missing consent without retrying', async () => {
      const inv1611 = makeHostedInvoice(1611, 'bad')
      const inv1603 = makeHostedInvoice(1603, 'good')
      const fetchSpy = mockHostedFetch(
        new Map([
          [1611, inv1611],
          [1603, inv1603],
        ]),
      )
      discoverProfileMock.mockImplementation(async () => withHostedReq())
      const { loadAdapter } = disabledLoader()

      // Overfee (fee >= balance) stops with insufficient_funds in 1 attempt.
      const overfeeRouter = lnRouterFor([[inv1611, () => lnQuoteFor(inv1611, 1611)]])
      discoverProfileMock.mockClear()
      expect(await selectSatspathRoute(maxInput({ getRouter: async () => overfeeRouter, loadAdapter }))).toEqual({
        ok: false,
        code: 'insufficient_funds',
      })
      expect(discoverProfileMock).toHaveBeenCalledTimes(1)

      // Bad payment hash, negative fee, and mismatched amount fail without retry.
      for (const bad of [
        lnQuoteFor(inv1611, 1, { meta: { paymentHash: 'ff'.repeat(32) } }),
        lnQuoteFor(inv1611, -5),
        lnQuoteFor(inv1611, 8, { amount: 1600, total: 1608 }),
      ]) {
        const badRouter = lnRouterFor([[inv1611, () => bad]])
        discoverProfileMock.mockClear()
        const res = await selectSatspathRoute(maxInput({ getRouter: async () => badRouter, loadAdapter }))
        expect(res.ok).toBe(false)
        expect(discoverProfileMock).toHaveBeenCalledTimes(1)
      }

      // Malformed cheap quote cannot poison price discovery against valid over-budget quote.
      const mixedRouter = makeRouter(async (req) => {
        if (req.raw === inv1611.invoice) {
          return [
            optionFor(LIGHTNING_RAIL, async () => lnQuoteFor(inv1611, 1, { meta: { paymentHash: '00'.repeat(32) } })),
            optionFor(LIGHTNING_RAIL, async () => lnQuoteFor(inv1611, 8)),
          ]
        }
        if (req.raw === inv1603.invoice) {
          return [optionFor(LIGHTNING_RAIL, async () => lnQuoteFor(inv1603, 8))]
        }
        return []
      })
      const mixedRes = await selectSatspathRoute(maxInput({ getRouter: async () => mixedRouter, loadAdapter }))
      expect(mixedRes.ok).toBe(true)
      if (mixedRes.ok) {
        expect(mixedRes.verification.amountSats).toBe(1603)
        expect(mixedRes.verification.autoFeeSats).toBe(8)
        expect(mixedRes.verification.amountSats + (mixedRes.verification.autoFeeSats ?? 0)).toBe(BALANCE)
      }

      // Missing consent on an LN-only alias (vetoed by registry) fails without profile calls.
      const originalLocation = window.location
      const railsFetchCalls: string[] = []
      fetchSpy.mockImplementation(async (url) => {
        const urlStr = String(url)
        railsFetchCalls.push(urlStr)
        if (urlStr.startsWith('/api/aliases/rails')) {
          return new Response(
            JSON.stringify({
              alias: HOSTED,
              digest: RAILS_DIGEST,
              revision: 1,
              rails: { ark: false, lightning: true, onchain: false },
              pending: false,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response('unexpected fetch', { status: 500 })
      })
      discoverProfileMock.mockClear()
      try {
        Object.defineProperty(window, 'location', {
          configurable: true,
          value: {
            protocol: 'https:',
            hostname: 'daemon.satspath.com',
            origin: 'https://daemon.satspath.com',
            port: '',
          },
        })
        for (const override of [{}, { operatorUrl: undefined, operatorSigner: undefined }]) {
          expect(await selectSatspathRoute(maxInput({ requestInvoice: false, ...override, loadAdapter }))).toEqual({
            ok: false,
            code: 'invoice_consent_required',
          })
        }
      } finally {
        Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
      }
      expect(railsFetchCalls.every((u) => u.startsWith('/api/aliases/rails'))).toBe(true)

      // Non-positive balance and initial budget mismatch make zero profile calls.
      expect(await selectSatspathRoute(maxInput({ availableBalance: 0, amountSatsText: '0', loadAdapter }))).toEqual({
        ok: false,
        code: 'insufficient_funds',
      })
      expect(await selectSatspathRoute(maxInput({ amountSatsText: '1000', loadAdapter }))).toEqual({
        ok: false,
        code: 'invalid_amount',
      })
      expect(discoverProfileMock).not.toHaveBeenCalled()
    })

    it('stops immediately without retrying or succeeding after cancellation', async () => {
      const inv1611 = makeHostedInvoice(1611, 'c1')
      const inv1603 = makeHostedInvoice(1603, 'c2')
      mockHostedFetch(
        new Map([
          [1611, inv1611],
          [1603, inv1603],
        ]),
      )
      discoverProfileMock.mockImplementation(async () => withHostedReq())
      const { loadAdapter } = disabledLoader()

      // Cancel during attempt 1 quote -> no attempt 2.
      let current = true
      const routerCancel1 = lnRouterFor([
        [
          inv1611,
          () => {
            current = false
            return lnQuoteFor(inv1611, 8)
          },
        ],
      ])
      discoverProfileMock.mockClear()
      expect(
        await selectSatspathRoute(
          maxInput({ isCurrent: () => current, getRouter: async () => routerCancel1, loadAdapter }),
        ),
      ).toEqual({ ok: false, code: 'resolution_failed' })
      expect(discoverProfileMock).toHaveBeenCalledTimes(1)

      // Cancel during attempt 2 quote -> no success returned.
      current = true
      const routerCancel2 = lnRouterFor([
        [inv1611, () => lnQuoteFor(inv1611, 8)],
        [
          inv1603,
          () => {
            current = false
            return lnQuoteFor(inv1603, 8)
          },
        ],
      ])
      discoverProfileMock.mockClear()
      expect(
        await selectSatspathRoute(
          maxInput({ isCurrent: () => current, getRouter: async () => routerCancel2, loadAdapter }),
        ),
      ).toEqual({ ok: false, code: 'resolution_failed' })
      expect(discoverProfileMock).toHaveBeenCalledTimes(2)
    })
  })
})
