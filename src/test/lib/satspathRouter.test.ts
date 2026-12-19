import { createElement, useContext, type ContextType } from 'react'
import { render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IWallet } from '@arkade-os/sdk'
import { ONCHAIN_SWAP_RAIL, UnsupportedRoute, claimFeeSats, type Quote, type SwapRailClient } from '@arkade-os/swap'
import { OperatorContext } from '../../providers/operator'
import { WalletContext } from '../../providers/wallet'
import { SwapsContext, SwapsProvider } from '../../providers/swaps'
import { mockOperatorContextValue, mockWalletContextValue } from '../screens/mocks'
import {
  LIGHTNING_RAIL,
  WALLET_EXIT_RAIL,
  createSendRouter,
  lnSendRequest,
  previewOnchainCost,
} from '../../lib/sendRouter'
import { decodeInvoice } from '../../lib/bolt11'
import fixtures from '../fixtures.json'

const mocks = vi.hoisted(() => ({
  collaborativeExitWithFees: vi.fn(async () => 'exit-txid'),
  sendAssets: vi.fn(async () => 'asset-txid'),
  consoleError: vi.fn(),
  consoleLog: vi.fn(),
  claimFeeRate: vi.fn(),
  makeSwapClient: vi.fn(),
  discoverMarkets: vi.fn(),
  watchSwapMarkets: vi.fn(),
  offerSwaps: vi.fn(),
}))

