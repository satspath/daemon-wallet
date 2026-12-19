import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Advanced from '../../../screens/Settings/Advanced'
import { DevModeContext } from '../../../providers/devMode'
import { OperatorContext } from '../../../providers/operator'
import { OptionsContext } from '../../../providers/options'
import { WalletContext } from '../../../providers/wallet'
import { mockOperatorContextValue, mockOptionsContextValue, mockWalletContextValue } from '../mocks'

function renderAdvanced(devMode: boolean, network = '', walletPubkey?: string) {
  return render(
    <DevModeContext.Provider value={{ devMode, handleTap: () => {} }}>
      <OperatorContext.Provider
        value={
          {
            ...mockOperatorContextValue,
            operatorInfo: { ...mockOperatorContextValue.operatorInfo, network },
          } as never
        }
      >
        <WalletContext.Provider
          value={
            {
              ...mockWalletContextValue,
              wallet: { ...mockWalletContextValue.wallet, ...(walletPubkey ? { pubkey: walletPubkey } : {}) },
            } as never
          }
        >
          <OptionsContext.Provider value={mockOptionsContextValue as any}>
            <Advanced />
          </OptionsContext.Provider>
        </WalletContext.Provider>
      </OperatorContext.Provider>
    </DevModeContext.Provider>,
  )
}

beforeEach(() => {
  localStorage.clear()
  vi.stubEnv('VITE_LNURL_SERVER', '')
})

afterEach(() => {
  localStorage.clear()
  vi.unstubAllEnvs()
})

describe('Advanced screen', () => {
  it('does not show Contracts when dev mode is off', () => {
    renderAdvanced(false)
    expect(screen.getByText('Arkade Mint')).toBeInTheDocument()
    expect(screen.queryByText('Contracts')).not.toBeInTheDocument()
  })

  it('shows Contracts when dev mode is on', () => {
    renderAdvanced(true)
    expect(screen.getByText('Contracts')).toBeInTheDocument()
  })

  it('shows Lightning address opt-in on explicit Bitcoin mainnet without a custom env server', () => {
    renderAdvanced(false, 'bitcoin')
    expect(screen.getByText('Lightning address')).toBeInTheDocument()
  })

  it.each(['testnet', 'mutinynet', 'signet', 'regtest', '', 'mainnet', 'unknown'])(
    'hides Lightning address on %j when no custom env server is configured',
    (network) => {
      renderAdvanced(false, network)
      expect(screen.queryByText('Lightning address')).not.toBeInTheDocument()
    },
  )

  it('shows Lightning address when VITE_LNURL_SERVER is explicitly configured', () => {
    vi.stubEnv('VITE_LNURL_SERVER', 'https://lnurl.test')
    renderAdvanced(false, 'testnet')
    expect(screen.getByText('Lightning address')).toBeInTheDocument()
  })

  it('does not fall back to the public opt-in when VITE_LNURL_SERVER is invalid', () => {
    vi.stubEnv('VITE_LNURL_SERVER', 'not-a-valid-url')
    renderAdvanced(false, 'bitcoin')
    expect(screen.queryByText('Lightning address')).not.toBeInTheDocument()
  })
})
