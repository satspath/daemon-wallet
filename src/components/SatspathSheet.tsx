import { useEffect, useRef, useState } from 'react'
import type { IWallet, PaymentRouter, RouteQuote } from '@arkade-os/sdk'
import { ShieldCheck } from 'lucide-react'
import { ImportOwnerContact } from './OwnerContact'
import { requiresOwner } from '../lib/ownerIdentity'
import { canonicalizeSatspathAlias } from '../lib/satspathHistory'
import Button from './Button'
import BrandMark from './BrandMark'
import ErrorMessage from './Error'
import FlexCol from './FlexCol'
import InputContainer from './InputContainer'
import SheetModal from './SheetModal'
import '../screens/sections.css'
import { prettyDate, prettyNumber } from '../lib/format'
import {
  formatSatspathNetwork,
  matchesArkOperator,
  SATSPATH_MAX_SATS,
  satspathOperatorOrigin,
  satspathRailLabel,
  satspathTarget,
  scheduleProofExpiry,
  translateSatspathError,
  validateSatspathBinding,
  walletToSatspathNetwork,
  type SatspathAdapterLike,
  type SatspathRail,
  type SatspathVerification,
} from '../lib/satspath'
import { translateRecipientError, verifyRecipient } from '../lib/recipientTrust'
import { selectSatspathRoute } from '../lib/satspathAuto'
import { useTranslation } from '../providers/language'

interface SatspathSheetProps {
  isOpen: boolean
  onClose: () => void
  onApply: (verification: SatspathVerification, pendingLnSend?: RouteQuote) => void
  walletNetwork: string | undefined
  operatorUrl: string | undefined
  onchainAllowed: boolean
  offchainAllowed?: boolean
  operatorSigner?: string
  initialAlias?: string
  initialOwnerText?: string
  initialAmountSats?: number
  autoReady?: boolean
  wallet: IWallet
  getRouter: () => Promise<PaymentRouter>
  maxExitSats?: () => Promise<number>
  availableBalance: number
  ownArkAddress?: string
  /** Test seam for injecting an adapter loader without touching production dynamic imports. */
  loadAdapter?: () => Promise<SatspathAdapterLike>
}

interface RouteCandidate {
  readonly verification: SatspathVerification
  readonly pendingLnSend?: RouteQuote
  readonly comparedRails: SatspathRail[]
}

interface SelectedRoute extends RouteCandidate {
  readonly feeSats: number
  readonly totalSats: number
  readonly expiresAt: number
  readonly maxBudgetSats?: number
}

