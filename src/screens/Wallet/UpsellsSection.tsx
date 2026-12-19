import { useContext, ReactNode } from 'react'
import CoinsIcon from '../../icons/Coins'
import { NavigationContext, Pages } from '../../providers/navigation'
import { WalletContext } from '../../providers/wallet'
import { hapticLight } from '../../lib/haptics'
import { useTranslation } from '../../providers/language'
import './home-en-registro.css'

interface UpsellCardProps {
  icon: ReactNode
  title: string
  description: string
  testId: string
  disabled?: boolean
  onClick: () => void
}

function ChevronRightIcon() {
  return (
    <svg
      width='15'
      height='15'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='1.75'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <path d='m9 6 6 6-6 6' />
    </svg>
  )
}

function UpsellCard({ icon, title, description, testId, disabled, onClick }: UpsellCardProps) {
  const handleClick = () => {
    if (disabled) return
    hapticLight()
    onClick()
  }

  return (
    <button
      type='button'
      onClick={handleClick}
      disabled={disabled}
      data-testid={testId}
      className='dw-upsell-row'
      style={{ touchAction: 'manipulation', WebkitTapHighlightColor: 'transparent' }}
    >
      <div className='dw-upsell-row__main'>
        <span className='dw-upsell-row__icon' aria-hidden='true'>
          {icon}
        </span>
        <div className='dw-upsell-row__copy'>
          <span className='dw-upsell-row__title'>{title}</span>
          <span className='dw-upsell-row__description'>{description}</span>
        </div>
      </div>
      <span className='dw-upsell-row__chevron' aria-hidden='true'>
        <ChevronRightIcon />
      </span>
    </button>
  )
}

/**
 * Homepage product upsells. Inline entry point to DFX buy/sell.
 */
export default function UpsellsSection() {
  const { navigate } = useContext(NavigationContext)
  const { booting, dataReady } = useContext(WalletContext)
  const { t } = useTranslation()
  const homeBusy = Boolean(booting) && !dataReady

  const handleBuySell = () => {
    if (homeBusy) return
    navigate(Pages.AppDfx)
  }

  return (
    <section className='dw-section'>
      <div className='dw-section__head'>
        <h2 className='dw-section__title'>{t('upsells.title')}</h2>
      </div>
      <div className='dw-ledger'>
        <UpsellCard
          icon={<CoinsIcon size={18} />}
          title={t('upsells.buySellTitle')}
          description={t('upsells.buySellDescription')}
          testId='upsell-buy-sell'
          disabled={homeBusy}
          onClick={handleBuySell}
        />
      </div>
    </section>
  )
}
