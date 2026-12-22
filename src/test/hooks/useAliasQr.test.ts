import { renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useAliasQr } from '../../hooks/useAliasQr'
import * as api from '../../lib/aliasRails'
import { SingleKey } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import * as profiles from '../../lib/aliasQr'
import { createHash } from 'node:crypto'

afterEach(() => {
  vi.restoreAllMocks()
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
    .mockResolvedValue({ identity: pubkey, author: 'a'.repeat(64), expiresAt: Date.now() / 1000 + 120 })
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
  fetch.mockResolvedValueOnce({ ok: true, state }).mockResolvedValueOnce({ ok: true, state: { ...state, revision: 3 } })
  rerender('wallet-a')
  await waitFor(() => expect(result.current).toBeDefined())
  expect(result.current?.state).toBeUndefined()
  rerender('wallet-b')
  await waitFor(() => expect(result.current).toBeDefined())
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
    identity: pubkey,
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
