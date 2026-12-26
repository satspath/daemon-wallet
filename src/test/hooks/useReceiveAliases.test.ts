import { act, renderHook, waitFor } from '@testing-library/react'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Tx } from '../../lib/types'
import { useHistoryAliases, useReceiveAliases } from '../../hooks/useReceiveAliases'
import { resolveDisplayAlias } from '../../lib/satspathProfile'
import { pilotArkAddress as address } from '../fixtures/satspath'
vi.mock('../../lib/satspathProfile', () => ({ resolveDisplayAlias: vi.fn() }))
const alias = 'alice@daemon.satspath.com'
const digest = createHash('sha256').update(address).digest('hex')
const proof = () => ({ alias, address, expiresAt: Math.floor(Date.now() / 1000) + 300 })
const list = (routes: { alias: string; digest: string }[]) => vi.fn(async () => Response.json({ routes }))
beforeEach(() => {
  vi.stubGlobal('location', {
    protocol: 'https:',
    hostname: 'daemon.satspath.com',
    origin: 'https://daemon.satspath.com',
    port: '',
  })
  vi.stubGlobal('fetch', list([{ alias, digest }]))
  vi.mocked(resolveDisplayAlias).mockResolvedValue(proof())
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
  await waitFor(() =>
    expect(result.current).toMatchObject({ aliases: [alias], pending: false, checkingDirectory: false }),
  )
  expect(fetch).toHaveBeenCalledWith(
    '/api/aliases/published',
    expect.objectContaining({ mode: 'same-origin', credentials: 'omit', redirect: 'error' }),
  )
  expect(JSON.stringify(vi.mocked(fetch).mock.calls)).not.toContain(address)
  expect(resolveDisplayAlias).toHaveBeenCalledWith(alias, expect.any(Function), true)
  rerender('')
  expect(result.current).toMatchObject({ aliases: [], pending: false, checkingDirectory: false })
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
  expect(result.current).toMatchObject({ aliases: [], pending: false, checkingDirectory: false })
  expect(resolveDisplayAlias).not.toHaveBeenCalled()
})
it.each([{ address: 'different' }, { expiresAt: 1 }, { alias: 'bob@daemon.satspath.com' }])(
  'does not trust a stale or mismatched route %o',
  async (change) => {
    const data = proof()
    vi.mocked(resolveDisplayAlias).mockResolvedValue({ ...data, ...change })
    const { result } = renderHook(() => useReceiveAliases(address, 'bitcoin'))
    await waitFor(() => expect(resolveDisplayAlias).toHaveBeenCalled())
    expect(result.current).toMatchObject({ aliases: [], pending: true, checkingDirectory: false })
  },
)

it('shows only a pending state until the DNS proof arrives and clears it on wallet changes', async () => {
  vi.mocked(resolveDisplayAlias).mockRejectedValueOnce({ code: 'DnsUnavailable' })
  const { result, rerender } = renderHook((addr: string) => useReceiveAliases(addr, 'bitcoin'), {
    initialProps: address,
  })
  await waitFor(() => expect(result.current.issue).toBe('DnsUnavailable'))
  expect(result.current).toMatchObject({ aliases: [], pending: true, pendingNames: [alias], checkingDirectory: false })
  act(() => {
    result.current.retry()
  })
  await waitFor(() =>
    expect(result.current).toMatchObject({ aliases: [alias], pending: false, checkingDirectory: false }),
  )
  rerender('')
  expect(result.current).toMatchObject({ aliases: [], pending: false, checkingDirectory: false })
})

