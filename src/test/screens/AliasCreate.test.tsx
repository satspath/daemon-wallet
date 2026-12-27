import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { NavigationContext, Pages } from '@/providers/navigation'
import { mockNavigationContextValue } from './mocks'
import AliasCreate from '@/screens/Alias/Create'
import { createAlias } from '@/lib/aliasControl'
import { translations } from '@/lib/i18n'
import { pilotArkAddress } from '../fixtures/satspath'

vi.mock('@/lib/aliasControl', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/aliasControl')>()),
  aliasServiceAvailable: () => true,
  checkAvailable: async () => true,
  checkNewDestinations: async () => undefined,
  createAlias: vi.fn(),
}))

it('opens the Founders shortcut on the root domain with a blank code and no submission', () => {
  render(
    <NavigationContext.Provider value={{ ...mockNavigationContextValue, screen: Pages.AliasFounders }}>
      <AliasCreate />
    </NavigationContext.Provider>,
  )
  expect(screen.getByRole('tab', { name: '@satspath.com' })).toHaveAttribute('aria-selected', 'true')
  expect(screen.getByLabelText(translations.en.ownAlias.foundersLabel)).toHaveValue('')
  expect(screen.getByTestId('alias-next')).toBeDisabled()
  expect(createAlias).not.toHaveBeenCalled()
})

it('submits only the current founders input value and clears it after switching domains', async () => {
  render(<AliasCreate />)
  const select = (domain: string) => fireEvent.click(screen.getByRole('tab', { name: '@' + domain }))
  const next = () => screen.getByTestId('alias-next')
  const field = () => screen.getByLabelText(translations.en.ownAlias.foundersLabel)
  select('satspath.com')
  fireEvent.change(field(), { target: { value: crypto.randomUUID() } })
  select('daemon.satspath.com')
  select('satspath.com')
  expect(field()).toHaveValue('')
  fireEvent.change(screen.getByTestId('alias-name'), { target: { value: 'sample' } })
  await screen.findByText('sample@satspath.com is available')
  expect(next()).toBeDisabled()
  const code = crypto.randomUUID()
  fireEvent.change(field(), { target: { value: code } })
  fireEvent.click(next())
  fireEvent.change(screen.getByTestId('alias-lightning'), { target: { value: 'sample@blink.sv' } })
  fireEvent.click(next())
  fireEvent.click(await screen.findByTestId('alias-claim'))
  await waitFor(() => expect(createAlias).toHaveBeenCalledWith(expect.objectContaining({ foundersCode: code })))
})

it('allows claiming an alias with only an Ark address and rejects invalid Ark input', async () => {
  vi.mocked(createAlias).mockClear()
  render(<AliasCreate />)
  fireEvent.change(screen.getByTestId('alias-name'), { target: { value: 'arkuser' } })
  await screen.findByText('arkuser@daemon.satspath.com is available')
  fireEvent.click(screen.getByTestId('alias-next'))

  const arkInput = screen.getByRole('textbox', { name: translations.en.ownAlias.arkLabel })
  fireEvent.change(arkInput, { target: { value: 'not-an-ark-address' } })
  fireEvent.click(screen.getByTestId('alias-next'))
  expect(await screen.findByText(translations.en.ownAlias.errInvalidArk)).toBeInTheDocument()

  expect(arkInput).toHaveAttribute('aria-invalid', 'true')
  expect(arkInput).toHaveAccessibleDescription(translations.en.ownAlias.errInvalidArk)

  fireEvent.change(arkInput, { target: { value: pilotArkAddress } })
  expect(arkInput).not.toHaveAttribute('aria-invalid')
  expect(arkInput).not.toHaveAttribute('aria-describedby')
  fireEvent.click(screen.getByTestId('alias-next'))
  expect(await screen.findByText(pilotArkAddress)).toBeInTheDocument()
  fireEvent.click(screen.getByTestId('alias-claim'))
  await waitFor(() =>
    expect(createAlias).toHaveBeenCalledWith(
      expect.objectContaining({ routes: { ark: { address: pilotArkAddress } } }),
    ),
  )
})
