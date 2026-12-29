import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import AliasHome from '../../../screens/Alias/Home'
import { NavigationContext } from '../../../providers/navigation'
import { mockNavigationContextValue } from '../mocks'
import {
  AliasControlFailure,
  checkNewDestinations,
  saveAliasSession,
  updateAliasRoutes,
  type AliasSession,
} from '../../../lib/aliasControl'
import type { ExternalRoutes } from '../../../lib/externalAlias'
import { translations } from '@/lib/i18n'
import { mainnetArkDestination, pilotArkAddress } from '../../fixtures/satspath'

vi.mock('../../../lib/aliasControl', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/aliasControl')>()),
  checkNewDestinations: vi.fn(),
  updateAliasRoutes: vi.fn(),
}))

if (!window.PointerEvent) {
  Object.defineProperty(window, 'PointerEvent', { writable: true, configurable: true, value: MouseEvent })
}

const tr = translations.en.ownAlias
const ONCHAIN = { kind: 'address' as const, address: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu' }

const show = (routes: ExternalRoutes) => {
  const session: AliasSession = {
    alias: 'truja@satspath.com',
    name: 'truja',
    domain: 'satspath.com',
    credentialId: 'AAAA',
    rpId: 'localhost',
    revision: 1,
    routes,
    addressIndex: 0,
  }
  saveAliasSession(session)
  return render(
    <NavigationContext.Provider value={mockNavigationContextValue}>
      <AliasHome />
    </NavigationContext.Provider>,
  )
}

const qr = () => screen.queryByTestId('alias-qr')?.getAttribute('data-request')
const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } })

