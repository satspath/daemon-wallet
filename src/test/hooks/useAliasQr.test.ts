import { renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useAliasQr } from '../../hooks/useAliasQr'
import * as api from '../../lib/aliasRails'
import { SingleKey } from '@arkade-os/sdk'
import { bech32, hex } from '@scure/base'
import * as profiles from '../../lib/aliasQr'
import { createHash } from 'node:crypto'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('binds even an external Lightning-only alias to its owner and hides stale, mismatched and pending routes', async () => {
  const alias = 'alice@satspath.com'
  const digest = createHash('sha256').update('wallet-a').digest('hex')
  const state = {
    alias,
    digest,
    revision: 2,
    pending: false,
    rails: { ark: false, onchain: false, lightning: true },
    lightningAddress: 'alice@blink.sv',
  }
  const fetch = vi.spyOn(api, 'fetchAliasRails').mockResolvedValue({ ok: true, state })
  const wallet = {
    identity: SingleKey.fromHex(hex.encode(crypto.getRandomValues(new Uint8Array(32)))),
    getAddress: async () => 'wallet-a',
    getBoardingAddress: async () => 'boarding-a',
  }
  const pubkey = hex.encode(await wallet.identity.compressedPublicKey())
  const verify = vi
    .spyOn(profiles, 'verifyAliasQrProfile')
    .mockResolvedValue({ author: 'a'.repeat(64), expiresAt: Date.now() / 1000 + 120 })
  const { result, rerender } = renderHook(
    (addr: string) => useAliasQr(alias, addr, 'bitcoin', wallet, pubkey, 'boarding-a'),
    {
      initialProps: 'wallet-a',
    },
  )
  await waitFor(() => expect(result.current?.state).toEqual(state))
  expect(verify).toHaveBeenCalledTimes(1)
  expect(result.current?.author).toEqual('a'.repeat(64))
  rerender('wallet-b')
  expect(result.current?.state).toBeUndefined()
  await waitFor(() => expect(result.current).toBeDefined())
  expect(result.current?.state).toBeUndefined()
  expect(verify).toHaveBeenCalledTimes(1)
  fetch.mockResolvedValue({ ok: true, state: { ...state, pending: true } })
  rerender('wallet-a')
  await waitFor(() => expect(result.current).toBeDefined())
  expect(result.current?.state).toBeUndefined()
})

it('invalidates an already verified QR immediately on wallet key or boarding address change', async () => {
  const alias = 'alice@satspath.com'
  const wallet = {
    identity: SingleKey.fromHex(hex.encode(crypto.getRandomValues(new Uint8Array(32)))),
    getAddress: async () => 'ark',
    getBoardingAddress: async () => 'btc',
  }
  const pubkey = hex.encode(await wallet.identity.compressedPublicKey())
  const state = {
    alias,
    digest: createHash('sha256').update('ark').digest('hex'),
    revision: 1,
    pending: false,
    rails: { ark: true, lightning: false, onchain: true },
  }
  vi.spyOn(api, 'fetchAliasRails').mockResolvedValue({ ok: true, state })
  vi.spyOn(profiles, 'verifyAliasQrProfile').mockResolvedValue({
    author: 'b'.repeat(64),
    expiresAt: Date.now() / 1000 + 300,
  })
  const { result, rerender } = renderHook(({ pk, btc }) => useAliasQr(alias, 'ark', 'bitcoin', wallet, pk, btc), {
    initialProps: { pk: pubkey, btc: 'btc' },
  })
  await waitFor(() => expect(result.current?.state).toEqual(state))
  rerender({ pk: (pubkey.startsWith('02') ? '03' : '02') + pubkey.slice(2), btc: 'btc' })
  expect(result.current?.state).toBeUndefined()
  await waitFor(() => expect(result.current).toBeDefined())
  expect(result.current?.state).toBeUndefined()
  rerender({ pk: pubkey, btc: 'other' })
  await waitFor(() => expect(result.current).toBeDefined())
  expect(result.current?.state).toBeUndefined()
})

