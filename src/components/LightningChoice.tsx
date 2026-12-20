import { useTranslation } from '../providers/language'
import { mainnetOffer } from '../lib/bolt12'
import { externalAddress, lightningProviders, type LightningDraft } from '../lib/externalLightning'

export default function LightningChoice({
  value,
  onChange,
  disabled = false,
}: {
  value?: LightningDraft
  onChange: (next: LightningDraft | undefined) => void
  disabled?: boolean
}) {
  const { t } = useTranslation()
  const mode = value?.kind ?? 'default'
  return (
    <details open={!!value} className='min-w-0 rounded-xl border border-border px-3'>
      <summary data-testid='optional-lightning' className='cursor-pointer py-3 text-sm font-medium'>
        {t('alias.optionalLightning')}
      </summary>
      <fieldset disabled={disabled} className='flex min-w-0 flex-col gap-2 pb-3 text-sm'>
        <legend className='mb-2 font-semibold'>Lightning</legend>
        <div className='grid grid-cols-2 gap-2'>
          {(['default', 'address', 'bolt12'] as const).map((kind) => (
            <button
              type='button'
              key={kind}
              aria-pressed={mode === kind}
              data-testid={'lightning-' + kind}
              className={
                'min-h-11 rounded-xl border border-border px-2 aria-pressed:bg-foreground aria-pressed:text-background' +
                (kind === 'default' ? ' col-span-2' : '')
              }
              onClick={() => {
                if (kind !== mode) onChange(kind === 'default' ? undefined : { kind, value: '' })
              }}
            >
              {kind === 'default'
                ? t('alias.walletDefault')
                : kind === 'address'
                  ? t('settings.lightningAddress')
                  : 'BOLT 12'}
            </button>
          ))}
        </div>
        {value?.kind === 'address' ? (
          <>
            <input
              type='text'
              inputMode='email'
              aria-label={t('settings.lightningAddress')}
              autoCapitalize='none'
              spellCheck={false}
              autoComplete='off'
              maxLength={254}
              className='w-full rounded-xl border border-border bg-background p-3 font-mono text-base'
              value={value.value}
              placeholder='usuario@blink.sv'
              onChange={(e) => onChange({ kind: 'address', value: e.target.value })}
            />
            <p className='text-xs text-muted-foreground'>{t('alias.externalHint')}</p>
            <p className='text-xs break-words text-muted-foreground'>{Object.keys(lightningProviders).join(' · ')}</p>
            {value.value && !externalAddress(value.value) ? <p role='alert'>{t('alias.externalInvalid')}</p> : null}
          </>
        ) : value?.kind === 'bolt12' ? (
          <>
            <textarea
              aria-label='BOLT 12'
              autoCapitalize='none'
              spellCheck={false}
              autoComplete='off'
              className='w-full rounded-xl border border-border bg-background p-3 font-mono text-base'
              rows={3}
              value={value.value}
              placeholder='lno1…'
              onChange={(e) => onChange({ kind: 'bolt12', value: e.target.value })}
            />
            <p className='text-xs text-muted-foreground'>{t('alias.offerHint')}</p>
            {value.value && !mainnetOffer(value.value, true) ? <p role='alert'>{t('alias.offerInvalid')}</p> : null}
          </>
        ) : null}
      </fieldset>
    </details>
  )
}
