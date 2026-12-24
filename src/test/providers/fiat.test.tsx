import { act, render, screen } from '@testing-library/react'
import { useContext } from 'react'
import { expect, it, vi } from 'vitest'
import { getPriceFeed } from '../../lib/fiat'
import { Currencies, Themes } from '../../lib/types'
import { ConfigContext } from '../../providers/config'
import { FiatProvider } from '../../providers/fiat'

vi.mock('../../lib/fiat', async (original) => ({
  ...(await original<typeof import('../../lib/fiat')>()),
  getPriceFeed: vi.fn(),
}))

it('keeps the latest theme when a pending price request falls back to BTC', async () => {
  let finish!: () => void
  const response = new Promise<undefined>((resolve) => {
    finish = () => resolve(undefined)
  })
  vi.mocked(getPriceFeed).mockReturnValue(response)
  const updateConfig = vi.fn()

  function App({ theme }: { theme: Themes }) {
    const context = useContext(ConfigContext)
    const config = { ...context.config, theme, currency: Currencies.EUR }
    return (
      <ConfigContext.Provider value={{ ...context, config, updateConfig }}>
        <FiatProvider>
          <span>{theme}</span>
        </FiatProvider>
      </ConfigContext.Provider>
    )
  }

  const { rerender } = render(<App theme={Themes.Auto} />)
  rerender(<App theme={Themes.Dark} />)
  expect(screen.getByText(Themes.Dark)).toBeInTheDocument()
  await act(async () => {
    finish()
    await response
  })
  expect(updateConfig).toHaveBeenCalledWith(
    expect.objectContaining({ currency: Currencies.BTC, theme: Themes.Dark }),
    false,
  )
})
