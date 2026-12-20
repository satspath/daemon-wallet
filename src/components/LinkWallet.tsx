import { externalAddress, type LightningDraft } from '../lib/externalLightning'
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
const button = 'min-h-11 rounded-xl border border-border px-3 py-2 text-sm font-semibold disabled:opacity-50'
const field = 'w-full rounded-lg border border-border bg-background p-3 text-base'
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
  const [destination, setDestination] = useState(false)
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
        const lightningAddress = external?.kind === 'address' ? externalAddress(external.value) : undefined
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
      <button type='button' className={button + ' col-span-2'} onClick={() => toggle(true)}>
        {t('linkWallet.title')}
      </button>
      <SheetModal
        ariaLabel={t('linkWallet.title')}
        isOpen={open}
        onClose={() => {
          if (!busy) {
            reset()
            toggle(false)
          }
        }}
      >
        <div className='flex max-h-[72dvh] flex-col gap-3 overflow-y-auto px-1 pb-4 text-sm'>
          <h2 className='font-heading text-lg font-semibold'>{t('linkWallet.title')}</h2>
          {status !== 'accepted' && (
            <>
              <div className='grid grid-cols-2 gap-2'>
                {[true, false].map((v) => (
                  <button
                    className={button + (destination === v ? ' bg-primary text-primary-foreground' : '')}
                    type='button'
                    key={String(v)}
                    aria-pressed={destination === v}
                    disabled={busy}
                    onClick={() => {
                      reset()
                      setDestination(v)
                    }}
                  >
                    {v ? t('linkWallet.new') : t('linkWallet.old')}
                  </button>
                ))}
              </div>
              <p>{destination ? t('linkWallet.newHint') : t('linkWallet.oldHint')}</p>
              {!review ? (
                <>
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
                      {!isPilotLnurl(lnurl) && <p>{t('linkWallet.enable')}</p>}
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
                    className={button}
                    disabled={busy || !text.trim() || (destination && !isPilotLnurl(lnurl))}
                    onClick={run}
                  >
                    {destination ? t('linkWallet.generate') : t('linkWallet.review')}
                  </button>
                </>
              ) : (
                <>
                  <strong className='break-all'>{review.offer.alias}</strong>
                  {!destination && (
                    <>
                      <p>{t('linkWallet.from')}</p>
                      <code className='break-all text-xs'>{ark}</code>
                    </>
                  )}
                  <p>{t('linkWallet.to')}</p>
                  {['arkAddress', 'onchainAddress', 'lnurl'].map((k, i) => (
                    <div className='break-all rounded-lg bg-muted p-2 font-mono text-xs' key={k}>
                      <strong>{['Arkade', 'Bitcoin', 'Lightning'][i]} </strong>
                      {review.offer[k as 'arkAddress' | 'onchainAddress' | 'lnurl']}
                    </div>
                  ))}
                  <p>
                    {t('linkWallet.expires')} {new Date(review.offer.expires).toLocaleTimeString()}
                  </p>
                  <p className='break-all text-xs'>
                    Lightning ·{' '}
                    {review.offer.lightningAddress ??
                      (review.offer.bolt12 ? 'BOLT 12 · ' + review.offer.bolt12 : t('alias.walletDefault'))}
                  </p>
                  {review.offer.lightningAddress ? <p>{t('alias.externalHint')}</p> : null}
                  {destination && !aliases.includes(review.offer.alias) ? (
                    <button
                      type='button'
                      className={button}
                      onClick={async () =>
                        setStatus((await copyToClipboard(JSON.stringify(review.offer))) ? 'copied' : 'failed')
                      }
                    >
                      {t('linkWallet.copy')}
                    </button>
                  ) : (
                    <>
                      <label className='flex gap-2'>
                        <input type='checkbox' checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
                        {t('linkWallet.consent')}
                      </label>
                      <button
                        type='button'
                        className={button + ' bg-primary text-primary-foreground'}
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
                </>
              )}
            </>
          )}
          <p role='status'>{busy ? t('linkWallet.working') : status ? feedback[status] : ''}</p>
        </div>
      </SheetModal>
    </>
  )
}
