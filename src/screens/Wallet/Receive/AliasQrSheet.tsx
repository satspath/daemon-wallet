import { Check, ChevronDown, ShieldCheck, X } from 'lucide-react'
import type { ReactNode } from 'react'
import BrandMark from '../../../components/BrandMark'
import Button from '../../../components/Button'
import QrCode from '../../../components/QrCode'
import SheetModal from '../../../components/SheetModal'
import { useTranslation } from '../../../providers/language'

export function AliasProof({ author, walletKey, rails }: { author: string; walletKey: string; rails: string }) {
  const { t } = useTranslation()
  return (
    <details className='group w-full text-left'>
      <summary className='flex min-h-11 cursor-pointer list-none items-center gap-3 rounded-lg px-2 py-1 focus-visible:outline-offset-[-2px] [&::-webkit-details-marker]:hidden'>
        <ShieldCheck size={20} className='shrink-0' aria-hidden />
        <span className='min-w-0 flex-1'>
          <span className='block text-sm font-medium tracking-tight'>{t('satspath.qrKeys')}</span>
          <span className='block text-xs wrap-anywhere text-[var(--sp-muted)]'>{rails}</span>
        </span>
        <ChevronDown
          size={16}
          aria-hidden
          className='shrink-0 group-open:rotate-180 motion-safe:transition-transform'
        />
      </summary>
      <dl className='mt-2 grid gap-1 rounded-xl border border-[var(--sp-rule)] bg-[var(--sp-surface)] p-3 text-xs'>
        <dt className='sp-eyebrow'>{t('satspath.qrAuthor')}</dt>
        <dd dir='ltr' className='font-mono break-all select-all'>
          {author}
        </dd>
        <dt className='sp-eyebrow mt-2'>{t('satspath.qrWalletKey')}</dt>
        <dd dir='ltr' className='font-mono break-all select-all'>
          {walletKey}
        </dd>
      </dl>
    </details>
  )
}

interface AliasQrSheetProps {
  names: string[]
  alias: string
  onSelect: (name: string) => void
  amount: string
  onAmount: (amount: string) => void
  invalid: boolean
  value?: string
  proof: ReactNode
  verification: ReactNode
  onApply: () => void
  onClose: () => void
}

export default function AliasQrSheet(p: AliasQrSheetProps) {
  const { t } = useTranslation()
  return (
    <SheetModal isOpen ariaLabel={t('satspath.qrTitle')} onClose={p.onClose}>
      {/* Let short screens scroll. Shrinking an overflow-hidden QR crops its finder patterns. */}
      <div className='sp-sheet sp-alias-qr mx-auto w-full max-w-sm text-center' data-vaul-no-drag>
        <div className='flex items-center justify-between'>
          <h2 className='sp-sheet-title inline-flex items-center gap-2'>
            <BrandMark size={28} />
            {t('satspath.qrTitle')}
          </h2>
          <button
            type='button'
            className='sp-btn-icon min-h-11 min-w-11'
            aria-label={t('common.close')}
            onClick={p.onClose}
          >
            <X size={18} aria-hidden />
          </button>
        </div>
        {p.names.length > 2 ? (
          <label className='relative flex min-h-12 items-center justify-between gap-2 rounded-xl bg-foreground px-3 py-2 text-left text-sm font-medium text-background focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[var(--brand-focus)]'>
            <span aria-hidden className='wrap-anywhere'>
              {p.alias}
            </span>
            <ChevronDown size={17} aria-hidden className='shrink-0' />
            <select
              aria-label={t('satspath.aliasLabel')}
              value={p.alias}
              onChange={(event) => p.onSelect(event.target.value)}
              className='absolute inset-0 h-full w-full cursor-pointer text-base opacity-0'
            >
              {p.names.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </label>
        ) : (
          <div
            role='group'
            aria-label={t('satspath.aliasLabel')}
            className='flex flex-col gap-1 overflow-auto rounded-2xl border border-[var(--sp-rule-strong)] p-1'
          >
            {p.names.map((name) => (
              <button
                key={name}
                type='button'
                aria-pressed={p.alias === name}
                onClick={() => p.onSelect(name)}
                className='flex min-h-11 shrink-0 items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-sm font-medium wrap-anywhere transition-colors duration-200 hover:bg-[var(--sp-rule)] focus-visible:outline-offset-[-3px] aria-pressed:bg-foreground aria-pressed:text-background motion-reduce:transition-none'
              >
                <span>{name}</span>
                {p.alias === name && <Check size={17} aria-hidden className='shrink-0' />}
              </button>
            ))}
          </div>
        )}
        {p.verification}
        <label className='flex min-h-12 items-center justify-between gap-2 rounded-xl border border-[var(--sp-rule-strong)] bg-background px-3 text-left text-xs font-medium focus-within:border-[var(--brand-focus)]'>
          {t('satspath.qrAmount')}
          <input
            data-testid='satspath-qr-amount'
            className='min-h-11 w-1/2 min-w-0 bg-transparent text-right font-mono text-base outline-none'
            type='text'
            inputMode='numeric'
            autoComplete='off'
            placeholder='—'
            value={p.amount}
            aria-invalid={p.invalid}
            onChange={(e) => p.onAmount(e.target.value)}
          />
        </label>
        {p.invalid ? (
          <p role='alert' className='text-sm text-[var(--brand-red-text)]'>
            {t('satspath.qrInvalid')}
          </p>
        ) : p.value ? (
          <div
            className='mx-auto aspect-square w-full max-w-[clamp(11rem,calc(80dvh-18rem),15rem)] overflow-hidden rounded-2xl'
            data-testid='satspath-qr-image'
          >
            <QrCode plain value={p.value} />
          </div>
        ) : null}
        {p.proof}
        {!!p.value && (
          <>
            <p className='sp-alias-qr-hint text-xs text-[var(--sp-muted)]'>{t('satspath.qrHint')}</p>
            <p className='sp-alias-qr-name font-mono text-sm wrap-anywhere'>{p.alias}</p>
            <Button label={t('satspath.qrUse')} onClick={p.onApply} />
          </>
        )}
      </div>
    </SheetModal>
  )
}
