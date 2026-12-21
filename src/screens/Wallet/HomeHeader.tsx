import { ThemeButton } from '../../components/mobile/HomeParts'
import { Themes } from '../../lib/types'
import { BackupContext } from '../../providers/backup'
import { ConfigContext } from '../../providers/config'
import { useTranslation } from '../../providers/language'
import { useIsMobile } from '../../hooks/use-mobile'
import { forwardRef, useContext } from 'react'
import LogoIcon from '../../icons/Logo'
import { PrivacyAmount, maskedFiat } from '../../components/PrivacyAmount'
import './home-en-registro.css'

interface HomeHeaderProps {
  balance?: string
  balanceProgress?: number
  balanceUnit?: string
  logoVisible?: boolean
  maskedBalance?: string
}

/**
 * Compact mobile home header. Navigation lives in the mobile dock and desktop top masthead.
 */
const HomeHeader = forwardRef<HTMLDivElement, HomeHeaderProps>(function HomeHeader(
  { balance, balanceProgress = 0, balanceUnit, logoVisible = true, maskedBalance = maskedFiat() },
  ref,
) {
  const mobile = useIsMobile()
  const { t } = useTranslation()
  const { effectiveTheme, config } = useContext(ConfigContext)
  const { backupAndUpdateConfig } = useContext(BackupContext)
  const dark = effectiveTheme === Themes.Dark
  const clampedBalanceProgress = Math.max(0, Math.min(1, balanceProgress))
  const wordmarkOpacity = Math.max(0, 1 - clampedBalanceProgress * 2.2)

  return (
    <header className='home-header dw-home-header'>
      <div className='dw-home-header__bar'>
        <div className='dw-home-header__brand'>
          <div
            ref={ref}
            className='home-header__mobile-brand dw-home-header__mark'
            style={{ visibility: logoVisible ? 'visible' : 'hidden' }}
          >
            <LogoIcon small />
          </div>
          <div
            className='dw-home-header__wordmark'
            style={{ opacity: wordmarkOpacity }}
            aria-hidden={clampedBalanceProgress > 0.4}
          >
            <span className='dw-home-header__name'>Daemon Wallet</span>
            <span className='dw-home-header__sub'>SatsPath</span>
          </div>
        </div>
        {mobile && clampedBalanceProgress < 0.2 ? (
          <ThemeButton
            dark={dark}
            label={t(dark ? 'mobile.light' : 'mobile.dark')}
            onClick={() => backupAndUpdateConfig({ ...config, theme: dark ? Themes.Light : Themes.Dark })}
          />
        ) : null}
        {balance ? (
          <div
            className='dw-home-header__sticky-balance'
            aria-hidden={clampedBalanceProgress < 0.5}
            data-testid='sticky-balance'
          >
            <div
              className='dw-home-header__sticky-inner'
              style={{
                opacity: clampedBalanceProgress,
                transform: `translate3d(0, ${8 * (1 - clampedBalanceProgress)}px, 0) scale(${0.95 + 0.05 * clampedBalanceProgress})`,
                transformOrigin: 'right center',
                willChange: clampedBalanceProgress > 0 && clampedBalanceProgress < 1 ? 'transform, opacity' : 'auto',
              }}
            >
              <PrivacyAmount className='dw-home-header__sticky-amount' masked={maskedBalance}>
                {balance}
              </PrivacyAmount>
              {balanceUnit ? <span className='dw-home-header__sticky-unit'>{balanceUnit}</span> : null}
            </div>
          </div>
        ) : null}
      </div>
    </header>
  )
})

export default HomeHeader
