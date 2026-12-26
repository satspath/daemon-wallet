import { act, render, waitFor } from '@testing-library/react'
import { useContext } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hex } from '@scure/base'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import * as trust from '../../lib/recipientTrust'
import { WalletContext, WalletProvider } from '../../providers/wallet'
import { OperatorContext, type OperatorInfo } from '../../providers/operator'
import { ConfigContext } from '../../providers/config'
import { setArkadeLnurlOptIn } from '../../lib/receive/lnurlRail'
import { mockOperatorContextValue, mockConfigContextValue } from '../screens/mocks'
import fixtures from '../fixtures.json'

// A fresh service per test: a provider outlives its test (its status ping keeps running), and must
// not count toward the next test's reloads.
const makeService = () => {
  const sync: { state: { lastSyncedAt?: number } } = { state: {} }
  const executor = { registerBoarding: vi.fn(), registerRenewal: vi.fn() }
  const vtxoManager = { renewVtxos: vi.fn(async () => {}) }
  return {
    sync,
    executor,
    activity: { use: vi.fn() },
    getExecutorManager: vi.fn(async () => executor),
    vtxoManager,
    getVtxoManager: vi.fn(async () => vtxoManager),
    getStatus: vi.fn().mockResolvedValue({ walletInitialized: true }),
    getVtxos: vi.fn().mockResolvedValue([]),
    getAddress: vi.fn<() => Promise<string>>(),
    getBoardingAddress: vi.fn().mockResolvedValue('bc1wallet'),
    getContractManager: vi.fn(async () => ({ getSyncState: () => sync.state })),
    restore: vi.fn(async () => {}),
  }
}

const mocks = vi.hoisted(() => {
  const current = { service: undefined as unknown as ReturnType<typeof makeService> }
  return {
    current,
    setup: vi.fn(async () => current.service),
    syncLnurl: vi.fn(),
  }
})

vi.mock('@arkade-os/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@arkade-os/sdk')>()),
  ServiceWorkerWallet: { setup: mocks.setup },
  IndexedDBWalletRepository: class {
    async getWalletState() {
      return null
    }
  },
  IndexedDBContractRepository: class {},
}))
vi.mock('../../lib/lnurlActivitySync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/lnurlActivitySync')>()),
  syncLnurlActivity: (...args: unknown[]) => mocks.syncLnurl(...args),
}))

let wallet: React.ContextType<typeof WalletContext>
function Capture() {
  wallet = useContext(WalletContext)
  return null
}

const startWallet = async (
  config = mockConfigContextValue.config,
  credentials: Parameters<typeof wallet.initWallet>[0] = { privateKey: new Uint8Array(32).fill(1) },
  network?: string,
) => {
  const tree = (operatorInfo: OperatorInfo) => (
    <OperatorContext.Provider value={{ ...mockOperatorContextValue, operatorInfo }}>
      <ConfigContext.Provider value={{ ...mockConfigContextValue, config }}>
        <WalletProvider>
          <Capture />
        </WalletProvider>
      </ConfigContext.Provider>
    </OperatorContext.Provider>
  )
  const initialOperator = network
    ? ({ ...mockOperatorContextValue.operatorInfo, network } as OperatorInfo)
    : mockOperatorContextValue.operatorInfo
  const { rerender } = render(tree(initialOperator))
  await act(() => wallet.initWallet(credentials))
  return (operatorInfo: OperatorInfo) => rerender(tree(operatorInfo))
}

