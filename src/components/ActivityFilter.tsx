import { motion } from 'framer-motion'
import { EASE_IN_OUT_QUINT_TUPLE } from '../lib/animations'
import { hapticSubtle } from '../lib/haptics'
import { useReducedMotion } from '../hooks/useReducedMotion'
import { useTranslation } from '../providers/language'
import '../screens/sections.css'

export type ActivityFilterValue = 'all' | 'swaps' | 'sent' | 'received'

export default function ActivityFilter({
  filters = ['all', 'swaps'],
  value,
  onChange,
}: {
  filters?: ActivityFilterValue[]
  value: ActivityFilterValue
  onChange: (value: ActivityFilterValue) => void
}) {
  const { t } = useTranslation()
  const prefersReduced = useReducedMotion()
  const labels: Record<ActivityFilterValue, string> = {
    all: t('common.all'),
    sent: t('mobile.sent'),
    received: t('mobile.received'),
    swaps: t('mobile.swaps'),
  }

  const selectFilter = (next: ActivityFilterValue) => {
    if (next === value) return
    hapticSubtle()
    onChange(next)
  }

  return (
    <div className='sp-activity-filter activity-filter' role='group' aria-label={t('components.filterActivity')}>
      {filters.map((option) => (
        <button
          key={option}
          type='button'
          className='activity-filter__option'
          aria-pressed={value === option}
          onClick={() => selectFilter(option)}
        >
          {value === option ? (
            <motion.span
              layoutId='activity-filter-selection'
              className='activity-filter__selection'
              transition={prefersReduced ? { duration: 0 } : { duration: 0.18, ease: EASE_IN_OUT_QUINT_TUPLE }}
            />
          ) : null}
          <span className='activity-filter__label'>{labels[option]}</span>
        </button>
      ))}
    </div>
  )
}
