import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { saveContacts } from '../../../lib/contacts'
import { FlowContext, emptySendInfo } from '../../../providers/flow'
import DesktopWalletShell from '../../../components/DesktopWalletShell'
import Wallet from '../../../screens/Wallet/Index'
import { NavigationContext, Pages } from '../../../providers/navigation'
import {
  mockFlowContextValue,
  mockOperatorContextValue,
  mockConfigContextValue,
  mockNavigationContextValue,
  mockWalletContextValue,
} from '../mocks'
import { ConfigContext } from '../../../providers/config'
import { WalletContext } from '../../../providers/wallet'
import { SwapsContext } from '../../../providers/swaps'
import { AssetsContext } from '../../../providers/assets'
import { OperatorContext } from '../../../providers/operator'
import { MUTINYNET_USDT_ASSET_ID } from '../../../lib/accountAssets'

describe('Wallet screen', () => {
  it('prefills only the recipient for mobile quick sends and prevents sending offline', async () => {
    const navigate = vi.fn()
    const setSendInfo = vi.fn()
    vi.stubGlobal('innerWidth', 390)
    try {
      saveContacts([
        { name: 'Alice', address: 'alice@demo.invalid', lastSentAt: 0, sendCount: 0 },
        { name: 'Bob', address: 'bob@demo.invalid', favorite: true, lastSentAt: 0, sendCount: 0 },
      ])
      const home = (offline: boolean) => (
        <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
          <FlowContext.Provider value={{ ...mockFlowContextValue, setSendInfo }}>
            <OperatorContext.Provider
              value={{
                ...mockOperatorContextValue,
                operatorInfo: { ...mockOperatorContextValue.operatorInfo, unreachable: offline },
              }}
            >
              <Wallet />
            </OperatorContext.Provider>
          </FlowContext.Provider>
        </NavigationContext.Provider>
      )
      const { rerender } = render(home(true))
      const bob = () => screen.getByRole('button', { name: /Bob · bob@demo.invalid/ })
      expect(bob()).toBeDisabled()
      expect(screen.getByTestId('home-action-send')).toBeDisabled()
      expect(navigate).not.toHaveBeenCalled()
      rerender(home(false))
      expect(screen.getAllByRole('button', { name: /@demo.invalid/ })[0]).toBe(bob())
      await userEvent.click(bob())
      expect(setSendInfo).toHaveBeenCalledWith({ ...emptySendInfo, recipient: 'bob@demo.invalid' })
      expect(navigate).toHaveBeenCalledTimes(1)
      expect(navigate).toHaveBeenCalledWith(Pages.SendForm)
    } finally {
      vi.unstubAllGlobals()
      localStorage.removeItem('contacts')
      localStorage.removeItem('contacts.split.v1')
    }
  })

  it('renders the wallet screen with the correct elements', async () => {
    const user = userEvent.setup()
    const navigate = vi.fn()

    render(
      <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
        <SwapsContext.Provider value={{ swapAvailable: true, swaps: [] } as any}>
          <DesktopWalletShell page={Pages.Wallet} logoVisible />
          <Wallet />
        </SwapsContext.Provider>
      </NavigationContext.Provider>,
    )
    expect(screen.getAllByText('$0.00').length).toBeGreaterThan(0)
    expect(screen.getByText('Send')).toBeInTheDocument()
    expect(screen.getByText('Receive')).toBeInTheDocument()
    expect(screen.getByTestId('home-action-swap')).toBeEnabled()
    await user.click(screen.getByTestId('home-action-swap'))
    expect(navigate).toHaveBeenCalledWith(Pages.WalletSwap)
    expect(screen.getByText('Accounts')).toBeInTheDocument()
    expect(screen.getByText('Bitcoin')).toBeInTheDocument()
    expect(screen.getByText('Recent activity')).toBeInTheDocument()
    expect(screen.getByTestId('alias-panel')).toBeInTheDocument()
    expect(screen.queryByTestId('upsell-buy-sell')).not.toBeInTheDocument()
    expect(screen.queryByText('Do more with your money')).not.toBeInTheDocument()
    expect(screen.queryByText(/Buy or sell bitcoin/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/SEPA/i)).not.toBeInTheDocument()
    expect(screen.queryByText('Borrow against your bitcoin')).not.toBeInTheDocument()
    const primaryNav = screen.getByRole('navigation', { name: 'Primary navigation' })
    await user.click(within(primaryNav).getByRole('button', { name: 'Activity' }))
    expect(navigate).toHaveBeenCalledWith(Pages.Activity)

    await user.click(within(primaryNav).getByRole('button', { name: 'Settings' }))
    expect(navigate).toHaveBeenCalledWith(Pages.Settings)
  })

  it('does not use swap history to enter an unavailable swap composer', async () => {
    const navigate = vi.fn()

    render(
      <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
        <SwapsContext.Provider value={{ swapAvailable: false, swaps: [{ id: 'pending-swap' }] } as any}>
          <Wallet />
        </SwapsContext.Provider>
      </NavigationContext.Provider>,
    )

    await userEvent.click(screen.getByTestId('home-action-swap'))

    expect(navigate).not.toHaveBeenCalledWith(Pages.WalletSwap)
    const sheet = screen.getByTestId('swap-coming-soon-sheet')
    expect(within(sheet).getByText(/Swaps are coming soon/i)).toBeInTheDocument()
    expect(within(sheet).getByText('swapspath-engine is coming soon.')).toBeInTheDocument()
    expect(sheet.querySelector('svg')).toHaveAttribute('fill', 'none')
  })

  it('shows the verified Mutinynet USDT asset as the USD account', () => {
    render(
      <OperatorContext.Provider
        value={
          {
            ...mockOperatorContextValue,
            operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'mutinynet' },
          } as any
        }
      >
        <AssetsContext.Provider value={{ isRegistered: (assetId) => assetId === MUTINYNET_USDT_ASSET_ID }}>
          <ConfigContext.Provider value={mockConfigContextValue as any}>
            <WalletContext.Provider
              value={
                {
                  ...mockWalletContextValue,
                  isVerifiedAsset: (assetId: string) => assetId === MUTINYNET_USDT_ASSET_ID,
                  assetBalances: [{ assetId: MUTINYNET_USDT_ASSET_ID, amount: BigInt(1_000) }],
                  assetMetadataCache: new Map([
                    [MUTINYNET_USDT_ASSET_ID, { metadata: { decimals: 2, name: 'Tether USD', ticker: 'USDT' } }],
                  ]),
                } as any
              }
            >
              <Wallet />
            </WalletContext.Provider>
          </ConfigContext.Provider>
        </AssetsContext.Provider>
      </OperatorContext.Provider>,
    )

    expect(screen.getByText('USD')).toBeInTheDocument()
    expect(screen.getByText('10.00 USD')).toBeInTheDocument()
    expect(screen.queryByText('USDT')).not.toBeInTheDocument()
  })

  it('keeps unverified assets off the home screen entirely', () => {
    const navigate = vi.fn()
    const assetId = 'custom-asset'

    render(
      <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
        <ConfigContext.Provider
          value={{
            ...mockConfigContextValue,
            config: { ...mockConfigContextValue.config, importedAssets: [assetId] },
          }}
        >
          <WalletContext.Provider
            value={
              {
                ...mockWalletContextValue,
                assetBalances: [{ assetId, amount: BigInt(1_000) }],
                assetMetadataCache: new Map([
                  [assetId, { metadata: { decimals: 2, name: 'Custom asset', ticker: 'TKN' } }],
                ]),
              } as any
            }
          >
            <Wallet />
          </WalletContext.Provider>
        </ConfigContext.Provider>
      </NavigationContext.Provider>,
    )

    expect(screen.queryByTestId(/^asset-row-TKN-/)).not.toBeInTheDocument()
    expect(screen.queryByTestId('asset-row-other-assets')).not.toBeInTheDocument()
    expect(navigate).not.toHaveBeenCalledWith(Pages.AppAssetDetail)
  })
})
