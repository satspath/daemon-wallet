import { useContext } from 'react'
import { Clock } from 'lucide-react'
import TransactionsList from '../../components/TransactionsList'
import { WalletContext } from '../../providers/wallet'
import { NavigationContext, Pages } from '../../providers/navigation'
import { hapticLight } from '../../lib/haptics'
import { useTranslation } from '../../providers/language'
import './home-en-registro.css'

function ChevronRightIcon() {
  return (
    <svg
      width='12'
      height='12'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='2'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <path d='m9 6 6 6-6 6' />
    </svg>
  )
}

/**
 * Compact "Recent activity" ruled ledger module for the home dashboard.
 * Shows the most recent transactions with a View all link.
 */
export default function RecentActivitySection() {
  const { booting, dataReady, txs } = useContext(WalletContext)
  const { navigate } = useContext(NavigationContext)
  const { t } = useTranslation()

  const homeBusy = Boolean(booting) && !dataReady

  const handleViewAll = () => {
    if (homeBusy) return
    hapticLight()
    navigate(Pages.Activity)
  }

  if (homeBusy || !txs || txs.length === 0) {
    return (
      <section className='dw-section'>
        <div className='dw-section__head'>
          <h2 className='dw-section__title'>{t('wallet.recentActivity')}</h2>
        </div>
        {homeBusy ? null : (
          <div className='dw-ledger dw-ledger--empty'>
            <div className='dw-empty-state' data-testid='empty-template'>
              <span className='dw-empty-state__icon' aria-hidden='true'>
                <Clock size={18} strokeWidth={1.5} />
              </span>
              <div className='dw-empty-state__copy'>
                <p className='dw-empty-state__title'>{t('common.noTransactionsYet')}</p>
                <p className='dw-empty-state__description'>{t('common.makeTransactionToStart')}</p>
              </div>
            </div>
          </div>
        )}
      </section>
    )
  }

  return (
    <section className='dw-section'>
      <div className='dw-section__head'>
        <h2 className='dw-section__title'>{t('wallet.recentActivity')}</h2>
        <button
          type='button'
          onClick={handleViewAll}
          aria-label={t('wallet.viewAllActivity')}
          data-testid='activity-view-all'
          className='dw-section__action'
          style={{ touchAction: 'manipulation', WebkitTapHighlightColor: 'transparent' }}
        >
          {t('wallet.viewAll')}
          <ChevronRightIcon />
        </button>
      </div>
      <div className='dw-ledger dw-ledger--activity'>
        <TransactionsList mode='static' limit={3} />
      </div>
    </section>
  )
}