// reloadWallet is the only caller of an unfiltered getVtxos()
const reloads = () => mocks.current.service.getVtxos.mock.calls.filter((args) => args.length === 0).length

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  mocks.current.service = makeService()
  // blank, not unset: a developer's .env.local may set one
  vi.stubEnv('VITE_EXECUTOR_RENEWAL_WINDOW', '')
  mocks.syncLnurl.mockReset().mockResolvedValue({ synced: 0, failures: [] })
  vi.stubGlobal('navigator', {
    serviceWorker: { getRegistration: async () => undefined, addEventListener: vi.fn(), removeEventListener: vi.fn() },
  })
})
afterEach(() => {
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it('starts the worker without holding the boot on contract sync', async () => {
  await startWallet()

  expect(mocks.setup).toHaveBeenCalledWith(expect.objectContaining({ lazyInitialization: true }))
})

it('keeps the alias signer tied to an unlocked wallet and restores its author after locking', async () => {
  const privateKey = crypto.getRandomValues(new Uint8Array(32))
  const publicKey = secp256k1.getPublicKey(privateKey)
  const alias = 'test@daemon.satspath.com'
  const signal = new AbortController().signal
  const live = {
    directory: {
      alias,
      directoryKey: hex.encode(publicKey),
      ark: 'ark1wallet',
      bitcoin: 'bc1wallet',
      expiresAt: Math.floor(Date.now() / 1000) + 120,
    },
    pin: { identity: hex.encode(publicKey), eventId: 'a'.repeat(64), sequence: 1 },
  }
  const lookup = vi.spyOn(trust, 'checkOwnerDirectory').mockResolvedValue(live)
  const service = mocks.current.service
  service.getAddress.mockResolvedValue('ark1wallet')
  Object.assign(service, { clear: vi.fn(async () => {}), identity: { compressedPublicKey: async () => publicKey } })
  try {
    await startWallet(mockConfigContextValue.config, { privateKey }, 'bitcoin')
    const issue = wallet.issueOwnerContact!
    const original = await issue(alias, signal)
    expect(original.proof.pubkey).not.toBe(hex.encode(publicKey).slice(2))
    let finish!: () => void
    lookup.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(live)
        }),
    )
    const pending = issue(alias, signal)
    await act(() => wallet.lockWallet())
    finish()
    await expect(pending).rejects.toThrow()
    await expect(issue(alias, signal)).rejects.toThrow()
    await act(() => wallet.initWallet({ privateKey }))
    const restored = await wallet.issueOwnerContact!(alias, signal)
    expect(restored.proof.pubkey).toEqual(original.proof.pubkey)
    await act(() => wallet.lockWallet())
  } finally {
    lookup.mockRestore()
  }
})

it('hydrates asset caches just once during startup and rerenders', async () => {
  const read = vi.spyOn(Storage.prototype, 'getItem')
  try {
    const rerender = await startWallet()
    rerender({ ...mockOperatorContextValue.operatorInfo })
    for (const key of ['assetMetadataCache', 'assetMetadataFailures', 'approvedAssetIcons']) {
      expect(read.mock.calls.filter(([name]) => name === key)).toHaveLength(1)
    }
  } finally {
    read.mockRestore()
  }
})

it('starts balance and coin reads together and ignores a late history from an older reload', async () => {
  await startWallet()
  let finish!: () => void
  const slow = new Promise<void>((resolve) => (finish = resolve))
  const balance = (total: number) => ({ total, available: total, unrolled: 0, assets: [], availableAssets: [] })
  const service = {
    ...mocks.current.service,
    getVtxos: vi.fn().mockResolvedValue([]),
    getBalance: vi.fn().mockResolvedValueOnce(balance(10)).mockResolvedValue(balance(20)),
    getActivityHistory: vi
      .fn()
      .mockImplementationOnce(async () => {
        await slow
        return []
      })
      .mockResolvedValue([]),
    arkadeCash: vi.fn().mockResolvedValue({ action: 'activities', activities: [] }),
  }
  await act(async () => {
    const first = wallet.reloadWallet(service as never)
    expect(service.getVtxos).toHaveBeenCalledTimes(2)
    expect(service.getBalance).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(service.arkadeCash).toHaveBeenCalledOnce())
    await wallet.reloadWallet(service as never)
    finish()
    await first
  })
  expect(wallet.balance).toBe(20)
  expect(wallet.availableBalance).toBe(20)
  expect(wallet.dataReady).toBe(true)
})

it('reports syncing until the worker finishes its first sync, then reloads', async () => {
  await startWallet()
  expect(wallet.syncing).toBe(true)
  const before = reloads()

  mocks.current.service.sync.state = { lastSyncedAt: Date.now() }

  await vi.waitFor(() => expect(wallet.syncing).toBe(false), { timeout: 3000 })
  await vi.waitFor(() => expect(reloads()).toBe(before + 1), { timeout: 3000 })
})