describe('Alias home', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.mocked(checkNewDestinations).mockReset().mockResolvedValue()
    vi.mocked(updateAliasRoutes)
      .mockReset()
      .mockImplementation(async (session, routes) => ({ ...session, routes, revision: session.revision + 1 }))
  })

  it('shows old and new destinations before signing, and the QR does not change', async () => {
    show({ lightning: { kind: 'address', address: 'one@blink.sv' } })
    const before = qr()
    expect(before).toMatch(/^lightning:LNURL1/)

    fireEvent.click(screen.getByText(tr.editRoutes))
    type('alias-lightning', 'two@blink.sv')
    fireEvent.click(screen.getByTestId('alias-review'))

    expect(await screen.findByTestId('alias-change-next')).toHaveTextContent('two@blink.sv')
    expect(screen.getByText('one@blink.sv')).toBeInTheDocument()
    expect(updateAliasRoutes).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('alias-publish'))
    await screen.findByText(tr.published)
    expect(vi.mocked(updateAliasRoutes).mock.calls[0][1]).toEqual({
      lightning: { kind: 'address', address: 'two@blink.sv' },
    })
    expect(qr()).toBe(before)
  })

  it('reviews a full Ark address and a separate Arkade Lightning address before signing', async () => {
    show({ onchain: ONCHAIN })
    fireEvent.click(screen.getByText(tr.editRoutes))
    type('alias-ark', mainnetArkDestination)
    type('alias-lightning', 'alice@arkade.money')
    fireEvent.click(screen.getByTestId('alias-review'))
    const preview = await screen.findByTestId('alias-change-next')
    expect(preview).toHaveTextContent(mainnetArkDestination)
    expect(preview).toHaveTextContent('alice@arkade.money')
    expect(updateAliasRoutes).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('alias-publish'))
    await screen.findByText(tr.published)
    expect(vi.mocked(updateAliasRoutes).mock.calls[0][1]).toEqual({
      onchain: ONCHAIN,
      ark: { address: mainnetArkDestination },
      lightning: { kind: 'address', address: 'alice@arkade.money' },
    })
  })

  it('does not reach confirmation when the provider rejects the destination', async () => {
    vi.mocked(checkNewDestinations).mockRejectedValue(new AliasControlFailure('lightning_unavailable'))
    show({ lightning: { kind: 'address', address: 'one@blink.sv' } })
    fireEvent.click(screen.getByText(tr.editRoutes))
    type('alias-lightning', 'typo@blink.sv')
    fireEvent.click(screen.getByTestId('alias-review'))
    expect(await screen.findByRole('alert')).toHaveTextContent(tr.errLightningUnavailable)
    expect(screen.queryByTestId('alias-publish')).not.toBeInTheDocument()
  })

  it('swaps the backup with the main destination and turns Lightning off', async () => {
    show({ onchain: ONCHAIN, lightning: { kind: 'address', address: 'one@blink.sv', fallback: 'two@blink.sv' } })
    fireEvent.click(screen.getByText(tr.editRoutes))
    fireEvent.click(screen.getByTestId('alias-lightning-swap'))
    fireEvent.click(screen.getByTestId('alias-lightning-enabled'))
    fireEvent.click(screen.getByTestId('alias-review'))
    fireEvent.click(await screen.findByTestId('alias-publish'))
    await waitFor(() => expect(updateAliasRoutes).toHaveBeenCalled())
    expect(vi.mocked(updateAliasRoutes).mock.calls[0][1]).toEqual({
      onchain: ONCHAIN,
      lightning: { kind: 'address', address: 'two@blink.sv', fallback: 'one@blink.sv', enabled: false },
    })
    await screen.findByText(tr.published)
    expect(qr()).toBe('bitcoin:' + ONCHAIN.address)
  })

  it('refuses a backup equal to the main destination', () => {
    show({ lightning: { kind: 'address', address: 'one@blink.sv' } })
    fireEvent.click(screen.getByText(tr.editRoutes))
    type('alias-lightning-fallback', 'ONE@blink.sv')
    fireEvent.click(screen.getByTestId('alias-review'))
    expect(screen.getByText(tr.errInvalidFallback)).toBeInTheDocument()
    expect(checkNewDestinations).not.toHaveBeenCalled()
  })

  it('offers a plain LNURL QR beside the unified one', () => {
    show({ onchain: ONCHAIN, lightning: { kind: 'address', address: 'one@blink.sv' } })
    expect(qr()).toMatch(/^bitcoin:.*lightning=LNURL1/)
    fireEvent.click(screen.getByRole('tab', { name: 'Lightning' }))
    expect(qr()).toMatch(/^lightning:LNURL1/)
  })

  it('keeps the Ark request usable alongside a separate Lightning request', () => {
    show({ ark: { address: pilotArkAddress }, lightning: { kind: 'address', address: 'one@blink.sv' } })
    expect(qr()).toBe('bitcoin:?ark=' + pilotArkAddress)
    fireEvent.click(screen.getByRole('tab', { name: 'Lightning' }))
    expect(qr()).toMatch(/^lightning:LNURL1/)
    fireEvent.click(screen.getByRole('tab', { name: 'Ark' }))
    expect(qr()).toBe('bitcoin:?ark=' + pilotArkAddress)
  })

  it('shows and updates an Ark route in the QR, ledger, and diff preview', async () => {
    show({ ark: { address: pilotArkAddress } })
    expect(screen.getByText(tr.shareArk)).toBeInTheDocument()
    expect(screen.queryByText(tr.payMe)).toBeNull()
    expect(qr()).toBe(`bitcoin:?ark=${pilotArkAddress}`)
    expect(screen.getByText(pilotArkAddress)).toBeInTheDocument()

    fireEvent.click(screen.getByText(tr.editRoutes))
    type('alias-ark', mainnetArkDestination)
    fireEvent.click(screen.getByTestId('alias-review'))

    expect(await screen.findByTestId('alias-change-next')).toHaveTextContent(mainnetArkDestination)
    expect(screen.getByText(pilotArkAddress)).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('alias-publish'))
    await screen.findByText(tr.published)
    expect(vi.mocked(updateAliasRoutes).mock.calls[0][1]).toEqual({
      ark: { address: mainnetArkDestination },
    })
    expect(qr()).toBe(`bitcoin:?ark=${mainnetArkDestination}`)
  })
})
