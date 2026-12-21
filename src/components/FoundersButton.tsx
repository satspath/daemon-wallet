import { ChevronRight, Crown } from 'lucide-react'
import { FOUNDER_CLAIM_DOMAIN } from '../lib/aliasClaim'
import { useTranslation } from '../providers/language'

export default function FoundersButton({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation()

  return (
    <button
      type='button'
      data-testid='alias-open-founders'
      onClick={onClick}
      className='dw-founders col-span-full flex min-h-14 w-full items-center gap-3 rounded-2xl border px-4 py-2.5 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)]'
    >
      <Crown size={21} strokeWidth={1.7} aria-hidden className='shrink-0' />
      <span className='flex min-w-0 flex-1 flex-col gap-0.5 leading-snug'>
        <span className='text-sm font-semibold'>SatsPath Founders</span>
        <span className='text-xs'>
          {t('alias.tabClaim')} <span className='font-mono'>@{FOUNDER_CLAIM_DOMAIN}</span>
        </span>
      </span>
      <ChevronRight size={17} aria-hidden className='shrink-0' />
    </button>
  )
}
