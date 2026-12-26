import { Check, ChevronDown, Zap } from 'lucide-react'
import { useTranslation } from '../providers/language'
import { mainnetOffer } from '../lib/bolt12'
import { lightningAddressInput, type LightningDraft } from '../lib/externalLightning'
import './alias-ui.css'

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
    <details open={!!value} className='dw-ap-disclosure min-w-0'>
      <summary data-testid='optional-lightning' className='dw-ap-disclosure__summary'>
        <span className='dw-ap-disclosure__icon' aria-hidden>
          <Zap size={15} strokeWidth={1.75} />
        </span>
        <span className='min-w-0'>{t('alias.optionalLightning')}</span>
        <ChevronDown size={16} strokeWidth={1.75} aria-hidden className='dw-ap-disclosure__chevron' />
      </summary>
      <fieldset disabled={disabled} className='flex min-w-0 flex-col gap-2.5 px-3 pt-1 pb-3 text-sm'>
        <legend className='dw-ap-eyebrow mb-1'>Lightning</legend>
        <div className='grid grid-cols-2 gap-2'>
          {(['default', 'address', 'bolt12'] as const).map((kind) => {
            const selected = mode === kind
            return (
              <button
                type='button'
                key={kind}
                aria-pressed={selected}
                data-testid={'lightning-' + kind}
                className={
                  'inline-flex min-h-11 items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-center text-xs font-semibold leading-tight transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] disabled:opacity-50 motion-reduce:transition-none' +
                  (selected
                    ? ' border-[var(--dw-text)] bg-[var(--dw-text)] text-[var(--dw-contrast)] shadow-xs'
                    : ' border-[var(--dw-rule-strong)] bg-[var(--dw-surface)] text-[var(--dw-text)] hover:bg-[var(--dw-surface-hover)]') +
                  (kind === 'default' ? ' col-span-2' : '')
                }
                onClick={() => {
                  if (kind !== mode) onChange(kind === 'default' ? undefined : { kind, value: '' })
                }}
              >
                {selected ? <Check size={14} strokeWidth={2.25} aria-hidden className='dw-ap-pop shrink-0' /> : null}
                <span>
                  {kind === 'default'
                    ? t('alias.walletDefault')
                    : kind === 'address'
                      ? t('settings.lightningAddress')
                      : 'BOLT 12'}
                </span>
              </button>
            )
          })}
        </div>
        {value?.kind === 'address' ? (
          <>
            <input
              type='text'
              inputMode='text'
              aria-label={t('settings.lightningAddress')}
              autoCapitalize='none'
              spellCheck={false}
              autoComplete='off'
              maxLength={2010}
              className='min-h-11 w-full rounded-xl border border-[var(--dw-rule-strong)] bg-[var(--dw-plate-bg)] px-3 py-2.5 font-mono text-base text-[var(--dw-text)] placeholder:text-[var(--dw-muted)]/65 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)]'
              value={value.value}
              placeholder='usuario@blink.sv'
              onChange={(e) => onChange({ kind: 'address', value: e.target.value })}
            />
            <p className='text-xs leading-snug text-[var(--dw-muted)]'>{t('alias.externalHint')}</p>
            {value.value && !lightningAddressInput(value.value) ? (
              <p role='alert' className='dw-ap-callout dw-ap-callout--danger'>
                {t('alias.externalInvalid')}
              </p>
            ) : null}
          </>
        ) : value?.kind === 'bolt12' ? (
          <>
            <textarea
              aria-label='BOLT 12'
              autoCapitalize='none'
              spellCheck={false}
              autoComplete='off'
              className='min-h-[5.5rem] w-full rounded-xl border border-[var(--dw-rule-strong)] bg-[var(--dw-plate-bg)] p-3 font-mono text-base text-[var(--dw-text)] placeholder:text-[var(--dw-muted)]/65 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)]'
              rows={3}
              value={value.value}
              placeholder='lno1…'
              onChange={(e) => onChange({ kind: 'bolt12', value: e.target.value })}
            />
            <p className='text-xs leading-snug text-[var(--dw-muted)]'>{t('alias.offerHint')}</p>
            {value.value && !mainnetOffer(value.value, true) ? (
              <p role='alert' className='dw-ap-callout dw-ap-callout--danger'>
                {t('alias.offerInvalid')}
              </p>
            ) : null}
          </>
        ) : null}
      </fieldset>
    </details>
  )
}
