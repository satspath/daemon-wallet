import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { it, expect, vi } from 'vitest'
import type { ServiceWorkerWallet } from '@arkade-os/sdk'
import IdentityDevices from '@/components/IdentityDevices'
import { identityDevices } from '@/lib/walletAliasPasskey'
vi.mock('@/lib/walletAliasPasskey', () => ({ identityDevices: vi.fn() }))
it('separates alias permissions from removing a credential everywhere', async () => {
  const access = { wallet: {} as ServiceWorkerWallet, valid: () => true, ark: 'test', delay: 144n }
  const aliases = ['sample@satspath.com', 'sample@daemon.satspath.com']
  const device = { label: 'Phone', mode: 'view' as const, version: 'v1', id: 'a' }
  const call = vi
    .mocked(identityDevices)
    .mockResolvedValueOnce([device])
    .mockResolvedValueOnce([{ ...device, mode: 'edit', version: 'v2' }])
    .mockResolvedValueOnce([{ ...device, mode: 'off', version: 'v2' }])
    .mockResolvedValueOnce([])
  render(<IdentityDevices aliases={aliases} access={access} transfer={vi.fn()} />)
  fireEvent.click(screen.getByText('My passkeys'))
  fireEvent.click(await screen.findByText('Allow destination changes'))
  expect(call).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByText('Allow destination changes'))
  await screen.findByText('Can edit')
  expect(call.mock.calls[1].slice(0, 2)).toEqual([aliases[0], { id: 'a', op: 'edit', version: 'v1' }])
  fireEvent.change(screen.getByLabelText('Selected alias'), { target: { value: aliases[1] } })
  await screen.findByText('No access')
  fireEvent.click(screen.getByLabelText('Remove passkey Phone'))
  expect(call).toHaveBeenCalledTimes(3)
  fireEvent.click(screen.getByText('Remove passkey'))
  await waitFor(() => expect(screen.queryByText('Phone')).toBeNull())
  expect(call.mock.calls[3].slice(0, 2)).toEqual([aliases[1], { id: 'a', op: 'remove', version: 'v2' }])
})
