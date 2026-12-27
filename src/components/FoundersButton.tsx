import { ChevronRight, Crown } from 'lucide-react'
import { FOUNDER_CLAIM_DOMAIN } from '../lib/aliasClaim'
import { useTranslation } from '../providers/language'

export default function FoundersButton({ onClick, compact = false }: { onClick: () => void; compact?: boolean }) {
  const { t } = useTranslation()

  return (
    <button
      type='button'
      data-testid='alias-open-founders'
      onClick={onClick}
      className={
        compact
          ? 'group flex w-full min-h-11 items-center gap-2.5 border-t border-[var(--dw-rule)] bg-[var(--dw-tint)] px-3.5 py-2 text-left text-[var(--dw-action-text)] hover:bg-[var(--dw-surface-hover)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--dw-focus)]'
          : 'dw-founders dw-ap-founders dw-ap-btn-shine group col-span-full flex min-h-14 w-full items-center gap-3 rounded-2xl border px-3.5 py-2.5 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)]'
      }
    >
      <span
        aria-hidden
        className={
          compact
            ? 'shrink-0'
            : 'dw-ap-founders__medallion flex size-10 shrink-0 items-center justify-center rounded-xl'
        }
      >
        <Crown size={19} strokeWidth={1.75} aria-hidden />
      </span>
      <span
        className={
          compact
            ? 'flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-2 leading-tight'
            : 'flex min-w-0 flex-1 flex-col gap-0.5 leading-tight'
        }
      >
        <span className={compact ? 'text-xs font-semibold' : 'text-sm font-semibold tracking-[-0.015em]'}>
          SatsPath Founders
        </span>
        <span className='dw-ap-founders__sub text-xs'>
          <span className={compact ? 'sr-only' : undefined}>{t('alias.tabClaim')}</span>{' '}
          <span className='dw-ap-founders__sub-domain font-mono'>@{FOUNDER_CLAIM_DOMAIN}</span>
        </span>
      </span>
      <ChevronRight
        size={17}
        strokeWidth={1.75}
        aria-hidden
        className='dw-ap-founders__chevron shrink-0 opacity-85 transition-transform duration-150 motion-safe:group-hover:translate-x-0.5 motion-reduce:transition-none'
      />
    </button>
  )
}
