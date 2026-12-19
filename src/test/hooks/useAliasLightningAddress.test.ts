import { bech32 } from '@scure/base'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useAliasLightningAddress } from '../../hooks/useAliasLightningAddress'

const alias = 'alice@daemon.satspath.com'
const url = 'https://arkade.money/lnurl/' + 'c'.repeat(32)
const lnurl: string = bech32.encode('lnurl', bech32.toWords(new TextEncoder().encode(url)), 200)
const provider = 'alice@arkade.money'
afterEach(() => vi.unstubAllGlobals())

it('offers a unified name only for an exact verified callback and clears it on receiver changes', async () => {
  const response = Promise.withResolvers<Response>()
  vi.stubGlobal(
    'fetch',
    vi.fn(() => response.promise),
  )
  const { result, rerender } = renderHook((link: string) => useAliasLightningAddress(alias, link, provider), {
    initialProps: lnurl,
  })
  expect(result.current).toBe('')
  expect(fetch).toHaveBeenCalledWith(
    'https://daemon.satspath.com/.well-known/lnurlp/alice',
    expect.objectContaining({ credentials: 'omit', redirect: 'error', cache: 'no-store' }),
  )
  response.resolve(Response.json({ tag: 'payRequest', callback: url + '/callback' }))
  await waitFor(() => expect(result.current).toBe(alias))
  rerender('')
  expect(result.current).toBe('')
})

it('keeps a mismatched provider name hidden and preserves the default for an unlisted wallet', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ tag: 'payRequest', callback: url + '/other' })),
  )
  const { result, rerender } = renderHook((name: string) => useAliasLightningAddress(name, lnurl, provider), {
    initialProps: alias,
  })
  await act(async () => {})
  expect(result.current).toBe('')
  rerender('')
  expect(result.current).toBe(provider)
})

it('requests only the exact root name for a verified founder', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ tag: 'payRequest', callback: url + '/callback' })),
  )
  const { result, rerender } = renderHook((name: string) => useAliasLightningAddress(name, lnurl, provider), {
    initialProps: 'alice@satspath.com',
  })
  await waitFor(() => expect(result.current).toBe('alice@satspath.com'))
  expect(fetch).toHaveBeenCalledWith('https://satspath.com/.well-known/lnurlp/alice', expect.anything())
  rerender('alice@satspath.com.example.org')
  expect(result.current).toBe('')
  expect(fetch).toHaveBeenCalledTimes(1)
})
