import { useEffect, useRef, useState } from 'react'
import Button from './Button'
import ErrorMessage from './Error'
import FlexCol from './FlexCol'
import InputContainer from './InputContainer'
import SheetModal from './SheetModal'
import Text from './Text'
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
    ? ark && walletNetwork === 'bitcoin'
      ? t('satspath.arkNetworks')
      : t('satspath.errorUnsupportedNetwork')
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
      <div
        className='flex max-h-[calc(80dvh-4.25rem-env(safe-area-inset-bottom,0px))] flex-col gap-4 overflow-y-auto overscroll-contain px-1'
        data-vaul-no-drag
      >
        <FlexCol gap='0.25rem'>
          <h2 id='satspath-sheet-title' className='font-heading text-base font-medium text-foreground'>
            {t('satspath.sheetTitle')}
          </h2>
          <p className='text-sm text-muted-foreground'>{t('satspath.privacyHint')}</p>
        </FlexCol>

        <div className='flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-2'>
          <span className='text-xs text-muted-foreground'>{t('satspath.networkLabel')}</span>
          <span className='font-mono text-xs text-foreground' data-testid='satspath-network'>
            {formatSatspathNetwork(walletNetwork)}
          </span>
        </div>

        <fieldset className='grid grid-cols-3 gap-1 rounded-lg border border-border p-1'>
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
              <span className='block rounded-md py-3 text-center text-xs font-medium text-muted-foreground peer-checked:bg-primary peer-checked:text-primary-foreground peer-focus-visible:ring-2'>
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
          <div
            role='radiogroup'
            aria-label={t('satspath.methodLabel')}
            className='grid grid-cols-2 gap-2 rounded-lg border border-border p-1'
          >
            <button
              type='button'
              role='radio'
              aria-checked={mode === 'dnssec'}
              onClick={() => handleModeChange('dnssec')}
              className={
                mode === 'dnssec'
                  ? 'rounded-md bg-primary px-3 py-2 text-xs font-medium text-primary-foreground'
                  : 'rounded-md px-3 py-2 text-xs font-medium text-muted-foreground hover:text-foreground'
              }
            >
              {t('satspath.sourceDnssec')}
            </button>
            <button
              type='button'
              role='radio'
              aria-checked={mode === 'signed_profile'}
              onClick={() => handleModeChange('signed_profile')}
              className={
                mode === 'signed_profile'
                  ? 'rounded-md bg-primary px-3 py-2 text-xs font-medium text-primary-foreground'
                  : 'rounded-md px-3 py-2 text-xs font-medium text-muted-foreground hover:text-foreground'
              }
            >
              {t('satspath.sourceSignedProfile')}
            </button>
          </div>
        )}

        <p id='satspath-method-desc' className='text-xs text-muted-foreground'>
          {lightning
            ? t('satspath.lightningHint')
            : ark
              ? t('satspath.arkHint')
              : mode === 'dnssec'
                ? t('satspath.dnssecDescription')
                : t('satspath.signedProfileDescription')}
          {ark ? <span className='block break-all font-mono'>{satspathOperatorOrigin(operatorUrl)}</span> : null}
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
            placeholder='alex@example.com'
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
            className='input font-mono'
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
          <p id='satspath-pin-hint' className='text-xs text-muted-foreground'>
            {t('satspath.identityPinHint')}
          </p>
        ) : null}

        {error ? (
          <div role='alert'>
            <ErrorMessage error text={error} />
          </div>
        ) : null}

        {loading ? (
          <div role='status' aria-live='polite' className='text-xs text-muted-foreground'>
            {t('satspath.resolving')}
          </div>
        ) : null}

        {verified ? (
          <div
            ref={reviewRef}
            tabIndex={-1}
            role='status'
            aria-live='polite'
            data-testid='satspath-verified-review'
            className='flex flex-col gap-2 rounded-lg border border-border p-3'
          >
            <Text bold small>
              {t('satspath.reviewHeading')}
            </Text>
            <dl className='flex min-w-0 flex-col gap-1 text-xs'>
              <div className='flex justify-between gap-2'>
                <dt className='text-muted-foreground'>{t('satspath.railLabel')}</dt>
                <dd>{satspathRailLabel(verified.rail, t)}</dd>
              </div>
              <div className='flex flex-col gap-0.5'>
                <dt className='text-muted-foreground'>{t('satspath.aliasLabel')}</dt>
                <dd className='font-mono break-all text-foreground'>{verified.displayAlias}</dd>
              </div>
              <div className='flex flex-col gap-0.5'>
                <dt className='text-muted-foreground'>
                  {lightning ? t('satspath.invoiceLabel') : t('satspath.destinationLabel')}
                </dt>
                <dd className='font-mono break-all text-foreground' data-testid='satspath-verified-address'>
                  {verified.address}
                </dd>
              </div>
              <div className='flex justify-between gap-2'>
                <dt className='text-muted-foreground'>{t('satspath.amountLabel')}</dt>
                <dd className='font-mono text-foreground'>{prettyNumber(verified.amountSats, 0)} sats</dd>
              </div>
              <div className='flex justify-between gap-2'>
                <dt className='text-muted-foreground'>{t('satspath.networkLabel')}</dt>
                <dd className='font-mono text-foreground'>{formatSatspathNetwork(verified.network)}</dd>
              </div>
              <div className='flex justify-between gap-2'>
                <dt className='text-muted-foreground'>{t('satspath.sourceLabel')}</dt>
                <dd className='text-foreground'>{proofSourceLabel(verified.proofSource)}</dd>
              </div>
              <div className='flex flex-col gap-0.5'>
                <dt className='text-muted-foreground'>
                  {verified.proofSource === 'signed_profile'
                    ? t('satspath.identityPinLabel')
                    : t('satspath.dnsNameLabel')}
                </dt>
                <dd className='font-mono break-all text-foreground'>{verified.proofSubject}</dd>
              </div>
              {verified.receiverPin || verified.operatorPin ? (
                <div>
                  <dt className='text-muted-foreground'>
                    {lightning ? t('satspath.receiverPinLabel') : t('satspath.operatorPinLabel')}
                  </dt>
                  <dd className='font-mono break-all'>{verified.receiverPin ?? verified.operatorPin}</dd>
                </div>
              ) : null}
              <div className='flex justify-between gap-2'>
                <dt className='text-muted-foreground'>{t('satspath.expiryLabel')}</dt>
                <dd className='font-mono text-foreground'>
                  {verified.expiresAt === null ? t('satspath.noExpiry') : prettyDate(verified.expiresAt, language)}
                </dd>
              </div>
            </dl>
            <p className='text-xs text-muted-foreground'>{t('satspath.handoffNotice')}</p>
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
