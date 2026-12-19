import { useState } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ArkAddress, makeHandle, type RouteQuote } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import {
  arkDestination,
  arkHandoff,
  aspOrigin,
  lnHandoff,
  lnQuote,
  mainnetArkDestination,
  mainnetArkHandoff,
  operatorPin,
} from '../../fixtures/satspath'
import lightning from '../../fixtures/sdk-signed-lightning.json'

vi.mock('../../../lib/swapMarkets', async (original) => ({
  ...(await original<typeof import('../../../lib/swapMarkets')>()),
  discoverMarkets: async () => [],
}))

const { brantaVerifyMock, initWasmMock, prepareMock, collaborativeExitMock, consoleErrorMock, consoleLogMock } =
  vi.hoisted(() => ({
    brantaVerifyMock: vi.fn(),
    initWasmMock: vi.fn(async () => undefined),
    prepareMock: vi.fn(),
    collaborativeExitMock: vi
      .fn<(wallet: unknown, total: number, amount: number, address: string) => Promise<string>>()
      .mockResolvedValue('exit-txid'),
    consoleErrorMock: vi.fn(),
    consoleLogMock: vi.fn(),
  }))

vi.mock('../../../lib/satspathWasm', () => ({
  initSatsPathWasm: initWasmMock,
}))

vi.mock('@satspath/wasm/signed-profile', () => ({
  default: vi.fn(),
  Bip353Resolver: class {},
  ChainResolver: class {},
  inspect_wallet_receivers: vi.fn(),
}))

vi.mock('@satspath/wasm/wallet', () => ({
  createWalletAdapter: () => ({
    prepare: prepareMock,
  }),
}))

vi.mock('@branta-ops/branta', async () => {
  const actual = await vi.importActual<typeof import('@branta-ops/branta')>('@branta-ops/branta')
  const unknown = { status: actual.VerifyStatus.Unknown, verifyUrl: 'https://guardrail.branta.pro/v2/verify/none' }
  return {
    ...actual,
    BrantaService: class {
      verify = (input: string) => Promise.resolve(brantaVerifyMock(input) ?? unknown)
    },
  }
})

vi.mock('../../../components/SheetModal', () => ({
  default: ({ isOpen, children, ariaLabel }: { isOpen: boolean; children?: React.ReactNode; ariaLabel?: string }) =>
    isOpen ? (
      <div role='dialog' aria-label={ariaLabel} data-testid='sheet-modal'>
        {children}
      </div>
    ) : null,
}))

vi.mock('../../../components/Scanner', () => ({
  default: ({ onData }: { onData: (value: string) => void }) => (
    <button onClick={() => onData(REGTEST_ADDR)}>Scan same address</button>
  ),
}))

vi.mock('../../../lib/operator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/operator')>()),
  collaborativeExitWithFees: collaborativeExitMock,
}))

vi.mock('../../../lib/logs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/logs')>()),
  consoleError: (...args: unknown[]) => consoleErrorMock(...args),
  consoleLog: (...args: unknown[]) => consoleLogMock(...args),
}))

import SendForm from '../../../screens/Wallet/Send/Form'
import SendDetails from '../../../screens/Wallet/Send/Details'
import SatspathSheet from '../../../components/SatspathSheet'
import { emptySendInfo, FlowContext, type SendInfo } from '../../../providers/flow'
import { OperatorContext } from '../../../providers/operator'
import { ConfigContext } from '../../../providers/config'
import { FeesContext } from '../../../providers/fees'
import { FiatContext } from '../../../providers/fiat'
import { LimitsContext } from '../../../providers/limits'
import { NavigationContext } from '../../../providers/navigation'
import { OptionsContext } from '../../../providers/options'
import { SwapsContext } from '../../../providers/swaps'
import { WalletContext } from '../../../providers/wallet'
import { CashContext } from '../../../providers/cash'
import { BackupContext } from '../../../providers/backup'
import fixtures from '../../fixtures.json'
import { forgetContact, saveContact } from '../../../lib/contacts'
import type { SatspathVerification } from '../../../lib/satspath'
import {
  mockBackupContextValue,
  mockConfigContextValue,
  mockFiatContextValue,
  mockFlowContextValue,
  mockLimitsContextValue,
  mockNavigationContextValue,
  mockOperatorContextValue,
  mockOptionsContextValue,
  mockSvcWallet,
  mockWalletContextValue,
} from '../mocks'

const REGTEST_ADDR = 'bcrt1qv9zftxjdep9x3sq85aguvd3d4n7dj4ytnf4ez7'
const ARK_ADDR = fixtures.lib.address.ark[0].address
const ASSET_ID = 'ab'.repeat(34)
const PIN = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'

const regtestHandoff = (expiresOffsetSec = 300) => ({
  alias: '₿alex@example.com',
  amount_sats: 21_000,
  network: 'regtest',
  rail: 'onchain',
  payment_uri: `bitcoin:${REGTEST_ADDR}?amount=0.00021000`,
  proof: {
    source: 'dnssec',
    dns_name: 'alex.user._bitcoin-payment.example.com',
    expires_at: Math.floor(Date.now() / 1000) + expiresOffsetSec,
  },
})

const validVerification = (overrides: Partial<SatspathVerification> = {}): SatspathVerification => {
  const now = Math.floor(Date.now() / 1000)
  return {
    rail: 'onchain',
    alias: 'alex@example.com',
    displayAlias: '₿alex@example.com',
    address: REGTEST_ADDR,
    amountSats: 21_000,
    network: 'regtest',
    proofSource: 'dnssec',
    proofSubject: 'alex.user._bitcoin-payment.example.com',
    expiresAt: now + 300,
    verifiedAt: now,
    operatorUrl: mockOperatorContextValue.operatorInfo.url,
    ...overrides,
  }
}

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const flushMicrotasks = async (ticks = 6) => {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve()
  }
}

const settledHandle = (result: { railId: string; txid: string }) =>
  makeHandle(result.railId, async (emit) => {
    emit({ status: 'settled', result })
    return result
  })

const lastSendError = () => consoleErrorMock.mock.calls.find((call) => call[1] === 'error sending payment')?.[0]

