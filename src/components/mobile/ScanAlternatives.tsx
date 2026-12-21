import { useEffect, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import QrScanner from 'qr-scanner'
import { useTranslation } from '../../providers/language'
import Button from '../Button'

export default function ScanAlternatives({ onData }: { onData: (value: string) => void }) {
  const { t } = useTranslation()
  const [address, setAddress] = useState('')
  const [error, setError] = useState(false)
  const attempt = useRef(0)
  useEffect(
    () => () => {
      attempt.current++
    },
    [],
  )

  const read = async (file: File) => {
    const id = ++attempt.current
    setError(false)
    try {
      const { data } = await QrScanner.scanImage(file, { returnDetailedScanResult: true })
      if (id === attempt.current) onData(data)
    } catch {
      if (id === attempt.current) setError(true)
    }
  }

  return (
    <div className='dw-group dw-alternatives mt-3 text-sm'>
      <details>
        <summary className='cursor-pointer py-4 font-semibold'>
          {t('mobile.paste')}
          <ChevronDown size={16} aria-hidden />
        </summary>
        <form
          className='pb-3'
          onSubmit={(e) => {
            e.preventDefault()
            if (address.trim()) onData(address.trim())
          }}
        >
          <input
            aria-label={t('common.address')}
            autoComplete='off'
            autoCapitalize='none'
            spellCheck={false}
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            className='mb-2 min-h-11 w-full rounded-xl border border-border bg-background px-3 text-base'
          />
          <Button
            label={t('common.continue')}
            disabled={!address.trim()}
            onClick={() => {
              if (address.trim()) onData(address.trim())
            }}
          />
        </form>
      </details>
      <details className='border-t border-border'>
        <summary className='cursor-pointer py-4 font-semibold'>
          {t('mobile.image')}
          <ChevronDown size={16} aria-hidden />
        </summary>
        <input
          type='file'
          className='mb-3 w-full'
          accept='image/*'
          aria-label={t('mobile.image')}
          onChange={(e) => {
            const file = e.target.files?.[0]
            if (file) void read(file)
            e.target.value = ''
          }}
        />
        {error ? (
          <p role='alert' className='pb-3'>
            {t('mobile.invalid')}
          </p>
        ) : null}
      </details>
    </div>
  )
}