it('tries one restart for a persistent signer mismatch and resumes after the signer matches', async () => {
  const updateOperator = await startWallet()
  const [oldAddress, newAddress] = fixtures.lib.address.ark
  const { getAddress } = mocks.current.service
  getAddress.mockResolvedValue(oldAddress.address)
  const operator = { ...mockOperatorContextValue.operatorInfo, signerPubkey: newAddress.serverPubKey }

  updateOperator({ ...operator, unreachable: true })
  expect(wallet.revalidatingOperator).toBe(true)
  updateOperator(operator)
  await waitFor(() => expect(mocks.setup).toHaveBeenCalledTimes(2))

  updateOperator({ ...operator })
  await waitFor(() => expect(wallet.operatorRevalidationFailed).toBe(true))
  expect(wallet.revalidatingOperator).toBe(true)
  expect(mocks.setup).toHaveBeenCalledTimes(2)

  getAddress.mockResolvedValue(newAddress.address)
  updateOperator({ ...operator })
  await waitFor(() => expect(wallet.revalidatingOperator).toBe(false))
  expect(wallet.operatorRevalidationFailed).toBe(false)
  expect(mocks.setup).toHaveBeenCalledTimes(2)
})

it.each(['vtxo_received', 'vtxo_spent'])('reloads when a contract event reports %s', async (eventType) => {
  await startWallet()
  const before = reloads()
  const onMessage = vi
    .mocked(navigator.serviceWorker.addEventListener)
    .mock.calls.filter(([type]) => type === 'message')
    .at(-1)![1] as (event: MessageEvent) => void

  onMessage({ data: { type: 'CONTRACT_EVENT', payload: { event: { type: eventType } } } } as MessageEvent)

  await vi.waitFor(() => expect(reloads()).toBe(before + 1), { timeout: 3000 })
})

it('registers the boarding watch with a configured Executor, then reloads', async () => {
  vi.stubEnv('VITE_EXECUTOR_URL', 'https://executor.example')
  let registered!: () => void
  mocks.current.service.executor.registerBoarding.mockReturnValue(new Promise<void>((r) => (registered = r)))
  await startWallet()

  expect(mocks.setup).toHaveBeenCalledWith(expect.objectContaining({ executorUrl: 'https://executor.example' }))
  // the mocked operator is on regtest, whose VTXOs expire after a day
  await vi.waitFor(() =>
    expect(mocks.current.service.executor.registerBoarding).toHaveBeenCalledWith({
      renewalWindow: 43_200,
      maxFee: 1_000,
    }),
  )
  const before = reloads()
  registered()

  // one after the boarding registration, one after the renewal
  await vi.waitFor(() => expect(reloads()).toBe(before + 2), { timeout: 3000 })
})

it('registers the renewal watch after boarding, with the same params', async () => {
  vi.stubEnv('VITE_EXECUTOR_URL', 'https://executor.example')
  let registered!: () => void
  const { executor } = mocks.current.service
  executor.registerBoarding.mockReturnValue(new Promise<void>((r) => (registered = r)))
  await startWallet()

  await vi.waitFor(() => expect(executor.registerBoarding).toHaveBeenCalled())
  // renewal also covers the keys that hold a live boarding watch, so it waits for boarding
  expect(executor.registerRenewal).not.toHaveBeenCalled()
  registered()

  await vi.waitFor(() =>
    expect(executor.registerRenewal).toHaveBeenCalledWith(...executor.registerBoarding.mock.calls[0]),
  )
})

it('serializes an LNURL refresh after renewal registration with the renewed address', async () => {
  vi.stubEnv('VITE_LNURL_SERVER', 'https://lnurl.test')
  vi.stubEnv('VITE_EXECUTOR_URL', 'https://executor.example')
  const { executor, getAddress } = mocks.current.service
  let renewalRegistered = false
  let renewed!: (registration: unknown) => void
  let finishInitialSync!: () => void
  getAddress.mockImplementation(async () => (renewalRegistered ? 'ark1renewed' : 'ark1wallet'))
  executor.registerRenewal.mockReturnValue(new Promise((resolve) => (renewed = resolve)))
  mocks.syncLnurl.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishInitialSync = () => resolve({ synced: 0, failures: [] })
      }),
  )
  await startWallet()

  await vi.waitFor(() => expect(mocks.syncLnurl).toHaveBeenCalledTimes(1))
  await vi.waitFor(() => expect(executor.registerRenewal).toHaveBeenCalledTimes(1))
  expect(mocks.syncLnurl.mock.calls[0][1]).toBe('ark1wallet')

  renewalRegistered = true
  await act(async () => renewed({ address: 'ark1renewed' }))
  expect(getAddress).toHaveBeenCalledTimes(1)
  expect(mocks.syncLnurl).toHaveBeenCalledTimes(1)

  await act(async () => finishInitialSync())
  await vi.waitFor(() => expect(mocks.syncLnurl).toHaveBeenCalledTimes(2))
  expect(mocks.syncLnurl.mock.calls.map(([, address]) => address)).toEqual(['ark1wallet', 'ark1renewed'])
})

