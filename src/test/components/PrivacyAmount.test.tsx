import { fireEvent, render, screen } from '@testing-library/react'
import { type ContextType } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { PrivacyAmount } from '../../components/PrivacyAmount'
import { BackupContext } from '../../providers/backup'
import { ConfigContext } from '../../providers/config'
import { mockConfigContextValue } from '../screens/mocks'

describe('PrivacyAmount', () => {
  it('removes the amount immediately when privacy mode is enabled', () => {
    const amount = (showBalance: boolean) => (
      <ConfigContext.Provider
        value={{ ...mockConfigContextValue, config: { ...mockConfigContextValue.config, showBalance } }}
      >
        <PrivacyAmount masked='••••'>$8.22</PrivacyAmount>
      </ConfigContext.Provider>
    )

    const { rerender } = render(amount(true))
    expect(screen.getByText('$8.22')).toBeInTheDocument()
    rerender(amount(false))
    expect(screen.queryByText('$8.22')).not.toBeInTheDocument()
    expect(screen.getByText('••••')).toBeInTheDocument()
  })

  it('updates the saved balance visibility preference when interactive', () => {
    const backupAndUpdateConfig = vi.fn()
    const backupContextValue: ContextType<typeof BackupContext> = {
      backupAndUpdateConfig,
      backupConfig: vi.fn(),
      backupContacts: vi.fn(),
      backupSolverCards: vi.fn(),
      fullBackup: vi.fn(),
      initialiseNostrBackup: vi.fn(),
      restore: vi.fn(),
      getCashRecords: vi.fn(() => []),
      backupCashRecords: vi.fn(),
    }

    render(
      <ConfigContext.Provider value={mockConfigContextValue}>
        <BackupContext.Provider value={backupContextValue}>
          <PrivacyAmount interactive masked='••••'>
            $8.22
          </PrivacyAmount>
        </BackupContext.Provider>
      </ConfigContext.Provider>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Hide balances' }))

    expect(backupAndUpdateConfig).toHaveBeenCalledWith({
      ...mockConfigContextValue.config,
      showBalance: false,
    })
  })
})