vi.mock('../../lib/operator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/operator')>()),
  collaborativeExitWithFees: (...args: unknown[]) => mocks.collaborativeExitWithFees(...(args as [])),
  sendAssets: (...args: unknown[]) => mocks.sendAssets(...(args as [])),
}))
vi.mock('../../lib/logs', () => ({
  consoleError: (...args: unknown[]) => mocks.consoleError(...(args as [])),
  consoleLog: (...args: unknown[]) => mocks.consoleLog(...(args as [])),
}))
vi.mock('../../lib/claimFee', () => ({
  claimFeeRate: (...args: unknown[]) => mocks.claimFeeRate(...(args as [])),
}))
vi.mock('../../lib/swapMarkets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/swapMarkets')>()),
  discoverMarkets: mocks.discoverMarkets,
  watchSwapMarkets: mocks.watchSwapMarkets,
}))
vi.mock('../../lib/swapRepository', () => ({
  saveQuoteSnapshot: vi.fn(),
}))
vi.mock('../../lib/swapRecords', () => ({
  displayAssetOf: (assetId: string) => assetId,
  offerSwaps: mocks.offerSwaps,
}))
vi.mock('../../lib/swapClient', () => ({
  makeSwapClient: (...args: unknown[]) => mocks.makeSwapClient(...(args as [])),
  SwapsHeldElsewhere: class SwapsHeldElsewhere extends Error {
    constructor() {
      super('Swaps held elsewhere')
      this.name = 'SwapsHeldElsewhere'
    }
  },
}))
vi.mock('../../components/Toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}))

const NOW = 1_750_000_000
const RECIPIENT = 'bcrt1qv9zftxjdep9x3sq85aguvd3d4n7dj4ytnf4ez7'
const OTHER_RECIPIENT = 'bcrt1pq6gt72nxevsxk5fwl3h2sx56jeah6qfzh98mksxyakkg5l0q65gsa27khh'
const INVOICE = fixtures.lib.bolt11.invoice
const INVOICE_SATS = fixtures.lib.bolt11.amountSats
const ARK_ADDRESS = fixtures.lib.address.ark[0].address
const PAYMENT_HASH = decodeInvoice(INVOICE).paymentHash
const TOTAL_FEE = 420n
const CLAIM_RATE = 4
const CLAIM_FEE = claimFeeSats({ claimFeeRateSatVb: CLAIM_RATE })
const SOLVER_PUBKEY = 'ab'.repeat(32)
const MARKET_KEY = 'arkade:BTC/onchain:BTC'

const youngCoin = {
  txid: 'young',
  vout: 0,
  value: 20_000,
  isSwept: false,
  createdAt: new Date(NOW * 1000 - 3_600_000),
  expiresAt: new Date(NOW * 1000 + 29 * 86_400_000),
}

const mockWallet = {
  getSpendableVtxos: async () => [
    {
      ...youngCoin,
      createdAt: new Date(Date.now() - 3_600_000),
      expiresAt: new Date(Date.now() + 29 * 86_400_000),
    },
  ],
  getAddress: async () => ARK_ADDRESS,
  getBoardingAddress: async () => RECIPIENT,
} as unknown as IWallet

const makeNetQuote = (amount: bigint, overrides: Record<string, unknown> = {}): Quote =>
  ({
    id: 'quote-net-1',
    route: {
      give: { corridor: 'arkade', asset: 'arkade:regtest/slip44:1', instrument: { kind: 'wallet' } },
      take: {
        corridor: 'onchain',
        asset: 'bitcoin:regtest/slip44:1',
        instrument: { kind: 'address', address: RECIPIENT },
      },
    },
    give: { asset: 'arkade:regtest/slip44:1', amount: amount + TOTAL_FEE },
    take: { asset: 'bitcoin:regtest/slip44:1', amount },
    fee: { asset: 'arkade:regtest/slip44:1', amount: TOTAL_FEE },
    lock: { hash: PAYMENT_HASH },
    market: {
      kind: 'card',
      key: MARKET_KEY,
      backend: 'rfq',
      source: 'test',
      sourceType: 'registry',
      solver: 'solver',
      pair: 'BTC/onchain:BTC',
      snapshot: { fetchedAt: Date.now(), live: true, source: 'live' },
    },
    solver: SOLVER_PUBKEY,
    expiresAt: Math.floor(Date.now() / 1000) + 60,
    refundLocktime: Math.floor(Date.now() / 1000) + 3600,
    ...overrides,
  }) as unknown as Quote

const makeMockClient = (
  over: {
    resolve?: (...args: unknown[]) => unknown
    quote?: (...args: unknown[]) => unknown
    accept?: (...args: unknown[]) => unknown
    outcome?: string
    fundingTxid?: string
  } = {},
) => {
  const { outcome = 'funded', fundingTxid = 'funding-txid', ...rest } = over
  const resolve = vi.fn(rest.resolve ?? (async () => ({ eligible: 1 })))
  const quote = vi.fn(
    rest.quote ?? (async (input: unknown) => makeNetQuote((input as { amount?: bigint }).amount ?? 0n)),
  )
  const accept = vi.fn(rest.accept ?? (async () => ({ id: 'swap-1', fundingTxid })))
  const client = {
    resolve,
    quote,
    accept,
    onUpdate: (fn: (update: unknown) => void) => {
      fn({ outcome, swap: { id: 'swap-1', fundingTxid } })
      return () => {}
    },
  }
  return { client: client as unknown as SwapRailClient, resolve, quote, accept }
}

const exactRouter = (client: SwapRailClient | undefined, over: Partial<Parameters<typeof createSendRouter>[0]> = {}) =>
  createSendRouter({
    wallet: mockWallet,
    client,
    satspathExact: true,
    outputFee: () => 500,
    intentFee: () => ({}),
    dust: () => 330,
    ...over,
  })

describe('satspathExact on-chain swap router', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW * 1000)
    mocks.collaborativeExitWithFees.mockClear()
    mocks.sendAssets.mockClear()
    mocks.consoleError.mockClear()
    mocks.consoleLog.mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('requests exact net take without claimFeeRateSatVb or double-counted claim fees, and never funds during preview', async () => {
    const { client, resolve, quote, accept } = makeMockClient()
    const router = exactRouter(client)

    const options = await router.options({ raw: RECIPIENT, amount: 50_000 })
    expect(options.map((o) => o.railId)).toEqual([ONCHAIN_SWAP_RAIL, WALLET_EXIT_RAIL])
    // options() must not query solver availability or quote.
    expect(resolve).not.toHaveBeenCalled()
    expect(quote).not.toHaveBeenCalled()
    expect(accept).not.toHaveBeenCalled()

    const priced = await options[0].quote()
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(resolve).toHaveBeenCalledWith({ to: RECIPIENT, amount: 50_000n, amountOn: 'take' })
    expect(quote).toHaveBeenCalledTimes(1)
    expect(quote).toHaveBeenCalledWith({ to: RECIPIENT, amount: 50_000n, amountOn: 'take' })
    expect(priced).toMatchObject({
      railId: ONCHAIN_SWAP_RAIL,
      amount: 50_000,
      fee: Number(TOTAL_FEE),
      total: 50_000 + Number(TOTAL_FEE),
      meta: {
        quoteId: 'quote-net-1',
        expiresAt: NOW + 60,
        refundLocktime: NOW + 3600,
        solver: SOLVER_PUBKEY,
        paymentHash: PAYMENT_HASH,
        market: MARKET_KEY,
      },
    })
    expect(priced.amount + priced.fee).toBe(priced.total)
    expect(accept).not.toHaveBeenCalled()
    expect(mocks.collaborativeExitWithFees).not.toHaveBeenCalled()
    expect(mocks.consoleError).not.toHaveBeenCalled()
    expect(mocks.consoleLog).not.toHaveBeenCalled()
  })

  it('funds only via the returned quote send() through swapHandle after confirmation', async () => {
    const issued = makeNetQuote(50_000n)
    const { client, accept } = makeMockClient({
      quote: async () => issued,
      outcome: 'claimed',
      fundingTxid: 'swap-funding-txid',
    })
    const router = exactRouter(client)

    const options = await router.options({ raw: RECIPIENT, amount: 50_000 })
    const priced = await options[0].quote()
    expect(accept).not.toHaveBeenCalled()

    const result = await (await priced.send()).settled()
    expect(accept).toHaveBeenCalledTimes(1)
    expect(accept).toHaveBeenCalledWith(issued)
    expect(mocks.collaborativeExitWithFees).not.toHaveBeenCalled()
    expect(result).toMatchObject({ railId: ONCHAIN_SWAP_RAIL, swapId: 'swap-1', txid: 'swap-funding-txid' })
    expect(mocks.consoleError).not.toHaveBeenCalled()
    expect(mocks.consoleLog).not.toHaveBeenCalled()
  })

  it('ignores claimFeeRateSatVb when satspathExact is true so claim fee is never added twice', async () => {
    const { client, quote } = makeMockClient()
    const router = exactRouter(client, { claimFeeRateSatVb: CLAIM_RATE })

    const options = await router.options({ raw: RECIPIENT, amount: 50_000 })
    const priced = await options[0].quote()

    expect(quote).toHaveBeenCalledTimes(1)
    expect(quote).toHaveBeenCalledWith({ to: RECIPIENT, amount: 50_000n, amountOn: 'take' })
    expect(priced).toMatchObject({
      amount: 50_000,
      fee: Number(TOTAL_FEE),
      total: 50_000 + Number(TOTAL_FEE),
    })
  })

  it('drops onchain-swap for asset requests or missing/invalid explicit amounts', async () => {
    const { client, resolve, quote } = makeMockClient()
    const router = exactRouter(client)

    const invalidRequests = [
      { raw: RECIPIENT, amount: 50_000, assets: [{ assetId: 'usdt', amount: 1n }] },
      { raw: `bitcoin:${RECIPIENT}?amount=0.0005` },
      { raw: RECIPIENT },
      { raw: RECIPIENT, amount: 0 },
      { raw: RECIPIENT, amount: -1 },
      { raw: RECIPIENT, amount: 100.5 },
      { raw: RECIPIENT, amount: Number.NaN },
      { raw: RECIPIENT, amount: Number.MAX_SAFE_INTEGER + 1 },
    ]
    for (const req of invalidRequests) {
      const ids = (await router.options(req)).map((o) => o.railId)
      expect(ids).not.toContain(ONCHAIN_SWAP_RAIL)
    }
    expect(resolve).not.toHaveBeenCalled()
    expect(quote).not.toHaveBeenCalled()
  })

  it('rejects mismatched net amount, total math, fee sign, corridor, and address binding without funding', async () => {
    const cases: { name: string; build: () => Quote }[] = [
      { name: 'short net take', build: () => makeNetQuote(49_999n) },
      { name: 'overpaid net take', build: () => makeNetQuote(50_001n) },
      {
        name: 'inconsistent total',
        build: () => makeNetQuote(50_000n, { give: { asset: 'arkade:regtest/slip44:1', amount: 50_421n } }),
      },
      {
        name: 'negative fee',
        build: () =>
          makeNetQuote(50_000n, {
            fee: { asset: 'arkade:regtest/slip44:1', amount: -1n },
            give: { asset: 'arkade:regtest/slip44:1', amount: 49_999n },
          }),
      },
      {
        name: 'wrong destination address',
        build: () =>
          makeNetQuote(50_000n, {
            route: {
              give: { corridor: 'arkade', asset: 'arkade:regtest/slip44:1', instrument: { kind: 'wallet' } },
              take: {
                corridor: 'onchain',
                asset: 'bitcoin:regtest/slip44:1',
                instrument: { kind: 'address', address: OTHER_RECIPIENT },
              },
            },
          }),
      },
      {
        name: 'non-address take instrument',
        build: () =>
          makeNetQuote(50_000n, {
            route: {
              give: { corridor: 'arkade', asset: 'arkade:regtest/slip44:1', instrument: { kind: 'wallet' } },
              take: { corridor: 'onchain', asset: 'bitcoin:regtest/slip44:1', instrument: { kind: 'wallet' } },
            },
          }),
      },
      {
        name: 'wrong give corridor',
        build: () =>
          makeNetQuote(50_000n, {
            route: {
              give: { corridor: 'lightning', asset: 'bolt11:regtest/slip44:1', instrument: { kind: 'wallet' } },
              take: {
                corridor: 'onchain',
                asset: 'bitcoin:regtest/slip44:1',
                instrument: { kind: 'address', address: RECIPIENT },
              },
            },
          }),
      },
      {
        name: 'wrong take corridor',
        build: () =>
          makeNetQuote(50_000n, {
            route: {
              give: { corridor: 'arkade', asset: 'arkade:regtest/slip44:1', instrument: { kind: 'wallet' } },
              take: {
                corridor: 'arkade',
                asset: 'arkade:regtest/slip44:1',
                instrument: { kind: 'address', address: RECIPIENT },
              },
            },
          }),
      },
      {
        name: 'mismatched instrument amount',
        build: () =>
          makeNetQuote(50_000n, {
            route: {
              give: { corridor: 'arkade', asset: 'arkade:regtest/slip44:1', instrument: { kind: 'wallet' } },
              take: {
                corridor: 'onchain',
                asset: 'bitcoin:regtest/slip44:1',
                instrument: { kind: 'address', address: RECIPIENT, amount: 49_999n },
              },
            },
          }),
      },
    ]

    for (const testCase of cases) {
      const { client, accept } = makeMockClient({ quote: async () => testCase.build() })
      const router = exactRouter(client)
      const options = await router.options({ raw: RECIPIENT, amount: 50_000 })
      await expect(options[0].quote(), testCase.name).rejects.toThrow()
      expect(accept, testCase.name).not.toHaveBeenCalled()
    }
  })

  it('rejects expired or non-integer quote expiresAt values without funding', async () => {
    for (const expiresAt of [NOW, NOW - 1, 0, NOW + 60.5, Number.NaN, undefined]) {
      const { client, accept } = makeMockClient({ quote: async () => makeNetQuote(50_000n, { expiresAt }) })
      const router = exactRouter(client)
      const options = await router.options({ raw: RECIPIENT, amount: 50_000 })
      await expect(options[0].quote(), `expiresAt=${String(expiresAt)}`).rejects.toThrow(/expired/)
      expect(accept).not.toHaveBeenCalled()
    }
  })

  it('checks railAvailable inside quote() and skips client.quote when unroutable', async () => {
    for (const resolve of [
      async () => ({ eligible: 0 }),
      async () => {
        throw new UnsupportedRoute('no onchain solver')
      },
    ]) {
      const { client, quote, accept } = makeMockClient({ resolve })
      const router = exactRouter(client)
      const options = await router.options({ raw: RECIPIENT, amount: 50_000 })
      expect(options.map((o) => o.railId)).toEqual([ONCHAIN_SWAP_RAIL, WALLET_EXIT_RAIL])
      await expect(options[0].quote()).rejects.toThrow(/no solver route available/)
      expect(quote).not.toHaveBeenCalled()
      expect(accept).not.toHaveBeenCalled()
    }
  })

  it('keeps collaborative exit independent when the swap solver hangs or client is absent', async () => {
    const { client, resolve, quote, accept } = makeMockClient({
      resolve: () => new Promise(() => {}),
    })
    const router = exactRouter(client)

    const options = await router.options({ raw: RECIPIENT, amount: 9_500 })
    expect(options.map((o) => o.railId)).toEqual([ONCHAIN_SWAP_RAIL, WALLET_EXIT_RAIL])
    // Start the swap quote (which stalls on resolve) without blocking the exit quote.
    const pendingSwap = options[0].quote()
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(quote).not.toHaveBeenCalled()
    const exitQuote = await options[1].quote()
    expect(exitQuote).toMatchObject({ railId: WALLET_EXIT_RAIL, amount: 9_500, fee: 500, total: 10_000 })
    expect(accept).not.toHaveBeenCalled()
    expect(await previewOnchainCost(router, RECIPIENT, 9_500, WALLET_EXIT_RAIL)).toEqual({
      amount: 9_500,
      fee: 500,
      total: 10_000,
    })
    expect(pendingSwap).toBeInstanceOf(Promise)

    const exitOnly = exactRouter(undefined)
    const exitOnlyOptions = await exitOnly.options({ raw: RECIPIENT, amount: 9_500 })
    expect(exitOnlyOptions.map((o) => o.railId)).toEqual([WALLET_EXIT_RAIL])
    expect(await exitOnlyOptions[0].quote()).toMatchObject({
      railId: WALLET_EXIT_RAIL,
      amount: 9_500,
      fee: 500,
      total: 10_000,
    })
  })

  it('exposes lightning without claimFeeRateSatVb when satspathExact is true', async () => {
    const { client } = makeMockClient()
    const router = exactRouter(client)
    const options = await router.options(lnSendRequest(INVOICE, INVOICE_SATS))
    expect(options.map((o) => o.railId)).toEqual([LIGHTNING_RAIL])
  })

  it('preserves regular createSendRouter behavior when satspathExact is absent', async () => {
    const { client, quote } = makeMockClient()
    const withoutRate = createSendRouter({
      wallet: mockWallet,
      client,
      outputFee: () => 500,
      intentFee: () => ({}),
      dust: () => 330,
    })
    expect((await withoutRate.options({ raw: RECIPIENT, amount: 50_000 })).map((o) => o.railId)).toEqual([
      WALLET_EXIT_RAIL,
    ])

    const withRate = createSendRouter({
      wallet: mockWallet,
      client,
      claimFeeRateSatVb: CLAIM_RATE,
      outputFee: () => 500,
      intentFee: () => ({}),
      dust: () => 330,
    })
    const options = await withRate.options({ raw: RECIPIENT, amount: 50_000 })
    await options[0].quote()
    expect(quote).toHaveBeenCalledTimes(1)
    expect(quote).toHaveBeenCalledWith({
      to: RECIPIENT,
      amount: 50_000n + CLAIM_FEE,
      amountOn: 'take',
    })
  })
})

