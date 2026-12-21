import { useCallback, useContext, useEffect, useId, useRef, useState } from 'react'
import { ArrowRight, Loader2, RefreshCw, X } from 'lucide-react'
import type { OpenRfqAuction, OpenRfqOffer, Quote } from '@arkade-os/swap'
import { Drawer, DrawerContent, DrawerDescription, DrawerHeader, DrawerTitle } from '../../../components/ui/drawer'
import { extractError } from '../../../lib/error'
import '../../sections.css'
import { hapticTap } from '../../../lib/haptics'
import { newRequestId } from '../../../lib/requestId'
import { SwapsContext } from '../../../providers/swaps'
import { useTranslation } from '../../../providers/language'

interface DisplayAsset {
  assetId: string
  ticker: string
  decimals: number
  networkLabel?: string
}

interface QuoteChoicesProps {
  open: boolean
  network: string
  from: DisplayAsset
  to: DisplayAsset
  amount: bigint
  automaticAmount?: bigint
  allowSmartRouting?: boolean
  autoSearch?: boolean
  destination?: string
  onOpenChange: (open: boolean) => void
  onSmartRouting: () => void
  onChoose: (quote: Quote, offer: OpenRfqOffer) => void
}

export default function QuoteChoices({
  open,
  network,
  from,
  to,
  amount,
  automaticAmount,
  allowSmartRouting = true,
  autoSearch = false,
  destination,
  onOpenChange,
  onSmartRouting,
  onChoose,
}: QuoteChoicesProps) {
  const { openSwapQuotes, cancelOpenSwapQuotes, chooseSwapQuote } = useContext(SwapsContext)
  const api = useRef({ openSwapQuotes, cancelOpenSwapQuotes, chooseSwapQuote })
  api.current = { openSwapQuotes, cancelOpenSwapQuotes, chooseSwapQuote }
  const { t } = useTranslation()
  const descriptionId = useId()
  const [auction, setAuction] = useState<OpenRfqAuction>()
  const [loading, setLoading] = useState(false)
  const [selecting, setSelecting] = useState<string>()
  const [error, setError] = useState('')
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000))
  const request = useRef<string>()
  const selection = useRef<string>()
  const epoch = useRef(0)
  const searched = useRef(false)
  const openingInput = useRef<string>()
  const inputKey = `${network}:${from.assetId}:${from.decimals}:${to.assetId}:${to.decimals}:${amount}:${destination ?? ''}`
  const current = useRef({ inputKey, open })
  current.current = { inputKey, open }

  useEffect(() => {
    setAuction(undefined)
    setLoading(false)
    setSelecting(undefined)
    setError('')
    searched.current = false
    return () => {
      epoch.current += 1
      if (request.current)
        void Promise.resolve(api.current.cancelOpenSwapQuotes(request.current)).catch(() => undefined)
      request.current = undefined
      selection.current = undefined
      searched.current = false
      openingInput.current = undefined
    }
  }, [inputKey, open])

  useEffect(() => {
    openingInput.current = open ? current.current.inputKey : undefined
  }, [open])

  useEffect(() => {
    if (!open) return
    setNow(Math.floor(Date.now() / 1000))
    const timer = window.setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000)
    return () => window.clearInterval(timer)
  }, [open])

  const isCurrent = useCallback(
    (started: number) => epoch.current === started && current.current.inputKey === inputKey && current.current.open,
    [inputKey],
  )

  const findOffers = useCallback(async () => {
    if (loading || selecting || request.current) return
    searched.current = true
    const started = ++epoch.current
    setLoading(true)
    setAuction(undefined)
    setError('')
    try {
      const requestId = newRequestId()
      request.current = requestId
      const result = await api.current.openSwapQuotes(from.assetId, to.assetId, amount, requestId, destination)
      if (isCurrent(started)) setAuction(result)
    } catch (cause) {
      if (isCurrent(started)) setError(extractError(cause))
    } finally {
      if (isCurrent(started)) {
        request.current = undefined
        setLoading(false)
      }
    }
  }, [amount, destination, from.assetId, to.assetId, isCurrent, loading, selecting])

  useEffect(() => {
    if (open && autoSearch && openingInput.current === inputKey && !searched.current) void findOffers()
  }, [open, autoSearch, inputKey, findOffers])

  const choose = async (offer: OpenRfqOffer) => {
    if (!auction || loading || selection.current || offer.expiresAt <= Math.floor(Date.now() / 1000)) return
    const started = epoch.current
    selection.current = offer.id
    setSelecting(offer.id)
    setError('')
    try {
      const quote = await api.current.chooseSwapQuote(auction.id, offer.id)
      if (!isCurrent(started)) return
      if (quote.expiresAt <= Math.floor(Date.now() / 1000)) throw new Error(t('swap.offerExpired'))
      // `quoteBid` refuses this too; the screen still enforces the terms it showed.
      if (quote.take.amount < offer.toAmount || quote.give.amount > offer.fromAmount)
        throw new Error(t('swap.offerTermsChanged'))
      onChoose(quote, offer)
    } catch (cause) {
      if (isCurrent(started))
        setError((cause as Error)?.name === 'QuoteExpired' ? t('swap.offerExpired') : extractError(cause))
    } finally {
      if (isCurrent(started)) {
        selection.current = undefined
        setSelecting(undefined)
      }
    }
  }

  const offers = [...(auction?.bids ?? [])].sort((left, right) => {
    const expiryOrder = Number(left.expiresAt <= now) - Number(right.expiresAt <= now)
    if (expiryOrder) return expiryOrder
    return left.toAmount === right.toAmount ? left.id.localeCompare(right.id) : left.toAmount > right.toAmount ? -1 : 1
  })

  const bestOffer = offers.find((offer) => offer.expiresAt > now)
  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent className='sp-swap swap-drawer-content swap-quotes'>
        <DrawerHeader className='block border-b border-[var(--sp-rule)] px-5 pt-3 pb-4'>
          <div className='flex items-center justify-between gap-3 text-left'>
            <div className='min-w-0'>
              <DrawerTitle className='font-sans text-lg font-semibold tracking-[-0.02em]'>
                {t('swap.selectQuote')}
              </DrawerTitle>
              <DrawerDescription className='mt-1 font-mono text-xs text-[var(--sp-muted)]'>
                {formatQuoteAmount(amount, from.decimals)} {from.ticker} {t('swap.routeConnector')} {to.ticker}
                {to.networkLabel ? ` (${to.networkLabel})` : ''}
              </DrawerDescription>
            </div>
            <button
              type='button'
              aria-label={t('common.close')}
              className='sp-btn-icon sp-btn-icon--lg shrink-0 rounded-[10px]'
              onClick={() => onOpenChange(false)}
            >
              <X size={18} strokeWidth={1.75} aria-hidden='true' />
            </button>
          </div>
        </DrawerHeader>
        <div className='flex min-h-0 flex-col gap-4 overflow-y-auto px-5 pt-4 pb-5'>
          {bestOffer ? (
            <div className='dw-wave shrink-0 md:hidden'>
              <p className='font-mono text-xs uppercase tracking-wide'>
                {formatQuoteAmount(amount, from.decimals)} {from.ticker} · {bestOffer.solverName}
              </p>
              <strong className='my-2 block text-3xl font-semibold tracking-tight wrap-anywhere'>
                {formatQuoteAmount(bestOffer.toAmount, to.decimals)} {to.ticker}
              </strong>
              <p className='text-sm'>{t(to.networkLabel ? 'swap.receiveBeforeBitcoinFee' : 'swap.receive')}</p>
            </div>
          ) : null}
          {allowSmartRouting && automaticAmount !== undefined ? (
            <button
              type='button'
              aria-label={t('swap.useSmartRouting')}
              aria-describedby={`${descriptionId}-smart-amount`}
              className='flex min-h-16 items-center gap-3 rounded-[12px] border border-[var(--sp-rule-strong)] bg-[var(--sp-surface)] px-3.5 py-3 text-left transition-colors hover:bg-[var(--sp-hover)] focus-visible:outline-2 focus-visible:outline-[var(--brand-focus)] disabled:opacity-50'
              disabled={loading || Boolean(selecting)}
              onClick={() => {
                hapticTap()
                onSmartRouting()
              }}
            >
              <span className='min-w-0 flex-1 font-sans text-sm font-medium tracking-[-0.01em]'>
                {t('swap.smartRouting')}
              </span>
              <strong
                id={`${descriptionId}-smart-amount`}
                className='max-w-[55%] text-right font-mono text-sm font-medium tabular-nums [overflow-wrap:anywhere]'
              >
                {formatQuoteAmount(automaticAmount, to.decimals)} {to.ticker}
              </strong>
              <span aria-hidden='true' className='text-[var(--sp-muted)]'>
                <ArrowRight size={16} strokeWidth={1.75} />
              </span>
            </button>
          ) : null}
          <section aria-label={t('swap.openOffers')}>
            <div className='flex min-h-11 items-center justify-between gap-3 border-b border-[var(--sp-rule)] pb-1'>
              <h3 className='sp-eyebrow'>{t('swap.openOffers')}</h3>
              <button
                type='button'
                aria-label={t(auction ? 'swap.refreshOffers' : 'swap.findOpenOffers')}
                aria-busy={loading || undefined}
                className='sp-btn-compact min-h-9'
                disabled={loading || Boolean(selecting)}
                onClick={() => {
                  hapticTap()
                  void findOffers()
                }}
              >
                <RefreshCw
                  size={12}
                  strokeWidth={1.75}
                  className={loading ? 'animate-spin motion-reduce:animate-none' : undefined}
                  aria-hidden='true'
                />
                {t(auction ? 'swap.refreshOffersShort' : 'swap.findOpenOffers')}
              </button>
            </div>
            <div className='mt-3 flex flex-col gap-3'>
              <p className='text-xs leading-relaxed text-[var(--sp-muted)]'>{t('swap.openOffersPrivacy')}</p>
              {loading ? (
                <p
                  role='status'
                  className='flex items-center gap-2 py-4 font-mono text-xs uppercase tracking-[0.06em] text-[var(--sp-muted)]'
                >
                  <span className='sp-signal-dot' aria-hidden='true' />
                  {t('swap.collectingOffers')}
                </p>
              ) : null}
              {auction && offers.length === 0 ? (
                <p role='status' className='py-4 font-mono text-xs text-[var(--sp-muted)]'>
                  {t('swap.noOpenOffers')}
                </p>
              ) : null}
              {offers.length > 0 ? (
                <div className='dw-offers divide-y divide-[var(--sp-rule)] overflow-hidden rounded-[12px] border border-[var(--sp-rule)] bg-[var(--sp-surface)]'>
                  {offers.map((offer, index) => {
                    const expired = offer.expiresAt <= now
                    const best = index === 0 && !expired
                    return (
                      <article key={offer.id}>
                        <button
                          type='button'
                          aria-label={t('swap.selectProvider', { provider: offer.solverName })}
                          aria-describedby={`${descriptionId}-${offer.id}-identity ${descriptionId}-${offer.id}-amount${best ? ` ${descriptionId}-${offer.id}-best` : ''}`}
                          aria-busy={selecting === offer.id || undefined}
                          disabled={expired || loading || Boolean(selecting)}
                          className={`grid w-full grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-3 px-3.5 py-3 text-left transition-colors hover:bg-[var(--sp-hover)] focus-visible:-outline-offset-2 focus-visible:outline-2 focus-visible:outline-[var(--brand-focus)] disabled:opacity-45 ${best ? 'sp-quote-best' : ''}`}
                          onClick={() => {
                            hapticTap()
                            void choose(offer)
                          }}
                        >
                          <span className='min-w-0'>
                            <span className='flex flex-wrap items-center gap-x-2 gap-y-1'>
                              <span className='font-sans text-sm font-medium [overflow-wrap:anywhere]'>
                                {offer.solverName}
                              </span>
                              {best ? (
                                <span
                                  id={`${descriptionId}-${offer.id}-best`}
                                  className='inline-flex items-center gap-1 font-mono text-[10px] font-medium uppercase tracking-[0.06em] text-[var(--sp-signal-text)]'
                                >
                                  <span className='sp-signal-dot' aria-hidden='true' />
                                  {t('swap.bestReceiveAmount')}
                                </span>
                              ) : null}
                            </span>
                            <span
                              id={`${descriptionId}-${offer.id}-identity`}
                              className='mt-1 block font-mono text-[11px] text-[var(--sp-muted)]'
                            >
                              {offer.solverPubkey.slice(0, 6)}…{offer.solverPubkey.slice(-6)}
                            </span>
                          </span>
                          <span id={`${descriptionId}-${offer.id}-amount`} className='min-w-0 text-right'>
                            <strong className='block font-mono text-sm font-semibold tabular-nums [overflow-wrap:anywhere]'>
                              {formatQuoteAmount(offer.toAmount, to.decimals)} {to.ticker}
                            </strong>
                            <span className='mt-1 block font-mono text-[11px] text-[var(--sp-muted)]'>
                              {expired
                                ? t('swap.offerExpired')
                                : t('swap.offerExpiresIn', { seconds: offer.expiresAt - now })}
                            </span>
                          </span>
                          <span
                            aria-hidden='true'
                            className='flex w-4 items-center justify-center text-[var(--sp-muted)]'
                          >
                            {selecting === offer.id ? (
                              <Loader2
                                size={15}
                                strokeWidth={1.75}
                                className='animate-spin motion-reduce:animate-none'
                              />
                            ) : (
                              <ArrowRight size={15} strokeWidth={1.75} />
                            )}
                          </span>
                        </button>
                      </article>
                    )
                  })}
                </div>
              ) : null}
              {offers.length > 0 ? (
                <p className='text-xs text-[var(--sp-muted)]'>{t('swap.offerPricingNote')}</p>
              ) : null}
              {to.networkLabel ? (
                <p className='text-xs text-[var(--sp-muted)]'>{t('swap.offerBitcoinFeeNote')}</p>
              ) : null}
            </div>
          </section>
          {error ? (
            <p role='alert' className='swap-confirm-error'>
              {error}
            </p>
          ) : null}
          <details className='border-t border-[var(--sp-rule)] pt-1 text-xs text-[var(--sp-muted)]'>
            <summary className='min-h-11 cursor-pointer rounded py-3 font-mono text-[11px] uppercase tracking-[0.06em] focus-visible:outline-2 focus-visible:outline-[var(--brand-focus)]'>
              {t('swap.aboutOffers')}
            </summary>
            <p className='pt-1 leading-relaxed'>{t('swap.openOffersDisclosure')}</p>
          </details>
        </div>
      </DrawerContent>
    </Drawer>
  )
}

export function formatQuoteAmount(amount: bigint, decimals: number): string {
  if (amount < 0n) return `-${formatQuoteAmount(-amount, decimals)}`
  if (decimals === 0) return amount.toString()
  const digits = amount.toString().padStart(decimals + 1, '0')
  const fraction = digits.slice(-decimals).replace(/0+$/, '')
  return `${digits.slice(0, -decimals)}${fraction ? `.${fraction}` : ''}`
}
