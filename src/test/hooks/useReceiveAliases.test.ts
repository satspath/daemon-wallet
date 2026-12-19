import { act, renderHook, waitFor } from '@testing-library/react'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useReceiveAliases } from '../../hooks/useReceiveAliases'
import { MAINNET_OPERATOR } from '../../lib/aliasClaim'
import { resolveSatspath } from '../../lib/satspath'
import { pilotArkAddress as address } from '../fixtures/satspath'

vi.mock('../../lib/satspath', async (original) => ({
  ...(await original<typeof import('../../lib/satspath')>()),
  resolveSatspath: vi.fn(),
}))

const alias = 'alice@daemon.satspath.com'
const digest = createHash('sha256').update(address).digest('hex')
const proof = () => ({
  ok: true as const,
  verification: {
    rail: 'ark' as const,
    alias,
    displayAlias: alias,
    address,
    amountSats: 1000,
    network: 'bitcoin' as const,
    proofSource: 'dnssec' as const,
    proofSubject: 'alice.user._bitcoin-payment.daemon.satspath.com',
    expiresAt: Math.floor(Date.now() / 1000) + 300,
    verifiedAt: Math.floor(Date.now() / 1000),
    operatorUrl: 'https://arkade.computer',
    operatorPin: MAINNET_OPERATOR,
  },
})
const list = (routes: { alias: string; digest: string }[]) => vi.fn(async () => Response.json({ routes }))
beforeEach(() => {
  vi.stubGlobal('location', {
    protocol: 'https:',
    hostname: 'daemon.satspath.com',
    origin: 'https://daemon.satspath.com',
    port: '',
  })
  vi.stubGlobal('fetch', list([{ alias, digest }]))
  vi.mocked(resolveSatspath).mockResolvedValue(proof())
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})
it('displays a verified match only for the current address and never sends that address to the directory', async () => {
  const { result, rerender } = renderHook((addr: string) => useReceiveAliases(addr, 'bitcoin'), {
    initialProps: address,
  })
  expect(result.current.checkingDirectory).toBe(true)
  await waitFor(() => expect(result.current).toEqual({ aliases: [alias], pending: false, checkingDirectory: false }))
  expect(fetch).toHaveBeenCalledWith(
    '/api/aliases/published',
    expect.objectContaining({ mode: 'same-origin', credentials: 'omit', redirect: 'error' }),
  )
  expect(JSON.stringify(vi.mocked(fetch).mock.calls)).not.toContain(address)
  expect(resolveSatspath).toHaveBeenCalledWith(expect.objectContaining({ alias, rail: 'ark', onchainAllowed: false }))
  rerender('')
  expect(result.current).toEqual({ aliases: [], pending: false, checkingDirectory: false })
})
it('skips non-mainnet, ambiguous rows and a different wallet', async () => {
  const { result, rerender } = renderHook((n: string) => useReceiveAliases(address, n), { initialProps: 'regtest' })
  expect(fetch).not.toHaveBeenCalled()
  vi.stubGlobal(
    'fetch',
    list([
      { alias, digest },
      { alias, digest: 'other' },
    ]),
  )
  rerender('bitcoin')
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  expect(result.current).toEqual({ aliases: [], pending: false, checkingDirectory: false })
  expect(resolveSatspath).not.toHaveBeenCalled()
})
it.each([{ address: 'different' }, { expiresAt: 1 }, { alias: 'bob@daemon.satspath.com' }])(
  'does not trust a stale or mismatched route %o',
  async (change) => {
    const data = proof()
    vi.mocked(resolveSatspath).mockResolvedValue({ ...data, verification: { ...data.verification, ...change } })
    const { result } = renderHook(() => useReceiveAliases(address, 'bitcoin'))
    await waitFor(() => expect(resolveSatspath).toHaveBeenCalled())
    expect(result.current).toEqual({ aliases: [], pending: true, checkingDirectory: false })
  },
)

it('shows only a pending state until the DNS proof arrives and clears it on wallet changes', async () => {
  vi.mocked(resolveSatspath).mockRejectedValueOnce(new Error('DNS unavailable'))
  const { result, rerender } = renderHook((addr: string) => useReceiveAliases(addr, 'bitcoin'), {
    initialProps: address,
  })
  await waitFor(() => expect(resolveSatspath).toHaveBeenCalledTimes(1))
  expect(result.current).toEqual({ aliases: [], pending: true, checkingDirectory: false })
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await waitFor(() => expect(result.current).toEqual({ aliases: [alias], pending: false, checkingDirectory: false }))
  rerender('')
  expect(result.current).toEqual({ aliases: [], pending: false, checkingDirectory: false })
})

