import { MouseEvent, ReactNode, useContext } from 'react'
import { ConfigContext } from '../providers/config'
import { BackupContext } from '../providers/backup'
import { hapticLight } from '../lib/haptics'
import { cn } from '../lib/utils'
import { useTranslation } from '../providers/language'

interface PrivacyAmountProps {
  children: ReactNode
  className?: string
  interactive?: boolean
  masked: ReactNode
  testId?: string
}

export function PrivacyAmount({ children, className, interactive = false, masked, testId }: PrivacyAmountProps) {
  const { t } = useTranslation()
  const { config } = useContext(ConfigContext)
  const { backupAndUpdateConfig } = useContext(BackupContext)
  const visible = config.showBalance

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    hapticLight()
    backupAndUpdateConfig({ ...config, showBalance: !visible })
  }

  // Replace the amount immediately. An exit animation would leave it readable after masking.
  const value = (
    <span className={cn('privacy-amount__value', visible && 'privacy-amount__value--visible')}>
      {visible ? children : masked}
    </span>
  )

  if (!interactive) {
    return (
      <span className={cn('privacy-amount', className)} data-testid={testId}>
        {value}
      </span>
    )
  }

  return (
    <button
      type='button'
      aria-label={visible ? t('components.hideBalances') : t('components.showBalances')}
      aria-pressed={visible}
      className={cn('privacy-amount privacy-amount--interactive', className)}
      data-testid={testId}
      onClick={handleClick}
      style={{ WebkitTapHighlightColor: 'transparent' }}
    >
      {value}
    </button>
  )
}

export function maskedFiat(symbol = '$') {
  return `${symbol}••••`
}