it('ignores a proof that arrives after leaving the wallet and does not offer a copyable alias while waiting', async () => {
  const deferred = Promise.withResolvers<ReturnType<typeof proof>>()
  vi.mocked(resolveDisplayAlias).mockReturnValueOnce(deferred.promise)
  const { result, rerender } = renderHook((addr: string) => useReceiveAliases(addr, 'bitcoin'), {
    initialProps: address,
  })
  await waitFor(() => expect(result.current).toMatchObject({ aliases: [], pending: true, checkingDirectory: false }))
  rerender('')
  await act(async () => {
    deferred.resolve(proof())
    await deferred.promise
  })
  expect(result.current).toMatchObject({ aliases: [], pending: false, checkingDirectory: false })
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
  vi.mocked(resolveDisplayAlias)
    .mockResolvedValueOnce(null)
    .mockImplementationOnce(async () => proof())
    .mockReturnValueOnce(late.promise)
    .mockImplementationOnce(async () => proof())
  const { result, unmount } = renderHook(() => useReceiveAliases(address, 'bitcoin'))
  await advance(0)
  expect(result.current).toMatchObject({ aliases: [], pending: true, checkingDirectory: false })
  await advance(29_999)
  expect(resolveDisplayAlias).toHaveBeenCalledTimes(1)
  await advance(1)
  expect(result.current).toMatchObject({ aliases: [alias], pending: false, checkingDirectory: false })
  await advance(300_000)
  expect(result.current).toMatchObject({ aliases: [], pending: true, checkingDirectory: false })
  await advance(20_000)
  late.resolve(proof())
  await advance(0)
  expect(result.current).toMatchObject({ aliases: [], pending: true, checkingDirectory: false })
  await advance(30_000)
  expect(result.current).toMatchObject({ aliases: [alias], pending: false, checkingDirectory: false })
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
  first.expiresAt = Math.floor(Date.now() / 1000) + 10
  const second = proof()
  second.alias = other
  const stalled = Promise.withResolvers<ReturnType<typeof proof>>()
  vi.mocked(resolveDisplayAlias)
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
  expect(result.current).toMatchObject({ aliases: [other], pending: false, checkingDirectory: false })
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
  vi.mocked(resolveDisplayAlias).mockResolvedValue({ ...data, alias: founder })
  const { result } = renderHook(() => useReceiveAliases(address, 'bitcoin'))
  await waitFor(() => expect(result.current.aliases).toEqual([founder]))
  expect(resolveDisplayAlias).toHaveBeenCalledTimes(1)
  expect(resolveDisplayAlias).toHaveBeenCalledWith(founder, expect.any(Function), true)
})

it('batches repeated historical destinations, labels both names and leaves the original transaction untouched', async () => {
  const other = 'alice@satspath.com'
  const paid = { type: 'sent', destination: address, satspathAlias: 'old@example.com' } as Tx
  const legacy = { type: 'sent', destination: address } as Tx
  const incoming = { type: 'received', destination: address } as Tx
  const txs = [legacy, { ...legacy }, paid, incoming]
  vi.stubGlobal(
    'fetch',
    list([
      { alias: other, digest },
      { alias, digest },
      { alias: 'bob@daemon.satspath.com', digest: 'other' },
    ]),
  )
  vi.mocked(resolveDisplayAlias).mockImplementation(async (name) => {
    const data = proof()
    return { ...data, alias: name }
  })
  const { result, rerender } = renderHook((transactions: Tx[]) => useHistoryAliases(transactions, 'bitcoin'), {
    initialProps: txs,
  })
  await waitFor(() => expect(result.current(legacy)).toEqual([other, alias]))
  expect(result.current(paid)).toEqual([])
  expect(result.current(incoming)).toEqual([])
  expect(legacy.satspathAlias).toBeUndefined()
  rerender([...txs].reverse())
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(resolveDisplayAlias).toHaveBeenCalledTimes(2)
  expect(JSON.stringify(vi.mocked(fetch).mock.calls)).not.toContain(address)
  rerender([paid])
  expect(result.current(legacy)).toEqual([])
})

it('shows confirmed history names even if another DNS lookup stalls', async () => {
  const legacy = { type: 'sent', destination: address } as Tx
  vi.stubGlobal(
    'fetch',
    list([
      { alias: 'alice@satspath.com', digest },
      { alias, digest },
    ]),
  )
  const stalled = Promise.withResolvers<ReturnType<typeof proof>>()
  vi.mocked(resolveDisplayAlias).mockReturnValueOnce(stalled.promise).mockResolvedValueOnce(proof())
  const { result, unmount } = renderHook(() => useHistoryAliases([legacy], 'bitcoin'))
  await waitFor(() => expect(result.current(legacy)).toEqual([alias]))
  unmount()
  stalled.resolve(proof())
})

it('finds a final-page match among 2,000 aliases per domain without disclosing the address', async () => {
  const target = 'forum1999@daemon.satspath.com'
  const pages: { alias: string; digest: string }[][] = []
  for (const host of ['satspath.com', 'daemon.satspath.com']) {
    const rows = Array.from({ length: 2000 }, (_, i) => {
      const name = 'forum' + String(i).padStart(4, '0') + '@' + host
      return { alias: name, digest: name === target ? digest : '0'.repeat(64) }
    })
    while (rows.length) pages.push(rows.splice(0, host === 'satspath.com' ? 128 : 256))
  }
  let cursor = ''
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      expect(url).toBe('/api/aliases/published' + (cursor ? '?after=' + encodeURIComponent(cursor) : ''))
      const routes = pages.shift()!
      cursor = routes.at(-1)!.alias
      return Response.json({ routes, ...(pages.length ? { after: cursor } : {}) })
    }),
  )
  vi.mocked(resolveDisplayAlias).mockResolvedValue({ ...proof(), alias: target })
  const { result } = renderHook(() => useReceiveAliases(address, 'bitcoin'))
  await waitFor(() => expect(result.current.aliases).toEqual([target]))
  expect(pages).toHaveLength(0)
  expect(resolveDisplayAlias).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(vi.mocked(fetch).mock.calls)).not.toContain(address)
})