export default function SatspathSheet({
  isOpen,
  onClose,
  onApply,
  walletNetwork,
  operatorUrl,
  onchainAllowed,
  offchainAllowed = false,
  operatorSigner,
  initialAlias,
  initialOwnerText,
  initialAmountSats,
  autoReady = true,
  wallet,
  getRouter,
  maxExitSats,
  availableBalance,
  ownArkAddress,
  loadAdapter,
}: SatspathSheetProps) {
  const { language, t } = useTranslation()

  const [alias, setAlias] = useState('')
  const [amountText, setAmountText] = useState('')
  const [sendMax, setSendMax] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<SelectedRoute | null>(null)
  const reviewRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!selected) return
    reviewRef.current?.focus({ preventScroll: true })
    reviewRef.current?.scrollIntoView?.({ block: 'start' })
  }, [selected])

  const requestIdRef = useRef(0)
  const autoPending = useRef(false)
  const wasOpenRef = useRef(false)
  const mountedRef = useRef(true)
  const getRouterRef = useRef(getRouter)
  getRouterRef.current = getRouter

  const normalizedOperatorUrl = operatorUrl ?? ''
  const onchainNet = walletToSatspathNetwork(walletNetwork, 'onchain')
  const lightningNet = walletToSatspathNetwork(walletNetwork, 'lightning')
  const arkNet = walletToSatspathNetwork(walletNetwork, 'ark')
  const hasAnyNetworkSupport = Boolean(onchainNet || lightningNet || arkNet)

  const onchainEligible = Boolean(onchainAllowed && onchainNet)
  const canonical = canonicalizeSatspathAlias(alias) ?? ''
  const strict = requiresOwner(canonical, walletNetwork)
  const lightningEligible = Boolean(offchainAllowed && lightningNet && !strict)
  const arkEligible = Boolean(offchainAllowed && arkNet && satspathOperatorOrigin(operatorUrl) && operatorSigner)
  const anyEligible = onchainEligible || lightningEligible || arkEligible

  const unavailable = !anyEligible
    ? !hasAnyNetworkSupport
      ? t('satspath.errorUnsupportedNetwork')
      : !onchainAllowed && !offchainAllowed
        ? t('satspath.errorNoEligibleRoute')
        : arkNet && offchainAllowed && !satspathOperatorOrigin(operatorUrl)
          ? t('satspath.invalidOperatorOrigin')
          : arkNet && offchainAllowed && !operatorSigner
            ? t('satspath.invalidOperatorPin')
            : !offchainAllowed
              ? t('satspath.offchainNotAllowed')
              : t('satspath.errorOnchainNotAllowed')
    : ''

  const hasValidMaxBalance =
    typeof availableBalance === 'number' &&
    Number.isSafeInteger(availableBalance) &&
    availableBalance > 0 &&
    availableBalance <= SATSPATH_MAX_SATS
  const maxDisabled = Boolean(unavailable) || loading || !hasValidMaxBalance

  const context = JSON.stringify([
    walletNetwork ?? '',
    normalizedOperatorUrl,
    operatorSigner ?? '',
    onchainAllowed,
    offchainAllowed,
    availableBalance,
    ownArkAddress ?? '',
  ])
  const contextRef = useRef(context)
  const walletRef = useRef(wallet)
  const latestRef = useRef({
    isOpen,
    context,
    wallet,
    alias,
    amountText,
    sendMax,
    requestInvoice: lightningEligible,
  })
  // Updated during render so in-flight isCurrent() checks reject stale work even before effects flush.
  latestRef.current = {
    isOpen,
    context,
    wallet,
    alias,
    amountText,
    sendMax,
    requestInvoice: lightningEligible,
  }

  const invalidateInFlight = () => {
    requestIdRef.current += 1
    setLoading(false)
  }

  useEffect(() => {
    const opening = isOpen && !wasOpenRef.current
    const invalidated = !isOpen || opening || contextRef.current !== context || walletRef.current !== wallet
    if (opening) {
      autoPending.current = Boolean(initialAlias && initialAmountSats)
      setAlias(initialAlias ?? '')
      setAmountText(
        initialAmountSats &&
          Number.isSafeInteger(initialAmountSats) &&
          initialAmountSats > 0 &&
          initialAmountSats <= SATSPATH_MAX_SATS
          ? String(initialAmountSats)
          : '',
      )
    }
    if (invalidated) {
      requestIdRef.current += 1
      if (!opening && sendMax) {
        // Never silently turn a Max budget into a manual exact receiver amount.
        setAmountText('')
      }
      setSendMax(false)
      setError('')
      setSelected(null)
      setLoading(false)
    }
    contextRef.current = context
    walletRef.current = wallet
    wasOpenRef.current = isOpen
  }, [isOpen, initialAlias, initialAmountSats, context, wallet, sendMax])

  // Cancel any pending async update on unmount while staying safe under React StrictMode remounts.
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      requestIdRef.current += 1
    }
  }, [])

  // verification.expiresAt already caps the auto quote to the earliest proof/quote/price deadline.
  useEffect(() => {
    if (!isOpen || !selected) return
    return scheduleProofExpiry(selected.expiresAt, () => {
      setSelected(null)
      setError(t('satspath.quoteExpired'))
    })
  }, [isOpen, selected, t])

  const clearReviewAndInvalidate = () => {
    autoPending.current = false
    invalidateInFlight()
    setSelected(null)
    setError('')
  }

  const handleAliasChange = (value: string) => {
    clearReviewAndInvalidate()
    setAlias(value)
  }

  const handleAmountChange = (value: string) => {
    clearReviewAndInvalidate()
    setSendMax(false)
    setAmountText(value)
  }

  const handleToggleMax = () => {
    if (maxDisabled) return
    clearReviewAndInvalidate()
    if (sendMax) {
      setSendMax(false)
      setAmountText('')
      return
    }
    setSendMax(true)
    setAmountText(String(availableBalance))
  }

  const validateRoute = (
    route: RouteCandidate,
    maxBudgetSats?: number,
  ): { readonly ok: true; readonly selected: SelectedRoute } | { readonly ok: false; readonly message: string } => {
    const { verification, pendingLnSend } = route
    const nowSec = Math.floor(Date.now() / 1000)
    if (typeof verification.expiresAt !== 'number' || !Number.isSafeInteger(verification.expiresAt)) {
      return { ok: false, message: translateSatspathError('invalid_binding', t) }
    }
    if (verification.expiresAt <= nowSec) {
      return { ok: false, message: t('satspath.quoteExpired') }
    }
    if (verification.rail === 'lightning' && !pendingLnSend) {
      return { ok: false, message: translateSatspathError('invalid_quote', t) }
    }
    const bindingFailure = validateSatspathBinding(
      verification,
      {
        ...satspathTarget(verification),
        ...(pendingLnSend ? { pendingLnSend } : {}),
        operatorSigner,
        onchainAllowed,
        offchainAllowed,
        satoshis: verification.amountSats,
        network: walletNetwork,
        operatorUrl: normalizedOperatorUrl,
      },
      nowSec,
    )
    if (bindingFailure) {
      return {
        ok: false,
        message:
          bindingFailure === 'expired_proof' ? t('satspath.quoteExpired') : translateSatspathError(bindingFailure, t),
      }
    }
    if (
      verification.rail === 'ark' &&
      ownArkAddress !== undefined &&
      (!verification.operatorPin || !matchesArkOperator(ownArkAddress, verification.operatorPin, verification.network))
    ) {
      return { ok: false, message: translateSatspathError('invalid_operator_pin', t) }
    }
    const feeSats = verification.autoFeeSats
    if (typeof feeSats !== 'number' || !Number.isSafeInteger(feeSats) || feeSats < 0) {
      return { ok: false, message: translateSatspathError('invalid_quote', t) }
    }
    if (verification.rail === 'lightning' && pendingLnSend && pendingLnSend.fee !== feeSats) {
      return { ok: false, message: translateSatspathError('invalid_quote', t) }
    }
    const totalSats = verification.amountSats + feeSats
    if (!Number.isSafeInteger(totalSats) || totalSats > availableBalance) {
      return { ok: false, message: t('send.insufficientFundsDetail', { balance: prettyNumber(availableBalance) }) }
    }
    if (maxBudgetSats !== undefined && (maxBudgetSats !== availableBalance || totalSats !== maxBudgetSats)) {
      return { ok: false, message: translateSatspathError('invalid_quote', t) }
    }
    return {
      ok: true,
      selected: {
        ...route,
        feeSats,
        totalSats,
        expiresAt: verification.expiresAt,
        ...(maxBudgetSats !== undefined ? { maxBudgetSats } : {}),
      },
    }
  }

  const findRoute = async (automatic: boolean) => {
    autoPending.current = false
    if (unavailable || loading || !alias.trim() || !amountText.trim()) return

    const requestSendMax = !automatic && sendMax
    const requestAmountText = requestSendMax ? String(availableBalance) : amountText
    if (requestSendMax && (!hasValidMaxBalance || amountText !== String(availableBalance))) return

    const requestId = requestIdRef.current + 1
    requestIdRef.current = requestId
    const snapshot = {
      context,
      wallet,
      alias,
      amountText: requestAmountText,
      sendMax: requestSendMax,
      maxBudgetSats: requestSendMax ? availableBalance : undefined,
      requestInvoice: lightningEligible,
    }
    const isCurrent = () =>
      mountedRef.current &&
      requestIdRef.current === requestId &&
      latestRef.current.isOpen &&
      latestRef.current.context === snapshot.context &&
      latestRef.current.wallet === snapshot.wallet &&
      latestRef.current.alias === snapshot.alias &&
      latestRef.current.amountText === snapshot.amountText &&
      latestRef.current.sendMax === snapshot.sendMax &&
      latestRef.current.requestInvoice === snapshot.requestInvoice

    setLoading(true)
    setSelected(null)
    setError('')

    let result: Awaited<ReturnType<typeof selectSatspathRoute>>
    try {
      result = await selectSatspathRoute({
        alias: snapshot.alias,
        amountSatsText: snapshot.amountText,
        walletNetwork,
        operatorUrl,
        operatorSigner,
        onchainAllowed,
        offchainAllowed,
        requestInvoice: !automatic && snapshot.requestInvoice,
        availableBalance,
        ownArkAddress,
        wallet: snapshot.wallet,
        getRouter: () => getRouterRef.current(),
        isCurrent,
        loadAdapter,
        ...(snapshot.sendMax ? { sendMax: true, maxExitSats } : {}),
      })
    } catch {
      if (!isCurrent()) return
      setLoading(false)
      setError(t('satspath.errorResolutionFailed'))
      return
    }

    if (!isCurrent()) return
    if (!result.ok) {
      setLoading(false)
      setError(translateSatspathError(result.code, t))
      return
    }
    let verification: SatspathVerification
    try {
      verification = await verifyRecipient(result.verification, 'review', isCurrent, snapshot.wallet)
    } catch (error) {
      if (isCurrent()) {
        setError(translateRecipientError(error, t))
        setLoading(false)
      }
      return
    }
    if (!isCurrent()) return
    setLoading(false)
    const checked = validateRoute(
      {
        verification,
        pendingLnSend: result.pendingLnSend,
        comparedRails: result.comparedRails,
      },
      snapshot.maxBudgetSats,
    )
    if (!checked.ok) {
      setError(checked.message)
      return
    }
    setSelected(checked.selected)
  }

  const handleFindRoute = () => void findRoute(false)

  // Wait until opening the sheet has committed both fields. Scanning never
  // grants permission to request an invoice, apply a quote or sign.
  useEffect(() => {
    if (
      !isOpen ||
      !autoPending.current ||
      !autoReady ||
      unavailable ||
      loading ||
      sendMax ||
      alias !== initialAlias ||
      amountText !== String(initialAmountSats)
    )
      return
    void findRoute(true)
  })

  const handleUseSelected = () => {
    if (!selected || !mountedRef.current || !isOpen) return
    const checked = validateRoute(selected, selected.maxBudgetSats)
    if (!checked.ok) {
      setSelected(null)
      setError(checked.message)
      return
    }
    onApply(checked.selected.verification, checked.selected.pendingLnSend)
    onClose()
  }

  const proofSourceLabel = (source: SatspathVerification['proofSource']) =>
    source === 'signed_profile' ? t('satspath.sourceSignedProfile') : t('satspath.sourceDnssec')

  const findDisabled =
    Boolean(unavailable) || loading || !alias.trim() || !amountText.trim() || (sendMax && !hasValidMaxBalance)
  const activeIsLightning = selected?.verification.rail === 'lightning'
  const selectedIsMax = selected?.maxBudgetSats !== undefined

  return (
    <SheetModal ariaLabel={t('satspath.sheetTitle')} isOpen={isOpen} onClose={onClose}>
      <div className='sp-sheet' data-vaul-no-drag>
        <div className='sp-sheet-header'>
          <div className='sp-sheet-title-row flex-wrap max-[370px]:!gap-1'>
            <BrandMark size={28} />
            <h2 id='satspath-sheet-title' className='sp-sheet-title max-[370px]:!text-base'>
              {t('satspath.sheetTitle')}
            </h2>
            <span className='ml-auto inline-flex items-center gap-1.5 max-[370px]:!px-1.5 rounded-full border border-[var(--sp-rule-strong)] px-2.5 py-1 font-mono text-xs'>
              <span className='sp-signal-dot' aria-hidden='true' />
              <span className='sr-only'>{t('satspath.networkLabel')}</span>
              <span data-testid='satspath-network'>{formatSatspathNetwork(walletNetwork)}</span>
            </span>
          </div>
          <p className='sp-sheet-subtitle'>{t('satspath.privacyHint')}</p>
        </div>

        {unavailable ? (
          <div role='alert'>
            <ErrorMessage error text={unavailable} />
          </div>
        ) : null}

        <InputContainer label={t('satspath.aliasLabel')}>
          <input
            id='satspath-alias'
            data-testid='satspath-alias'
            type='text'
            inputMode='email'
            autoComplete='off'
            autoCorrect='off'
            autoCapitalize='none'
            spellCheck={false}
            aria-label={t('satspath.aliasLabel')}
            aria-describedby='satspath-method-desc'
            placeholder='chelo@example.com'
            className='input font-mono'
            value={alias}
            onChange={(e) => handleAliasChange(e.target.value)}
            disabled={loading}
          />
        </InputContainer>

        {isOpen && strict && !selected && wallet ? (
          <ImportOwnerContact
            key={canonical}
            alias={canonical}
            wallet={wallet}
            initial={canonical === initialAlias ? initialOwnerText : undefined}
          />
        ) : null}
        <InputContainer label={t(sendMax ? 'satspath.maxBudgetLabel' : 'satspath.amountLabel')}>
          <input
            id='satspath-amount'
            data-testid='satspath-amount'
            type='text'
            inputMode='numeric'
            autoComplete='off'
            spellCheck={false}
            aria-label={t(sendMax ? 'satspath.maxBudgetLabel' : 'satspath.amountLabel')}
            aria-describedby={sendMax ? 'satspath-max-desc' : undefined}
            placeholder='21000'
            className='input min-w-0 flex-1 font-mono text-xl! font-semibold! tabular-nums'
            value={amountText}
            onChange={(e) => handleAmountChange(e.target.value)}
            disabled={loading}
          />
          <button
            type='button'
            data-testid='satspath-max'
            aria-pressed={sendMax}
            aria-describedby={sendMax ? 'satspath-max-desc' : undefined}
            disabled={maxDisabled}
            onClick={handleToggleMax}
            className='inline-flex min-h-11 min-w-16 shrink-0 items-center justify-center rounded-[var(--sp-radius-chip)] border border-[var(--sp-rule-strong)] bg-[var(--sp-surface-raised)] px-3 font-mono text-xs font-semibold uppercase tracking-[0.06em] text-foreground motion-safe:transition-colors hover:bg-[var(--sp-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] disabled:cursor-not-allowed disabled:opacity-45 aria-pressed:border-foreground aria-pressed:bg-foreground aria-pressed:text-background'
          >
            {t('satspath.maxButton')}
          </button>
        </InputContainer>

        {sendMax ? (
          <p
            id='satspath-max-desc'
            role='note'
            data-testid='satspath-max-notice'
            className='-mt-2 text-sm leading-snug text-foreground'
            aria-live='polite'
          >
            {t('satspath.maxFeeDeductedNotice', { balance: prettyNumber(availableBalance, 0) })}
          </p>
        ) : hasValidMaxBalance ? (
          <p className='-mt-2 text-right font-mono text-xs text-[var(--sp-muted)]' data-testid='satspath-available'>
            {t('send.available', { amount: prettyNumber(availableBalance, 0) + ' sats' })}
          </p>
        ) : null}

        {lightningEligible ? (
          <div
            id='satspath-method-desc'
            role='note'
            data-testid='satspath-lightning-notice'
            className='rounded-[var(--sp-radius-control)] border border-[var(--sp-rule-strong)] bg-[var(--sp-surface)] px-3 py-2 text-xs leading-relaxed text-foreground'
          >
            {t(sendMax ? 'satspath.maxLightningNotice' : 'satspath.autoLightningNotice')}
          </div>
        ) : (
          <p id='satspath-method-desc' className='text-xs leading-relaxed text-[var(--sp-muted)]'>
            {t('satspath.autoNoLightningNotice')}
          </p>
        )}

        {error ? (
          <div role='alert'>
            <ErrorMessage error text={error} />
          </div>
        ) : null}

        {loading ? (
          <div
            role='status'
            aria-live='polite'
            className='flex items-center gap-2 font-mono text-xs uppercase tracking-[0.06em] text-[var(--sp-muted)]'
          >
            <span className='sp-signal-dot' aria-hidden='true' />
            <span>{t('satspath.resolving')}</span>
          </div>
        ) : null}

        {selected ? (
          <div
            ref={reviewRef}
            tabIndex={-1}
            role='status'
            aria-live='polite'
            data-testid='satspath-verified-review'
            className='sp-dossier focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)]'
          >
            <div className='sp-dossier__head'>
              <span className='sp-dossier__title'>
                <ShieldCheck size={16} strokeWidth={1.75} className='text-[var(--sp-signal-text)]' aria-hidden='true' />
                {t('satspath.reviewHeading')}
              </span>
              <span className='sp-signal-dot' aria-hidden='true' />
            </div>
            <dl className='sp-dossier__grid'>
              <div className='sp-dossier__row'>
                <dt className='sp-dossier__key'>{t('satspath.railLabel')}</dt>
                <dd className='sp-dossier__val'>{satspathRailLabel(selected.verification.rail, t)}</dd>
              </div>
              <div className='sp-dossier__row sp-dossier__row--stack'>
                <dt className='sp-dossier__key'>{t('satspath.aliasLabel')}</dt>
                <dd className='sp-dossier__val'>{selected.verification.displayAlias}</dd>
              </div>
              <div className='sp-dossier__row sp-dossier__row--stack'>
                <dt className='sp-dossier__key'>
                  {activeIsLightning ? t('satspath.invoiceLabel') : t('satspath.destinationLabel')}
                </dt>
                <dd className='sp-dossier__val' data-testid='satspath-verified-address'>
                  {selected.verification.address}
                </dd>
              </div>
              <div className='sp-dossier__row'>
                <dt className='sp-dossier__key'>
                  {t(selectedIsMax ? 'satspath.recipientAmountLabel' : 'satspath.amountLabel')}
                </dt>
                <dd className='sp-dossier__val' data-testid='satspath-verified-amount'>
                  {prettyNumber(selected.verification.amountSats, 0)} sats
                </dd>
              </div>
              <div className='sp-dossier__row'>
                <dt className='sp-dossier__key'>{t('satspath.feeLabel')}</dt>
                <dd className='sp-dossier__val' data-testid='satspath-verified-fee'>
                  {prettyNumber(selected.feeSats, 0)} sats
                </dd>
              </div>
              <div className='sp-dossier__row'>
                <dt className='sp-dossier__key'>
                  {t(selectedIsMax ? 'satspath.maxTotalLabel' : 'satspath.totalLabel')}
                </dt>
                <dd className='sp-dossier__val' data-testid='satspath-verified-total'>
                  {prettyNumber(selected.totalSats, 0)} sats
                </dd>
              </div>
              <div className='sp-dossier__row'>
                <dt className='sp-dossier__key'>{t('satspath.networkLabel')}</dt>
                <dd className='sp-dossier__val'>{formatSatspathNetwork(selected.verification.network)}</dd>
              </div>
              <div className='sp-dossier__row'>
                <dt className='sp-dossier__key'>{t('satspath.sourceLabel')}</dt>
                <dd className='sp-dossier__val'>{proofSourceLabel(selected.verification.proofSource)}</dd>
              </div>
              {selected.verification.recipient ? (
                <div className='sp-dossier__row sp-dossier__row--stack'>
                  <dt className='sp-dossier__key'>
                    {selected.verification.recipient.owner
                      ? t('satspath.ownerVerified')
                      : selected.verification.recipient.firstUse
                        ? t('satspath.newIdentity')
                        : t('satspath.knownIdentity')}
                  </dt>
                  <dd className='sp-dossier__val'>
                    {selected.verification.recipient.owner?.fingerprint ?? selected.verification.recipient.identity}
                  </dd>
                </div>
              ) : null}
              {selected.verification.proofSource === 'dnssec' ? (
                <div className='sp-dossier__row sp-dossier__row--stack'>
                  <dt className='sp-dossier__key'>{t('satspath.dnsNameLabel')}</dt>
                  <dd className='sp-dossier__val'>{selected.verification.proofSubject}</dd>
                </div>
              ) : null}
              {selected.comparedRails.length > 0 ? (
                <div className='sp-dossier__row sp-dossier__row--stack'>
                  <dt className='sp-dossier__key'>{t('satspath.comparedRailsLabel')}</dt>
                  <dd className='sp-dossier__val' data-testid='satspath-compared-rails'>
                    {selected.comparedRails.map((rail) => satspathRailLabel(rail, t)).join(' · ')}
                  </dd>
                </div>
              ) : null}
              <div className='sp-dossier__row'>
                <dt className='sp-dossier__key'>{t('satspath.expiryLabel')}</dt>
                <dd className='sp-dossier__val'>{prettyDate(selected.expiresAt, language)}</dd>
              </div>
            </dl>
            <p className='sp-dossier__note'>{t('satspath.handoffNotice')}</p>
          </div>
        ) : null}

        <FlexCol gap='0.5rem'>
          {selected ? (
            <>
              <Button
                label={activeIsLightning ? t('satspath.useInvoice') : t('satspath.useVerifiedAddress')}
                onClick={handleUseSelected}
                testId='satspath-use-verified'
              />
              <Button
                label={
                  initialAlias && initialAmountSats && lightningEligible
                    ? t('satspath.findRouteWithInvoice')
                    : t('satspath.recompareAction')
                }
                secondary
                onClick={handleFindRoute}
                disabled={findDisabled}
                loading={loading}
                testId='satspath-recompare'
              />
            </>
          ) : (
            <Button
              label={lightningEligible ? t('satspath.findRouteWithInvoice') : t('satspath.findBestRoute')}
              onClick={handleFindRoute}
              disabled={findDisabled}
              loading={loading}
              testId='satspath-resolve'
            />
          )}
          <Button label={t('common.cancel')} secondary onClick={onClose} testId='satspath-cancel' />
        </FlexCol>
      </div>
    </SheetModal>
  )
}
