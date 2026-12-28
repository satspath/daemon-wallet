import { Bitcoin, Copy, Link2, Orbit, Zap } from 'lucide-react'
import { lightningAddressInput, type LightningDraft } from '../lib/externalLightning'
import LightningChoice from './LightningChoice'
import { mainnetOffer } from '../lib/bolt12'
import { useContext, useState } from 'react'
import { type ServiceWorkerWallet } from '@arkade-os/sdk'
import { useTranslation } from '../providers/language'
import { OperatorContext } from '../providers/operator'
import { copyToClipboard } from '../lib/clipboard'
import { parseOffer, prove, transferMessage, type Offer } from '../lib/aliasTransfer'
import { hostedAliasDomain, isPilotLnurl, isPilotBitcoinAddress } from '../lib/aliasClaim'
import SheetModal from './SheetModal'
import './alias-ui.css'

type Props = {
  wallet: ServiceWorkerWallet
  ark: string
  bitcoin: string
  aliases: string[]
  lnurl?: string
  open: boolean
  toggle: (v: boolean) => void
  valid: () => boolean
}
const button =
  'inline-flex min-h-11 items-center justify-center gap-2 rounded-full border border-[var(--dw-rule-strong)] bg-[var(--dw-surface)] px-4 py-2 text-sm font-semibold text-[var(--dw-text)] transition-colors hover:bg-[var(--dw-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] disabled:opacity-50 motion-reduce:transition-none'
const primaryButton =
  'dw-ap-btn-shine inline-flex min-h-11 items-center justify-center gap-2 rounded-full border border-[var(--dw-text)] bg-[var(--dw-text)] px-4 py-2 text-sm font-semibold text-[var(--dw-contrast)] transition-opacity focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] disabled:opacity-50 motion-reduce:transition-none'
const field =
  'dw-ap-input-shell min-h-11 w-full px-3 py-2.5 font-mono text-base text-[var(--dw-text)] placeholder:text-[var(--dw-muted)]/65 disabled:opacity-60'