it('ignores a proof that arrives after leaving the wallet and does not offer a copyable alias while waiting', async () => {
  const deferred = Promise.withResolvers<ReturnType<typeof proof>>()
  vi.mocked(resolveSatspath).mockReturnValueOnce(deferred.promise)
  const { result, rerender } = renderHook((addr: string) => useReceiveAliases(addr, 'bitcoin'), {
    initialProps: address,
  })
  await waitFor(() => expect(result.current).toEqual({ aliases: [], pending: true, checkingDirectory: false }))
  rerender('')
  await act(async () => {
    deferred.resolve(proof())
    await deferred.promise
  })
  expect(result.current).toEqual({ aliases: [], pending: false, checkingDirectory: false })
})

it('retries after a failed DNS proof, expires the proof and ignores a timed-out response', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('crypto', { subtle: { digest: async () => Buffer.from(digest, 'hex') } })
  const late = Promise.withResolvers<ReturnType<typeof proof>>()
  const advance = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })
  }
  vi.mocked(resolveSatspath)
    .mockResolvedValueOnce({ ok: false, code: 'resolution_failed' })
    .mockImplementationOnce(async () => proof())
    .mockReturnValueOnce(late.promise)
    .mockImplementationOnce(async () => proof())
  const { result, unmount } = renderHook(() => useReceiveAliases(address, 'bitcoin'))
  await advance(0)
  expect(result.current).toEqual({ aliases: [], pending: true, checkingDirectory: false })
  await advance(29_999)
  expect(resolveSatspath).toHaveBeenCalledTimes(1)
  await advance(1)
  expect(result.current).toEqual({ aliases: [alias], pending: false, checkingDirectory: false })
  await advance(300_000)
  expect(result.current).toEqual({ aliases: [], pending: true, checkingDirectory: false })
  await advance(20_000)
  late.resolve(proof())
  await advance(0)
  expect(result.current).toEqual({ aliases: [], pending: true, checkingDirectory: false })
  await advance(30_000)
  expect(result.current).toEqual({ aliases: [alias], pending: false, checkingDirectory: false })
  unmount()
})

it('keeps the second verified alias available when the first proof expires during refresh', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('crypto', { subtle: { digest: async () => Buffer.from(digest, 'hex') } })
  const other = 'bob@daemon.satspath.com'
  vi.stubGlobal(
    'fetch',
    list([
      { alias, digest },
      { alias: other, digest },
    ]),
  )
  const first = proof()
  first.verification.expiresAt = Math.floor(Date.now() / 1000) + 10
  const second = proof()
  second.verification.alias = other
  const stalled = Promise.withResolvers<ReturnType<typeof proof>>()
  vi.mocked(resolveSatspath)
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(second)
    .mockReturnValueOnce(stalled.promise)
    .mockResolvedValueOnce(second)
  const { result, unmount } = renderHook(() => useReceiveAliases(address, 'bitcoin'))
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(result.current.aliases).toEqual([alias, other])
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000)
  })
  expect(result.current).toEqual({ aliases: [other], pending: false, checkingDirectory: false })
  unmount()
  stalled.resolve(first)
})

it('selects only the matching wallet when both domains have the same label', async () => {
  const founder = 'alice@satspath.com'
  vi.stubGlobal(
    'fetch',
    list([
      { alias: founder, digest },
      { alias, digest: 'other' },
    ]),
  )
  const data = proof()
  vi.mocked(resolveSatspath).mockResolvedValue({
    ...data,
    verification: {
      ...data.verification,
      alias: founder,
      displayAlias: founder,
      proofSubject: 'alice.user._bitcoin-payment.satspath.com',
    },
  })
  const { result } = renderHook(() => useReceiveAliases(address, 'bitcoin'))
  await waitFor(() => expect(result.current.aliases).toEqual([founder]))
  expect(resolveSatspath).toHaveBeenCalledTimes(1)
  expect(resolveSatspath).toHaveBeenCalledWith(expect.objectContaining({ alias: founder }))
})