describe('SwapsProvider sendRouter satspathExact contract', () => {
  let latestSendRouter: ContextType<typeof SwapsContext>['sendRouter'] | undefined

  const Capture = () => {
    const { sendRouter } = useContext(SwapsContext)
    latestSendRouter = sendRouter
    return null
  }

  const renderSwaps = () =>
    render(
      createElement(
        OperatorContext.Provider,
        { value: mockOperatorContextValue },
        createElement(
          WalletContext.Provider,
          {
            value: {
              ...mockWalletContextValue,
              dataReady: true,
              svcWallet: { ...mockWallet, identity: {} },
              isVerifiedAsset: () => true,
            } as never,
          },
          createElement(SwapsProvider, null, createElement(Capture)),
        ),
      ),
    )

  const mountClient = () => {
    const { client, quote, accept } = makeMockClient()
    mocks.makeSwapClient.mockReturnValue({
      ready: Promise.resolve(),
      onUpdate: client.onUpdate,
      resolve: client.resolve,
      quote: client.quote,
      accept: client.accept,
      [Symbol.asyncDispose]: vi.fn(async () => {}),
    })
    return { quote, accept }
  }

  let originalLocksDescriptor: PropertyDescriptor | undefined

  beforeEach(() => {
    latestSendRouter = undefined
    originalLocksDescriptor = Object.getOwnPropertyDescriptor(navigator, 'locks')
    Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true })
    mocks.discoverMarkets.mockResolvedValue([])
    mocks.watchSwapMarkets.mockReturnValue(() => {})
    mocks.offerSwaps.mockResolvedValue([])
    mocks.claimFeeRate.mockReset()
    mocks.makeSwapClient.mockReset()
    mocks.consoleError.mockClear()
    mocks.consoleLog.mockClear()
  })

  afterEach(() => {
    if (originalLocksDescriptor) Object.defineProperty(navigator, 'locks', originalLocksDescriptor)
    else delete (navigator as { locks?: unknown }).locks
    vi.useRealTimers()
  })

  it('bypasses claimFeeRate() for satspathExact while preserving claimFeeRate() for regular sends', async () => {
    mocks.claimFeeRate.mockImplementation(() => new Promise(() => {}))
    const { quote, accept } = mountClient()
    renderSwaps()
    await waitFor(() => expect(mocks.makeSwapClient).toHaveBeenCalledOnce())

    const satspathRouter = await latestSendRouter!({
      satspathExact: true,
      outputFee: () => 500,
      intentFee: () => ({}),
    })
    expect(mocks.claimFeeRate).not.toHaveBeenCalled()

    const onchainOptions = await satspathRouter.options({ raw: RECIPIENT, amount: 50_000 })
    expect(onchainOptions.map((o) => o.railId)).toEqual([ONCHAIN_SWAP_RAIL, WALLET_EXIT_RAIL])
    const quoted = await onchainOptions[0].quote()
    expect(quote).toHaveBeenCalledTimes(1)
    expect(quote).toHaveBeenCalledWith({ to: RECIPIENT, amount: 50_000n, amountOn: 'take' })
    expect(quoted).toMatchObject({
      railId: ONCHAIN_SWAP_RAIL,
      amount: 50_000,
      fee: Number(TOTAL_FEE),
      total: 50_000 + Number(TOTAL_FEE),
    })
    expect(accept).not.toHaveBeenCalled()
    expect((await satspathRouter.options(lnSendRequest(INVOICE, INVOICE_SATS))).map((o) => o.railId)).toEqual([
      LIGHTNING_RAIL,
    ])

    // Regular path still queries claimFeeRate().
    void latestSendRouter!({ outputFee: () => 500, intentFee: () => ({}) })
    await waitFor(() => expect(mocks.claimFeeRate).toHaveBeenCalledOnce())
  })

  it('returns the exit rail without throwing SwapsHeldElsewhere when another tab holds the Web Lock', async () => {
    Object.defineProperty(navigator, 'locks', {
      value: { request: vi.fn(() => new Promise(() => {})) },
      configurable: true,
    })
    mocks.claimFeeRate.mockResolvedValue(CLAIM_RATE)
    renderSwaps()

    const satspathRouter = await latestSendRouter!({
      satspathExact: true,
      outputFee: () => 500,
      intentFee: () => ({}),
    })
    expect(mocks.makeSwapClient).not.toHaveBeenCalled()
    expect(mocks.claimFeeRate).not.toHaveBeenCalled()
    const options = await satspathRouter.options({ raw: RECIPIENT, amount: 9_500 })
    expect(options.map((o) => o.railId)).toEqual([WALLET_EXIT_RAIL])
    expect(await options[0].quote()).toMatchObject({
      railId: WALLET_EXIT_RAIL,
      amount: 9_500,
      fee: 500,
      total: 10_000,
    })

    // Regular path still enforces Web Lock ownership.
    await expect(latestSendRouter!({ outputFee: () => 500, intentFee: () => ({}) })).rejects.toMatchObject({
      name: 'SwapsHeldElsewhere',
    })
  })

  it('keeps the exit rail when the driving swap client fails to start', async () => {
    mocks.makeSwapClient.mockReturnValue({
      ready: Promise.reject(new Error('repository unavailable')),
      onUpdate: () => () => {},
      [Symbol.asyncDispose]: vi.fn(async () => {}),
    })
    renderSwaps()
    await waitFor(() => expect(mocks.makeSwapClient).toHaveBeenCalledOnce())

    const satspathRouter = await latestSendRouter!({
      satspathExact: true,
      outputFee: () => 500,
      intentFee: () => ({}),
    })
    expect(mocks.claimFeeRate).not.toHaveBeenCalled()
    const options = await satspathRouter.options({ raw: RECIPIENT, amount: 9_500 })
    expect(options.map((o) => o.railId)).toEqual([WALLET_EXIT_RAIL])
  })
})
