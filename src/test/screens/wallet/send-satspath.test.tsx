import { walletOwnerSigner } from '../../../lib/ownerIdentity'
import { readAllTransactionActivityMetadata, saveTransactionActivityMetadata } from '../../../lib/storage'
import { activitiesToTxs } from '../../../lib/activityHistory'
import TransactionsList from '../../../components/TransactionsList'
import { useState } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ArkAddress, makeHandle, TxType, type IWallet, type PaymentRouter, type RouteQuote } from '@arkade-os/sdk'
import type { PrepareRequest } from '@satspath/wasm/wallet'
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

const {
  brantaVerifyMock,
  discoverProfileMock,
  initWasmMock,
  prepareMock,
  collaborativeExitMock,
  consoleErrorMock,
  consoleLogMock,
} = vi.hoisted(() => ({
  brantaVerifyMock: vi.fn(),
  discoverProfileMock:
    vi.fn<
      (
        alias: string,
        amountSats: number,
      ) => Promise<{ identityPin: string; receiverPin?: string; expiresAt: number } | undefined>
    >(),
  initWasmMock: vi.fn(async () => undefined),
  prepareMock: vi.fn<(request: PrepareRequest) => Promise<unknown>>(),
  collaborativeExitMock: vi
    .fn<(wallet: unknown, total: number, amount: number, address: string) => Promise<string>>()
    .mockResolvedValue('exit-txid'),
  consoleErrorMock: vi.fn(),
  consoleLogMock: vi.fn(),
}))

// These fixtures exercise routing and signing with a stubbed proof provider.
// The live comparison, storage and replay rules are covered in recipientTrust.test.ts.
const verifyRecipientMock = vi.hoisted(() => vi.fn(async (binding: SatspathVerification) => binding))
vi.mock('../../../lib/recipientTrust', async (original) => ({
  ...(await original<typeof import('../../../lib/recipientTrust')>()),
  verifyRecipient: verifyRecipientMock,
}))

vi.mock('../../../lib/satspathWasm', () => ({
  initSatsPathWasm: initWasmMock,
}))

vi.mock('../../../lib/satspathProfile', () => ({
  discoverSatspathProfile: discoverProfileMock,
}))

vi.mock('@satspath/wasm/signed-profile', () => ({
  default: vi.fn(),
  Bip353Resolver: class {},
  ChainResolver: class {},
  inspect_wallet_receivers: vi.fn(),
}))

vi.mock('@satspath/wasm/wallet', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@satspath/wasm/wallet')>()
  return {
    ...actual,
    createWalletAdapter: () => ({
      prepare: prepareMock,
    }),
  }
})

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

vi.mock('../../../components/LoadingLogo', async () => {
  const { useEffect } = await import('react')
  return {
    default: ({ text, done, onExitComplete }: { text?: string; done?: boolean; onExitComplete?: () => void }) => {
      useEffect(() => {
        if (done) onExitComplete?.()
      }, [done, onExitComplete])
      return <div data-testid='loading-logo'>{text}</div>
    },
  }
})

