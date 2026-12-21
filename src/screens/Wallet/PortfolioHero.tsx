import { BalanceCard } from '../../components/mobile/HomeParts'
import { useIsMobile } from '../../hooks/use-mobile'
import { forwardRef, useContext } from 'react'
import { usePortfolioBalanceDisplay } from '../../hooks/usePortfolioBalanceDisplay'
import { PrivacyAmount } from '../../components/PrivacyAmount'
import SignalField from '../../components/SignalField'
import { WalletContext } from '../../providers/wallet'
import { ConfigContext } from '../../providers/config'
import { BackupContext } from '@/providers/backup'
import { hapticLight } from '../../lib/haptics'
import { useTranslation } from '../../providers/language'
import './home-en-registro.css'

interface PortfolioHeroProps {
  collapseProgress?: number
}

function PrivacyToggleIcon({ visible }: { visible: boolean }) {
  if (visible) {
    return (
      <svg
        width='15'
        height='15'
        viewBox='0 0 24 24'
        fill='none'
        stroke='currentColor'
        strokeWidth='1.65'
        strokeLinecap='round'
        strokeLinejoin='round'
        aria-hidden='true'
      >
        <path d='M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12Z' />
        <circle cx='12' cy='12' r='3' />
      </svg>
    )
  }

  return (
    <svg
      width='15'
      height='15'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='1.65'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <path d='M4 4l16 16' />
      <path d='M10.58 10.58a2.99 2.99 0 0 0 4.24 4.24' />
      <path d='M9.88 5.08A10.7 10.7 0 0 1 12 4.88c6 0 9.5 7.12 9.5 7.12a16.8 16.8 0 0 1-3.16 4.19' />
      <path d='M6.61 6.61A16.5 16.5 0 0 0 2.5 12s3.5 6.5 9.5 6.5c1.54 0 2.97-.36 4.25-.96' />
    </svg>
  )
}

/**
 * Wide dark ink balance plate paired with SatsPath optical engraving art.
 * Left-aligned editorial Geist balance typography + explicit privacy toggle.
 */
const PortfolioHero = forwardRef<HTMLDivElement, PortfolioHeroProps>(function PortfolioHero(
  { collapseProgress = 0 },
  ref,
) {
  const { balance, maskedBalance, unit, secondaryBalance, secondaryUnit, maskedSecondary, showSecondary } =
    usePortfolioBalanceDisplay()
  const mobile = useIsMobile()
  const { syncing } = useContext(WalletContext)
  const { config } = useContext(ConfigContext)
  const { backupAndUpdateConfig } = useContext(BackupContext)
  const { t } = useTranslation()
  const clampedProgress = Math.max(0, Math.min(1, collapseProgress))
  const showBalance = config.showBalance
  const displayedLength = (showBalance ? balance : maskedBalance).length
  const balanceSizeClass =
    displayedLength > 20
      ? 'dw-hero-balance__amount dw-hero-balance__amount--xl'
      : displayedLength > 15
        ? 'dw-hero-balance__amount dw-hero-balance__amount--lg'
        : displayedLength > 11
          ? 'dw-hero-balance__amount dw-hero-balance__amount--md'
          : 'dw-hero-balance__amount'

  const handleTogglePrivacy = () => {
    hapticLight()
    backupAndUpdateConfig({ ...config, showBalance: !showBalance })
  }

  if (mobile)
    return (
      <BalanceCard
        ref={ref}
        title={t('mobile.balance')}
        amount={balance}
        unit={unit}
        visible={showBalance}
        secondary={showSecondary ? [secondaryBalance, secondaryUnit].filter(Boolean).join(' ') : undefined}
        toggleLabel={showBalance ? t('components.hideBalances') : t('components.showBalances')}
        toggle={handleTogglePrivacy}
        collapse={clampedProgress}
        sync={syncing ? t('wallet.syncing') : undefined}
      />
    )

  return (
    <section className='dw-hero-plate' aria-label={t('common.balance')}>
      <div className='dw-hero-plate__art' aria-hidden='true'>
        <SignalField variant='hero' />
      </div>
      <div className='dw-hero-plate__scrim' aria-hidden='true' />

      <div className='dw-hero-plate__content'>
        <div className='dw-hero-plate__meta'>
          <span className='dw-hero-plate__eyebrow'>{t('common.balance')}</span>
          <button
            type='button'
            className='dw-hero-plate__privacy-btn'
            onClick={handleTogglePrivacy}
            aria-label={showBalance ? t('components.hideBalances') : t('components.showBalances')}
            aria-pressed={showBalance}
          >
            <PrivacyToggleIcon visible={showBalance} />
          </button>
          {syncing ? (
            <span role='status' className='dw-hero-plate__sync'>
              <span className='dw-hero-plate__sync-dot' aria-hidden='true' />
              {t('wallet.syncing')}
            </span>
          ) : null}
        </div>

        <div
          ref={ref}
          className='dw-hero-balance'
          style={{
            opacity: 1 - clampedProgress,
            // The scroll handler measures this element's top. Scaling from the top
            // keeps that anchor fixed as the amount moves into the sticky header.
            transform: `scale(${1 - 0.14 * clampedProgress})`,
            willChange: clampedProgress > 0 && clampedProgress < 1 ? 'transform, opacity' : 'auto',
          }}
        >
          {balance ? (
            <div className='dw-hero-balance__primary'>
              <PrivacyAmount className={balanceSizeClass} masked={maskedBalance} testId='main-balance'>
                {balance}
              </PrivacyAmount>
              {unit ? <span className='dw-hero-balance__unit'>{unit}</span> : null}
            </div>
          ) : (
            <span className='dw-hero-balance__skeleton-wrap' data-testid='main-balance' aria-busy='true'>
              <span className='dw-hero-balance__skeleton' aria-hidden='true' />
            </span>
          )}

          {showSecondary ? (
            <div className='dw-hero-balance__secondary'>
              <PrivacyAmount masked={maskedSecondary} testId='secondary-balance'>
                {secondaryBalance}
              </PrivacyAmount>
              {secondaryUnit ? <span>{secondaryUnit}</span> : null}
            </div>
          ) : null}
        </div>
      </div>
    </section>
  )
})

export default PortfolioHero