it('does not enqueue the renewal LNURL refresh after the session locks', async () => {
  vi.stubEnv('VITE_LNURL_SERVER', 'https://lnurl.test')
  vi.stubEnv('VITE_EXECUTOR_URL', 'https://executor.example')
  const { executor } = mocks.current.service
  let renewed!: (registration: unknown) => void
  executor.registerRenewal.mockReturnValue(new Promise((resolve) => (renewed = resolve)))
  Object.assign(mocks.current.service, { clear: vi.fn(async () => {}) })
  await startWallet()

  await vi.waitFor(() => expect(mocks.syncLnurl).toHaveBeenCalledTimes(1))
  await vi.waitFor(() => expect(executor.registerRenewal).toHaveBeenCalledTimes(1))
  await act(() => wallet.lockWallet())
  await act(async () => renewed({ address: 'ark1late' }))
  await new Promise((resolve) => setTimeout(resolve, 50))

  expect(mocks.syncLnurl).toHaveBeenCalledTimes(1)
})

it('skips startup, renewal, and payment LNURL calls on Bitcoin mainnet before opt-in', async () => {
  vi.stubEnv('VITE_LNURL_SERVER', '')
  vi.stubEnv('VITE_EXECUTOR_URL', 'https://executor.example')
  const { executor, getAddress } = mocks.current.service
  getAddress.mockResolvedValue('ark1wallet')
  let renewed!: (registration: unknown) => void
  executor.registerRenewal.mockReturnValue(new Promise((resolve) => (renewed = resolve)))
  await startWallet(mockConfigContextValue.config, { privateKey: new Uint8Array(32).fill(1) }, 'bitcoin')

  await vi.waitFor(() => expect(executor.registerRenewal).toHaveBeenCalledTimes(1))
  const beforeRenewal = reloads()
  await act(async () => renewed({ address: 'ark1renewed' }))
  await vi.waitFor(() => expect(reloads()).toBeGreaterThanOrEqual(beforeRenewal + 1), { timeout: 3000 })

  const beforePayment = reloads()
  const onMessage = vi
    .mocked(navigator.serviceWorker.addEventListener)
    .mock.calls.filter(([type]) => type === 'message')
    .at(-1)![1] as (event: MessageEvent) => void
  onMessage({ data: { type: 'CONTRACT_EVENT', payload: { event: { type: 'vtxo_received' } } } } as MessageEvent)
  await vi.waitFor(() => expect(reloads()).toBe(beforePayment + 1), { timeout: 3000 })

  expect(getAddress).not.toHaveBeenCalled()
  expect(mocks.syncLnurl).not.toHaveBeenCalled()
})

it('aborts an in-flight LNURL sync and skips payment resync after opt-out on Bitcoin mainnet', async () => {
  vi.stubEnv('VITE_LNURL_SERVER', '')
  const privateKey = new Uint8Array(32).fill(1)
  const pubkey = hex.encode(secp256k1.getPublicKey(privateKey))
  setArkadeLnurlOptIn(pubkey, 'bitcoin', true)
  const { getAddress } = mocks.current.service
  getAddress.mockResolvedValue('ark1wallet')
  let syncSignal: AbortSignal | undefined
  mocks.syncLnurl.mockImplementationOnce((_identity, _address, opts: { signal?: AbortSignal }) => {
    syncSignal = opts.signal
    return new Promise(() => {})
  })
  await startWallet(mockConfigContextValue.config, { privateKey }, 'bitcoin')

  await vi.waitFor(() => expect(mocks.syncLnurl).toHaveBeenCalledTimes(1))
  expect(mocks.syncLnurl.mock.calls[0][2]).toMatchObject({ network: 'bitcoin', walletPubkey: pubkey })
  expect(syncSignal?.aborted).toBe(false)

  act(() => {
    setArkadeLnurlOptIn(pubkey, 'bitcoin', false)
  })
  expect(syncSignal?.aborted).toBe(true)

  const beforePayment = reloads()
  const onMessage = vi
    .mocked(navigator.serviceWorker.addEventListener)
    .mock.calls.filter(([type]) => type === 'message')
    .at(-1)![1] as (event: MessageEvent) => void
  onMessage({ data: { type: 'CONTRACT_EVENT', payload: { event: { type: 'vtxo_received' } } } } as MessageEvent)
  await vi.waitFor(() => expect(reloads()).toBe(beforePayment + 1), { timeout: 3000 })

  expect(getAddress).toHaveBeenCalledTimes(1)
  expect(mocks.syncLnurl).toHaveBeenCalledTimes(1)
})

