import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import AliasCreate from '@/screens/Alias/Create'
import { createAlias } from '@/lib/aliasControl'
import { translations } from '@/lib/i18n'

vi.mock('@/lib/aliasControl', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/aliasControl')>()),
  aliasServiceAvailable: () => true,
  checkAvailable: async () => true,
  createAlias: vi.fn(),
}))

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
  fireEvent.click(screen.getByTestId('alias-claim'))
  await waitFor(() => expect(createAlias).toHaveBeenCalledWith(expect.objectContaining({ foundersCode: code })))
})
