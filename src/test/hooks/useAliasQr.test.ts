import { renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useAliasQr } from '../../hooks/useAliasQr'
import * as api from '../../lib/aliasRails'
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
  const { result, rerender } = renderHook((addr: string) => useAliasQr(alias, addr, 'bitcoin'), {
    initialProps: 'wallet-a',
  })
  await waitFor(() => expect(result.current?.state).toEqual(state))
  rerender('wallet-b')
  expect(result.current?.state).toBeUndefined()
  await waitFor(() => expect(result.current).toBeDefined())
  expect(result.current?.state).toBeUndefined()
  fetch.mockResolvedValue({ ok: true, state: { ...state, pending: true } })
  rerender('wallet-a')
  await waitFor(() => expect(result.current).toBeDefined())
  expect(result.current?.state).toBeUndefined()
})
