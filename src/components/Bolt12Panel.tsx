import { useState } from 'react'
import { mainnetOffer } from '../lib/bolt12'
import { useTranslation } from '../providers/language'
import QrCode from './QrCode'

type Props = { initial?: string; receive?: boolean; onClose: () => void }

export default function Bolt12Panel({ initial = '', receive = false, onClose }: Props) {
  const { t } = useTranslation()
  const [value, setValue] = useState(initial)
  const [copied, setCopied] = useState('')
  const offer = mainnetOffer(value, receive)
  return (
    <div className='flex min-w-0 flex-col gap-4 px-4 py-4'>
      <button type='button' onClick={onClose} className='min-h-11 self-start underline'>
        ← {t('common.back')}
      </button>
      <label className='text-base font-medium'>
        BOLT 12
        <textarea
          spellCheck={false}
          autoCapitalize='none'
          autoComplete='off'
          rows={4}
          placeholder='lno1…'
          value={value}
          onChange={(e) => {
            setValue(e.target.value)
            setCopied('')
          }}
          className='mt-2 w-full rounded-xl border border-border bg-background p-3 font-mono text-base'
        />
      </label>
      <p className='text-sm text-muted-foreground'>{t(receive ? 'alias.offerReceive' : 'alias.offerSend')}</p>
      {value && !offer ? <p role='alert'>{t('alias.offerInvalid')}</p> : null}
      {offer ? (
        <>
          {receive && offer.length <= 2200 ? (
            <div className='mx-auto w-full max-w-72 bg-white p-2'>
              <QrCode value={offer.toUpperCase()} />
            </div>
          ) : null}
          {!receive && (
            <a
              href={'lightning:' + offer}
              onClick={(e) => {
                if (!mainnetOffer(offer)) e.preventDefault()
              }}
              className='rounded-xl bg-foreground px-3 py-3 text-center font-medium text-background'
            >
              {t('alias.offerExternal')}
            </a>
          )}
          <button
            type='button'
            className='min-h-11 rounded-xl border border-border'
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(offer)
                setCopied(offer)
              } catch {
                setCopied('failed')
              }
            }}
          >
            {copied === offer ? t('common.copied') : t('common.copy')}
          </button>
          {copied === 'failed' && <p role='alert'>{t('alias.offerCopyError')}</p>}
        </>
      ) : null}
    </div>
  )
}