it('checks further directory pages without sending a wallet-specific query', async () => {
  const cursor = 'a@daemon.satspath.com'
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ routes: [{ alias: cursor, digest: 'other' }], after: cursor }))
      .mockResolvedValueOnce(Response.json({ routes: [{ alias, digest }] })),
  )
  const { result } = renderHook(() => useReceiveAliases(address, 'bitcoin'))
  await waitFor(() => expect(result.current.aliases).toEqual([alias]))
  expect(fetch).toHaveBeenLastCalledWith(
    '/api/aliases/published?after=a%40daemon.satspath.com',
    expect.objectContaining({ credentials: 'omit' }),
  )
})

it('follows founder pages before the public directory even when the domain transition sorts backwards', async () => {
  const first = 'z@satspath.com'
  const second = 'a@daemon.satspath.com'
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ routes: [{ alias: first, digest: 'other' }], after: first }))
    .mockResolvedValueOnce(Response.json({ routes: [{ alias: second, digest: 'other' }], after: second }))
    .mockResolvedValueOnce(Response.json({ routes: [{ alias, digest }] }))
  vi.stubGlobal('fetch', request)
  vi.mocked(resolveDisplayAlias).mockResolvedValue(proof())
  const { result } = renderHook(() => useReceiveAliases(address, 'bitcoin'))
  await waitFor(() => expect(result.current.aliases).toEqual([alias]))
  expect(request).toHaveBeenCalledTimes(3)
})

it('exposes management candidates separately from verified aliases when Ark TXT is inactive, even if a sibling verifies', async () => {
  const sibling = 'bob@daemon.satspath.com'
  vi.stubGlobal(
    'fetch',
    list([
      { alias, digest },
      { alias: sibling, digest },
    ]),
  )
  vi.mocked(resolveDisplayAlias).mockImplementation(async (name) =>
    name === sibling ? { alias: sibling, address, expiresAt: Math.floor(Date.now() / 1000) + 300 } : null,
  )
  const { result, rerender } = renderHook((addr: string) => useReceiveAliases(addr, 'bitcoin'), {
    initialProps: address,
  })
  await waitFor(() => expect(result.current.aliases).toEqual([sibling]))
  expect(result.current.pending).toBe(false)
  expect(result.current.pendingNames).toEqual([alias])
  expect(result.current.managementCandidates).toEqual([alias, sibling])

  // Switching away clears management candidates immediately.
  rerender('')
  expect(result.current.aliases).toEqual([])
  expect(result.current.managementCandidates).toEqual([])
})

it('keeps directory matches as management candidates only when Ark TXT is missing and never marks them verified', async () => {
  vi.mocked(resolveDisplayAlias).mockRejectedValueOnce({ code: 'NoPaymentInstruction' })
  const { result } = renderHook(() => useReceiveAliases(address, 'bitcoin'))
  await waitFor(() => expect(result.current.issue).toBe('NoPaymentInstruction'))
  expect(result.current.aliases).toEqual([])
  expect(result.current.pending).toBe(true)
  expect(result.current.managementCandidates).toEqual([alias])
})

it('keeps a single arkDisabled alias only in managementCandidates without DNS checks, errors, or history labels', async () => {
  const fetchMock = vi.fn(async () => Response.json({ routes: [{ alias, digest, arkDisabled: true }] }))
  vi.stubGlobal('fetch', fetchMock)

  const { result } = renderHook(() => useReceiveAliases(address, 'bitcoin'))
  await waitFor(() => expect(result.current.checkingDirectory).toBe(false))
  expect(result.current).toMatchObject({
    aliases: [],
    pending: false,
    pendingNames: [],
    managementCandidates: [alias],
    arkDisabledAliases: [alias],
  })
  expect(result.current.issue).toBeUndefined()
  expect(resolveDisplayAlias).not.toHaveBeenCalled()

  // History must never resolve or label an arkDisabled alias even if residual TXT exists.
  const legacy = { type: 'sent', destination: address } as Tx
  const history = renderHook(() => useHistoryAliases([legacy], 'bitcoin'))
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  expect(history.result.current(legacy)).toEqual([])
  expect(resolveDisplayAlias).not.toHaveBeenCalled()
})