function renderStatefulSendForm({
  initialSendInfo = emptySendInfo,
  network = 'regtest',
  appIntent,
  balance = 100_000,
  getAssetDetails,
  operatorUrl = mockOperatorContextValue.operatorInfo.url,
  signerPubkey = mockOperatorContextValue.operatorInfo.signerPubkey,
  ownAddress = ARK_ADDR,
  quote,
}: {
  operatorUrl?: string
  signerPubkey?: string
  ownAddress?: string
  quote?: () => Promise<RouteQuote>
  initialSendInfo?: SendInfo
  network?: string
  appIntent?: typeof mockFlowContextValue.appIntent
  balance?: number
  getAssetDetails?: (assetId: string) => Promise<unknown>
} = {}) {
  const options = vi.fn(async () => (quote ? [{ railId: lnQuote().railId, quote }] : []))
  let latest: SendInfo = initialSendInfo
  const Wrapper = () => {
    const [sendInfo, setSendInfo] = useState<SendInfo>(initialSendInfo)
    latest = sendInfo
    return (
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <OperatorContext.Provider
          value={{
            ...mockOperatorContextValue,
            operatorInfo: { ...mockOperatorContextValue.operatorInfo, network, url: operatorUrl, signerPubkey },
          }}
        >
          <ConfigContext.Provider value={mockConfigContextValue}>
            <FiatContext.Provider value={mockFiatContextValue}>
              <OptionsContext.Provider value={mockOptionsContextValue as never}>
                <FlowContext.Provider value={{ ...mockFlowContextValue, sendInfo, setSendInfo, appIntent }}>
                  <WalletContext.Provider
                    value={{
                      ...mockWalletContextValue,
                      balance,
                      availableBalance: balance,
                      svcWallet: {
                        ...mockSvcWallet,
                        getAddress: () => ownAddress,
                        getBoardingAddress: () => Promise.resolve(REGTEST_ADDR),
                        assetManager: {
                          getAssetDetails: getAssetDetails ?? (async () => undefined),
                        },
                      } as never,
                    }}
                  >
                    <CashContext.Provider
                      value={{ setVoucher: vi.fn(), clearVoucher: vi.fn(), pendingToken: {}, voucherId: '' } as never}
                    >
                      <SwapsContext.Provider value={{ sendRouter: async () => ({ options }) } as never}>
                        <LimitsContext.Provider value={mockLimitsContextValue}>
                          <SendForm />
                        </LimitsContext.Provider>
                      </SwapsContext.Provider>
                    </CashContext.Provider>
                  </WalletContext.Provider>
                </FlowContext.Provider>
              </OptionsContext.Provider>
            </FiatContext.Provider>
          </ConfigContext.Provider>
        </OperatorContext.Provider>
      </NavigationContext.Provider>
    )
  }

  return { ...render(<Wrapper />), getSendInfo: () => latest, options }
}

function renderSendDetails(
  sendInfo: SendInfo,
  {
    network = 'regtest',
    operatorUrl = mockOperatorContextValue.operatorInfo.url,
    signerPubkey = mockOperatorContextValue.operatorInfo.signerPubkey,
    wallet = mockSvcWallet,
    outputFee = 500,
    balance = 100_000,
    availableBalance = 100_000,
    appIntent,
    optionsFor,
  }: {
    network?: string
    operatorUrl?: string
    signerPubkey?: string
    wallet?: object
    outputFee?: number
    balance?: number
    availableBalance?: number
    appIntent?: typeof mockFlowContextValue.appIntent
    optionsFor?: (req: { raw: string; amount: number }) => unknown[]
  } = {},
) {
  const sendRouter = async () => ({
    options: async (req: { raw: string; amount: number }) =>
      optionsFor
        ? optionsFor(req)
        : [
            {
              railId: 'onchain',
              quote: async () => ({
                railId: 'onchain',
                amount: req.amount,
                fee: outputFee,
                total: req.amount + outputFee,
                send: async () =>
                  settledHandle({
                    railId: 'onchain',
                    txid: await collaborativeExitMock(mockSvcWallet, req.amount + outputFee, req.amount, req.raw),
                  }),
              }),
            },
          ],
  })

  const tree = (nextNetwork = network, nextOperatorUrl = operatorUrl, nextAvailableBalance = availableBalance) => (
    <NavigationContext.Provider value={mockNavigationContextValue}>
      <ConfigContext.Provider value={mockConfigContextValue}>
        <FiatContext.Provider value={mockFiatContextValue}>
          <OperatorContext.Provider
            value={{
              ...mockOperatorContextValue,
              operatorInfo: {
                ...mockOperatorContextValue.operatorInfo,
                network: nextNetwork,
                url: nextOperatorUrl,
                signerPubkey,
              },
            }}
          >
            <BackupContext.Provider value={mockBackupContextValue as never}>
              <FeesContext.Provider
                value={{ calcOnchainOutputFee: () => outputFee, intentFee: () => undefined } as never}
              >
                <FlowContext.Provider value={{ ...mockFlowContextValue, sendInfo, appIntent }}>
                  <WalletContext.Provider
                    value={{
                      ...mockWalletContextValue,
                      balance,
                      availableBalance: nextAvailableBalance,
                      svcWallet: wallet as never,
                    }}
                  >
                    <SwapsContext.Provider value={{ sendRouter } as never}>
                      <LimitsContext.Provider value={mockLimitsContextValue}>
                        <SendDetails />
                      </LimitsContext.Provider>
                    </SwapsContext.Provider>
                  </WalletContext.Provider>
                </FlowContext.Provider>
              </FeesContext.Provider>
            </BackupContext.Provider>
          </OperatorContext.Provider>
        </FiatContext.Provider>
      </ConfigContext.Provider>
    </NavigationContext.Provider>
  )

  const rendered = render(tree())
  return {
    ...rendered,
    rerenderContext: (next: { network?: string; operatorUrl?: string; availableBalance?: number }) =>
      rendered.rerender(
        tree(next.network ?? network, next.operatorUrl ?? operatorUrl, next.availableBalance ?? availableBalance),
      ),
  }
}

