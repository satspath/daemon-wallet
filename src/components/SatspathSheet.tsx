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
  resolveSatspathOnchain,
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
  initialAmountSats,
  loadAdapter,
}: SatspathSheetProps) {
  const { language, t } = useTranslation()

  const [mode, setMode] = useState<VerificationMode>('dnssec')
  const [alias, setAlias] = useState('')
  const [amountText, setAmountText] = useState('')
  const [identityPin, setIdentityPin] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [verified, setVerified] = useState<SatspathVerification | null>(null)

  const requestIdRef = useRef(0)
  const wasOpenRef = useRef(false)
  const contextRef = useRef({ network: walletNetwork, operatorUrl: operatorUrl ?? '' })

  const satspathNetwork = walletToSatspathNetwork(walletNetwork)
  const networkSupported = satspathNetwork !== null
  const normalizedOperatorUrl = operatorUrl ?? ''

  const invalidateInFlight = () => {
    requestIdRef.current += 1
    setLoading(false)
  }

  // Reset state cleanly on close and prefill only valid whole-sat amounts on open.
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      contextRef.current = { network: walletNetwork, operatorUrl: normalizedOperatorUrl }
      const prefill =
        typeof initialAmountSats === 'number' &&
        Number.isSafeInteger(initialAmountSats) &&
        initialAmountSats >= 1 &&
        initialAmountSats <= SATSPATH_MAX_SATS
          ? String(initialAmountSats)
          : ''
      setMode('dnssec')
      setAlias('')
      setAmountText(prefill)
      setIdentityPin('')
      setError('')
      setVerified(null)
      setLoading(false)
    } else if (!isOpen && wasOpenRef.current) {
      requestIdRef.current += 1
      setMode('dnssec')
      setAlias('')
      setAmountText('')
      setIdentityPin('')
      setError('')
      setVerified(null)
      setLoading(false)
    }
    wasOpenRef.current = isOpen
  }, [isOpen, initialAmountSats, walletNetwork, normalizedOperatorUrl])

  // Drop in-flight results and verified state when the active network or operator changes.
  useEffect(() => {
    if (!isOpen) return
    const prev = contextRef.current
    if (prev.network === walletNetwork && prev.operatorUrl === normalizedOperatorUrl) return
    const networkChanged = prev.network !== walletNetwork
    contextRef.current = { network: walletNetwork, operatorUrl: normalizedOperatorUrl }
    requestIdRef.current += 1
    setLoading(false)
    setVerified((existing) => {
      if (existing) {
        setError(t(networkChanged ? 'satspath.errorNetworkMismatch' : 'satspath.errorProviderMismatch'))
      }
      return null
    })
  }, [isOpen, walletNetwork, normalizedOperatorUrl, t])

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
    if (!networkSupported || !onchainAllowed) return
    if (mode === 'signed_profile' && !identityPin.trim()) {
      setVerified(null)
      setError(t('satspath.errorInvalidIdentityPin'))
      return
    }

    const requestId = requestIdRef.current + 1
    requestIdRef.current = requestId
    const expectedNetwork = walletNetwork
    const expectedOperatorUrl = normalizedOperatorUrl

    setLoading(true)
    setVerified(null)
    setError('')

    const result = await resolveSatspathOnchain(
      {
        alias,
        amountSatsText: amountText,
        identityPin: mode === 'signed_profile' ? identityPin : undefined,
        walletNetwork: expectedNetwork,
        operatorUrl: expectedOperatorUrl,
        onchainAllowed,
      },
      loadAdapter,
    )

    if (requestIdRef.current !== requestId) return
    if (contextRef.current.network !== expectedNetwork || contextRef.current.operatorUrl !== expectedOperatorUrl) {
      setLoading(false)
      setError(
        t(
          contextRef.current.network !== expectedNetwork
            ? 'satspath.errorNetworkMismatch'
            : 'satspath.errorProviderMismatch',
        ),
      )
      return
    }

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
      address: verified.address,
      satoshis: verified.amountSats,
      network: walletNetwork,
      operatorUrl: normalizedOperatorUrl,
      isAssetSend: false,
      hasAppIntent: false,
      hasNonOnchainTarget: false,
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
    !networkSupported ||
    !onchainAllowed ||
    loading ||
    !alias.trim() ||
    !amountText.trim() ||
    (mode === 'signed_profile' && !identityPin.trim())

  return (
    <SheetModal ariaLabel={t('satspath.sheetTitle')} isOpen={isOpen} onClose={onClose}>
      <FlexCol gap='1rem'>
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

        {!networkSupported ? (
          <div role='alert'>
            <ErrorMessage error text={t('satspath.errorUnsupportedNetwork')} />
          </div>
        ) : !onchainAllowed ? (
          <div role='alert'>
            <ErrorMessage error text={t('satspath.errorOnchainNotAllowed')} />
          </div>
        ) : null}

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

        <p id='satspath-method-desc' className='text-xs text-muted-foreground'>
          {mode === 'dnssec' ? t('satspath.dnssecDescription') : t('satspath.signedProfileDescription')}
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

        {mode === 'signed_profile' ? (
          <FlexCol gap='0.25rem'>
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
            <p id='satspath-pin-hint' className='text-xs text-muted-foreground'>
              {t('satspath.identityPinHint')}
            </p>
          </FlexCol>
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
            role='status'
            aria-live='polite'
            data-testid='satspath-verified-review'
            className='flex flex-col gap-3 rounded-lg border border-border p-3'
          >
            <Text bold small>
              {t('satspath.reviewHeading')}
            </Text>
            <dl className='flex flex-col gap-2 text-xs'>
              <div className='flex flex-col gap-0.5'>
                <dt className='text-muted-foreground'>{t('satspath.aliasLabel')}</dt>
                <dd className='font-mono break-all text-foreground'>{verified.displayAlias}</dd>
              </div>
              <div className='flex flex-col gap-0.5'>
                <dt className='text-muted-foreground'>{t('satspath.destinationLabel')}</dt>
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
            <Button label={t('satspath.useVerifiedAddress')} onClick={handleUseVerified} />
          ) : (
            <Button
              label={t('satspath.resolveAction')}
              onClick={handleResolve}
              disabled={resolveDisabled}
              loading={loading}
            />
          )}
          <Button label={t('common.cancel')} secondary onClick={onClose} />
        </FlexCol>
      </FlexCol>
    </SheetModal>
  )
}
