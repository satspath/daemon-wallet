import { useEffect, useRef, useState } from 'react'
import { useTranslation } from '../providers/language'
import { checkLightningAlias, type LightningAliasStatus } from '../lib/lightningAlias'
import Button from './Button'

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
      <div role='status' aria-live='polite' data-testid='lightning-alias-status' className='text-xs leading-snug'>
        {status === null ? <p className='m-0'>{t('lightningAlias.unavailable')}</p> : null}
        {status ? (
          <>
            <p className='m-0'>
              {t('lightningAlias.available', {
                min: status.minSats.toLocaleString(),
                max: status.maxSats.toLocaleString(),
              })}
            </p>
            {status.receiver ? (
              <p className='m-0 wrap-anywhere'>{t('lightningAlias.receiver', { address: status.receiver })}</p>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  )
}