describe('SendForm SatsPath integration', () => {
  beforeEach(() => {
    brantaVerifyMock.mockClear()
    initWasmMock.mockClear()
    prepareMock.mockReset()
    collaborativeExitMock.mockClear()
    consoleErrorMock.mockClear()
    consoleLogMock.mockClear()
  })

  it('hides SatsPath for asset sends and app payment intents', () => {
    const assetRender = renderStatefulSendForm({
      initialSendInfo: {
        ...emptySendInfo,
        account: {
          assetId: 'asset-1',
          amount: 0n,
          balance: 1_000n,
          decimals: 2,
          ticker: 'USD',
          source: { assetId: 'asset-1', balance: 1_000n, decimals: 2 },
        },
      },
    })
    expect(screen.queryByRole('button', { name: 'Pay with SatsPath' })).not.toBeInTheDocument()
    assetRender.unmount()

    renderStatefulSendForm({
      appIntent: { status: 'send', request: `bitcoin:${REGTEST_ADDR}`, callback: 'https://app.example/cb' },
    })
    expect(screen.queryByRole('button', { name: 'Pay with SatsPath' })).not.toBeInTheDocument()
  })

  it.each([
    { kind: 'invalid', invoice: 'lnbcrt1stale' },
    { kind: 'fixed-amount', invoice: fixtures.lib.bolt11.invoice },
  ])(
    'never leaks typed alias to LNURL/Branta or resolves while typing, replaces a stale $kind invoice, and blocks Continue during edit debounce',
    async ({ invoice }) => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected fetch'))
      prepareMock.mockResolvedValueOnce(regtestHandoff())

      const { getSendInfo } = renderStatefulSendForm({
        initialSendInfo: {
          ...emptySendInfo,
          lnUrl: 'stale@pay.example',
          arkAddress: 'tark1stale',
          invoice,
          saveAsContact: { address: 'stale', name: 'Stale' },
        },
      })

      fireEvent.click(screen.getByRole('button', { name: 'Pay with SatsPath' }))
      fireEvent.change(screen.getByLabelText('Payment alias'), { target: { value: 'alex@example.com' } })
      fireEvent.change(screen.getByLabelText('Amount (sats)'), { target: { value: '21000' } })

      expect(prepareMock).not.toHaveBeenCalled()
      expect(brantaVerifyMock).not.toHaveBeenCalled()
      expect(fetchSpy).not.toHaveBeenCalled()

      fireEvent.click(screen.getByRole('button', { name: 'Resolve & verify' }))

      expect(await screen.findByTestId('satspath-verified-address')).toHaveTextContent(REGTEST_ADDR)
      expect(screen.getByTestId('satspath-verified-review')).toHaveTextContent('alex.user._bitcoin-payment.example.com')

      fireEvent.click(screen.getByRole('button', { name: 'Use verified address' }))

      await waitFor(() => {
        const next = getSendInfo()
        expect(next.address).toBe(REGTEST_ADDR)
        expect(next.recipient).toBe(REGTEST_ADDR)
        expect(next.satoshis).toBe(21_000)
        expect(next.satspath?.alias).toBe('alex@example.com')
        expect(next.lnUrl).toBeUndefined()
        expect(next.arkAddress).toBeUndefined()
        expect(next.invoice).toBeUndefined()
        expect(next.saveAsContact).toBeUndefined()
      })

      expect(screen.getByRole('spinbutton')).toHaveValue(21_000)
      expect(screen.getByRole('spinbutton')).not.toHaveAttribute('readonly')
      expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled()

      // Editing recipient immediately clears both binding and stale address and keeps Continue disabled during debounce.
      fireEvent.change(screen.getByLabelText('Recipient address'), { target: { value: 'bcrt1qother' } })
      expect(getSendInfo().satspath).toBeUndefined()
      expect(getSendInfo().address).toBeUndefined()
      expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()

      // Clearing the field mid-edit must not switch to an empty cash voucher before debounce completes.
      fireEvent.change(screen.getByLabelText('Recipient address'), { target: { value: '' } })
      expect(screen.queryByRole('button', { name: 'Issue voucher' })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()

      fetchSpy.mockRestore()
    },
  )

  it.each([
    { source: 'scan', verified: false },
    { source: 'contact', verified: false },
    { source: 'scan', verified: true },
    { source: 'contact', verified: true },
  ])(
    'reparses an identical recipient selected by $source and releases Continue (verified: $verified)',
    async ({ source, verified }) => {
      if (source === 'contact') saveContact(REGTEST_ADDR, 'Alex')
      try {
        const { getSendInfo } = renderStatefulSendForm({
          initialSendInfo: {
            address: REGTEST_ADDR,
            recipient: REGTEST_ADDR,
            satoshis: 21_000,
            satspath: verified ? validVerification() : undefined,
            scan: source === 'scan',
          },
        })
        if (source === 'scan') {
          fireEvent.click(screen.getByRole('button', { name: 'Scan same address' }))
        } else {
          if (verified) expect(screen.getByRole('spinbutton')).toHaveValue(21_000)
          fireEvent.click(screen.getByRole('button', { name: 'Contacts' }))
          fireEvent.click(screen.getByRole('button', { name: /Alex/ }))
        }

        await waitFor(() => expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled())
        expect(getSendInfo()).toMatchObject({ address: REGTEST_ADDR, recipient: REGTEST_ADDR, satoshis: 21_000 })
        expect(getSendInfo().satspath).toBeUndefined()
      } finally {
        if (source === 'contact') forgetContact(REGTEST_ADDR)
      }
    },
  )

  it('drops a stale BIP-21 asset metadata lookup that finishes after SatsPath handoff', async () => {
    const assetDetails = deferred<unknown>()
    prepareMock.mockResolvedValueOnce(regtestHandoff())

    const { getSendInfo } = renderStatefulSendForm({
      initialSendInfo: {
        ...emptySendInfo,
        recipient: `bitcoin:?ark=${ARK_ADDR}&assetid=${ASSET_ID}&amount=5`,
      },
      getAssetDetails: () => assetDetails.promise,
    })

    fireEvent.click(screen.getByRole('button', { name: 'Pay with SatsPath' }))
    fireEvent.change(screen.getByLabelText('Payment alias'), { target: { value: 'alex@example.com' } })
    fireEvent.change(screen.getByLabelText('Amount (sats)'), { target: { value: '21000' } })
    fireEvent.click(screen.getByRole('button', { name: 'Resolve & verify' }))
    await screen.findByTestId('satspath-verified-address')
    fireEvent.click(screen.getByRole('button', { name: 'Use verified address' }))

    await waitFor(() => expect(getSendInfo().satspath?.address).toBe(REGTEST_ADDR))

    await act(async () => {
      assetDetails.resolve({
        assetId: ASSET_ID,
        supply: 1_000n,
        metadata: { name: 'Stale', ticker: 'STL', decimals: 0 },
      })
      await flushMicrotasks()
    })

    expect(getSendInfo().address).toBe(REGTEST_ADDR)
    expect(getSendInfo().satoshis).toBe(21_000)
    expect(getSendInfo().assets).toBeUndefined()
    expect(getSendInfo().satspath?.alias).toBe('alex@example.com')
  })

  it('clears the send-max fee deduction warning when applying SatsPath to an unchanged full-balance send', async () => {
    prepareMock.mockResolvedValueOnce(regtestHandoff())

    const { getSendInfo } = renderStatefulSendForm({
      balance: 21_000,
      initialSendInfo: {
        ...emptySendInfo,
        address: REGTEST_ADDR,
        recipient: REGTEST_ADDR,
        satoshis: 21_000,
      },
    })

    expect(await screen.findByText(/Fees will be deducted from the amount sent/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Pay with SatsPath' }))
    fireEvent.change(screen.getByLabelText('Payment alias'), { target: { value: 'alex@example.com' } })
    fireEvent.change(screen.getByLabelText('Amount (sats)'), { target: { value: '21000' } })
    fireEvent.click(screen.getByRole('button', { name: 'Resolve & verify' }))
    await screen.findByTestId('satspath-verified-address')
    fireEvent.click(screen.getByRole('button', { name: 'Use verified address' }))

    await waitFor(() => expect(getSendInfo().satspath?.amountSats).toBe(21_000))
    await waitFor(() =>
      expect(screen.queryByText(/Fees will be deducted from the amount sent/i)).not.toBeInTheDocument(),
    )
  })

  it('requires a valid compressed key in signed profile mode and clears it when switching back to DNSSEC', async () => {
    renderStatefulSendForm()
    fireEvent.click(screen.getByRole('button', { name: 'Pay with SatsPath' }))

    fireEvent.click(screen.getByRole('radio', { name: 'Signed profile' }))
    fireEvent.change(screen.getByLabelText('Payment alias'), { target: { value: 'alex@example.com' } })
    fireEvent.change(screen.getByLabelText('Amount (sats)'), { target: { value: '21000' } })
    expect(screen.getByRole('button', { name: 'Resolve & verify' })).toBeDisabled()

    fireEvent.change(screen.getByLabelText('Identity public key'), { target: { value: PIN } })
    expect(screen.getByRole('button', { name: 'Resolve & verify' })).toBeEnabled()

    fireEvent.click(screen.getByRole('radio', { name: 'DNSSEC record (BIP-353)' }))
    expect(screen.queryByLabelText('Identity public key')).not.toBeInTheDocument()
  })

  it('fails closed and disables resolution on unsupported networks like mutinynet', () => {
    renderStatefulSendForm({ network: 'mutinynet' })
    fireEvent.click(screen.getByRole('button', { name: 'Pay with SatsPath' }))
    expect(screen.getByRole('alert')).toHaveTextContent(/not available on this network/i)
    expect(screen.getByRole('button', { name: 'Resolve & verify' })).toBeDisabled()
  })

  it('ignores stale async results across edits, close, and network/provider changes', async () => {
    const first = deferred<unknown>()
    const loadAdapter = vi.fn(async () => ({ prepare: () => first.promise }))
    const onApply = vi.fn()
    const onClose = vi.fn()

    const { rerender } = render(
      <SatspathSheet
        isOpen
        onClose={onClose}
        onApply={onApply}
        walletNetwork='regtest'
        operatorUrl='https://op-a.example'
        onchainAllowed
        loadAdapter={loadAdapter}
      />,
    )

    fireEvent.change(screen.getByLabelText('Payment alias'), { target: { value: 'alex@example.com' } })
    fireEvent.change(screen.getByLabelText('Amount (sats)'), { target: { value: '21000' } })
    fireEvent.click(screen.getByRole('button', { name: 'Resolve & verify' }))

    fireEvent.change(screen.getByLabelText('Payment alias'), { target: { value: 'bob@example.com' } })
    await act(async () => {
      first.resolve(regtestHandoff())
    })
    expect(screen.queryByTestId('satspath-verified-review')).not.toBeInTheDocument()

    const second = deferred<unknown>()
    loadAdapter.mockImplementationOnce(async () => ({ prepare: () => second.promise }))
    fireEvent.change(screen.getByLabelText('Payment alias'), { target: { value: 'alex@example.com' } })
    fireEvent.click(screen.getByRole('button', { name: 'Resolve & verify' }))

    rerender(
      <SatspathSheet
        isOpen
        onClose={onClose}
        onApply={onApply}
        walletNetwork='regtest'
        operatorUrl='https://op-b.example'
        onchainAllowed
        loadAdapter={loadAdapter}
      />,
    )
    await act(async () => {
      second.resolve(regtestHandoff())
    })
    expect(screen.queryByTestId('satspath-verified-review')).not.toBeInTheDocument()

    const third = deferred<unknown>()
    loadAdapter.mockImplementationOnce(async () => ({ prepare: () => third.promise }))
    fireEvent.click(screen.getByRole('button', { name: 'Resolve & verify' }))
    rerender(
      <SatspathSheet
        isOpen={false}
        onClose={onClose}
        onApply={onApply}
        walletNetwork='regtest'
        operatorUrl='https://op-b.example'
        onchainAllowed
        loadAdapter={loadAdapter}
      />,
    )
    await act(async () => {
      third.resolve(regtestHandoff())
    })
    expect(onApply).not.toHaveBeenCalled()
  })

  it('chains timers so long-lived proofs (>24.85 days) do not expire prematurely', async () => {
    vi.useFakeTimers()
    try {
      const thirtyDaysSec = 30 * 86_400
      const loadAdapter = vi.fn(async () => ({ prepare: async () => regtestHandoff(thirtyDaysSec) }))

      render(
        <SatspathSheet
          isOpen
          onClose={vi.fn()}
          onApply={vi.fn()}
          walletNetwork='regtest'
          operatorUrl='https://op-a.example'
          onchainAllowed
          loadAdapter={loadAdapter}
        />,
      )

      fireEvent.change(screen.getByLabelText('Payment alias'), { target: { value: 'alex@example.com' } })
      fireEvent.change(screen.getByLabelText('Amount (sats)'), { target: { value: '21000' } })
      fireEvent.click(screen.getByRole('button', { name: 'Resolve & verify' }))

      await act(async () => {
        await flushMicrotasks()
      })
      expect(screen.getByTestId('satspath-verified-review')).toBeInTheDocument()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_147_483_647)
      })
      expect(screen.getByTestId('satspath-verified-review')).toBeInTheDocument()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(thirtyDaysSec * 1000 - 2_147_483_647 + 1_000)
      })
      expect(screen.queryByTestId('satspath-verified-review')).not.toBeInTheDocument()
      expect(screen.getByRole('alert')).toHaveTextContent(/proof expired/i)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('SendDetails SatsPath confirmation guards', () => {
  beforeEach(() => {
    collaborativeExitMock.mockClear()
    consoleErrorMock.mockClear()
    consoleLogMock.mockClear()
  })

  it('shows destination evidence and executes a mocked exact-amount on-chain sign', async () => {
    renderSendDetails({
      address: REGTEST_ADDR,
      recipient: REGTEST_ADDR,
      satoshis: 21_000,
      satspath: validVerification(),
    })

    expect(await screen.findByTestId('satspath-details-evidence')).toHaveTextContent(
      'alex.user._bitcoin-payment.example.com',
    )
    const signButton = screen.getByRole('button', { name: 'Tap to Sign' })
    expect(signButton).toBeEnabled()
    fireEvent.click(signButton)

    await waitFor(() =>
      expect(collaborativeExitMock).toHaveBeenCalledWith(expect.anything(), 21_500, 21_000, REGTEST_ADDR),
    )
    expect(lastSendError()).toBeUndefined()
  })

  it.each([
    { initial: 21_100, next: 22_000, canSign: true },
    { initial: 22_000, next: 21_100, canSign: false },
  ])(
    'uses the spendable balance when it changes from $initial to $next during pricing',
    async ({ initial, next, canSign }) => {
      const pendingQuote = deferred<{ amount: number; fee: number; total: number }>()
      const quote = vi.fn(() => pendingQuote.promise)
      const { rerenderContext } = renderSendDetails(
        { address: REGTEST_ADDR, recipient: REGTEST_ADDR, satoshis: 21_000, satspath: validVerification() },
        { availableBalance: initial, optionsFor: () => [{ railId: 'onchain', quote }] },
      )

      await waitFor(() => expect(quote).toHaveBeenCalledOnce())
      rerenderContext({ availableBalance: next })
      await act(async () => {
        pendingQuote.resolve({ amount: 21_000, fee: 500, total: 21_500 })
      })

      if (canSign) expect(screen.getByRole('button', { name: 'Tap to Sign' })).toBeEnabled()
      else expect(screen.getByRole('button', { name: 'Insufficient funds' })).toBeDisabled()
    },
  )

  it('checks spendable availableBalance rather than total balance when pricing falls back', async () => {
    renderSendDetails(
      {
        address: REGTEST_ADDR,
        recipient: REGTEST_ADDR,
        satoshis: 21_000,
        satspath: validVerification(),
      },
      {
        balance: 100_000,
        availableBalance: 21_000,
        outputFee: 500,
        optionsFor: () => [],
      },
    )

    expect(await screen.findByText(/Insufficient funds, you just have 21,000 sats/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Insufficient funds' })).toBeDisabled()
    expect(collaborativeExitMock).not.toHaveBeenCalled()
  })

  it('never deducts fees on send-max for a SatsPath send and rejects when balance cannot cover exact sats + fee', async () => {
    renderSendDetails(
      {
        address: REGTEST_ADDR,
        recipient: REGTEST_ADDR,
        satoshis: 21_000,
        satspath: validVerification(),
      },
      { balance: 21_000, availableBalance: 21_000, outputFee: 500 },
    )

    expect(await screen.findByText(/Insufficient funds, you just have/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Insufficient funds' })).toBeDisabled()
    expect(screen.queryByText(/deducted from the amount/i)).not.toBeInTheDocument()
    expect(collaborativeExitMock).not.toHaveBeenCalled()
  })

  it('aborts funding if the proof expires while waiting on an async rail quote', async () => {
    vi.useFakeTimers()
    try {
      const pendingQuote = deferred<{
        railId: string
        amount: number
        fee: number
        total: number
        send: () => Promise<ReturnType<typeof settledHandle>>
      }>()
      const sendFn = vi.fn(async () => settledHandle({ railId: 'onchain', txid: 'should-not-send' }))
      let quoteCalls = 0

      renderSendDetails(
        {
          address: REGTEST_ADDR,
          recipient: REGTEST_ADDR,
          satoshis: 21_000,
          satspath: validVerification({ expiresAt: Math.floor(Date.now() / 1000) + 10 }),
        },
        {
          optionsFor: (req) => [
            {
              railId: 'onchain',
              quote: () => {
                quoteCalls += 1
                if (quoteCalls === 1) {
                  return Promise.resolve({
                    railId: 'onchain',
                    amount: req.amount,
                    fee: 500,
                    total: req.amount + 500,
                    send: sendFn,
                  })
                }
                return pendingQuote.promise
              },
            },
          ],
        },
      )

      await act(async () => {
        await flushMicrotasks()
      })
      fireEvent.click(screen.getByRole('button', { name: 'Tap to Sign' }))
      await act(async () => {
        await flushMicrotasks()
      })
      expect(quoteCalls).toBe(2)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(11_000)
        pendingQuote.resolve({
          railId: 'onchain',
          amount: 21_000,
          fee: 500,
          total: 21_500,
          send: sendFn,
        })
        await flushMicrotasks()
      })

      expect(sendFn).not.toHaveBeenCalled()
      expect(String(lastSendError())).toMatch(/proof expired/i)
    } finally {
      vi.useRealTimers()
    }
  })

  it('aborts funding if the active operator changes while waiting on an async rail quote', async () => {
    const pendingQuote = deferred<{
      railId: string
      amount: number
      fee: number
      total: number
      send: () => Promise<ReturnType<typeof settledHandle>>
    }>()
    const sendFn = vi.fn(async () => settledHandle({ railId: 'onchain', txid: 'should-not-send' }))
    let quoteCalls = 0

    const { rerenderContext } = renderSendDetails(
      {
        address: REGTEST_ADDR,
        recipient: REGTEST_ADDR,
        satoshis: 21_000,
        satspath: validVerification(),
      },
      {
        optionsFor: (req) => [
          {
            railId: 'onchain',
            quote: () => {
              quoteCalls += 1
              if (quoteCalls === 1) {
                return Promise.resolve({
                  railId: 'onchain',
                  amount: req.amount,
                  fee: 500,
                  total: req.amount + 500,
                  send: sendFn,
                })
              }
              return pendingQuote.promise
            },
          },
        ],
      },
    )

    fireEvent.click(await screen.findByRole('button', { name: 'Tap to Sign' }))
    await waitFor(() => expect(quoteCalls).toBe(2))

    rerenderContext({ operatorUrl: 'https://other.example' })
    await act(async () => {
      pendingQuote.resolve({
        railId: 'onchain',
        amount: 21_000,
        fee: 500,
        total: 21_500,
        send: sendFn,
      })
      await flushMicrotasks()
    })

    await waitFor(() => expect(lastSendError()).toBeDefined())
    expect(sendFn).not.toHaveBeenCalled()
    expect(String(lastSendError())).toMatch(/operator changed/i)
  })

  it('blocks signing when proof expired, network changed, provider changed, or app intent is active', async () => {
    const expired = renderSendDetails({
      address: REGTEST_ADDR,
      recipient: REGTEST_ADDR,
      satoshis: 21_000,
      satspath: validVerification({ expiresAt: Math.floor(Date.now() / 1000) - 10 }),
    })
    expect(await screen.findByText(/proof expired/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Tap to Sign' })).toBeDisabled()
    expired.unmount()

    const wrongNet = renderSendDetails(
      { address: REGTEST_ADDR, recipient: REGTEST_ADDR, satoshis: 21_000, satspath: validVerification() },
      { network: 'bitcoin' },
    )
    expect(await screen.findByText(/network changed/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Tap to Sign' })).toBeDisabled()
    wrongNet.unmount()

    const wrongProvider = renderSendDetails(
      { address: REGTEST_ADDR, recipient: REGTEST_ADDR, satoshis: 21_000, satspath: validVerification() },
      { operatorUrl: 'https://other.example' },
    )
    expect(await screen.findByText(/operator changed/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Tap to Sign' })).toBeDisabled()
    wrongProvider.unmount()

    renderSendDetails(
      { address: REGTEST_ADDR, recipient: REGTEST_ADDR, satoshis: 21_000, satspath: validVerification() },
      { appIntent: { status: 'send', request: `bitcoin:${REGTEST_ADDR}`, callback: 'https://app.example/cb' } },
    )
    expect(await screen.findByText(/payment method no longer matches/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Tap to Sign' })).toBeDisabled()
    expect(collaborativeExitMock).not.toHaveBeenCalled()
  })
})

describe('SatsPath off-chain payment flow', () => {
  const ownAddress = new ArkAddress(hex.decode(operatorPin.slice(2)), hex.decode(PIN.slice(2)), 'tark').encode()
  const mainnetOwnAddress = new ArkAddress(hex.decode(operatorPin.slice(2)), hex.decode(PIN.slice(2)), 'ark').encode()
  const arkOperator = { network: 'mutinynet', operatorUrl: aspOrigin, signerPubkey: operatorPin }
  const mainnetArkOperator = { network: 'bitcoin', operatorUrl: aspOrigin, signerPubkey: operatorPin }
  const lnOperator = { network: 'signet', operatorUrl: aspOrigin }
  const future = () => Math.floor(Date.now() / 1000) + 300
  const input = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
  const pick = (name: string) => fireEvent.click(screen.getByRole('radio', { name }))
  const fillLightning = () => {
    click('Pay with SatsPath')
    pick('Lightning')
    input('Payment alias', lightning.signed.profile.alias)
    input('Amount (sats)', '2500')
    input('Identity public key', lightning.signed.profile.identity_pubkey)
    input('Receiver public key', lightning.receiver)
  }
  const applyLightning = async () => {
    fillLightning()
    expect(prepareMock).not.toHaveBeenCalled()
    click('Request & verify invoice')
    await screen.findByTestId('satspath-verified-review')
    click('Use verified invoice')
  }
  const arkPayment = (): SendInfo => ({
    arkAddress: arkDestination,
    recipient: arkDestination,
    satoshis: 21000,
    satspath: validVerification({
      rail: 'ark',
      address: arkDestination,
      network: 'mutinynet',
      operatorUrl: aspOrigin,
      operatorPin,
    }),
  })
  const mainnetArkPayment = (overrides: Partial<SatspathVerification> = {}): SendInfo => {
    const satspath = validVerification({
      rail: 'ark',
      address: mainnetArkDestination,
      network: 'bitcoin',
      operatorUrl: aspOrigin,
      operatorPin,
      ...overrides,
    })
    return {
      arkAddress: satspath.address,
      recipient: satspath.address,
      satoshis: satspath.amountSats,
      satspath,
    }
  }
  const lightningPayment = (pendingLnSend: RouteQuote): SendInfo => ({
    recipient: lightning.invoice,
    invoice: lightning.invoice,
    satoshis: 2500,
    pendingLnSend,
    satspath: validVerification({
      rail: 'lightning',
      network: 'signet',
      operatorUrl: aspOrigin,
      amountSats: 2500,
      alias: lightning.signed.profile.alias,
      displayAlias: lightning.signed.profile.alias,
      address: lightning.invoice,
      proofSource: 'signed_profile',
      proofSubject: lightning.signed.profile.identity_pubkey,
      receiverPin: lightning.receiver,
    }),
  })

  beforeEach(() => {
    prepareMock.mockReset().mockResolvedValue(lnHandoff(future()))
    brantaVerifyMock.mockClear()
    collaborativeExitMock.mockClear()
  })

  it('requests a single pinned invoice, negotiates its exact native quote and waits for confirmation', async () => {
    const send = vi.fn(async () => settledHandle({ railId: lnQuote().railId, txid: 'ln-txid' }))
    const quote = vi.fn(async () => ({ ...lnQuote(), send }))
    const form = renderStatefulSendForm({ ...lnOperator, quote })
    await applyLightning()
    expect(prepareMock).toHaveBeenCalledTimes(1)
    expect(prepareMock).toHaveBeenCalledWith(
      expect.objectContaining({ rail: 'lightning', requestInvoice: true, receiverPin: lightning.receiver }),
    )
    expect(form.getSendInfo()).toMatchObject({
      invoice: lightning.invoice,
      satoshis: 2500,
      satspath: { rail: 'lightning' },
    })
    expect(form.getSendInfo().lnUrl).toBeUndefined()
    expect(screen.getByRole('spinbutton')).toHaveAttribute('readonly')
    expect(quote).not.toHaveBeenCalled()
    click('Continue')
    await waitFor(() => expect(form.getSendInfo().pendingLnSend).toBeDefined())
    expect(form.options).toHaveBeenCalledWith({ raw: lightning.invoice })
    expect(quote).toHaveBeenCalledTimes(1)
    expect(brantaVerifyMock).not.toHaveBeenCalled()
    const imported = form.getSendInfo()
    form.unmount()
    renderSendDetails(imported, lnOperator)
    expect(await screen.findByTestId('satspath-details-evidence')).toHaveTextContent(lightning.receiver)
    expect(send).not.toHaveBeenCalled()
    click('Tap to Sign')
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    expect(collaborativeExitMock).not.toHaveBeenCalled()
  })

  it('discards an in-flight Lightning response on switching to Arkade', async () => {
    const pending = deferred<unknown>()
    prepareMock.mockReturnValueOnce(pending.promise)
    renderStatefulSendForm(lnOperator)
    fillLightning()
    click('Request & verify invoice')
    await waitFor(() => expect(prepareMock).toHaveBeenCalledTimes(1))
    pick('Arkade')
    await act(async () => pending.resolve(lnHandoff(future())))
    expect(screen.queryByTestId('satspath-verified-review')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Receiver public key')).not.toBeInTheDocument()
    expect(screen.getByLabelText('Operator public key')).toHaveValue('')
  })

  it('does not attach a stale RFQ after clearing the verified recipient', async () => {
    const pending = deferred<RouteQuote>()
    const quote = vi.fn(() => pending.promise)
    const form = renderStatefulSendForm({ ...lnOperator, quote })
    await applyLightning()
    click('Continue')
    await waitFor(() => expect(quote).toHaveBeenCalledTimes(1))
    click('Remove verification')
    await act(async () => pending.resolve(lnQuote()))
    expect(form.getSendInfo().pendingLnSend).toBeUndefined()
    expect(form.getSendInfo().satspath).toBeUndefined()
    expect(form.getSendInfo().invoice).toBeUndefined()
  })

  it('retries a failed quote for the same verified invoice without a second invoice request', async () => {
    const quote = vi.fn(async () => lnQuote()).mockRejectedValueOnce(new Error('RFQ failed'))
    const form = renderStatefulSendForm({ ...lnOperator, quote })
    await applyLightning()
    click('Continue')
    expect(await screen.findByText(/quote expired or changed/i)).toBeInTheDocument()
    expect(form.getSendInfo().pendingLnSend).toBeUndefined()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled()
    click('Continue')
    await waitFor(() => expect(form.getSendInfo().pendingLnSend).toBeDefined())
    expect(form.getSendInfo().invoice).toBe(lightning.invoice)
    expect(prepareMock).toHaveBeenCalledTimes(1)
    expect(quote).toHaveBeenCalledTimes(2)
    expect(screen.queryByText(/quote expired or changed/i)).not.toBeInTheDocument()
  })

  it('rejects an expired or different quote before invoking payment', async () => {
    const send = vi.fn()
    for (const change of [
      { meta: { paymentHash: 'ab'.repeat(32) } },
      { validUntil: 1 },
      { railId: 'onchain' },
      { amount: 2499, total: 2507 },
    ]) {
      const screenView = renderSendDetails(lightningPayment({ ...lnQuote(), ...change, send }), lnOperator)
      expect(await screen.findByText(/quote expired or changed/i)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Tap to Sign' })).toBeDisabled()
      screenView.unmount()
    }
    expect(send).not.toHaveBeenCalled()
  })

  it('denies a changed quote at signing even without a rerender', async () => {
    const send = vi.fn()
    const quote = { ...lnQuote(), send }
    renderSendDetails(lightningPayment(quote), lnOperator)
    await screen.findByTestId('satspath-details-evidence')
    quote.fee += 1
    quote.total += 1
    click('Tap to Sign')
    expect(send).not.toHaveBeenCalled()
    expect(await screen.findByText(/quote expired or changed/i)).toBeInTheDocument()
  })

  it('completes the verified mainnet Arkade flow with explicit confirmation and exact sats', async () => {
    prepareMock.mockResolvedValue(mainnetArkHandoff(future()))
    const form = renderStatefulSendForm({
      ...mainnetArkOperator,
      ownAddress: mainnetOwnAddress,
      initialSendInfo: { invoice: lightning.invoice },
    })
    click('Pay with SatsPath')
    pick('Arkade')
    expect(screen.getByTestId('satspath-network')).toHaveTextContent('mainnet (bitcoin)')
    input('Payment alias', 'alice@example.com')
    input('Amount (sats)', '21000')
    input('Operator public key', operatorPin)
    expect(prepareMock).not.toHaveBeenCalled()
    click('Resolve & verify')
    expect(await screen.findByTestId('satspath-verified-address')).toHaveTextContent(mainnetArkDestination)
    expect(prepareMock).toHaveBeenCalledWith({
      rail: 'ark',
      network: 'mainnet',
      alias: 'alice@example.com',
      amountSats: 21000,
      aspOrigin,
      operatorPin,
    })
    click('Use verified address')
    await waitFor(() => expect(form.getSendInfo().satspath?.network).toBe('bitcoin'))
    const imported = form.getSendInfo()
    expect(imported.arkAddress).toBe(mainnetArkDestination)
    expect(imported.address).toBeUndefined()
    expect(imported.invoice).toBeUndefined()
    expect(imported.pendingLnSend).toBeUndefined()
    expect(imported.satoshis).toBe(21000)
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled()
    form.unmount()

    const send = vi.fn(async () => 'mainnet-ark-txid')
    renderSendDetails(imported, {
      ...mainnetArkOperator,
      wallet: { getAddress: async () => mainnetOwnAddress, send },
    })
    expect(await screen.findByTestId('satspath-details-evidence')).toHaveTextContent(operatorPin)
    expect(send).not.toHaveBeenCalled()
    click('Tap to Sign')
    await waitFor(() => expect(send).toHaveBeenCalledWith({ address: mainnetArkDestination, amount: 21000 }))
    expect(send).toHaveBeenCalledTimes(1)
    expect(collaborativeExitMock).not.toHaveBeenCalled()
  })

  it('keeps mainnet Arkade unavailable for non-HTTPS or unpinned operators without downgrading', () => {
    const httpView = renderStatefulSendForm({
      ...mainnetArkOperator,
      operatorUrl: 'http://operator.example',
      ownAddress: mainnetOwnAddress,
    })
    click('Pay with SatsPath')
    pick('Arkade')
    expect(screen.getByRole('alert')).toHaveTextContent(/public HTTPS origin/i)
    expect(screen.getByRole('button', { name: 'Resolve & verify' })).toBeDisabled()
    httpView.unmount()

    renderStatefulSendForm({
      ...mainnetArkOperator,
      signerPubkey: '',
      ownAddress: mainnetOwnAddress,
    })
    click('Pay with SatsPath')
    pick('Arkade')
    expect(screen.getByRole('alert')).toHaveTextContent(/match the connected Arkade operator/i)
    expect(screen.getByRole('button', { name: 'Resolve & verify' })).toBeDisabled()
    expect(prepareMock).not.toHaveBeenCalled()
  })

  it.each([
    {
      label: 'bitcoin rejects tark1 own address',
      operator: mainnetArkOperator,
      handoff: () => mainnetArkHandoff(future()),
      wrongOwnAddress: ownAddress,
      expectedAddress: mainnetArkDestination,
    },
    {
      label: 'mutinynet rejects ark1 own address',
      operator: arkOperator,
      handoff: () => arkHandoff(future()),
      wrongOwnAddress: mainnetOwnAddress,
      expectedAddress: arkDestination,
    },
  ])('refuses import and continue when $label', async ({ operator, handoff, wrongOwnAddress, expectedAddress }) => {
    prepareMock.mockResolvedValue(handoff())
    const importForm = renderStatefulSendForm({ ...operator, ownAddress: wrongOwnAddress })
    click('Pay with SatsPath')
    pick('Arkade')
    input('Payment alias', 'alice@example.com')
    input('Amount (sats)', '21000')
    input('Operator public key', operatorPin)
    click('Resolve & verify')
    expect(await screen.findByTestId('satspath-verified-address')).toHaveTextContent(expectedAddress)
    click('Use verified address')
    expect(await screen.findByText(/public key must match the connected Arkade operator/i)).toBeInTheDocument()
    expect(importForm.getSendInfo().satspath).toBeUndefined()
    expect(importForm.getSendInfo().arkAddress).not.toBe(expectedAddress)
    importForm.unmount()

    const prefilled = operator.network === 'bitcoin' ? mainnetArkPayment() : arkPayment()
    renderStatefulSendForm({ ...operator, ownAddress: wrongOwnAddress, initialSendInfo: prefilled })
    expect(await screen.findByText(/public key must match the connected Arkade operator/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
  })

  it.each([
    {
      label: 'bitcoin rejects tark1 recipient',
      operator: mainnetArkOperator,
      payment: mainnetArkPayment({ address: arkDestination }),
      walletOwnAddress: mainnetOwnAddress,
    },
    {
      label: 'mutinynet rejects ark1 recipient',
      operator: arkOperator,
      payment: {
        ...arkPayment(),
        arkAddress: mainnetArkDestination,
        recipient: mainnetArkDestination,
        satspath: validVerification({
          rail: 'ark',
          address: mainnetArkDestination,
          network: 'mutinynet',
          operatorUrl: aspOrigin,
          operatorPin,
        }),
      },
      walletOwnAddress: ownAddress,
    },
  ])('blocks signing when $label', async ({ operator, payment, walletOwnAddress }) => {
    const send = vi.fn()
    renderSendDetails(payment, { ...operator, wallet: { getAddress: async () => walletOwnAddress, send } })
    expect(await screen.findByText(/no longer matches this recipient/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Tap to Sign' })).toBeDisabled()
    expect(send).not.toHaveBeenCalled()
  })

  it.each([
    {
      label: 'bitcoin rejects tark1 own address after await',
      operator: mainnetArkOperator,
      payment: mainnetArkPayment(),
      resolvedOwnAddress: ownAddress,
    },
    {
      label: 'mutinynet rejects ark1 own address after await',
      operator: arkOperator,
      payment: arkPayment(),
      resolvedOwnAddress: mainnetOwnAddress,
    },
  ])('blocks signing when $label', async ({ operator, payment, resolvedOwnAddress }) => {
    const send = vi.fn()
    const pending = deferred<string>()
    renderSendDetails(payment, { ...operator, wallet: { getAddress: () => pending.promise, send } })
    await screen.findByTestId('satspath-details-evidence')
    click('Tap to Sign')
    await act(async () => {
      await flushMicrotasks()
    })
    await act(async () => pending.resolve(resolvedOwnAddress))
    expect(send).not.toHaveBeenCalled()
    expect(await screen.findByText(/public key must match the connected Arkade operator/i)).toBeInTheDocument()
  })

  it('blocks mainnet Arkade signing on operator switch, signer mismatch, or amount mismatch', async () => {
    const send = vi.fn()
    const pending = deferred<string>()
    const view = renderSendDetails(mainnetArkPayment(), {
      ...mainnetArkOperator,
      wallet: { getAddress: () => pending.promise, send },
    })
    await screen.findByTestId('satspath-details-evidence')
    click('Tap to Sign')
    await act(async () => {
      await flushMicrotasks()
    })
    view.rerenderContext({ operatorUrl: 'https://other.example' })
    await act(async () => pending.resolve(mainnetOwnAddress))
    expect(send).not.toHaveBeenCalled()
    expect(await screen.findByText(/operator changed/i)).toBeInTheDocument()
    view.unmount()

    const wrongOperator = renderSendDetails(mainnetArkPayment({ operatorPin: PIN }), {
      ...mainnetArkOperator,
      wallet: { getAddress: async () => mainnetOwnAddress, send },
    })
    expect(await screen.findByText(/public key must match the connected Arkade operator/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Tap to Sign' })).toBeDisabled()
    wrongOperator.unmount()

    const wrongAmount = renderSendDetails(
      { ...mainnetArkPayment(), satoshis: 20_999 },
      {
        ...mainnetArkOperator,
        wallet: { getAddress: async () => mainnetOwnAddress, send },
      },
    )
    expect(await screen.findByText(/amount does not match/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Tap to Sign' })).toBeDisabled()
    wrongAmount.unmount()

    renderSendDetails(mainnetArkPayment(), {
      ...mainnetArkOperator,
      availableBalance: 20_999,
      wallet: { getAddress: async () => mainnetOwnAddress, send },
    })
    expect(await screen.findByRole('button', { name: 'Insufficient funds' })).toBeDisabled()
    expect(send).not.toHaveBeenCalled()
  })

  it('imports the bound Ark address only and sends the exact sats once after approval', async () => {
    prepareMock.mockResolvedValue(arkHandoff(future()))
    const form = renderStatefulSendForm({ ...arkOperator, ownAddress, initialSendInfo: { invoice: lightning.invoice } })
    click('Pay with SatsPath')
    pick('Arkade')
    input('Payment alias', 'alice@example.com')
    input('Amount (sats)', '21000')
    input('Operator public key', operatorPin)
    click('Resolve & verify')
    await screen.findByTestId('satspath-verified-review')
    click('Use verified address')
    await waitFor(() => expect(form.getSendInfo().satspath?.rail).toBe('ark'))
    const imported = form.getSendInfo()
    expect(imported.arkAddress).toBe(arkDestination)
    expect(imported.address).toBeUndefined()
    expect(imported.invoice).toBeUndefined()
    expect(imported.pendingLnSend).toBeUndefined()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled()
    form.unmount()
    const send = vi.fn(async () => 'ark-txid')
    renderSendDetails(imported, { ...arkOperator, wallet: { getAddress: async () => ownAddress, send } })
    expect(await screen.findByTestId('satspath-details-evidence')).toHaveTextContent(operatorPin)
    expect(send).not.toHaveBeenCalled()
    click('Tap to Sign')
    await waitFor(() => expect(send).toHaveBeenCalledWith({ address: arkDestination, amount: 21000 }))
    expect(send).toHaveBeenCalledTimes(1)
    expect(collaborativeExitMock).not.toHaveBeenCalled()
  })

  it('rejects a changed wallet operator after approval and before sending', async () => {
    const send = vi.fn()
    const pending = deferred<string>()
    const view = renderSendDetails(arkPayment(), {
      ...arkOperator,
      wallet: { getAddress: () => pending.promise, send },
    })
    await screen.findByTestId('satspath-details-evidence')
    click('Tap to Sign')
    await act(async () => {
      await flushMicrotasks()
    })
    view.rerenderContext({ operatorUrl: 'https://other.example' })
    await act(async () => pending.resolve(ownAddress))
    expect(send).not.toHaveBeenCalled()
    expect(await screen.findByText(/operator changed/i)).toBeInTheDocument()
  })
})
