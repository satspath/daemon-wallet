import { useEffect, useRef, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import Button from './Button'
import ErrorMessage from './Error'
import FlexCol from './FlexCol'
import InputContainer from './InputContainer'
import SheetModal from './SheetModal'
import '../screens/sections.css'
import { prettyDate, prettyNumber } from '../lib/format'
import {
  formatSatspathNetwork,
  resolveSatspath,
  satspathOperatorOrigin,
  satspathRailLabel,
  satspathTarget,
  type SatspathRail,
  SATSPATH_MAX_SATS,
  scheduleProofExpiry,
  translateSatspathError,
  validateSatspathBinding,
  walletToSatspathNetwork,
  type SatspathAdapterLike,
  type SatspathVerification,
} from '../lib/satspath'
import { useTranslation } from '../providers/language'

type VerificationMode = 'dnssec' | 'signed_profile'

interface SatspathSheetProps {
  isOpen: boolean
  onClose: () => void
  onApply: (verification: SatspathVerification) => void
  walletNetwork: string | undefined
  operatorUrl: string | undefined
  onchainAllowed: boolean
  offchainAllowed?: boolean
  operatorSigner?: string
  initialAmountSats?: number
  /** Test seam for injecting an adapter loader without touching production dynamic imports. */
  loadAdapter?: () => Promise<SatspathAdapterLike>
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
  initialAmountSats,
  loadAdapter,
}: SatspathSheetProps) {
  const { language, t } = useTranslation()

  const [rail, setRail] = useState<SatspathRail>('onchain')
  const [peerPin, setPeerPin] = useState('')
  const [mode, setMode] = useState<VerificationMode>('dnssec')
  const [alias, setAlias] = useState('')
  const [amountText, setAmountText] = useState('')
  const [identityPin, setIdentityPin] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [verified, setVerified] = useState<SatspathVerification | null>(null)
  const reviewRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!verified) return
    reviewRef.current?.focus({ preventScroll: true })
    reviewRef.current?.scrollIntoView?.({ block: 'start' })
  }, [verified])

  const requestIdRef = useRef(0)
  const wasOpenRef = useRef(false)
  const normalizedOperatorUrl = operatorUrl ?? ''
  const context = JSON.stringify([
    walletNetwork,
    normalizedOperatorUrl,
    operatorSigner,
    onchainAllowed,
    offchainAllowed,
  ])
  const contextRef = useRef(context)
  const lightning = rail === 'lightning'
  const ark = rail === 'ark'
  const signed = lightning || (rail === 'onchain' && mode === 'signed_profile')
  const unavailable = !walletToSatspathNetwork(walletNetwork, rail)
    ? t('satspath.errorUnsupportedNetwork')
    : ark && !satspathOperatorOrigin(operatorUrl)
      ? t('satspath.invalidOperatorOrigin')
      : ark && !operatorSigner
        ? t('satspath.invalidOperatorPin')
        : rail === 'onchain'
          ? !onchainAllowed
            ? t('satspath.errorOnchainNotAllowed')
            : ''
          : !offchainAllowed
            ? t('satspath.offchainNotAllowed')
            : ''

  const invalidateInFlight = () => {
    requestIdRef.current += 1
    setLoading(false)
  }

  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      setRail('onchain')
      setAlias('')
      setAmountText(
        initialAmountSats &&
          Number.isSafeInteger(initialAmountSats) &&
          initialAmountSats > 0 &&
          initialAmountSats <= SATSPATH_MAX_SATS
          ? String(initialAmountSats)
          : '',
      )
    }
    if (!isOpen || !wasOpenRef.current || contextRef.current !== context) {
      requestIdRef.current += 1
      setMode('dnssec')
      setIdentityPin('')
      setPeerPin('')
      setError('')
      setVerified(null)
      setLoading(false)
    }
    contextRef.current = context
    wasOpenRef.current = isOpen
  }, [isOpen, initialAmountSats, context])

  // Cancel any pending async update on unmount.
  useEffect(() => {
    return () => {
      requestIdRef.current += 1
    }
  }, [])

  // Invalidate the preview as soon as a finite proof expiry passes (supports >24.85d TTLs).
  useEffect(() => {
    if (!isOpen || !verified || verified.expiresAt === null) return
    return scheduleProofExpiry(verified.expiresAt, () => {
      setVerified(null)
      setError(t('satspath.errorExpiredProof'))
    })
  }, [isOpen, verified, t])

  const clearReviewAndInvalidate = () => {
    invalidateInFlight()
    setVerified(null)
    setError('')
  }

  const handleModeChange = (nextMode: VerificationMode) => {
    if (nextMode === mode) return
    clearReviewAndInvalidate()
    setMode(nextMode)
    if (nextMode === 'dnssec') {
      setIdentityPin('')
    }
  }

  const handleAliasChange = (value: string) => {
    clearReviewAndInvalidate()
    setAlias(value)
  }

  const handleAmountChange = (value: string) => {
    clearReviewAndInvalidate()
    setAmountText(value)
  }

  const handleIdentityPinChange = (value: string) => {
    clearReviewAndInvalidate()
    setIdentityPin(value)
  }

  const handleResolve = async () => {
    if (unavailable || loading) return
    if (signed && !identityPin.trim()) {
      setVerified(null)
      setError(t('satspath.errorInvalidIdentityPin'))
      return
    }

    const requestId = requestIdRef.current + 1
    requestIdRef.current = requestId

    setLoading(true)
    setVerified(null)
    setError('')

    const result = await resolveSatspath(
      {
        alias,
        amountSatsText: amountText,
        rail,
        identityPin: signed ? identityPin : undefined,
        receiverPin: lightning ? peerPin : undefined,
        requestInvoice: lightning,
        operatorPin: ark ? peerPin : undefined,
        operatorSigner,
        walletNetwork,
        operatorUrl,
        onchainAllowed,
        offchainAllowed,
      },
      loadAdapter,
    )

    if (requestIdRef.current !== requestId || contextRef.current !== context) return
    setLoading(false)
    if (!result.ok) {
      setError(translateSatspathError(result.code, t))
      return
    }
    setVerified(result.verification)
  }

  const handleUseVerified = () => {
    if (!verified) return
    const bindingFailure = validateSatspathBinding(verified, {
      ...satspathTarget(verified),
      operatorSigner,
      onchainAllowed,
      offchainAllowed,
      satoshis: verified.amountSats,
      network: walletNetwork,
      operatorUrl: normalizedOperatorUrl,
    })
    if (bindingFailure) {
      setVerified(null)
      setError(translateSatspathError(bindingFailure, t))
      return
    }
    onApply(verified)
    onClose()
  }

  const proofSourceLabel = (source: SatspathVerification['proofSource']) =>
    source === 'signed_profile' ? t('satspath.sourceSignedProfile') : t('satspath.sourceDnssec')

  const resolveDisabled =
    Boolean(unavailable) ||
    loading ||
    !alias.trim() ||
    !amountText.trim() ||
    (signed && !identityPin.trim()) ||
    (rail !== 'onchain' && !peerPin.trim())

  return (
    <SheetModal ariaLabel={t('satspath.sheetTitle')} isOpen={isOpen} onClose={onClose}>
      <div className='sp-sheet' data-vaul-no-drag>
        <div className='sp-sheet-header'>
          <div className='sp-sheet-title-row'>
            <span className='sp-signal-dot' aria-hidden='true' />
            <h2 id='satspath-sheet-title' className='sp-sheet-title'>
              {t('satspath.sheetTitle')}
            </h2>
          </div>
          <p className='sp-sheet-subtitle'>{t('satspath.privacyHint')}</p>
        </div>

        <div className='sp-network-strip'>
          <span className='sp-eyebrow'>{t('satspath.networkLabel')}</span>
          <span className='sp-mono-data text-xs font-medium text-foreground' data-testid='satspath-network'>
            {formatSatspathNetwork(walletNetwork)}
          </span>
        </div>

        <fieldset className='sp-seg sp-seg--3'>
          <legend className='sr-only'>{t('satspath.railLabel')}</legend>
          {(['onchain', 'lightning', 'ark'] as const).map((method) => (
            <label key={method} className='cursor-pointer'>
              <input
                type='radio'
                name='satspath-rail'
                className='peer sr-only'
                checked={rail === method}
                onChange={() => {
                  clearReviewAndInvalidate()
                  setRail(method)
                  setMode('dnssec')
                  setIdentityPin('')
                  setPeerPin('')
                }}
              />
              <span
                data-active={rail === method}
                className='sp-seg__btn peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--brand-focus)]'
              >
                {satspathRailLabel(method, t)}
              </span>
            </label>
          ))}
        </fieldset>

        {unavailable ? (
          <div role='alert'>
            <ErrorMessage error text={unavailable} />
          </div>
        ) : null}
        {rail === 'onchain' && (
          <div role='radiogroup' aria-label={t('satspath.methodLabel')} className='sp-seg sp-seg--2'>
            <button
              type='button'
              role='radio'
              aria-checked={mode === 'dnssec'}
              onClick={() => handleModeChange('dnssec')}
              className='sp-seg__btn'
            >
              {t('satspath.sourceDnssec')}
            </button>
            <button
              type='button'
              role='radio'
              aria-checked={mode === 'signed_profile'}
              onClick={() => handleModeChange('signed_profile')}
              className='sp-seg__btn'
            >
              {t('satspath.sourceSignedProfile')}
            </button>
          </div>
        )}

        <p id='satspath-method-desc' className='text-xs leading-relaxed text-[var(--sp-muted)]'>
          {lightning
            ? t('satspath.lightningHint')
            : ark
              ? t('satspath.arkHint')
              : mode === 'dnssec'
                ? t('satspath.dnssecDescription')
                : t('satspath.signedProfileDescription')}
          {ark ? (
            <span className='mt-1 block break-all font-mono text-foreground'>
              {satspathOperatorOrigin(operatorUrl)}
            </span>
          ) : null}
        </p>

        <InputContainer label={t('satspath.aliasLabel')}>
          <input
            id='satspath-alias'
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

        <InputContainer label={t('satspath.amountLabel')}>
          <input
            id='satspath-amount'
            type='text'
            inputMode='numeric'
            autoComplete='off'
            spellCheck={false}
            aria-label={t('satspath.amountLabel')}
            placeholder='21000'
            className='input font-mono tabular-nums'
            value={amountText}
            onChange={(e) => handleAmountChange(e.target.value)}
            disabled={loading}
          />
        </InputContainer>

        {signed ? (
          <InputContainer label={t('satspath.identityPinLabel')}>
            <input
              id='satspath-identity-pin'
              type='text'
              autoComplete='off'
              autoCorrect='off'
              autoCapitalize='none'
              spellCheck={false}
              aria-label={t('satspath.identityPinLabel')}
              aria-describedby='satspath-pin-hint'
              placeholder='02…'
              className='input font-mono text-xs'
              value={identityPin}
              onChange={(e) => handleIdentityPinChange(e.target.value)}
              disabled={loading}
            />
          </InputContainer>
        ) : null}
        {rail !== 'onchain' && (
          <InputContainer label={lightning ? t('satspath.receiverPinLabel') : t('satspath.operatorPinLabel')}>
            <input
              id='satspath-peer-pin'
              type='text'
              autoComplete='off'
              autoCorrect='off'
              autoCapitalize='none'
              spellCheck={false}
              aria-label={lightning ? t('satspath.receiverPinLabel') : t('satspath.operatorPinLabel')}
              aria-describedby='satspath-pin-hint'
              placeholder='03…'
              className='input font-mono text-xs'
              value={peerPin}
              onChange={(e) => {
                clearReviewAndInvalidate()
                setPeerPin(e.target.value)
              }}
              disabled={loading}
            />
          </InputContainer>
        )}
        {signed || ark ? (
          <p id='satspath-pin-hint' className='text-xs leading-relaxed text-[var(--sp-muted)]'>
            {t('satspath.identityPinHint')}
          </p>
        ) : null}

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

        {verified ? (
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
                <dd className='sp-dossier__val'>{satspathRailLabel(verified.rail, t)}</dd>
              </div>
              <div className='sp-dossier__row sp-dossier__row--stack'>
                <dt className='sp-dossier__key'>{t('satspath.aliasLabel')}</dt>
                <dd className='sp-dossier__val'>{verified.displayAlias}</dd>
              </div>
              <div className='sp-dossier__row sp-dossier__row--stack'>
                <dt className='sp-dossier__key'>
                  {lightning ? t('satspath.invoiceLabel') : t('satspath.destinationLabel')}
                </dt>
                <dd className='sp-dossier__val' data-testid='satspath-verified-address'>
                  {verified.address}
                </dd>
              </div>
              <div className='sp-dossier__row'>
                <dt className='sp-dossier__key'>{t('satspath.amountLabel')}</dt>
                <dd className='sp-dossier__val'>{prettyNumber(verified.amountSats, 0)} sats</dd>
              </div>
              <div className='sp-dossier__row'>
                <dt className='sp-dossier__key'>{t('satspath.networkLabel')}</dt>
                <dd className='sp-dossier__val'>{formatSatspathNetwork(verified.network)}</dd>
              </div>
              <div className='sp-dossier__row'>
                <dt className='sp-dossier__key'>{t('satspath.sourceLabel')}</dt>
                <dd className='sp-dossier__val'>{proofSourceLabel(verified.proofSource)}</dd>
              </div>
              <div className='sp-dossier__row sp-dossier__row--stack'>
                <dt className='sp-dossier__key'>
                  {verified.proofSource === 'signed_profile'
                    ? t('satspath.identityPinLabel')
                    : t('satspath.dnsNameLabel')}
                </dt>
                <dd className='sp-dossier__val'>{verified.proofSubject}</dd>
              </div>
              {verified.receiverPin || verified.operatorPin ? (
                <div className='sp-dossier__row sp-dossier__row--stack'>
                  <dt className='sp-dossier__key'>
                    {lightning ? t('satspath.receiverPinLabel') : t('satspath.operatorPinLabel')}
                  </dt>
                  <dd className='sp-dossier__val'>{verified.receiverPin ?? verified.operatorPin}</dd>
                </div>
              ) : null}
              <div className='sp-dossier__row'>
                <dt className='sp-dossier__key'>{t('satspath.expiryLabel')}</dt>
                <dd className='sp-dossier__val'>
                  {verified.expiresAt === null ? t('satspath.noExpiry') : prettyDate(verified.expiresAt, language)}
                </dd>
              </div>
            </dl>
            <p className='sp-dossier__note'>{t('satspath.handoffNotice')}</p>
          </div>
        ) : null}

        <FlexCol gap='0.5rem'>
          {verified ? (
            <Button
              label={lightning ? t('satspath.useInvoice') : t('satspath.useVerifiedAddress')}
              onClick={handleUseVerified}
            />
          ) : (
            <Button
              label={lightning ? t('satspath.requestInvoice') : t('satspath.resolveAction')}
              onClick={handleResolve}
              disabled={resolveDisabled}
              loading={loading}
            />
          )}
          <Button label={t('common.cancel')} secondary onClick={onClose} />
        </FlexCol>
      </div>
    </SheetModal>
  )
}
