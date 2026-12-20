import { useState } from 'react'
import { ChevronDown, Zap } from 'lucide-react'
import { setArkadeLnurlOptIn } from '../lib/receive/lnurlRail'
import { useTranslation } from '../providers/language'
import Button from './Button'

export default function EnableLightning({ pubkey, network }: { pubkey?: string; network?: string }) {
  const { t } = useTranslation()
  const [failed, setFailed] = useState(false)
  return (
    <details className='group w-full min-w-0 rounded-xl border border-border bg-card px-3 text-sm text-foreground'>
      <summary className='flex min-h-11 cursor-pointer items-center gap-2 font-medium'>
        <Zap size={16} aria-hidden className='shrink-0' />
        {t('alias.enableLightning')}
        <ChevronDown size={16} aria-hidden className='ml-auto shrink-0 group-open:rotate-180' />
      </summary>
      <p className='pb-3 text-xs leading-relaxed wrap-anywhere text-muted-foreground'>
        {t('settings.arkadeLnurlDisclosure')}
      </p>
      <div className='pb-3'>
        <Button
          label={t('alias.enableLightning')}
          disabled={!pubkey}
          testId='alias-enable-lightning'
          onClick={() => setFailed(!setArkadeLnurlOptIn(pubkey, network, true))}
        />
        {failed ? <p role='alert'>{t('settings.arkadeLnurlSaveError')}</p> : null}
      </div>
    </details>
  )
}