vi.mock('../../../components/Scanner', () => ({
  default: ({ onData }: { onData: (value: string) => void }) => (
    <>
      <button onClick={() => onData(REGTEST_ADDR)}>Scan same address</button>
      <button onClick={() => onData('satspath:alex@satspath.com')}>Scan alias QR</button>
    </>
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
import { NavigationContext, Pages } from '../../../providers/navigation'
import { OptionsContext } from '../../../providers/options'
import { SwapsContext } from '../../../providers/swaps'
import { WalletContext } from '../../../providers/wallet'
import { CashContext } from '../../../providers/cash'
import { BackupContext } from '../../../providers/backup'
import fixtures from '../../fixtures.json'
import { forgetContact, saveContact } from '../../../lib/contacts'
import { scheduleProofExpiry, type SatspathRail, type SatspathVerification } from '../../../lib/satspath'
import { selectSatspathRoute } from '../../../lib/satspathAuto'
import { translations } from '../../../lib/i18n'
import { ONCHAIN_SWAP_RAIL } from '../../../lib/sendRouter'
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

const MAINNET_ADDR = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'
const SIGNET_ADDR = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'
const REGTEST_ADDR = 'bcrt1qv9zftxjdep9x3sq85aguvd3d4n7dj4ytnf4ez7'
const ARK_ADDR = fixtures.lib.address.ark[0].address
const ASSET_ID = 'ab'.repeat(34)
const PIN = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'

const formatBtcExact = (sats: number) => {
  const whole = Math.floor(sats / 100_000_000)
  const frac = String(sats % 100_000_000).padStart(8, '0')
  return `${whole}.${frac}`
}

const dnsNameForAlias = (alias: string) => {
  const normalized = alias.trim().replace(/^₿/, '').toLowerCase()
  const at = normalized.indexOf('@')
  return `${normalized.slice(0, at)}.user._bitcoin-payment.${normalized.slice(at + 1)}`
}

const onchainHandoff = ({
  alias = '₿alex@example.com',
  amountSats = 21_000,
  network = 'regtest',
  address = REGTEST_ADDR,
  expiresOffsetSec = 300,
}: {
  alias?: string
  amountSats?: number
  network?: 'bitcoin' | 'signet' | 'testnet' | 'regtest'
  address?: string
  expiresOffsetSec?: number
} = {}) => ({
  alias,
  amount_sats: amountSats,
  network,
  rail: 'onchain',
  payment_uri: `bitcoin:${address}?amount=${formatBtcExact(amountSats)}`,
  proof: {
    source: 'dnssec',
    dns_name: dnsNameForAlias(alias),
    expires_at: Math.floor(Date.now() / 1000) + expiresOffsetSec,
  },
})

const regtestHandoff = (expiresOffsetSec = 300) => onchainHandoff({ expiresOffsetSec })

const mockPrepareByRail = (
  handlers: Partial<Record<SatspathRail, (request: PrepareRequest) => Promise<unknown> | unknown>>,
) => {
  prepareMock.mockImplementation(async (request: PrepareRequest) => {
    const handler = handlers[request.rail]
    if (!handler) throw new Error(`No mocked ${request.rail} route`)
    return handler(request)
  })
}

const validVerification = (overrides: Partial<SatspathVerification> = {}): SatspathVerification => {
  const now = Math.floor(Date.now() / 1000)
  const verification: SatspathVerification = {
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
  return verification.rail === 'onchain' &&
    verification.autoFeeSats !== undefined &&
    verification.autoOnchainRailId === undefined
    ? { ...verification, autoOnchainRailId: 'onchain' }
    : verification
}

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flushMicrotasks = async (ticks = 16) => {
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

const makeMockWallet = (ownAddress = ARK_ADDR): IWallet =>
  ({
    ...mockSvcWallet,
    getAddress: async () => ownAddress,
    getBoardingAddress: async () => REGTEST_ADDR,
  }) as unknown as IWallet

const makeMockRouter =
  (
    optionsImpl: (req: { raw: string; amount?: number }) => Promise<unknown[]> | unknown[],
  ): (() => Promise<PaymentRouter>) =>
  async () =>
    ({ options: optionsImpl }) as unknown as PaymentRouter

const isLightningRaw = (raw: string) =>
  raw
    .toLowerCase()
    .replace(/^lightning:/, '')
    .startsWith('ln')

const buildDefaultRouterOptions =
  (onchainFee: number, quote?: () => Promise<RouteQuote>) => (req: { raw: string; amount?: number }) => {
    if (isLightningRaw(req.raw)) {
      return quote ? [{ railId: lnQuote().railId, quote }] : []
    }
    if (req.raw.startsWith('ark1') || req.raw.startsWith('tark1')) {
      return []
    }
    if (!req.amount || req.amount <= 0) return []
    return [
      {
        railId: 'onchain',
        quote: async () => ({
          railId: 'onchain',
          amount: req.amount!,
          fee: onchainFee,
          total: req.amount! + onchainFee,
          send: async () => settledHandle({ railId: 'onchain', txid: 'exit-txid' }),
        }),
      },
    ]
  }

const getSheet = () => within(screen.getByTestId('sheet-modal'))
const openSatspathSheet = () => fireEvent.click(screen.getByRole('button', { name: /pay with satspath/i }))
const openSettledSatspathSheet = async () => {
  await act(async () => {
    await flushMicrotasks()
  })
  openSatspathSheet()
}
const fillAlias = (value: string) => fireEvent.change(getSheet().getByLabelText(/alias/i), { target: { value } })
const fillAmount = (value: string) => fireEvent.change(getSheet().getByLabelText(/amount/i), { target: { value } })
const futureSec = (offsetSec = 300) => Math.floor(Date.now() / 1000) + offsetSec
const lightningProfile = (offsetSec = 300) => ({
  identityPin: lightning.signed.profile.identity_pubkey,
  receiverPin: lightning.receiver,
  expiresAt: futureSec(offsetSec),
})
const expectAutoEvidence = async (railLabel: string, alias: string, forbidden: string[] = []) => {
  const evidence = await screen.findByTestId('satspath-details-evidence')
  expect(evidence).toHaveTextContent(railLabel)
  expect(evidence).toHaveTextContent(alias)
  for (const secret of forbidden) {
    expect(evidence).not.toHaveTextContent(secret)
  }
  return evidence
}

const renderSatspathSheet = ({
  isOpen = true,
  onClose = vi.fn(),
  onApply = vi.fn<(verification: SatspathVerification, pendingLnSend?: RouteQuote) => void>(),
  walletNetwork = 'regtest',
  operatorUrl = 'https://op-a.example',
  onchainAllowed = true,
  offchainAllowed = false,
  wallet = makeMockWallet(),
  getRouter = makeMockRouter(buildDefaultRouterOptions(500)),
  availableBalance = 100_000,
  ownArkAddress = ARK_ADDR,
  loadAdapter,
}: Partial<React.ComponentProps<typeof SatspathSheet>> = {}) => {
  const buildTree = (overrides: Partial<React.ComponentProps<typeof SatspathSheet>> = {}) => (
    <SatspathSheet
      isOpen={overrides.isOpen ?? isOpen}
      onClose={overrides.onClose ?? onClose}
      onApply={overrides.onApply ?? onApply}
      walletNetwork={overrides.walletNetwork ?? walletNetwork}
      operatorUrl={overrides.operatorUrl ?? operatorUrl}
      onchainAllowed={overrides.onchainAllowed ?? onchainAllowed}
      offchainAllowed={overrides.offchainAllowed ?? offchainAllowed}
      wallet={overrides.wallet ?? wallet}
      getRouter={overrides.getRouter ?? getRouter}
      availableBalance={overrides.availableBalance ?? availableBalance}
      ownArkAddress={overrides.ownArkAddress ?? ownArkAddress}
      loadAdapter={overrides.loadAdapter ?? loadAdapter}
    />
  )
  const rendered = render(buildTree())
  return {
    ...rendered,
    onApply,
    rerenderSheet: (overrides: Partial<React.ComponentProps<typeof SatspathSheet>>) =>
      rendered.rerender(buildTree(overrides)),
  }
}

const getResolveButton = () => {
  const sheet = getSheet()
  return (
    sheet.queryByTestId('satspath-resolve') ??
    sheet.getByRole('button', { name: /compare routes|find lowest-fee|resolve|verify/i })
  )
}

const getApplyButton = () => {
  const sheet = getSheet()
  return sheet.queryByTestId('satspath-use-verified') ?? sheet.getByRole('button', { name: /^(use |apply )/i })
}

const expectNoManualRailOrKeyFields = () => {
  const sheet = getSheet()
  expect(sheet.queryAllByRole('radio')).toHaveLength(0)
  expect(sheet.queryAllByRole('radiogroup')).toHaveLength(0)
  expect(sheet.queryByLabelText(/identity public key/i)).not.toBeInTheDocument()
  expect(sheet.queryByLabelText(/receiver public key/i)).not.toBeInTheDocument()
  expect(sheet.queryByLabelText(/operator public key/i)).not.toBeInTheDocument()
}

function renderStatefulSendForm({
  initialSendInfo = emptySendInfo,
  network = 'regtest',
  appIntent,
  balance = 100_000,
  outputFee = 500,
  offchainAllowed = true,
  onchainAllowed = true,
  getAssetDetails,
  operatorUrl = mockOperatorContextValue.operatorInfo.url,
  signerPubkey = mockOperatorContextValue.operatorInfo.signerPubkey,
  ownAddress = ARK_ADDR,
  send,
  assetBalances = [],
  isVerifiedAsset = () => false,
  quote,
  optionsFor,
}: {
  operatorUrl?: string
  signerPubkey?: string
  ownAddress?: string
  send?: (args: { address: string; amount: number }) => Promise<string>
  assetBalances?: { assetId: string; amount: bigint }[]
  isVerifiedAsset?: (assetId: string) => boolean
  outputFee?: number
  offchainAllowed?: boolean
  onchainAllowed?: boolean
  quote?: () => Promise<RouteQuote>
  optionsFor?: (req: { raw: string; amount?: number }) => Promise<unknown[]> | unknown[]
  initialSendInfo?: SendInfo
  network?: string
  appIntent?: typeof mockFlowContextValue.appIntent
  balance?: number
  getAssetDetails?: (assetId: string) => Promise<unknown>
} = {}) {
  const navigate = vi.fn()
  const options = vi.fn(async (req: { raw: string; amount?: number }) =>
    optionsFor ? optionsFor(req) : buildDefaultRouterOptions(outputFee, quote)(req),
  )
  // Keep svcWallet identity stable across Wrapper re-renders so async receivingAddresses updates do not invalidate in-flight comparisons.
  const svcWallet = {
    ...mockSvcWallet,
    getAddress: () => ownAddress,
    getBoardingAddress: () => Promise.resolve(REGTEST_ADDR),
    ...(send ? { send } : {}),
    assetManager: {
      getAssetDetails: getAssetDetails ?? (async () => undefined),
    },
  }
  const sendRouter = vi.fn(async () => ({ options }))
  const swapsValue = { sendRouter }
  const assetMetadataCache = new Map<string, unknown>()
  const setCacheEntry = (assetId: string, details: unknown) => {
    assetMetadataCache.set(assetId, details)
    return details as never
  }
  let latest: SendInfo = initialSendInfo
  const Wrapper = () => {
    const [sendInfo, setSendInfo] = useState<SendInfo>(initialSendInfo)
    latest = sendInfo
    return (
      <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
        <OperatorContext.Provider
          value={{
            ...mockOperatorContextValue,
            operatorInfo: { ...mockOperatorContextValue.operatorInfo, network, url: operatorUrl, signerPubkey },
          }}
        >
          <ConfigContext.Provider value={mockConfigContextValue}>
            <FiatContext.Provider value={mockFiatContextValue}>
              <FeesContext.Provider
                value={{ calcOnchainOutputFee: () => outputFee, intentFee: () => undefined } as never}
              >
                <OptionsContext.Provider value={mockOptionsContextValue as never}>
                  <FlowContext.Provider value={{ ...mockFlowContextValue, sendInfo, setSendInfo, appIntent }}>
                    <WalletContext.Provider
                      value={{
                        ...mockWalletContextValue,
                        balance,
                        availableBalance: balance,
                        assetBalances: assetBalances as never,
                        availableAssetBalances: assetBalances as never,
                        assetMetadataCache: assetMetadataCache as never,
                        setCacheEntry,
                        isVerifiedAsset,
                        svcWallet: svcWallet as never,
                      }}
                    >
                      <CashContext.Provider
                        value={{ setVoucher: vi.fn(), clearVoucher: vi.fn(), pendingToken: {}, voucherId: '' } as never}
                      >
                        <SwapsContext.Provider value={swapsValue as never}>
                          <LimitsContext.Provider
                            value={{
                              ...mockLimitsContextValue,
                              utxoTxsAllowed: () => onchainAllowed,
                              vtxoTxsAllowed: () => offchainAllowed,
                            }}
                          >
                            <SendForm />
                          </LimitsContext.Provider>
                        </SwapsContext.Provider>
                      </CashContext.Provider>
                    </WalletContext.Provider>
                  </FlowContext.Provider>
                </OptionsContext.Provider>
              </FeesContext.Provider>
            </FiatContext.Provider>
          </ConfigContext.Provider>
        </OperatorContext.Provider>
      </NavigationContext.Provider>
    )
  }

  return { ...render(<Wrapper />), getSendInfo: () => latest, options, navigate, sendRouter, svcWallet }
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
  const navigate = vi.fn()
  const replace = vi.fn()
  const sendRouter = vi.fn(async () => ({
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
  }))

  const tree = (nextNetwork = network, nextOperatorUrl = operatorUrl, nextAvailableBalance = availableBalance) => (
    <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate, replace }}>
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
    navigate,
    replace,
    sendRouter,
    rerenderContext: (next: { network?: string; operatorUrl?: string; availableBalance?: number }) =>
      rendered.rerender(
        tree(next.network ?? network, next.operatorUrl ?? operatorUrl, next.availableBalance ?? availableBalance),
      ),
  }
}

describe('SendForm SatsPath integration', () => {
  beforeEach(() => {
    brantaVerifyMock.mockClear()
    discoverProfileMock.mockReset().mockResolvedValue(undefined)
    initWasmMock.mockClear()
    prepareMock.mockReset()
    collaborativeExitMock.mockClear()
    consoleErrorMock.mockClear()
    consoleLogMock.mockClear()
  })

  it('does not import, price or forward an identity code in the issuance release', async () => {
    const { getSendInfo } = renderStatefulSendForm({
      network: 'bitcoin',
      initialSendInfo: { ...emptySendInfo, recipient: 'satspath-id:1:alex@satspath.com:1234567890:fixture' },
    })
    // Let the wallet's own address lookup settle before checking the notice.
    await act(async () => {
      await flushMicrotasks()
    })
    expect(screen.getByText(/identity QR is for future verification/)).toBeVisible()
    expect(screen.queryByTestId('satspath-alias')).toBeNull()
    expect(prepareMock).not.toHaveBeenCalled()
    expect(brantaVerifyMock).not.toHaveBeenCalled()
    expect(getSendInfo().satspath).toBeUndefined()
    expect(getSendInfo().lnUrl).toBeUndefined()
  })

  it('opens the identity exchange without leaking a scanned code, trusting it or pricing a payment', async ({
    onTestFinished,
  }) => {
    vi.stubEnv('MODE', 'owner-preview')
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    const alias = 'alex@satspath.com'
    const signer = walletOwnerSigner(crypto.getRandomValues(new Uint8Array(32)), PIN)
    const wallet = {
      ...makeMockWallet(),
      identity: { ...makeMockWallet().identity, compressedPublicKey: async () => hex.decode(PIN) },
      getAddress: async () => mainnetArkDestination,
      getBoardingAddress: async () => MAINNET_ADDR,
    }
    const { text, proof } = await signer.issue(
      wallet,
      { alias, directoryKey: PIN, ark: mainnetArkDestination, bitcoin: MAINNET_ADDR, expiresAt: futureSec() },
      new AbortController().signal,
    )
    const { getSendInfo } = renderStatefulSendForm({
      network: 'bitcoin',
      initialSendInfo: { ...emptySendInfo, recipient: text },
    })
    expect(await screen.findByLabelText('Paste identity code')).toHaveValue(text)
    expect(getSheet().getByTestId('satspath-alias')).toHaveValue(alias)
    expect(getSheet().getByText(proof.fingerprint.slice(0, -10) + ' ···· ····')).toBeVisible()
    const button = getSheet().getByRole('button', { name: 'Verify and save identity' })
    expect(button).toBeDisabled()
    fireEvent.click(getSheet().getByRole('checkbox'))
    expect(button).toBeDisabled()
    fireEvent.change(getSheet().getByLabelText(/final two groups/), { target: { value: proof.fingerprint.slice(-9) } })
    expect(button).toBeDisabled()
    fireEvent.click(getSheet().getByRole('checkbox'))
    expect(button).toBeEnabled()
    expect(brantaVerifyMock).not.toHaveBeenCalled()
    expect(prepareMock).not.toHaveBeenCalled()
    expect(getSendInfo().satspath).toBeUndefined()
    expect(getSendInfo().lnUrl).toBeUndefined()
    expect(Object.keys(localStorage).some((k) => k.startsWith('satspath.owner.'))).toBe(false)
  })

  it.each(['alex@satspath.com', 'lightning:Alex@Satspath.com', '₿alex@satspath.com'])(
    'routes a hosted recipient through verified review instead of LNURL (%s)',
    async (recipient) => {
      const { getSendInfo } = renderStatefulSendForm({ initialSendInfo: { ...emptySendInfo, recipient } })
      await waitFor(() => expect(screen.getByTestId('satspath-alias')).toHaveValue('alex@satspath.com'))
      expect(getSendInfo().lnUrl).toBeUndefined()
      expect(brantaVerifyMock).not.toHaveBeenCalled()
    },
  )

  it('does not offer the selected route when the two proofs disagree', async () => {
    mockPrepareByRail({ onchain: () => regtestHandoff() })
    verifyRecipientMock.mockRejectedValueOnce(new Error())
    renderStatefulSendForm({
      outputFee: 500,
      initialSendInfo: { ...emptySendInfo, recipient: 'satspath:alex@example.com?sats=21000' },
    })
    expect(await screen.findByText(/Payment blocked/)).toBeInTheDocument()
    expect(screen.queryByTestId('satspath-verified-review')).toBeNull()
  })

  it.each([true, false])('opens the comparison sheet from an alias QR (in-form scanner: %s)', async (scan) => {
    const { getSendInfo, options } = renderStatefulSendForm({
      initialSendInfo: scan
        ? { address: REGTEST_ADDR, recipient: REGTEST_ADDR, satoshis: 21000, satspath: validVerification(), scan: true }
        : { ...emptySendInfo, recipient: 'satspath:alex@satspath.com' },
    })
    if (scan) fireEvent.click(screen.getByRole('button', { name: 'Scan alias QR' }))
    await waitFor(() => expect(screen.getByTestId('satspath-alias')).toHaveValue('alex@satspath.com'))
    expect(screen.getByTestId('satspath-amount')).toHaveValue('')
    expect(getSendInfo().address).toBeUndefined()
    expect(getSendInfo().satspath).toBeUndefined()
    expect(getSendInfo().satoshis).toBe(0)
    expect(brantaVerifyMock).not.toHaveBeenCalled()
    expect(prepareMock).not.toHaveBeenCalled()
    expect(options).not.toHaveBeenCalled()
  })

  it('compares a fixed QR once without requesting Lightning or applying a payment', async () => {
    mockPrepareByRail({ onchain: () => regtestHandoff() })
    const { getSendInfo, options } = renderStatefulSendForm({
      outputFee: 500,
      initialSendInfo: { ...emptySendInfo, recipient: 'satspath:alex@example.com?sats=21000' },
    })
    expect(await screen.findByTestId('satspath-verified-fee', {}, { timeout: 5000 })).toHaveTextContent('500 sats')
    expect(screen.getByTestId('satspath-amount')).toHaveValue('21000')
    expect(options).toHaveBeenCalledTimes(1)
    expect(prepareMock.mock.calls.some(([req]) => req.rail === 'lightning')).toBe(false)
    expect(getSendInfo().satspath).toBeUndefined()
    fillAmount('30000')
    expect(screen.queryByTestId('satspath-verified-fee')).toBeNull()
    expect(options).toHaveBeenCalledTimes(1)
  })

  it.each(['amount=999', 'sats=0', 'sats=-1', 'sats=1.2', 'sats=1&sats=2', 'sats=2100000000000001', 'sats=5?rail=ark'])(
    'rejects unsupported QR instructions %s',
    async (query) => {
      renderStatefulSendForm({
        initialSendInfo: { ...emptySendInfo, recipient: 'satspath:alex@satspath.com?' + query },
      })
      expect(screen.queryByTestId('satspath-alias')).toBeNull()
      expect(brantaVerifyMock).not.toHaveBeenCalled()
      expect(prepareMock).not.toHaveBeenCalled()
    },
  )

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
      mockPrepareByRail({ onchain: () => regtestHandoff() })

      const { getSendInfo, options, sendRouter } = renderStatefulSendForm({
        outputFee: 500,
        initialSendInfo: {
          ...emptySendInfo,
          lnUrl: 'stale@pay.example',
          arkAddress: 'tark1stale',
          invoice,
          saveAsContact: { address: 'stale', name: 'Stale' },
        },
      })

      await openSettledSatspathSheet()
      expectNoManualRailOrKeyFields()
      // Initial mount may resolve the pre-existing stale@pay.example LNURL fixture.
      for (const [url] of fetchSpy.mock.calls) {
        expect(String(url)).toBe('https://pay.example/.well-known/lnurlp/stale')
      }
      fetchSpy.mockClear()

      fillAlias('alex@example.com')
      fillAmount('21000')

      expect(prepareMock).not.toHaveBeenCalled()
      expect(discoverProfileMock).not.toHaveBeenCalled()
      expect(brantaVerifyMock).not.toHaveBeenCalled()
      expect(fetchSpy).not.toHaveBeenCalled()

      fireEvent.click(getResolveButton())

      expect(await screen.findByTestId('satspath-verified-address')).toHaveTextContent(REGTEST_ADDR)
      expect(screen.getByTestId('satspath-verified-review')).toHaveTextContent('alex.user._bitcoin-payment.example.com')
      expect(screen.getByTestId('satspath-verified-fee')).toHaveTextContent('500 sats')
      expect(screen.getByTestId('satspath-verified-total')).toHaveTextContent('21,500 sats')
      expect(options).toHaveBeenCalledWith({ raw: REGTEST_ADDR, amount: 21_000 })
      expect(sendRouter).toHaveBeenCalledWith(expect.objectContaining({ satspathExact: true }))

      fireEvent.click(getApplyButton())

      await waitFor(() => {
        const next = getSendInfo()
        expect(next.address).toBe(REGTEST_ADDR)
        expect(next.recipient).toBe(REGTEST_ADDR)
        expect(next.satoshis).toBe(21_000)
        expect(next.satspath?.alias).toBe('alex@example.com')
        expect(next.satspath?.autoFeeSats).toBe(500)
        expect(next.lnUrl).toBeUndefined()
        expect(next.arkAddress).toBeUndefined()
        expect(next.invoice).toBeUndefined()
        expect(next.pendingLnSend).toBeUndefined()
        expect(next.saveAsContact).toBeUndefined()
      })

      expect(screen.getByRole('spinbutton')).toHaveValue(21_000)
      expect(screen.getByRole('spinbutton')).toHaveAttribute('readonly')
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
    mockPrepareByRail({ onchain: () => regtestHandoff() })

    const { getSendInfo } = renderStatefulSendForm({
      initialSendInfo: {
        ...emptySendInfo,
        recipient: `bitcoin:?ark=${ARK_ADDR}&assetid=${ASSET_ID}&amount=5`,
      },
      getAssetDetails: () => assetDetails.promise,
    })

    await openSettledSatspathSheet()
    fillAlias('alex@example.com')
    fillAmount('21000')
    fireEvent.click(getResolveButton())
    await screen.findByTestId('satspath-verified-address')
    fireEvent.click(getApplyButton())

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

  it('clears verified Lightning target and quote when switching to an asset', async () => {
    discoverProfileMock.mockResolvedValueOnce(lightningProfile())
    mockPrepareByRail({
      lightning: () => lnHandoff(futureSec()),
      onchain: () =>
        onchainHandoff({
          alias: lightning.signed.profile.alias,
          amountSats: 2500,
          network: 'signet',
          address: SIGNET_ADDR,
        }),
    })
    const issuedQuote: RouteQuote = { ...lnQuote(), send: vi.fn() }
    const form = renderStatefulSendForm({
      network: 'signet',
      operatorUrl: aspOrigin,
      outputFee: 500,
      quote: async () => issuedQuote,
      assetBalances: [{ assetId: ASSET_ID, amount: 100n }],
      isVerifiedAsset: () => true,
      getAssetDetails: async () => ({
        assetId: ASSET_ID,
        supply: 1_000n,
        metadata: { name: 'Test USD', ticker: 'USD', decimals: 2 },
      }),
    })

    const selector = await screen.findByTestId('asset-selector')
    await openSettledSatspathSheet()
    fillAlias(lightning.signed.profile.alias)
    fillAmount('2500')
    fireEvent.click(getResolveButton())
    expect(await screen.findByTestId('satspath-verified-address')).toHaveTextContent(lightning.invoice)
    fireEvent.click(getApplyButton())
    await waitFor(() => expect(form.getSendInfo().pendingLnSend).toBe(issuedQuote))
    expect(screen.getByRole('spinbutton')).toHaveAttribute('readonly')

    // Base UI Menu.Trigger opens on mousedown rather than click.
    fireEvent.mouseDown(selector, { button: 0 })
    fireEvent.click(await screen.findByTestId('asset-usd-option'))

    await waitFor(() => {
      const next = form.getSendInfo()
      expect(next.satspath).toBeUndefined()
      expect(next.pendingLnSend).toBeUndefined()
      expect(next.invoice).toBeUndefined()
      expect(next.address).toBeUndefined()
      expect(next.arkAddress).toBeUndefined()
      expect(next.lnUrl).toBeUndefined()
      expect(next.recipient).toBeUndefined()
      expect(next.assets).toEqual([{ assetId: ASSET_ID, amount: 0n }])
    })
    expect(screen.getByRole('spinbutton')).not.toHaveAttribute('readonly')
  })

  it('clears the send-max fee deduction warning when applying SatsPath to an unchanged full-balance send', async () => {
    mockPrepareByRail({ onchain: () => regtestHandoff() })

    const { getSendInfo } = renderStatefulSendForm({
      balance: 21_000,
      outputFee: 0,
      initialSendInfo: {
        ...emptySendInfo,
        address: REGTEST_ADDR,
        recipient: REGTEST_ADDR,
        satoshis: 21_000,
      },
    })

    expect(await screen.findByText(/Fees will be deducted from the amount sent/i)).toBeInTheDocument()

    await openSettledSatspathSheet()
    fillAlias('alex@example.com')
    fillAmount('21000')
    fireEvent.click(getResolveButton())
    await screen.findByTestId('satspath-verified-address')
    fireEvent.click(getApplyButton())

    await waitFor(() => expect(getSendInfo().satspath?.amountSats).toBe(21_000))
    await waitFor(() =>
      expect(screen.queryByText(/Fees will be deducted from the amount sent/i)).not.toBeInTheDocument(),
    )
  })

  it('rejects an auto route when spendable balance cannot cover amount plus quoted fee', async () => {
    mockPrepareByRail({ onchain: () => regtestHandoff() })

    const { getSendInfo } = renderStatefulSendForm({
      balance: 21_000,
      outputFee: 500,
    })

    await openSettledSatspathSheet()
    fillAlias('alex@example.com')
    fillAmount('21000')
    fireEvent.click(getResolveButton())

    expect(await screen.findByRole('alert')).toHaveTextContent(/insufficient funds/i)
    expect(screen.queryByTestId('satspath-verified-review')).not.toBeInTheDocument()
    expect(getSendInfo().satspath).toBeUndefined()
  })

  it('exposes no manual rail selector or public key fields in the Send sheet', () => {
    renderStatefulSendForm()
    openSatspathSheet()
    expectNoManualRailOrKeyFields()

    fillAlias('alex@example.com')
    fillAmount('21000')
    expect(prepareMock).not.toHaveBeenCalled()
    expect(discoverProfileMock).not.toHaveBeenCalled()
    expect(getResolveButton()).toBeEnabled()
  })

  it('fails closed and disables resolution on unsupported networks and unavailable mutinynet', () => {
    const unsupported = renderStatefulSendForm({ network: 'testnet4' })
    openSatspathSheet()
    expect(getSheet().getByRole('alert')).toHaveTextContent(/not available on this network/i)
    expect(getResolveButton()).toBeDisabled()
    unsupported.unmount()

    renderStatefulSendForm({ network: 'mutinynet', onchainAllowed: true, offchainAllowed: false })
    openSatspathSheet()
    expect(getSheet().getByRole('alert')).toHaveTextContent(/cannot send off-chain/i)
    expect(getResolveButton()).toBeDisabled()
  })

  it('ignores stale async results across edits, operator/network changes, and close', async () => {
    const first = deferred<unknown>()
    const loadAdapter = vi.fn(async () => ({
      prepare: (req: PrepareRequest) => (req.rail === 'onchain' ? first.promise : Promise.reject(new Error('skip'))),
    }))
    const { onApply, rerenderSheet } = renderSatspathSheet({ loadAdapter })

    fillAlias('alex@example.com')
    fillAmount('21000')
    fireEvent.click(getResolveButton())

    fillAlias('bob@example.com')
    await act(async () => {
      first.resolve(regtestHandoff())
      await flushMicrotasks()
    })
    expect(screen.queryByTestId('satspath-verified-review')).not.toBeInTheDocument()

    const second = deferred<unknown>()
    loadAdapter.mockImplementationOnce(async () => ({
      prepare: (req: PrepareRequest) => (req.rail === 'onchain' ? second.promise : Promise.reject(new Error('skip'))),
    }))
    fillAlias('alex@example.com')
    fireEvent.click(getResolveButton())

    rerenderSheet({ operatorUrl: 'https://op-b.example' })
    await act(async () => {
      second.resolve(regtestHandoff())
      await flushMicrotasks()
    })
    expect(screen.queryByTestId('satspath-verified-review')).not.toBeInTheDocument()

    const third = deferred<unknown>()
    loadAdapter.mockImplementationOnce(async () => ({
      prepare: (req: PrepareRequest) => (req.rail === 'onchain' ? third.promise : Promise.reject(new Error('skip'))),
    }))
    fireEvent.click(getResolveButton())
    rerenderSheet({ walletNetwork: 'signet', operatorUrl: 'https://op-b.example' })
    await act(async () => {
      third.resolve(regtestHandoff())
      await flushMicrotasks()
    })
    expect(screen.queryByTestId('satspath-verified-review')).not.toBeInTheDocument()

    const fourth = deferred<unknown>()
    loadAdapter.mockImplementationOnce(async () => ({
      prepare: (req: PrepareRequest) => (req.rail === 'onchain' ? fourth.promise : Promise.reject(new Error('skip'))),
    }))
    fireEvent.click(getResolveButton())
    rerenderSheet({ isOpen: false, walletNetwork: 'signet', operatorUrl: 'https://op-b.example' })
    await act(async () => {
      fourth.resolve(onchainHandoff({ network: 'signet', address: SIGNET_ADDR }))
      await flushMicrotasks()
    })
    expect(onApply).not.toHaveBeenCalled()
  })

  it('caps auto route prices at 60 seconds and clears the review when expired', async () => {
    vi.useFakeTimers()
    try {
      const startSec = Math.floor(Date.now() / 1000)
      const loadAdapter = vi.fn(async () => ({
        prepare: async (req: PrepareRequest) =>
          req.rail === 'onchain' ? regtestHandoff(300) : Promise.reject(new Error('skip')),
      }))
      const { onApply } = renderSatspathSheet({ loadAdapter })

      fillAlias('alex@example.com')
      fillAmount('21000')
      fireEvent.click(getResolveButton())

      await act(async () => {
        await flushMicrotasks()
      })
      expect(screen.getByTestId('satspath-verified-review')).toBeInTheDocument()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(59_000)
      })
      expect(screen.getByTestId('satspath-verified-review')).toBeInTheDocument()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000)
      })
      expect(screen.queryByTestId('satspath-verified-review')).not.toBeInTheDocument()
      expect(getSheet().getByRole('alert')).toHaveTextContent(/quote expired|proof expired/i)
      expect(onApply).not.toHaveBeenCalled()
      expect(Math.floor(Date.now() / 1000) - startSec).toBe(61)
    } finally {
      vi.useRealTimers()
    }
  })

  it('chains timers in scheduleProofExpiry so long-lived proofs (>24.85 days) do not expire prematurely', async () => {
    vi.useFakeTimers()
    try {
      const thirtyDaysSec = 30 * 86_400
      const onExpire = vi.fn()
      const cancel = scheduleProofExpiry(Math.floor(Date.now() / 1000) + thirtyDaysSec, onExpire)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_147_483_647)
      })
      expect(onExpire).not.toHaveBeenCalled()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(thirtyDaysSec * 1000 - 2_147_483_647 + 1_000)
      })
      expect(onExpire).toHaveBeenCalledTimes(1)
      cancel()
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

  it('blocks the final spend if the live comparison fails after the quote', async () => {
    verifyRecipientMock.mockRejectedValueOnce(new Error())
    renderSendDetails({
      address: REGTEST_ADDR,
      recipient: REGTEST_ADDR,
      satoshis: 21_000,
      satspath: validVerification({ autoFeeSats: 500 }),
    })
    await screen.findByTestId('satspath-details-evidence')
    fireEvent.click(screen.getByRole('button', { name: 'Tap to Sign' }))
    expect(await screen.findByText(/Payment blocked/)).toBeInTheDocument()
    expect(collaborativeExitMock).not.toHaveBeenCalled()
  })

  it('shows destination evidence and executes a mocked exact-amount on-chain sign', async () => {
    const details = renderSendDetails({
      address: REGTEST_ADDR,
      recipient: REGTEST_ADDR,
      satoshis: 21_000,
      satspath: validVerification({ autoFeeSats: 500 }),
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
    expect(details.sendRouter).toHaveBeenCalledWith(expect.objectContaining({ satspathExact: true }))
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

  it.each([
    {
      label: 'higher fee',
      optionRailId: 'onchain',
      quote: (amount: number) => ({ railId: 'onchain', amount, fee: 650, total: amount + 650 }),
      expectedQuotes: 1,
      expectedError: /expired or changed/i,
    },
    {
      label: 'lower fee',
      optionRailId: 'onchain',
      quote: (amount: number) => ({ railId: 'onchain', amount, fee: 400, total: amount + 400 }),
      expectedQuotes: 1,
      expectedError: /expired or changed/i,
    },
    {
      label: 'different option subrail',
      optionRailId: ONCHAIN_SWAP_RAIL,
      quote: (amount: number) => ({ railId: ONCHAIN_SWAP_RAIL, amount, fee: 500, total: amount + 500 }),
      expectedQuotes: 0,
      expectedError: /expired or changed/i,
    },
    {
      label: 'spoofed quote railId',
      optionRailId: 'onchain',
      quote: (amount: number) => ({ railId: ONCHAIN_SWAP_RAIL, amount, fee: 500, total: amount + 500 }),
      expectedQuotes: 1,
      expectedError: /expired or changed/i,
    },
    {
      label: 'different amount',
      optionRailId: 'onchain',
      quote: (amount: number) => ({ railId: 'onchain', amount: amount - 1, fee: 500, total: amount + 499 }),
      expectedQuotes: 1,
      expectedError: /expired or changed/i,
    },
  ])(
    'refuses an auto-selected on-chain re-quote with $label without sending',
    async ({ optionRailId, quote, expectedQuotes, expectedError }) => {
      const sendFn = vi.fn(async () => settledHandle({ railId: optionRailId, txid: 'should-not-send' }))
      let quoteCalls = 0

      renderSendDetails(
        {
          address: REGTEST_ADDR,
          recipient: REGTEST_ADDR,
          satoshis: 21_000,
          satspath: validVerification({ autoFeeSats: 500, autoOnchainRailId: 'onchain' }),
        },
        {
          optionsFor: (req) => [
            {
              railId: optionRailId,
              quote: async () => {
                quoteCalls += 1
                return { ...quote(req.amount), send: sendFn }
              },
            },
          ],
        },
      )

      fireEvent.click(await screen.findByRole('button', { name: 'Tap to Sign' }))
      expect(await screen.findByText(expectedError)).toBeInTheDocument()
      expect(quoteCalls).toBe(expectedQuotes)
      expect(sendFn).not.toHaveBeenCalled()
      expect(collaborativeExitMock).not.toHaveBeenCalled()
    },
  )

  it('blocks signing when an auto-priced verification expires on the details screen', async () => {
    vi.useFakeTimers()
    try {
      renderSendDetails({
        address: REGTEST_ADDR,
        recipient: REGTEST_ADDR,
        satoshis: 21_000,
        satspath: validVerification({ autoFeeSats: 500, expiresAt: Math.floor(Date.now() / 1000) + 30 }),
      })

      await act(async () => {
        await flushMicrotasks()
      })
      expect(screen.getByRole('button', { name: 'Tap to Sign' })).toBeEnabled()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(31_000)
      })
      expect(screen.getByText(/proof expired/i)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Tap to Sign' })).toBeDisabled()
      expect(collaborativeExitMock).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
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

  it('handles sign failures once without succeeding or leaking sensitive off-chain errors', async () => {
    collaborativeExitMock.mockRejectedValueOnce(new Error('exit boom'))
    const onchainView = renderSendDetails({
      address: REGTEST_ADDR,
      recipient: REGTEST_ADDR,
      satoshis: 21_000,
      satspath: validVerification({ autoFeeSats: 500 }),
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Tap to Sign' }))
    expect(await screen.findByTestId('error-message')).toHaveTextContent(/exit boom|error sending transaction/i)
    expect(collaborativeExitMock).toHaveBeenCalledTimes(1)
    expect(onchainView.navigate).not.toHaveBeenCalledWith(Pages.SendSuccess)
    expect(screen.getByRole('button', { name: 'Tap to Sign' })).toBeDisabled()
    onchainView.unmount()

    const lnSend = vi.fn().mockRejectedValueOnce(new Error('secret-ln-invoice'))
    const lnQuoteWithFail: RouteQuote = { ...lnQuote(), send: lnSend }
    const lnView = renderSendDetails(
      {
        recipient: lightning.invoice,
        invoice: lightning.invoice,
        satoshis: 2500,
        pendingLnSend: lnQuoteWithFail,
        satspath: validVerification({
          rail: 'lightning',
          network: 'signet',
          operatorUrl: aspOrigin,
          amountSats: 2500,
          autoFeeSats: 8,
          alias: lightning.signed.profile.alias,
          displayAlias: lightning.signed.profile.alias,
          address: lightning.invoice,
          proofSource: 'signed_profile',
          proofSubject: lightning.signed.profile.identity_pubkey,
          receiverPin: lightning.receiver,
        }),
      },
      { network: 'signet', operatorUrl: aspOrigin },
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Tap to Sign' }))
    expect(await screen.findByText(/Error sending transaction/i)).toBeInTheDocument()
    expect(screen.queryByText(/secret-ln-invoice/)).not.toBeInTheDocument()
    expect(lnSend).toHaveBeenCalledTimes(1)
    expect(lnView.navigate).not.toHaveBeenCalledWith(Pages.SendSuccess)
    expect(screen.getByRole('button', { name: 'Tap to Sign' })).toBeDisabled()
    lnView.unmount()

    const arkSend = vi.fn().mockRejectedValueOnce(new Error('secret-ark-token'))
    const ownAddress = new ArkAddress(hex.decode(operatorPin.slice(2)), hex.decode(PIN.slice(2)), 'tark').encode()
    const arkView = renderSendDetails(
      {
        arkAddress: arkDestination,
        recipient: arkDestination,
        satoshis: 21_000,
        satspath: validVerification({
          rail: 'ark',
          address: arkDestination,
          network: 'mutinynet',
          operatorUrl: aspOrigin,
          operatorPin,
          autoFeeSats: 0,
        }),
      },
      {
        network: 'mutinynet',
        operatorUrl: aspOrigin,
        signerPubkey: operatorPin,
        wallet: { getAddress: async () => ownAddress, send: arkSend },
      },
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Tap to Sign' }))
    expect(await screen.findByText(/Error sending transaction/i)).toBeInTheDocument()
    expect(screen.queryByText(/secret-ark-token/)).not.toBeInTheDocument()
    expect(arkSend).toHaveBeenCalledTimes(1)
    expect(arkView.navigate).not.toHaveBeenCalledWith(Pages.SendSuccess)
    expect(screen.getByRole('button', { name: 'Tap to Sign' })).toBeDisabled()
  })
})

describe('SatsPath auto-route off-chain and lowest-fee flow', () => {
  const ownAddress = new ArkAddress(hex.decode(operatorPin.slice(2)), hex.decode(PIN.slice(2)), 'tark').encode()
  const mainnetOwnAddress = new ArkAddress(hex.decode(operatorPin.slice(2)), hex.decode(PIN.slice(2)), 'ark').encode()
  const arkOperator = { network: 'mutinynet', operatorUrl: aspOrigin, signerPubkey: operatorPin }
  const mainnetArkOperator = { network: 'bitcoin', operatorUrl: aspOrigin, signerPubkey: operatorPin }
  const lnOperator = { network: 'signet', operatorUrl: aspOrigin }
  const future = (offsetSec = 300) => Math.floor(Date.now() / 1000) + offsetSec
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))

  const arkPayment = (): SendInfo => ({
    arkAddress: arkDestination,
    recipient: arkDestination,
    satoshis: 21_000,
    satspath: validVerification({
      rail: 'ark',
      address: arkDestination,
      network: 'mutinynet',
      operatorUrl: aspOrigin,
      operatorPin,
      autoFeeSats: 0,
    }),
  })
  const mainnetArkPayment = (overrides: Partial<SatspathVerification> = {}): SendInfo => {
    const satspath = validVerification({
      rail: 'ark',
      address: mainnetArkDestination,
      network: 'bitcoin',
      operatorUrl: aspOrigin,
      operatorPin,
      autoFeeSats: 0,
      ...overrides,
    })
    return {
      arkAddress: satspath.address,
      recipient: satspath.address,
      satoshis: satspath.amountSats,
      satspath,
    }
  }
  const lightningPayment = (pendingLnSend: RouteQuote, overrides: Partial<SatspathVerification> = {}): SendInfo => ({
    recipient: lightning.invoice,
    invoice: lightning.invoice,
    satoshis: 2500,
    pendingLnSend,
    satspath: validVerification({
      rail: 'lightning',
      network: 'signet',
      operatorUrl: aspOrigin,
      amountSats: 2500,
      autoFeeSats: pendingLnSend.fee,
      alias: lightning.signed.profile.alias,
      displayAlias: lightning.signed.profile.alias,
      address: lightning.invoice,
      proofSource: 'signed_profile',
      proofSubject: lightning.signed.profile.identity_pubkey,
      receiverPin: lightning.receiver,
      ...overrides,
    }),
  })

  const signetOnchainHandoff = () =>
    onchainHandoff({
      alias: lightning.signed.profile.alias,
      amountSats: 2500,
      network: 'signet',
      address: SIGNET_ADDR,
      expiresOffsetSec: 300,
    })

  beforeEach(() => {
    discoverProfileMock.mockReset().mockResolvedValue(undefined)
    prepareMock.mockReset()
    brantaVerifyMock.mockClear()
    collaborativeExitMock.mockClear()
    consoleErrorMock.mockClear()
  })

  it('concurrently compares on-chain, Lightning, and Arkade, picks lowest-fee mainnet Arkade using wallet operator, and waits for explicit sign', async () => {
    discoverProfileMock.mockResolvedValueOnce(lightningProfile())

    const arkPending = deferred<unknown>()
    const lnPending = deferred<unknown>()
    const onchainPending = deferred<unknown>()
    mockPrepareByRail({
      ark: () => arkPending.promise,
      lightning: () => lnPending.promise,
      onchain: () => onchainPending.promise,
    })

    const send = vi.fn(async () => 'mainnet-ark-txid')
    const form = renderStatefulSendForm({
      ...mainnetArkOperator,
      ownAddress: mainnetOwnAddress,
      outputFee: 500,
      send,
      initialSendInfo: { invoice: lightning.invoice },
    })

    await openSettledSatspathSheet()
    expectNoManualRailOrKeyFields()
    expect(getSheet().getByTestId('satspath-network')).toHaveTextContent('mainnet (bitcoin)')
    expect(getSheet().getByTestId('satspath-lightning-notice')).toBeInTheDocument()
    fillAlias('alice@example.com')
    fillAmount('21000')
    expect(prepareMock).not.toHaveBeenCalled()
    expect(discoverProfileMock).not.toHaveBeenCalled()

    fireEvent.click(getResolveButton())

    await waitFor(() => {
      const rails = prepareMock.mock.calls.map(([req]) => req.rail)
      expect(rails).toContain('ark')
      expect(rails).toContain('lightning')
      expect(rails).toContain('onchain')
    })
    // All three rails are in-flight concurrently before any resolves.
    expect(screen.queryByTestId('satspath-verified-review')).not.toBeInTheDocument()
    expect(prepareMock).toHaveBeenCalledWith({
      rail: 'ark',
      network: 'mainnet',
      alias: 'alice@example.com',
      amountSats: 21_000,
      aspOrigin,
      operatorPin,
    })

    await act(async () => {
      arkPending.resolve(mainnetArkHandoff(future()))
      onchainPending.resolve(
        onchainHandoff({
          alias: 'alice@example.com',
          amountSats: 21_000,
          network: 'bitcoin',
          address: MAINNET_ADDR,
        }),
      )
      lnPending.reject(new Error('no mainnet ln route'))
      await flushMicrotasks()
    })

    expect(await screen.findByTestId('satspath-verified-address')).toHaveTextContent(mainnetArkDestination)
    expect(screen.getByTestId('satspath-verified-fee')).toHaveTextContent('0 sats')
    expect(screen.getByTestId('satspath-compared-rails')).toHaveTextContent('Arkade')
    expect(screen.getByTestId('satspath-compared-rails')).toHaveTextContent('On-chain')

    fireEvent.click(getApplyButton())
    await waitFor(() => expect(form.getSendInfo().satspath?.network).toBe('bitcoin'))
    const imported = form.getSendInfo()
    expect(imported.arkAddress).toBe(mainnetArkDestination)
    expect(imported.address).toBeUndefined()
    expect(imported.invoice).toBeUndefined()
    expect(imported.pendingLnSend).toBeUndefined()
    expect(imported.satoshis).toBe(21_000)
    expect(imported.satspath?.autoFeeSats).toBe(0)
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled()
    form.unmount()

    renderSendDetails(imported, {
      ...mainnetArkOperator,
      wallet: form.svcWallet,
    })
    await expectAutoEvidence('Arkade', 'alice@example.com', [operatorPin])
    expect(send).not.toHaveBeenCalled()
    click('Tap to Sign')
    await waitFor(() => expect(send).toHaveBeenCalledWith({ address: mainnetArkDestination, amount: 21_000 }))
    expect(send).toHaveBeenCalledTimes(1)
    await waitFor(() =>
      expect(readAllTransactionActivityMetadata()['mainnet-ark-txid']?.satspathAlias).toBe('alice@example.com'),
    )
    expect(collaborativeExitMock).not.toHaveBeenCalled()
  })

  it('restores the paid Founders alias by txid when two aliases and a direct send share one Arkade address', async () => {
    const alias = 'wallet-test@satspath.com'
    const sibling = 'wallet-test@daemon.satspath.com'
    const txid = 'simulated-founders-send'
    const handoff = mainnetArkHandoff(future())
    mockPrepareByRail({
      ark: () => ({ ...handoff, alias, proof: { ...handoff.proof, dns_name: dnsNameForAlias(alias) } }),
    })
    const send = vi.fn(async () => txid)
    const form = renderStatefulSendForm({ ...mainnetArkOperator, ownAddress: mainnetOwnAddress, send })
    await openSettledSatspathSheet()
    fillAlias(alias)
    fillAmount(String(handoff.amount_sats))
    fireEvent.click(getResolveButton())
    expect(await screen.findByTestId('satspath-verified-address')).toHaveTextContent(mainnetArkDestination)
    fireEvent.click(getApplyButton())
    await waitFor(() => expect(form.getSendInfo().satspath?.alias).toBe(alias))
    const imported = form.getSendInfo()
    form.unmount()
    const review = renderSendDetails(imported, { ...mainnetArkOperator, wallet: form.svcWallet })
    await expectAutoEvidence('Arkade', alias, [operatorPin])
    expect(send).not.toHaveBeenCalled()
    click('Tap to Sign')
    await waitFor(() => expect(readAllTransactionActivityMetadata()[txid]?.satspathAlias).toBe(alias))
    expect(send).toHaveBeenCalledExactlyOnceWith({ address: mainnetArkDestination, amount: handoff.amount_sats })
    review.unmount()

    const destination = mainnetArkDestination
    saveTransactionActivityMetadata('other-alias', { destination, satspathAlias: sibling })
    saveTransactionActivityMetadata('direct', { destination })
    const activities = [txid, 'other-alias', 'direct'].map((id, index) => {
      const summary = { createdAt: Date.now() - index * 1000, amount: -handoff.amount_sats, settled: true }
      const key = { arkTxid: id, boardingTxid: '', commitmentTxid: '' }
      return { id, ...summary, txs: [{ ...summary, key, type: TxType.TxSent }] }
    })
    const txs = activitiesToTxs(activities, { swaps: [], metadata: readAllTransactionActivityMetadata() })
    expect(txs.find((tx) => tx.redeemTxid === 'direct')?.satspathAlias).toBeUndefined()
    const setTxInfo = vi.fn()
    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <FlowContext.Provider value={{ ...mockFlowContextValue, setTxInfo }}>
          <WalletContext.Provider value={{ ...mockWalletContextValue, txs }}>
            <TransactionsList mode='static' />
          </WalletContext.Provider>
        </FlowContext.Provider>
      </NavigationContext.Provider>,
    )
    for (const [paid, id] of [
      [alias, txid],
      [sibling, 'other-alias'],
    ]) {
      fireEvent.click(screen.getByText(paid))
      expect(setTxInfo).toHaveBeenLastCalledWith(
        expect.objectContaining({ redeemTxid: id, destination, satspathAlias: paid }),
      )
    }
  })

  it('picks Lightning when lowest fee, quotes RFQ before apply, and carries the exact quote through approval with no second request', async () => {
    discoverProfileMock.mockResolvedValueOnce(lightningProfile())
    mockPrepareByRail({
      lightning: () => lnHandoff(future()),
      onchain: () => signetOnchainHandoff(),
    })

    const send = vi.fn(async () => settledHandle({ railId: lnQuote().railId, txid: 'ln-txid' }))
    const issuedQuote: RouteQuote = { ...lnQuote(), send }
    const quote = vi.fn(async () => issuedQuote)
    const form = renderStatefulSendForm({ ...lnOperator, outputFee: 500, quote })

    await openSettledSatspathSheet()
    expectNoManualRailOrKeyFields()
    expect(getSheet().getByTestId('satspath-lightning-notice')).toBeInTheDocument()
    fillAlias(lightning.signed.profile.alias)
    fillAmount('2500')
    expect(prepareMock).not.toHaveBeenCalled()
    expect(discoverProfileMock).not.toHaveBeenCalled()
    expect(quote).not.toHaveBeenCalled()

    fireEvent.click(getResolveButton())

    expect(await screen.findByTestId('satspath-verified-address')).toHaveTextContent(lightning.invoice)
    expect(screen.getByTestId('satspath-verified-fee')).toHaveTextContent('8 sats')
    expect(screen.getByTestId('satspath-compared-rails')).toHaveTextContent('Lightning')
    expect(screen.getByTestId('satspath-compared-rails')).toHaveTextContent('On-chain')
    expect(prepareMock.mock.calls.filter(([req]) => req.rail === 'lightning')).toHaveLength(1)
    expect(prepareMock).toHaveBeenCalledWith(
      expect.objectContaining({
        rail: 'lightning',
        requestInvoice: true,
        identityPin: lightning.signed.profile.identity_pubkey,
        receiverPin: lightning.receiver,
      }),
    )
    // Exact Lightning RFQ is quoted before applying to SendForm, and never auto-sent.
    expect(quote).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()

    fireEvent.click(getApplyButton())
    await waitFor(() => expect(form.getSendInfo().satspath?.rail).toBe('lightning'))
    expect(form.getSendInfo()).toMatchObject({
      invoice: lightning.invoice,
      satoshis: 2500,
      satspath: { rail: 'lightning', autoFeeSats: 8 },
    })
    expect(form.getSendInfo().pendingLnSend).toBe(issuedQuote)
    expect(form.getSendInfo().lnUrl).toBeUndefined()
    expect(screen.getByRole('spinbutton')).toHaveAttribute('readonly')

    click('Continue')
    await waitFor(() => expect(form.navigate).toHaveBeenCalledWith(Pages.SendDetails))
    // No second invoice request or RFQ negotiation on Continue.
    expect(prepareMock.mock.calls.filter(([req]) => req.rail === 'lightning')).toHaveLength(1)
    expect(quote).toHaveBeenCalledTimes(1)
    expect(brantaVerifyMock).not.toHaveBeenCalled()

    const imported = form.getSendInfo()
    form.unmount()
    renderSendDetails(imported, { ...lnOperator, wallet: form.svcWallet })
    await expectAutoEvidence('Lightning', lightning.signed.profile.alias, [
      lightning.receiver,
      lightning.signed.profile.identity_pubkey,
    ])
    expect(send).not.toHaveBeenCalled()
    click('Tap to Sign')
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    expect(quote).toHaveBeenCalledTimes(1)
    await waitFor(() =>
      expect(readAllTransactionActivityMetadata()['ln-txid']?.satspathAlias).toBe(lightning.signed.profile.alias),
    )
    expect(collaborativeExitMock).not.toHaveBeenCalled()
  })

  it('selects on-chain when its real router quote has a lower fee than Lightning', async () => {
    discoverProfileMock.mockResolvedValueOnce(lightningProfile())
    mockPrepareByRail({
      lightning: () => lnHandoff(future()),
      onchain: () => signetOnchainHandoff(),
    })

    const expensiveLnQuote = vi.fn(async () => ({ ...lnQuote(), fee: 400, total: 2900 }))
    const form = renderStatefulSendForm({ ...lnOperator, outputFee: 120, quote: expensiveLnQuote })

    await openSettledSatspathSheet()
    fillAlias(lightning.signed.profile.alias)
    fillAmount('2500')
    fireEvent.click(getResolveButton())

    expect(await screen.findByTestId('satspath-verified-address')).toHaveTextContent(SIGNET_ADDR)
    expect(screen.getByTestId('satspath-verified-fee')).toHaveTextContent('120 sats')
    expect(expensiveLnQuote).toHaveBeenCalledTimes(1)

    fireEvent.click(getApplyButton())
    await waitFor(() => expect(form.getSendInfo().satspath?.rail).toBe('onchain'))
    expect(form.getSendInfo().address).toBe(SIGNET_ADDR)
    expect(form.getSendInfo().pendingLnSend).toBeUndefined()
    expect(form.getSendInfo().satspath?.autoFeeSats).toBe(120)
  })

  it('never requests a Lightning invoice when off-chain sends are disabled or requestInvoice consent is false', async () => {
    discoverProfileMock.mockResolvedValue(lightningProfile())
    mockPrepareByRail({
      lightning: () => lnHandoff(future()),
      onchain: () => signetOnchainHandoff(),
    })

    const quote = vi.fn(async () => lnQuote())
    const form = renderStatefulSendForm({ ...lnOperator, offchainAllowed: false, outputFee: 200, quote })

    await openSettledSatspathSheet()
    expect(getSheet().queryByTestId('satspath-lightning-notice')).not.toBeInTheDocument()
    expect(getResolveButton()).toHaveTextContent(/find lowest-fee route/i)
    fillAlias(lightning.signed.profile.alias)
    fillAmount('2500')
    fireEvent.click(getResolveButton())

    expect(await screen.findByTestId('satspath-verified-address')).toHaveTextContent(SIGNET_ADDR)
    expect(prepareMock.mock.calls.some(([req]) => req.rail === 'lightning')).toBe(false)
    expect(discoverProfileMock).not.toHaveBeenCalled()
    expect(quote).not.toHaveBeenCalled()
    form.unmount()

    const directResult = await selectSatspathRoute({
      alias: lightning.signed.profile.alias,
      amountSatsText: '2500',
      walletNetwork: 'signet',
      operatorUrl: aspOrigin,
      operatorSigner: operatorPin,
      onchainAllowed: false,
      offchainAllowed: true,
      requestInvoice: false,
      availableBalance: 100_000,
      ownArkAddress: ownAddress,
      wallet: makeMockWallet(ownAddress),
      getRouter: makeMockRouter(buildDefaultRouterOptions(200, quote)),
      isCurrent: () => true,
    })
    expect(directResult.ok).toBe(false)
    expect(prepareMock.mock.calls.some(([req]) => req.rail === 'lightning')).toBe(false)
    expect(discoverProfileMock).not.toHaveBeenCalled()
    expect(quote).not.toHaveBeenCalled()
  })

  it('discards an in-flight auto Lightning discovery when editing alias', async () => {
    const profilePending = deferred<{ identityPin: string; receiverPin?: string; expiresAt: number } | undefined>()
    discoverProfileMock.mockReturnValueOnce(profilePending.promise)
    const onchainPending = deferred<unknown>()
    mockPrepareByRail({
      onchain: () => onchainPending.promise,
      lightning: () => lnHandoff(future()),
    })

    renderStatefulSendForm(lnOperator)
    await openSettledSatspathSheet()
    fillAlias(lightning.signed.profile.alias)
    fillAmount('2500')
    fireEvent.click(getResolveButton())

    await waitFor(() => expect(discoverProfileMock).toHaveBeenCalledTimes(1))
    fillAlias('other@example.com')

    await act(async () => {
      profilePending.resolve(lightningProfile())
      onchainPending.resolve(signetOnchainHandoff())
      await flushMicrotasks()
    })

    expect(screen.queryByTestId('satspath-verified-review')).not.toBeInTheDocument()
    expect(prepareMock.mock.calls.some(([req]) => req.rail === 'lightning')).toBe(false)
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

  it.each(['ark', 'lightning'])('does not fund %s if verification fails at signing', async (rail) => {
    const send = vi.fn()
    verifyRecipientMock.mockRejectedValueOnce(new Error())
    if (rail === 'ark') {
      renderSendDetails(mainnetArkPayment(), {
        ...mainnetArkOperator,
        wallet: { getAddress: async () => mainnetOwnAddress, send },
      })
    } else {
      renderSendDetails(lightningPayment({ ...lnQuote(), send }), lnOperator)
    }
    await screen.findByTestId('satspath-details-evidence')
    click('Tap to Sign')
    expect(await screen.findByText(/Payment blocked/)).toBeInTheDocument()
    expect(send).not.toHaveBeenCalled()
    expect(collaborativeExitMock).not.toHaveBeenCalled()
  })

  it('refuses a Lightning quote whose meta.expiresAt expires just before signing', async () => {
    vi.useFakeTimers()
    let expiringView: ReturnType<typeof renderSendDetails> | undefined
    try {
      const send = vi.fn()
      const now = Math.floor(Date.now() / 1000)
      const quote: RouteQuote = {
        ...lnQuote(),
        meta: { ...lnQuote().meta, expiresAt: now + 10 },
        send,
      }
      expiringView = renderSendDetails(lightningPayment(quote, { expiresAt: now + 10 }), lnOperator)
      await act(async () => {
        await flushMicrotasks()
      })
      expect(screen.getByRole('button', { name: 'Tap to Sign' })).toBeEnabled()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(11_000)
      })
      fireEvent.click(screen.getByRole('button', { name: 'Tap to Sign' }))
      expect(send).not.toHaveBeenCalled()
      expect(screen.getByRole('button', { name: 'Tap to Sign' })).toBeDisabled()
      expect(screen.getByText(/expired/i)).toBeInTheDocument()
    } finally {
      expiringView?.unmount()
      vi.useRealTimers()
    }

    const sendMutated = vi.fn()
    const deadline = futureSec(60)
    const mutatedQuote: RouteQuote = {
      ...lnQuote(),
      meta: { ...lnQuote().meta, expiresAt: deadline },
      send: sendMutated,
    }
    renderSendDetails(lightningPayment(mutatedQuote, { expiresAt: deadline }), lnOperator)
    await screen.findByTestId('satspath-details-evidence')
    mutatedQuote.meta = { ...mutatedQuote.meta, expiresAt: Math.floor(Date.now() / 1000) - 1 }
    click('Tap to Sign')
    expect(sendMutated).not.toHaveBeenCalled()
    expect(await screen.findByText(/quote expired or changed/i)).toBeInTheDocument()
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

  it('keeps mutinynet Arkade unavailable for non-HTTPS or unpinned operators without downgrading', () => {
    const httpView = renderStatefulSendForm({
      ...arkOperator,
      operatorUrl: 'http://operator.example',
      ownAddress,
    })
    openSatspathSheet()
    expect(getSheet().getByRole('alert')).toHaveTextContent(/public HTTPS origin/i)
    expect(getResolveButton()).toBeDisabled()
    httpView.unmount()

    renderStatefulSendForm({
      ...arkOperator,
      signerPubkey: '',
      ownAddress,
    })
    openSatspathSheet()
    expect(getSheet().getByRole('alert')).toHaveTextContent(/match the connected Arkade operator/i)
    expect(getResolveButton()).toBeDisabled()
    expect(prepareMock).not.toHaveBeenCalled()
  })

  it.each([
    {
      label: 'bitcoin rejects tark1 own address',
      operator: mainnetArkOperator,
      handoff: () => mainnetArkHandoff(future()),
      wrongOwnAddress: ownAddress,
      expectedSheetError: /Could not resolve and verify this alias/i,
    },
    {
      label: 'mutinynet rejects ark1 own address',
      operator: arkOperator,
      handoff: () => arkHandoff(future()),
      wrongOwnAddress: mainnetOwnAddress,
      expectedSheetError: /public key must match the connected Arkade operator/i,
    },
  ])('refuses import and continue when $label', async ({ operator, handoff, wrongOwnAddress, expectedSheetError }) => {
    mockPrepareByRail({ ark: () => handoff() })
    const importForm = renderStatefulSendForm({ ...operator, ownAddress: wrongOwnAddress })
    await openSettledSatspathSheet()
    fillAlias('alice@example.com')
    fillAmount('21000')
    fireEvent.click(getResolveButton())
    expect(await getSheet().findByRole('alert')).toHaveTextContent(expectedSheetError)
    expect(prepareMock.mock.calls.some(([req]) => req.rail === 'ark')).toBe(false)
    expect(screen.queryByTestId('satspath-verified-review')).not.toBeInTheDocument()
    expect(importForm.getSendInfo().satspath).toBeUndefined()
    expect(importForm.getSendInfo().arkAddress).toBeFalsy()
    expect(importForm.getSendInfo().address).toBeFalsy()
    expect(importForm.getSendInfo().invoice).toBeFalsy()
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

  it('imports the bound mutinynet Ark address automatically via wallet operator and sends exact sats once after approval', async () => {
    mockPrepareByRail({ ark: () => arkHandoff(future()) })
    const send = vi.fn(async () => 'ark-txid')
    const form = renderStatefulSendForm({
      ...arkOperator,
      ownAddress,
      send,
      initialSendInfo: { invoice: lightning.invoice },
    })
    await openSettledSatspathSheet()
    expectNoManualRailOrKeyFields()
    expect(getSheet().queryByTestId('satspath-lightning-notice')).not.toBeInTheDocument()
    fillAlias('alice@example.com')
    fillAmount('21000')
    fireEvent.click(getResolveButton())
    await screen.findByTestId('satspath-verified-review')
    expect(prepareMock).toHaveBeenCalledWith({
      rail: 'ark',
      network: 'mutinynet',
      alias: 'alice@example.com',
      amountSats: 21_000,
      aspOrigin,
      operatorPin,
    })
    fireEvent.click(getApplyButton())
    await waitFor(() => expect(form.getSendInfo().satspath?.rail).toBe('ark'))
    const imported = form.getSendInfo()
    expect(imported.arkAddress).toBe(arkDestination)
    expect(imported.address).toBeUndefined()
    expect(imported.invoice).toBeUndefined()
    expect(imported.pendingLnSend).toBeUndefined()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled()
    form.unmount()

    renderSendDetails(imported, { ...arkOperator, wallet: form.svcWallet })
    await expectAutoEvidence('Arkade', 'alice@example.com', [operatorPin])
    expect(send).not.toHaveBeenCalled()
    click('Tap to Sign')
    await waitFor(() => expect(send).toHaveBeenCalledWith({ address: arkDestination, amount: 21_000 }))
    expect(send).toHaveBeenCalledTimes(1)
    expect(collaborativeExitMock).not.toHaveBeenCalled()
  })

  it('consumes an approved auto binding once and blocks re-signing on a fresh Details mount', async () => {
    mockPrepareByRail({ ark: () => arkHandoff(future()) })
    const send = vi.fn(async () => 'ark-once-txid')
    const form = renderStatefulSendForm({ ...arkOperator, ownAddress, send })
    await openSettledSatspathSheet()
    fillAlias('alice@example.com')
    fillAmount('21000')
    fireEvent.click(getResolveButton())
    await screen.findByTestId('satspath-verified-review')
    fireEvent.click(getApplyButton())
    await waitFor(() => expect(form.getSendInfo().satspath?.rail).toBe('ark'))
    const imported = form.getSendInfo()
    expect(imported.satspath?.autoWalletSession).toBeDefined()
    form.unmount()

    const firstDetails = renderSendDetails(imported, { ...arkOperator, wallet: form.svcWallet })
    await expectAutoEvidence('Arkade', 'alice@example.com', [operatorPin])
    click('Tap to Sign')
    await waitFor(() => expect(send).toHaveBeenCalledWith({ address: arkDestination, amount: 21_000 }))
    await waitFor(() => expect(firstDetails.replace).toHaveBeenCalledWith(Pages.SendSuccess, Pages.Wallet))
    expect(send).toHaveBeenCalledTimes(1)
    firstDetails.unmount()

    const secondDetails = renderSendDetails(imported, { ...arkOperator, wallet: form.svcWallet })
    expect(await screen.findByTestId('error-message')).toHaveTextContent(/could not verify|expired|changed/i)
    expect(screen.getByRole('button', { name: 'Tap to Sign' })).toBeDisabled()
    expect(secondDetails.replace).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('blocks signing when the wallet instance is replaced after auto verification', async () => {
    mockPrepareByRail({ ark: () => arkHandoff(future()) })
    const originalSend = vi.fn(async () => 'original-ark-txid')
    const form = renderStatefulSendForm({ ...arkOperator, ownAddress, send: originalSend })
    await openSettledSatspathSheet()
    fillAlias('alice@example.com')
    fillAmount('21000')
    fireEvent.click(getResolveButton())
    await screen.findByTestId('satspath-verified-review')
    fireEvent.click(getApplyButton())
    await waitFor(() => expect(form.getSendInfo().satspath?.rail).toBe('ark'))
    const imported = form.getSendInfo()
    expect(imported.satspath?.autoWalletSession).toBeDefined()
    form.unmount()

    const replacedSend = vi.fn(async () => 'replaced-ark-txid')
    renderSendDetails(imported, {
      ...arkOperator,
      wallet: { ...mockSvcWallet, getAddress: async () => ownAddress, send: replacedSend },
    })
    expect(await screen.findByText(/could not verify/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Tap to Sign' })).toBeDisabled()
    expect(originalSend).not.toHaveBeenCalled()
    expect(replacedSend).not.toHaveBeenCalled()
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

describe('SatspathSheet Max budget mode', () => {
  beforeEach(() => {
    brantaVerifyMock.mockClear()
    discoverProfileMock.mockReset().mockResolvedValue(undefined)
    initWasmMock.mockClear()
    prepareMock.mockReset()
    collaborativeExitMock.mockClear()
    consoleErrorMock.mockClear()
    consoleLogMock.mockClear()
  })

  const makeDynamicOnchainAdapter = () => {
    const prepare = vi.fn(async (req: PrepareRequest) =>
      req.rail === 'onchain'
        ? onchainHandoff({ alias: req.alias, amountSats: req.amountSats })
        : Promise.reject(new Error('skip')),
    )
    return { prepare, loadAdapter: vi.fn(async () => ({ prepare })) }
  }

  it('localizes the Max toggle as Max (EN), Máx (ES), and Máx (PT)', () => {
    expect(translations.en.satspath.maxButton).toBe('Max')
    expect(translations.es.satspath.maxButton).toBe('Máx')
    expect(translations.pt.satspath.maxButton).toBe('Máx')
  })

  it('sets spendable balance without issuing requests on toggle, quotes exact net amount for 1611 sats, and applies net + fee === balance', async () => {
    const { prepare, loadAdapter } = makeDynamicOnchainAdapter()
    const getRouter = vi.fn(makeMockRouter(buildDefaultRouterOptions(111)))
    const onClose = vi.fn()
    const { onApply } = renderSatspathSheet({
      availableBalance: 1611,
      offchainAllowed: true,
      getRouter,
      loadAdapter,
      onClose,
    })

    const maxBtn = getSheet().getByTestId('satspath-max')
    expect(maxBtn).toHaveTextContent('Max')
    expect(maxBtn).toHaveAttribute('aria-pressed', 'false')
    expect(maxBtn).toBeEnabled()
    expect(getSheet().getByTestId('satspath-available')).toHaveTextContent(/1,611 sats/)
    expect(getSheet().queryByTestId('satspath-max-notice')).not.toBeInTheDocument()

    fireEvent.click(maxBtn)

    expect(maxBtn).toHaveAttribute('aria-pressed', 'true')
    expect(getSheet().getByTestId('satspath-amount')).toHaveValue('1611')
    expect(getSheet().getByTestId('satspath-max-notice')).toHaveTextContent(/1,611 sats/)
    expect(getSheet().getByTestId('satspath-lightning-notice')).toHaveTextContent(/multiple invoice requests/i)
    // Clicking Max must not request invoices, resolve aliases, or call router.
    expect(loadAdapter).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
    expect(discoverProfileMock).not.toHaveBeenCalled()
    expect(getRouter).not.toHaveBeenCalled()

    fillAlias('alex@example.com')
    fireEvent.click(getResolveButton())

    expect(await screen.findByTestId('satspath-verified-review')).toBeInTheDocument()
    expect(prepare.mock.calls.filter(([req]) => req.rail === 'onchain').map(([req]) => req.amountSats)).toEqual([
      1611, 1500,
    ])
    expect(getSheet().getByTestId('satspath-verified-review')).toHaveTextContent(/recipient receives/i)
    expect(getSheet().getByTestId('satspath-verified-amount')).toHaveTextContent('1,500 sats')
    expect(getSheet().getByTestId('satspath-verified-fee')).toHaveTextContent('111 sats')
    expect(getSheet().getByTestId('satspath-verified-review')).toHaveTextContent(/total spent/i)
    expect(getSheet().getByTestId('satspath-verified-total')).toHaveTextContent('1,611 sats')

    fireEvent.click(getApplyButton())
    expect(onApply).toHaveBeenCalledTimes(1)
    const [appliedVerification, appliedPendingLn] = vi.mocked(onApply).mock.calls[0]
    expect(appliedVerification.amountSats).toBe(1500)
    expect(appliedVerification.autoFeeSats).toBe(111)
    expect(appliedVerification.amountSats + (appliedVerification.autoFeeSats ?? 0)).toBe(1611)
    expect(appliedPendingLn).toBeUndefined()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps manual 1611 sats receiver-exact and rejects when fee exceeds spendable balance', async () => {
    const { prepare, loadAdapter } = makeDynamicOnchainAdapter()
    const { onApply } = renderSatspathSheet({
      availableBalance: 1611,
      getRouter: makeMockRouter(buildDefaultRouterOptions(111)),
      loadAdapter,
    })

    fillAlias('alex@example.com')
    fillAmount('1611')
    expect(getSheet().getByTestId('satspath-max')).toHaveAttribute('aria-pressed', 'false')

    fireEvent.click(getResolveButton())
    expect(await getSheet().findByRole('alert')).toHaveTextContent(/insufficient funds/i)
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ amountSats: 1611 }))
    expect(onApply).not.toHaveBeenCalled()
  })

  it('disables the Max toggle for zero, invalid, or unavailable contexts and while loading', async () => {
    for (const badBalance of [0, -1, 1.5, Number.NaN]) {
      const view = renderSatspathSheet({ availableBalance: badBalance })
      expect(getSheet().getByTestId('satspath-max')).toBeDisabled()
      view.unmount()
    }

    const unavailableView = renderSatspathSheet({ availableBalance: 1611, walletNetwork: 'testnet4' })
    expect(getSheet().getByTestId('satspath-max')).toBeDisabled()
    unavailableView.unmount()

    const pending = deferred<unknown>()
    const loadAdapter = vi.fn(async () => ({
      prepare: (req: PrepareRequest) => (req.rail === 'onchain' ? pending.promise : Promise.reject(new Error('skip'))),
    }))
    renderSatspathSheet({ availableBalance: 1611, loadAdapter })
    fillAlias('alex@example.com')
    fireEvent.click(getSheet().getByTestId('satspath-max'))
    fireEvent.click(getResolveButton())

    await waitFor(() => expect(getSheet().getByTestId('satspath-max')).toBeDisabled())
    await act(async () => {
      pending.reject(new Error('done'))
      await flushMicrotasks()
    })
    expect(getSheet().getByTestId('satspath-max')).toBeEnabled()
  })

  it('clears Max budget on toggle-off and cancels Max on manual edit even back to the same amount', async () => {
    const { loadAdapter } = makeDynamicOnchainAdapter()
    renderSatspathSheet({
      availableBalance: 1611,
      getRouter: makeMockRouter(buildDefaultRouterOptions(111)),
      loadAdapter,
    })

    const maxBtn = getSheet().getByTestId('satspath-max')
    const amountInput = getSheet().getByTestId('satspath-amount')

    fireEvent.click(maxBtn)
    expect(maxBtn).toHaveAttribute('aria-pressed', 'true')
    expect(amountInput).toHaveValue('1611')

    // Toggle off clears the budget so it never becomes a manual exact amount.
    fireEvent.click(maxBtn)
    expect(maxBtn).toHaveAttribute('aria-pressed', 'false')
    expect(amountInput).toHaveValue('')
    expect(getSheet().queryByTestId('satspath-max-notice')).not.toBeInTheDocument()

    // Re-enable Max, resolve a review, then manually edit back to 1611.
    fillAlias('alex@example.com')
    fireEvent.click(maxBtn)
    fireEvent.click(getResolveButton())
    expect(await screen.findByTestId('satspath-verified-review')).toBeInTheDocument()

    fireEvent.change(amountInput, { target: { value: '161' } })
    expect(maxBtn).toHaveAttribute('aria-pressed', 'false')
    expect(screen.queryByTestId('satspath-verified-review')).not.toBeInTheDocument()

    fireEvent.change(amountInput, { target: { value: '1611' } })
    expect(maxBtn).toHaveAttribute('aria-pressed', 'false')
    expect(getSheet().queryByTestId('satspath-max-notice')).not.toBeInTheDocument()
  })

  it.each([
    { label: 'availableBalance change', patch: () => ({ availableBalance: 1500 }) },
    { label: 'permission change', patch: () => ({ offchainAllowed: true }) },
    { label: 'network change', patch: () => ({ walletNetwork: 'signet' }) },
    { label: 'wallet instance change', patch: () => ({ wallet: makeMockWallet() }) },
  ])('invalidates Max mode, budget amount, and review on $label', async ({ patch }) => {
    const { loadAdapter } = makeDynamicOnchainAdapter()
    const { rerenderSheet } = renderSatspathSheet({
      availableBalance: 1611,
      getRouter: makeMockRouter(buildDefaultRouterOptions(111)),
      loadAdapter,
    })

    fillAlias('alex@example.com')
    fireEvent.click(getSheet().getByTestId('satspath-max'))
    fireEvent.click(getResolveButton())
    expect(await screen.findByTestId('satspath-verified-review')).toBeInTheDocument()

    rerenderSheet(patch())

    expect(getSheet().getByTestId('satspath-max')).toHaveAttribute('aria-pressed', 'false')
    expect(getSheet().getByTestId('satspath-amount')).toHaveValue('')
    expect(getSheet().queryByTestId('satspath-max-notice')).not.toBeInTheDocument()
    expect(screen.queryByTestId('satspath-verified-review')).not.toBeInTheDocument()
  })

  it('invalidates Max mode and review on close/reopen and discards late responses', async () => {
    const pending = deferred<unknown>()
    const loadAdapter = vi.fn(async () => ({
      prepare: (req: PrepareRequest) => (req.rail === 'onchain' ? pending.promise : Promise.reject(new Error('skip'))),
    }))
    const { onApply, rerenderSheet } = renderSatspathSheet({
      availableBalance: 1611,
      getRouter: makeMockRouter(buildDefaultRouterOptions(111)),
      loadAdapter,
    })

    fillAlias('alex@example.com')
    fireEvent.click(getSheet().getByTestId('satspath-max'))
    fireEvent.click(getResolveButton())
    await waitFor(() => expect(loadAdapter).toHaveBeenCalledTimes(1))

    rerenderSheet({ isOpen: false })
    await act(async () => {
      pending.resolve(onchainHandoff({ amountSats: 1611 }))
      await flushMicrotasks()
    })

    rerenderSheet({ isOpen: true })
    expect(getSheet().getByTestId('satspath-max')).toHaveAttribute('aria-pressed', 'false')
    expect(getSheet().getByTestId('satspath-amount')).toHaveValue('')
    expect(screen.queryByTestId('satspath-verified-review')).not.toBeInTheDocument()
    expect(onApply).not.toHaveBeenCalled()
  })

  it('clears Max review when quote expires', async () => {
    vi.useFakeTimers()
    try {
      const { loadAdapter } = makeDynamicOnchainAdapter()
      const { onApply } = renderSatspathSheet({
        availableBalance: 1611,
        getRouter: makeMockRouter(buildDefaultRouterOptions(111)),
        loadAdapter,
      })

      fillAlias('alex@example.com')
      fireEvent.click(getSheet().getByTestId('satspath-max'))
      fireEvent.click(getResolveButton())

      await act(async () => {
        await flushMicrotasks()
      })
      expect(screen.getByTestId('satspath-verified-review')).toBeInTheDocument()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(61_000)
      })
      expect(screen.queryByTestId('satspath-verified-review')).not.toBeInTheDocument()
      expect(getSheet().getByRole('alert')).toHaveTextContent(/quote expired|proof expired/i)
      expect(onApply).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('never enables Max mode during QR auto comparison', async () => {
    mockPrepareByRail({
      onchain: (req) => onchainHandoff({ alias: req.alias, amountSats: req.amountSats }),
    })
    const { getSendInfo } = renderStatefulSendForm({
      balance: 1611,
      outputFee: 111,
      initialSendInfo: { ...emptySendInfo, recipient: 'satspath:alex@example.com?sats=1611' },
    })

    expect(await getSheet().findByRole('alert')).toHaveTextContent(/insufficient funds/i)
    expect(getSheet().getByTestId('satspath-max')).toHaveAttribute('aria-pressed', 'false')
    expect(prepareMock.mock.calls.some(([req]) => req.rail === 'lightning')).toBe(false)
    expect(prepareMock.mock.calls.map(([req]) => req.amountSats)).toEqual([1611])
    expect(getSendInfo().satspath).toBeUndefined()
  })
})