it('binds manually chosen native Lightning to this receiver and keeps each alias author stable', async () => {
  const wallet = {
    identity: SingleKey.fromHex(hex.encode(crypto.getRandomValues(new Uint8Array(32)))),
    getAddress: async () => 'ark',
    getBoardingAddress: async () => 'btc',
  }
  const pubkey = hex.encode(await wallet.identity.compressedPublicKey())
  const alias = 'alice@satspath.com'
  const other = 'bob@daemon.satspath.com'
  const session = 'https://arkade.money/lnurl/' + 'a'.repeat(32)
  const link = (url: string) => bech32.encode('lnurl', bech32.toWords(new TextEncoder().encode(url)), 200)
  const lnurl = link(session)
  const fetch = vi.fn(async () => Response.json({ tag: 'payRequest', callback: session + '/callback' }))
  vi.stubGlobal('fetch', fetch)
  vi.spyOn(api, 'fetchAliasRails').mockImplementation(async (name) => ({
    ok: true,
    state: {
      alias: name,
      digest: createHash('sha256').update('ark').digest('hex'),
      revision: 1,
      pending: false,
      rails: { ark: false, lightning: true, onchain: false },
    },
  }))
  const signature = (author: string) => ({ author, expiresAt: Date.now() / 1000 + 120 })
  const verify = vi.spyOn(profiles, 'verifyAliasQrProfile').mockResolvedValue(signature('a'.repeat(64)))
  const { result, rerender } = renderHook(
    ({ name, receiver }) => useAliasQr(name, 'ark', 'bitcoin', wallet, pubkey, 'btc', 0, receiver),
    { initialProps: { name: alias, receiver: lnurl } },
  )
  await waitFor(() => expect(result.current?.author).toBe('a'.repeat(64)))
  rerender({ name: alias, receiver: link(session.replace(/a{32}$/, 'b'.repeat(32))) })
  expect(result.current).toBeUndefined()
  await waitFor(() => expect(result.current).toBeDefined())
  expect(result.current?.state).toBeUndefined()
  verify.mockResolvedValue(signature('b'.repeat(64)))
  rerender({ name: other, receiver: lnurl })
  await waitFor(() => expect(result.current?.author).toBe('b'.repeat(64)))
  expect(fetch).toHaveBeenLastCalledWith('https://daemon.satspath.com/.well-known/lnurlp/bob', expect.anything())
  rerender({ name: alias, receiver: lnurl })
  await waitFor(() => expect(result.current).toBeDefined())
  expect(result.current?.state).toBeUndefined()
})

it('drops an in-flight profile if the SDK changes signing keys without replacing the wallet', async () => {
  const alias = 'alice@satspath.com'
  const newIdentity = () => SingleKey.fromHex(hex.encode(crypto.getRandomValues(new Uint8Array(32))))
  const wallet = {
    identity: newIdentity(),
    getAddress: async () => 'ark',
    getBoardingAddress: async () => 'btc',
  }
  const pubkey = hex.encode(await wallet.identity.compressedPublicKey())
  vi.spyOn(api, 'fetchAliasRails').mockResolvedValue({
    ok: true,
    state: {
      alias,
      digest: createHash('sha256').update('ark').digest('hex'),
      revision: 1,
      pending: false,
      rails: { ark: true, lightning: false, onchain: true },
    },
  })
  const verify = vi.spyOn(profiles, 'verifyAliasQrProfile').mockImplementation(async () => {
    wallet.identity = newIdentity()
    return { author: 'b'.repeat(64), expiresAt: Date.now() / 1000 + 120 }
  })
  const { result } = renderHook(() => useAliasQr(alias, 'ark', 'bitcoin', wallet, pubkey, 'btc'))
  await waitFor(() => expect(result.current).toBeDefined())
  expect(verify).toHaveBeenCalledOnce()
  expect(result.current?.state).toBeUndefined()
  expect(result.current?.author).toBeUndefined()
})
