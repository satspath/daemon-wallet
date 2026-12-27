import { useState } from 'react'
import { ChevronDown, Zap } from 'lucide-react'
import { setArkadeLnurlOptIn } from '../lib/receive/lnurlRail'
import { useTranslation } from '../providers/language'
import Button from './Button'
import './alias-ui.css'

export default function EnableLightning({ pubkey, network }: { pubkey?: string; network?: string }) {
  const { t } = useTranslation()
  const [failed, setFailed] = useState(false)
  return (
    <details className='dw-ap-disclosure w-full min-w-0'>
      <summary className='dw-ap-disclosure__summary'>
        <span className='dw-ap-disclosure__icon' aria-hidden>
          <Zap size={15} strokeWidth={1.75} />
        </span>
        {t('alias.enableLightning')}
        <ChevronDown size={16} strokeWidth={1.75} aria-hidden className='dw-ap-disclosure__chevron' />
      </summary>
      <div className='flex flex-col gap-2.5 px-3 pt-1 pb-3'>
        <p className='text-xs leading-relaxed wrap-anywhere text-[var(--dw-muted)]'>
          {t('settings.arkadeLnurlDisclosure')}
        </p>
        <div>
          <Button
            className='dw-ap-btn-shine'
            label={t('alias.enableLightning')}
            disabled={!pubkey}
            testId='alias-enable-lightning'
            onClick={() => setFailed(!setArkadeLnurlOptIn(pubkey, network, true))}
          />
          {failed ? (
            <p role='alert' className='dw-ap-callout dw-ap-callout--danger mt-2'>
              {t('settings.arkadeLnurlSaveError')}
            </p>
          ) : null}
        </div>
      </div>
    </details>
  )
}