async function submit(data: object) {
  const response = await fetch('/api/aliases/transfer', {
    method: 'POST',
    cache: 'no-store',
    redirect: 'error',
    credentials: 'omit',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })
  if (!response.ok) throw Error()
  return response.json()
}
export default function LinkWallet({ wallet, ark, bitcoin, aliases, lnurl, open, toggle, valid }: Props) {
  const { operatorInfo } = useContext(OperatorContext)
  const { t } = useTranslation()
  const [destination, setDestination] = useState(true)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [external, setExternal] = useState<LightningDraft>()
  const [status, setStatus] = useState('')
  const [review, setReview] = useState<{ offer: Offer; revision: number }>()
  const [confirmed, setConfirmed] = useState(false)
  const reset = () => {
    setExternal(undefined)
    setReview(undefined)
    setText('')
    setConfirmed(false)
    setStatus('')
  }
  const run = async () => {
    if (busy) return
    setBusy(true)
    setStatus('')
    try {
      if (!valid() || (await wallet.getAddress()) !== ark || (await wallet.getBoardingAddress()) !== bitcoin)
        throw Error()
      if (destination && !review) {
        const alias = text.trim().toLowerCase()
        if (!hostedAliasDomain(alias) || !isPilotLnurl(lnurl) || !isPilotBitcoinAddress(bitcoin)) throw Error()
        const bolt12 = external?.kind === 'bolt12' ? mainnetOffer(external.value, true) : undefined
        const lightningAddress = external?.kind === 'address' ? lightningAddressInput(external.value) : undefined
        if (external !== undefined && !bolt12 && !lightningAddress) throw Error()
        const routes = {
          bolt12,
          lightningAddress,
          alias,
          arkAddress: ark,
          onchainAddress: bitcoin,
          lnurl,
          expires: Date.now() + 15 * 60000,
        }
        const message = await transferMessage(routes)
        const receiver = await prove(wallet, ark, operatorInfo.unilateralExitDelay, message)
        const boarding = await prove(wallet, bitcoin, operatorInfo.boardingExitDelay, message)
        const offer = { ...routes, receiver, boarding }
        const data = await submit({ offer })
        if (!Number.isSafeInteger(data.revision) || !valid()) throw Error()
        if (data.previous === ark && !aliases.includes(alias)) throw Error()
        setReview({ offer, revision: data.revision })
      } else if (!review) {
        const offer = parseOffer(text)
        if (!aliases.includes(offer.alias)) throw Error()
        const data = await submit({ offer })
        if (data.previous !== ark || !Number.isSafeInteger(data.revision) || !valid()) throw Error()
        setReview({ offer, revision: data.revision })
      } else {
        const { offer, revision } = review
        if (!confirmed || !aliases.includes(offer.alias) || offer.expires <= Date.now()) throw Error()
        const owner = await prove(
          wallet,
          ark,
          operatorInfo.unilateralExitDelay,
          await transferMessage(offer, ark, revision),
        )
        if (!valid() || (await wallet.getAddress()) !== ark) throw Error()
        const result = await submit({ offer, revision, owner })
        if (result.status !== 'accepted' || result.alias !== offer.alias) throw Error()
        reset()
        setStatus('accepted')
      }
    } catch {
      setStatus('failed')
    } finally {
      setBusy(false)
    }
  }
  const feedback: Record<string, string> = {
    failed: t('linkWallet.failed'),
    accepted: t('linkWallet.accepted'),
    copied: t('linkWallet.copied'),
  }
  return (
    <>
      <SheetModal
        ariaLabel={t('linkWallet.title')}
        isOpen={open}
        onClose={() => {
          if (!busy) {
            reset()
            setDestination(true)
            toggle(false)
          }
        }}
      >
        <div className='flex max-h-[72dvh] flex-col gap-3 overflow-y-auto overscroll-contain px-0.5 pb-4 text-sm'>
          <div className='flex items-center gap-2.5 border-b border-[var(--dw-rule)] pb-3'>
            <span
              aria-hidden
              className='flex size-9 shrink-0 items-center justify-center rounded-xl border border-[var(--dw-rule)] bg-[var(--dw-tint)] text-[var(--dw-muted)]'
            >
              <Link2 size={17} strokeWidth={1.75} />
            </span>
            <h2 className='font-heading text-xl font-medium tracking-[-0.03em] text-[var(--dw-text)]'>
              {review ? (destination ? t('linkWallet.new') : t('linkWallet.old')) : t('linkWallet.title')}
            </h2>
          </div>
          {status !== 'accepted' && (
            <>
              {!review ? (
                <>
                  <p className='text-xs leading-relaxed text-[var(--dw-muted)]'>{t('linkWallet.intro')}</p>
                  <div className='dw-ap-tablist'>
                    {[true, false].map((v) => (
                      <button
                        className='dw-ap-tab disabled:opacity-50'
                        type='button'
                        key={String(v)}
                        aria-pressed={destination === v}
                        disabled={busy}
                        onClick={() => {
                          reset()
                          setDestination(v)
                        }}
                      >
                        {v ? '1 · ' : '2 · '}
                        {v ? t('linkWallet.new') : t('linkWallet.old')}
                      </button>
                    ))}
                  </div>
                  <p className='dw-ap-callout dw-ap-callout--info'>
                    {destination ? t('linkWallet.newHint') : t('linkWallet.oldHint')}
                  </p>
                  {destination ? (
                    <>
                      <input
                        className={field}
                        disabled={busy}
                        aria-label='Alias'
                        placeholder='alias@satspath.com'
                        autoCapitalize='none'
                        autoComplete='off'
                        value={text}
                        onChange={(e) => setText(e.target.value)}
                      />
                      <LightningChoice value={external} onChange={setExternal} disabled={busy} />
                      {!isPilotLnurl(lnurl) && (
                        <p className='dw-ap-callout dw-ap-callout--warning'>{t('linkWallet.enable')}</p>
                      )}
                    </>
                  ) : (
                    <textarea
                      rows={4}
                      className={field}
                      disabled={busy}
                      aria-label={t('linkWallet.code')}
                      placeholder={t('linkWallet.code')}
                      spellCheck={false}
                      autoComplete='off'
                      value={text}
                      maxLength={8192}
                      onChange={(e) => setText(e.target.value)}
                    />
                  )}
                  <button
                    type='button'
                    className={primaryButton}
                    disabled={busy || !text.trim() || (destination && !isPilotLnurl(lnurl))}
                    onClick={run}
                  >
                    {destination ? t('linkWallet.generate') : t('linkWallet.review')}
                  </button>
                </>
              ) : (
                <div className='dw-ap-plate dw-ap-enter flex flex-col gap-3 p-3.5'>
                  <strong className='font-mono text-base font-semibold break-all text-[var(--dw-text)]'>
                    {review.offer.alias}
                  </strong>
                  {!destination && (
                    <div className='flex flex-col gap-1'>
                      <p className='dw-ap-eyebrow'>{t('linkWallet.from')}</p>
                      <code className='dw-ap-well px-2.5 py-2 font-mono text-xs break-all select-all'>{ark}</code>
                    </div>
                  )}
                  <p className='dw-ap-eyebrow'>{t('linkWallet.to')}</p>
                  <div className='dw-ap-card divide-y divide-[var(--dw-rule)] overflow-hidden'>
                    {(['arkAddress', 'onchainAddress', 'lnurl'] as const).map((k, i) => {
                      const RowIcon = [Orbit, Bitcoin, Zap][i]
                      const rowLabel = ['Arkade', 'Bitcoin', 'Lightning'][i]
                      return (
                        <div className='flex items-start gap-2.5 p-3' key={k}>
                          <span
                            aria-hidden
                            className='flex size-8 shrink-0 items-center justify-center rounded-lg border border-[var(--dw-rule)] bg-[var(--dw-tint)] text-[var(--dw-muted)]'
                          >
                            <RowIcon size={15} strokeWidth={1.75} />
                          </span>
                          <div className='min-w-0 flex-1'>
                            <p className='text-xs font-semibold text-[var(--dw-text)]'>{rowLabel}</p>
                            <p className='mt-0.5 font-mono text-xs break-all text-[var(--dw-muted)] select-all'>
                              {review.offer[k]}
                            </p>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                  <div className='dw-ap-well flex flex-col gap-1 px-3 py-2 text-xs'>
                    <p className='text-[var(--dw-muted)]'>
                      {t('linkWallet.expires')} {new Date(review.offer.expires).toLocaleTimeString()}
                    </p>
                    <p className='break-all text-[var(--dw-text)]'>
                      Lightning ·{' '}
                      {review.offer.lightningAddress ??
                        (review.offer.bolt12 ? 'BOLT 12 · ' + review.offer.bolt12 : t('alias.walletDefault'))}
                    </p>
                  </div>
                  {review.offer.lightningAddress ? (
                    <p className='text-xs leading-snug text-[var(--dw-muted)]'>{t('alias.externalHint')}</p>
                  ) : null}
                  {destination && !aliases.includes(review.offer.alias) ? (
                    <button
                      type='button'
                      className={primaryButton}
                      onClick={async () =>
                        setStatus((await copyToClipboard(JSON.stringify(review.offer))) ? 'copied' : 'failed')
                      }
                    >
                      <Copy size={15} strokeWidth={1.75} aria-hidden className='shrink-0' />
                      <span>{t('linkWallet.copy')}</span>
                    </button>
                  ) : (
                    <>
                      <label className='flex min-h-11 cursor-pointer items-start gap-2.5 rounded-xl border border-[var(--dw-rule)] bg-[var(--dw-surface)] p-3 text-xs leading-snug text-[var(--dw-text)]'>
                        <input
                          type='checkbox'
                          checked={confirmed}
                          onChange={(e) => setConfirmed(e.target.checked)}
                          className='mt-0.5 size-4 shrink-0 accent-[var(--dw-signal)]'
                        />
                        <span>{t('linkWallet.consent')}</span>
                      </label>
                      <button
                        type='button'
                        className={primaryButton}
                        disabled={busy || !confirmed || !aliases.includes(review.offer.alias)}
                        onClick={run}
                      >
                        {t('linkWallet.sign')}
                      </button>
                    </>
                  )}
                  <button type='button' className={button} disabled={busy} onClick={reset}>
                    {t('common.cancel')}
                  </button>
                </div>
              )}
            </>
          )}
          <p
            role='status'
            className={
              busy
                ? 'dw-ap-callout dw-ap-callout--info'
                : status === 'failed'
                  ? 'dw-ap-callout dw-ap-callout--danger'
                  : status === 'accepted' || status === 'copied'
                    ? 'dw-ap-callout dw-ap-callout--success'
                    : 'sr-only'
            }
          >
            {busy ? t('linkWallet.working') : status ? feedback[status] : ''}
          </p>
        </div>
      </SheetModal>
    </>
  )
}
