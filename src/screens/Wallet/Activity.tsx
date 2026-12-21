import { useIsMobile } from '@/hooks/use-mobile'
import { WalletSearch } from '@/components/mobile/WalletTools'
import MobileNavigation from '@/components/mobile/MobileNavigation'
import { useContext, useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import Content from '../../components/Content'
import Header from '../../components/Header'
import Padded from '../../components/Padded'
import TransactionsList, { shouldHideDevAssetTx } from '../../components/TransactionsList'
import { WalletContext } from '../../providers/wallet'
import { EmptyTxList } from '../../components/Empty'
import { EASE_OUT_QUINT_TUPLE } from '../../lib/animations'
import { useReducedMotion } from '../../hooks/useReducedMotion'
import ActivityFilter, { type ActivityFilterValue } from '../../components/ActivityFilter'
import { useTranslation } from '../../providers/language'
import '../sections.css'

export default function Activity() {
  const { assetMetadataCache, txs } = useContext(WalletContext)
  const { t } = useTranslation()
  const mobile = useIsMobile()
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<ActivityFilterValue>('all')
  const prefersReduced = useReducedMotion()
  const hasSwaps = txs.some((tx) => !shouldHideDevAssetTx(tx, assetMetadataCache) && tx.type === 'swap')

  const filters: ActivityFilterValue[] = ['all', 'sent', 'received']
  if (hasSwaps) filters.push('swaps')

  useEffect(() => {
    if (!hasSwaps && filter === 'swaps') setFilter('all')
  }, [filter, hasSwaps])

  return (
    <>
      <MobileNavigation active='activity' />
      <Header text={t('wallet.activity')} back />
      <Content>
        <Padded>
          <div className='sp-activity-screen'>
            {txs.length === 0 ? (
              <EmptyTxList />
            ) : (
              <>
                <WalletSearch label={t('mobile.search')} value={query} onChange={setQuery} />
                <ActivityFilter value={filter} onChange={setFilter} filters={filters} />
                <AnimatePresence mode='wait' initial={false}>
                  <motion.div
                    key={filter}
                    initial={prefersReduced ? false : { opacity: 0, y: 4 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={prefersReduced ? undefined : { opacity: 0, y: 2 }}
                    transition={prefersReduced ? { duration: 0 } : { duration: 0.16, ease: EASE_OUT_QUINT_TUPLE }}
                  >
                    <TransactionsList
                      groupByDay={mobile}
                      search={query}
                      typeFilter={filter === 'all' ? undefined : filter === 'swaps' ? 'swap' : filter}
                    />
                  </motion.div>
                </AnimatePresence>
              </>
            )}
          </div>
        </Padded>
      </Content>
    </>
  )
}
