import { useTranslation } from '../providers/language'
import { mainnetOffer } from '../lib/bolt12'

export default function LightningChoice({
  value,
  onChange,
  disabled = false,
}: {
  value?: string
  onChange: (next: string | undefined) => void
  disabled?: boolean
}) {
  const { t } = useTranslation()
  return (
    <details open={value !== undefined} className='min-w-0 rounded-xl border border-border px-3'>
      <summary data-testid='optional-lightning' className='cursor-pointer py-3 text-sm font-medium'>
        {t('alias.optionalLightning')}
      </summary>
      <fieldset disabled={disabled} className='flex min-w-0 flex-col gap-2 pb-3 text-sm'>
        <legend className='mb-2 font-semibold'>Lightning</legend>
        <div className='grid grid-cols-2 gap-2'>
          {[false, true].map((bolt) => (
            <button
              type='button'
              key={String(bolt)}
              aria-pressed={bolt === (value !== undefined)}
              className='min-h-11 rounded-xl border border-border px-2 aria-pressed:bg-foreground aria-pressed:text-background'
              onClick={() => onChange(bolt ? (value ?? '') : undefined)}
            >
              {bolt ? 'BOLT 12' : t('settings.lightningAddress')}
            </button>
          ))}
        </div>
        {value !== undefined && (
          <>
            <textarea
              aria-label='BOLT 12'
              autoCapitalize='none'
              spellCheck={false}
              autoComplete='off'
              className='w-full rounded-xl border border-border bg-background p-3 font-mono text-base'
              rows={3}
              value={value}
              placeholder='lno1…'
              onChange={(e) => onChange(e.target.value)}
            />
            <p className='text-xs text-muted-foreground'>{t('alias.offerHint')}</p>
            {value && !mainnetOffer(value, true) ? <p role='alert'>{t('alias.offerInvalid')}</p> : null}
          </>
        )}
      </fieldset>
    </details>
  )
}