it('handles mixed active and arkDisabled siblings without verifying or reporting pending/errors for the disabled one', async () => {
  const disabled = 'off@daemon.satspath.com'
  const fetchMock = vi.fn(async () =>
    Response.json({
      routes: [
        { alias, digest },
        { alias: disabled, digest, arkDisabled: true },
      ],
    }),
  )
  vi.stubGlobal('fetch', fetchMock)
  vi.mocked(resolveDisplayAlias).mockRejectedValueOnce({ code: 'DnsUnavailable' })

  const { result } = renderHook(() => useReceiveAliases(address, 'bitcoin'))
  await waitFor(() => expect(result.current.issue).toBe('DnsUnavailable'))
  expect(result.current.aliases).toEqual([])
  expect(result.current.pendingNames).toEqual([alias])
  expect(result.current.managementCandidates).toEqual([alias, disabled])
  expect(result.current.arkDisabledAliases).toEqual([disabled])
  expect(resolveDisplayAlias).toHaveBeenCalledTimes(1)
  expect(resolveDisplayAlias).toHaveBeenCalledWith(alias, expect.any(Function), true)

  // On refresh after reactivation, both aliases are verified.
  fetchMock.mockResolvedValueOnce(
    Response.json({
      routes: [
        { alias, digest },
        { alias: disabled, digest },
      ],
    }),
  )
  vi.mocked(resolveDisplayAlias)
    .mockResolvedValueOnce(proof())
    .mockResolvedValueOnce({ alias: disabled, address, expiresAt: Math.floor(Date.now() / 1000) + 300 })
  act(() => {
    result.current.refresh?.()
  })
  await waitFor(() => expect(result.current.aliases).toEqual([alias, disabled]))
  expect(result.current.managementCandidates).toEqual([alias, disabled])
  expect(result.current.arkDisabledAliases).toEqual([])
})

it('rejects malformed non-boolean arkDisabled values from the directory', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ routes: [{ alias, digest, arkDisabled: 'yes' }] })),
  )
  const { result } = renderHook(() => useReceiveAliases(address, 'bitcoin'))
  await waitFor(() => expect(result.current.checkingDirectory).toBe(false))
  expect(result.current).toMatchObject({ aliases: [], managementCandidates: [] })
  expect(resolveDisplayAlias).not.toHaveBeenCalled()
})

it('keeps the management refresh callback reference stable across rerenders with the same inputs', async () => {
  const { result, rerender } = renderHook(
    ({ addr, net }: { addr: string; net: string }) => useReceiveAliases(addr, net),
    { initialProps: { addr: address, net: 'bitcoin' } },
  )
  const initialRefresh = result.current.refresh
  expect(typeof initialRefresh).toBe('function')
  await waitFor(() => expect(result.current.aliases).toEqual([alias]))
  expect(result.current.refresh).toBe(initialRefresh)

  rerender({ addr: address, net: 'bitcoin' })
  expect(result.current.refresh).toBe(initialRefresh)
  expect(fetch).toHaveBeenCalledTimes(1)

  act(() => {
    result.current.refresh?.()
  })
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
  expect(result.current.refresh).toBe(initialRefresh)
})

it('recovers both daemon aliases after a partial lookup without trusting directory matches', async () => {
  const names = ['alice@satspath.com', 'bob@satspath.com', 'eve@satspath.com', alias, 'bob@daemon.satspath.com']
  vi.stubGlobal('fetch', list(names.map((alias) => ({ alias, digest }))))
  let available = false
  vi.mocked(resolveDisplayAlias).mockImplementation(async (name) => {
    if (!available && name.endsWith('@daemon.satspath.com')) throw { code: 'DnsUnavailable' }
    return { ...proof(), alias: name }
  })
  const { result } = renderHook(() => useReceiveAliases(address, 'bitcoin'))
  await waitFor(() => expect(result.current.issue).toBe('DnsUnavailable'))
  expect(result.current.aliases).toEqual(names.slice(0, 3))
  available = true
  act(() => result.current.retry())
  await waitFor(() => expect(result.current.aliases).toEqual(names))
  expect(result.current.issue).toBeUndefined()
})

it('retains only the pending name when the same wallet loses directory connectivity', async () => {
  const { result, rerender } = renderHook((addr: string) => useReceiveAliases(addr, 'bitcoin'), {
    initialProps: address,
  })
  await waitFor(() => expect(result.current.aliases).toEqual([alias]))
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
  act(() => result.current.retry())
  await waitFor(() => expect(result.current.issue).toBe('Directory'))
  expect(result.current).toMatchObject({ aliases: [], pendingNames: [alias], managementCandidates: [] })
  rerender('')
  expect(result.current.pendingNames).toEqual([])
})