it('reloads after boarding when the Executor refuses the renewal', async () => {
  vi.stubEnv('VITE_EXECUTOR_URL', 'https://executor.example')
  const { executor } = mocks.current.service
  let registered!: () => void
  executor.registerBoarding.mockReturnValue(new Promise<void>((r) => (registered = r)))
  executor.registerRenewal.mockRejectedValue(new Error('parameters differ'))
  await startWallet()

  await vi.waitFor(() => expect(executor.registerBoarding).toHaveBeenCalled())
  const before = reloads()
  registered()

  await vi.waitFor(() => expect(executor.registerRenewal).toHaveBeenCalled())
  await vi.waitFor(() => expect(reloads()).toBe(before + 1), { timeout: 3000 })
  expect(wallet.svcWallet).toBe(mocks.current.service)
})

it('starts the wallet when the Executor refuses the registration', async () => {
  vi.stubEnv('VITE_EXECUTOR_URL', 'https://executor.example')
  mocks.current.service.executor.registerBoarding.mockRejectedValue(new Error('unreachable'))
  await startWallet()

  await vi.waitFor(() => expect(mocks.current.service.executor.registerBoarding).toHaveBeenCalled())
  // the renewal of the displayed key needs no boarding watch, so it is still tried
  await vi.waitFor(() => expect(mocks.current.service.executor.registerRenewal).toHaveBeenCalled())
  expect(wallet.svcWallet).toBe(mocks.current.service)
})

describe('restoring from a seed', () => {
  const restoring = { privateKey: new Uint8Array(32).fill(1), restoring: true }

  it('scans again once the Executor watches exist, before settling', async () => {
    vi.stubEnv('VITE_EXECUTOR_URL', 'https://executor.example')
    let registered!: () => void
    mocks.current.service.executor.registerRenewal.mockReturnValue(new Promise<void>((r) => (registered = r)))
    await startWallet(mockConfigContextValue.config, restoring)

    await vi.waitFor(() => expect(mocks.current.service.executor.registerRenewal).toHaveBeenCalled())
    expect(mocks.current.service.restore).toHaveBeenCalledTimes(1)
    registered()
    await expect(wallet.executorSettled()).resolves.toEqual({ status: 'success' })
    expect(mocks.current.service.restore).toHaveBeenCalledTimes(2)
  })

  it('does not scan again when no registration went through', async () => {
    vi.stubEnv('VITE_EXECUTOR_URL', 'https://executor.example')
    mocks.current.service.executor.registerBoarding.mockRejectedValue(new Error('unreachable'))
    mocks.current.service.executor.registerRenewal.mockRejectedValue(new Error('unreachable'))
    await startWallet(mockConfigContextValue.config, restoring)

    await expect(wallet.executorSettled()).resolves.toEqual({ status: 'failure' })
    expect(mocks.current.service.restore).toHaveBeenCalledTimes(1)
  })

  it('does not scan on an ordinary unlock', async () => {
    vi.stubEnv('VITE_EXECUTOR_URL', 'https://executor.example')
    await startWallet()

    await expect(wallet.executorSettled()).resolves.toEqual({ status: 'success' })
    expect(mocks.current.service.restore).not.toHaveBeenCalled()
  })
})

it("uses the network's Executor unless the URL is overridden", async () => {
  // blank, not unset: a developer's .env.local may name one
  vi.stubEnv('VITE_EXECUTOR_URL', '')
  await startWallet()

  expect(mocks.setup).toHaveBeenCalledWith(expect.objectContaining({ executorUrl: 'http://localhost:7280' }))
})

it('leaves the Executor alone when the user turned it off', async () => {
  await startWallet({ ...mockConfigContextValue.config, executor: false })

  expect(mocks.setup).toHaveBeenCalledWith(expect.objectContaining({ executorUrl: undefined }))
  expect(mocks.current.service.getExecutorManager).not.toHaveBeenCalled()
})

