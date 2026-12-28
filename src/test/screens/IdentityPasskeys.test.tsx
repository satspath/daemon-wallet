import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ServiceWorkerWallet } from '@arkade-os/sdk'
import { afterEach, expect, it, vi } from 'vitest'
import IdentityPasskeys from '@/components/IdentityPasskeys'
import { walletPasskey } from '@/lib/walletAliasPasskey'
import { endSession, storeSession, walletAliasSession, readAliasSession, updateAliasRoutes } from '@/lib/aliasControl'
import { NavigationContext, Pages } from '@/providers/navigation'
import { mockNavigationContextValue } from './mocks'

vi.mock('@/lib/walletAliasPasskey', () => ({ walletPasskey: vi.fn() }))
const wallet = {} as ServiceWorkerWallet
const access = { wallet, ark: 'test-address', delay: 144n, valid: () => true }
const alias = 'sample@satspath.com'
afterEach(() => {
  endSession(wallet)
  vi.clearAllMocks()
})

it('creates an independent alias from Settings and only links a wallet alias on explicit request', async () => {
  const navigate = vi.fn()
  vi.mocked(walletPasskey)
    .mockResolvedValueOnce({ linked: false })
    .mockResolvedValueOnce({ linked: true, version: 'one' })
    .mockResolvedValueOnce({ linked: true, canEdit: true, version: 'two' })
    .mockResolvedValueOnce({ linked: true, version: 'three' })
    .mockResolvedValueOnce({ linked: false })
  render(
    <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
      <IdentityPasskeys {...access} />
      <IdentityPasskeys {...access} alias={alias} />
    </NavigationContext.Provider>,
  )
  fireEvent.click(screen.getByText('Create alias'))
  expect(navigate).toHaveBeenCalledWith(Pages.AliasCreate)
  expect(walletPasskey).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('Single-alias passkey'))
  fireEvent.click(await screen.findByText('Add passkey'))
  fireEvent.click(await screen.findByText('Allow destination changes'))
  expect(vi.mocked(walletPasskey).mock.calls[2][3]).toBe('one')
  fireEvent.click(await screen.findByText('Revoke editing'))
  expect(vi.mocked(walletPasskey).mock.calls[3][3]).toBe('two')
  fireEvent.click(await screen.findByText('Unlink passkey'))
  expect(walletPasskey).toHaveBeenCalledTimes(4)
  fireEvent.click(await screen.findByText('Confirm unlink'))
  await waitFor(() => expect(screen.getByText('Add passkey')).toBeVisible())
  expect(vi.mocked(walletPasskey).mock.calls.map(([name, op]) => [name, op])).toEqual([
    [alias, 'status'],
    [alias, 'link'],
    [alias, 'grant'],
    [alias, 'revoke'],
    [alias, 'unlink'],
  ])
})

it('keeps wallet-linked sessions read-only and isolated from standalone and other wallets', async () => {
  const session = {
    alias,
    name: 'sample',
    domain: 'satspath.com',
    rpId: 'daemon.satspath.com',
    revision: 0,
    credentialId: crypto.randomUUID(),
    addressIndex: 0,
    routes: {},
    walletRails: { ark: true, lightning: false, onchain: true },
  }
  const before = readAliasSession()
  storeSession(session, wallet)
  expect(walletAliasSession(wallet)).toBe(session)
  expect(walletAliasSession({})).toBeUndefined()
  expect(readAliasSession()).toEqual(before)
  await expect(updateAliasRoutes(session, {}, wallet)).rejects.toMatchObject({ code: 'forbidden' })
  endSession(wallet)
  expect(walletAliasSession(wallet)).toBeUndefined()
})

it('does not sign anything after a wallet change', () => {
  render(<IdentityPasskeys {...access} alias={alias} valid={() => false} />)
  fireEvent.click(screen.getByText('Single-alias passkey'))
  expect(walletPasskey).not.toHaveBeenCalled()
})
