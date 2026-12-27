import { useEffect, useRef, useState } from 'react'
import { AlertCircle, CheckCircle2 } from 'lucide-react'
import { useTranslation } from '../providers/language'
import { checkLightningAlias, type LightningAliasStatus } from '../lib/lightningAlias'
import Button from './Button'
import './alias-ui.css'

/** Runs the lookup a payer's wallet would run, on request, and says who would receive. */
export default function LightningAliasCheck({ alias, localOrigin }: { alias: string; localOrigin?: string }) {
  const { t } = useTranslation()
  const [checking, setChecking] = useState(false)
  const [status, setStatus] = useState<LightningAliasStatus | null>()
  const run = useRef(0)

  // An answer belongs to the alias it was asked for.
  useEffect(() => {
    setStatus(undefined)
    setChecking(false)
    return () => {
      run.current += 1
    }
  }, [alias])

  const check = async () => {
    const id = ++run.current
    setChecking(true)
    const result = await checkLightningAlias(alias, localOrigin)
    if (run.current !== id) return
    setStatus(result)
    setChecking(false)
  }

  return (
    <div className='flex w-full flex-col gap-2'>
      <Button
        secondary
        label={checking ? t('lightningAlias.checking') : t('lightningAlias.check')}
        disabled={checking}
        onClick={() => void check()}
        testId='lightning-alias-check'
      />
      <div
        role='status'
        aria-live='polite'
        data-testid='lightning-alias-status'
        className='text-xs leading-snug empty:hidden'
      >
        {status === null ? (
          <div className='dw-ap-callout dw-ap-callout--danger dw-ap-enter flex items-start gap-2'>
            <AlertCircle size={15} strokeWidth={1.85} aria-hidden className='mt-0.5 shrink-0' />
            <p className='m-0 min-w-0'>{t('lightningAlias.unavailable')}</p>
          </div>
        ) : null}
        {status ? (
          <div className='dw-ap-callout dw-ap-callout--success dw-ap-enter flex items-start gap-2'>
            <CheckCircle2 size={15} strokeWidth={1.85} aria-hidden className='mt-0.5 shrink-0 text-[var(--success)]' />
            <div className='flex min-w-0 flex-1 flex-col gap-1'>
              <p className='m-0 font-medium text-[var(--dw-text)]'>
                {t('lightningAlias.available', {
                  min: status.minSats.toLocaleString(),
                  max: status.maxSats.toLocaleString(),
                })}
              </p>
              {status.receiver ? (
                <p className='m-0 font-mono text-[11px] leading-relaxed wrap-anywhere text-[var(--dw-muted)]'>
                  {t('lightningAlias.receiver', { address: status.receiver })}
                </p>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}