// the SDK leaves the coins under a live renewal watch to the Executor
it.each([true, false])('renews its own coins at startup (Executor %s)', async (executor) => {
  await startWallet({ ...mockConfigContextValue.config, executor })

  await vi.waitFor(() => expect(mocks.current.service.vtxoManager.renewVtxos).toHaveBeenCalled())
})

describe('Executor registration state', () => {
  const RENEWAL = 'tark1renewalcontract'
  const registration = (address: string) => ({ address, templateId: 't', variables: {}, keys: [], params: {} })
  const withExecutor = () => vi.stubEnv('VITE_EXECUTOR_URL', 'https://executor.example')
  // a promise's state, without waiting on it
  const isPending = async (p: Promise<unknown>) => {
    const sentinel = Symbol('pending')
    return (await Promise.race([p, Promise.resolve(sentinel)])) === sentinel
  }

  it('settles after both registrations', async () => {
    withExecutor()
    mocks.current.service.executor.registerRenewal.mockResolvedValue(registration(RENEWAL))
    await startWallet()

    await expect(wallet.executorSettled()).resolves.toEqual({ status: 'success' })
    expect(wallet.executorStatus).toBe('success')
    expect(wallet.executorSettledCount).toBe(1)
  })

  it('waits for the renewal before settling', async () => {
    withExecutor()
    let renewed!: (r: unknown) => void
    mocks.current.service.executor.registerRenewal.mockReturnValue(new Promise((r) => (renewed = r)))
    await startWallet()

    await vi.waitFor(() => expect(mocks.current.service.executor.registerRenewal).toHaveBeenCalled())
    expect(wallet.executorStatus).toBe('pending')
    expect(await isPending(wallet.executorSettled())).toBe(true)
    await act(async () => renewed(registration(RENEWAL)))
    await expect(wallet.executorSettled()).resolves.toMatchObject({ status: 'success' })
  })

  it('settles as a failure when the boarding registration fails', async () => {
    withExecutor()
    mocks.current.service.executor.registerBoarding.mockRejectedValue(new Error('unreachable'))
    mocks.current.service.executor.registerRenewal.mockResolvedValue(registration(RENEWAL))
    await startWallet()

    await expect(wallet.executorSettled()).resolves.toEqual({ status: 'failure' })
  })

  it('settles as a failure when the renewal registration fails', async () => {
    withExecutor()
    mocks.current.service.executor.registerRenewal.mockRejectedValue(new Error('parameters differ'))
    await startWallet()

    await expect(wallet.executorSettled()).resolves.toEqual({ status: 'failure' })
  })

  it('settles at once without an Executor URL', async () => {
    await startWallet({ ...mockConfigContextValue.config, executor: false })

    await expect(wallet.executorSettled()).resolves.toEqual({ status: 'no-executor' })
    expect(wallet.executorStatus).toBe('no-executor')
  })

  it('settles when the worker has no executor manager', async () => {
    withExecutor()
    mocks.current.service.getExecutorManager.mockResolvedValue(undefined as never)
    await startWallet()

    await expect(wallet.executorSettled()).resolves.toEqual({ status: 'no-executor' })
    await vi.waitFor(() => expect(wallet.executorSettledCount).toBe(1))
  })

  it('settles on lock', async () => {
    withExecutor()
    let renewed!: (r: unknown) => void
    mocks.current.service.executor.registerRenewal.mockReturnValue(new Promise((r) => (renewed = r)))
    Object.assign(mocks.current.service, { clear: vi.fn(async () => {}) })
    await startWallet()
    await vi.waitFor(() => expect(mocks.current.service.executor.registerRenewal).toHaveBeenCalled())
    const pending = wallet.executorSettled()

    await act(() => wallet.lockWallet())

    await expect(pending).resolves.toEqual({ status: 'no-executor' })
    // the aborted session cannot come back with its late answer
    await act(async () => renewed(registration(RENEWAL)))
    expect(wallet.executorStatus).toBe('no-executor')
    expect(wallet.executorSettledCount).toBe(0)
  })

  it.each(['resolves', 'rejects'])(
    'does not start the renewal of a session locked while boarding %s',
    async (outcome) => {
      withExecutor()
      const { executor } = mocks.current.service
      let finish!: () => void
      executor.registerBoarding.mockReturnValue(
        new Promise<void>(
          (resolve, reject) => (finish = outcome === 'resolves' ? resolve : () => reject(new Error('late'))),
        ),
      )
      Object.assign(mocks.current.service, { clear: vi.fn(async () => {}) })
      await startWallet()
      await vi.waitFor(() => expect(executor.registerBoarding).toHaveBeenCalled())

      await act(() => wallet.lockWallet())
      await act(async () => finish())
      await new Promise((r) => setTimeout(r, 50))

      expect(executor.registerRenewal).not.toHaveBeenCalled()
    },
  )

  it('does not start the renewal of a session replaced while boarding was pending', async () => {
    withExecutor()
    const { executor } = mocks.current.service
    let first!: () => void
    executor.registerBoarding.mockReturnValueOnce(new Promise<void>((r) => (first = r)))
    await startWallet()
    await vi.waitFor(() => expect(executor.registerBoarding).toHaveBeenCalledTimes(1))

    executor.registerBoarding.mockResolvedValueOnce(undefined)
    await act(() => wallet.initWallet({ privateKey: new Uint8Array(32).fill(1) }))
    await vi.waitFor(() => expect(executor.registerRenewal).toHaveBeenCalledTimes(1))
    await act(async () => first())
    await new Promise((r) => setTimeout(r, 50))

    // only the new session's renewal
    expect(executor.registerRenewal).toHaveBeenCalledTimes(1)
  })

  it('does not let an old session settle a new one', async () => {
    withExecutor()
    const { executor } = mocks.current.service
    let first!: (r: unknown) => void
    executor.registerRenewal.mockReturnValueOnce(new Promise((r) => (first = r)))
    await startWallet()
    await vi.waitFor(() => expect(executor.registerRenewal).toHaveBeenCalledTimes(1))

    let second!: (r: unknown) => void
    executor.registerRenewal.mockReturnValueOnce(new Promise((r) => (second = r)))
    await act(() => wallet.initWallet({ privateKey: new Uint8Array(32).fill(1) }))
    await vi.waitFor(() => expect(executor.registerRenewal).toHaveBeenCalledTimes(2))
    const pending = wallet.executorSettled()

    await act(async () => first(registration('tark1old')))
    expect(await isPending(pending)).toBe(true)
    expect(wallet.executorSettledCount).toBe(0)

    await act(async () => second(registration(RENEWAL)))
    await expect(pending).resolves.toEqual({ status: 'success' })
  })
})

it('prefetches newly referenced assets after overlapping wallet reloads', async () => {
  localStorage.clear()
  await startWallet()

  const first = 'a'.repeat(68)
  const second = 'b'.repeat(68)
  const third = 'c'.repeat(68)
  let releaseFirst: () => void = () => {}
  const firstRequest = new Promise<void>((resolve) => (releaseFirst = resolve))
  const getAssetDetails = vi.fn(async (assetId: string) => {
    if (assetId === first) await firstRequest
    return { assetId, metadata: { name: `Asset ${assetId[0]}`, ticker: assetId[0].toUpperCase(), decimals: 0 } }
  })
  let assets = [{ assetId: first, amount: 1n }]
  const service = {
    ...mocks.current.service,
    getActivityHistory: vi.fn().mockResolvedValue([]),
    getBalance: vi.fn(async () => ({ total: 0, available: 0, unrolled: 0, assets, availableAssets: assets })),
    assetManager: { getAssetDetails },
  }

  await act(() => wallet.reloadWallet(service as never))
  await waitFor(() => expect(getAssetDetails).toHaveBeenCalledWith(first))

  assets = [{ assetId: second, amount: 1n }]
  await act(() => wallet.reloadWallet(service as never))
  assets = [
    { assetId: second, amount: 1n },
    { assetId: third, amount: 1n },
  ]
  await act(() => wallet.reloadWallet(service as never))
  expect(getAssetDetails).toHaveBeenCalledTimes(1)

  await act(async () => releaseFirst())
  await waitFor(() => expect(wallet.assetMetadataCache.get(second)?.metadata?.name).toBe('Asset b'))
  await waitFor(() => expect(wallet.assetMetadataCache.get(third)?.metadata?.name).toBe('Asset c'))
  expect(getAssetDetails).toHaveBeenCalledTimes(3)
})
