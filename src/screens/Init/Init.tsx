import { ReactElement, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english'
import { PasskeyCancelled, PrfUnavailable, type ServiceWorkerWalletMode } from '@arkade-os/sdk'
import Button from '../../components/Button'
import ButtonsOnBottom from '../../components/ButtonsOnBottom'
import { NavigationContext, Pages } from '../../providers/navigation'
import { OperatorContext } from '../../providers/operator'
import { operatorErrorText } from '../../lib/operator'
import ErrorMessage from '../../components/Error'
import { FlowContext } from '../../providers/flow'
import Content from '../../components/Content'
import Padded from '../../components/Padded'
import Text from '../../components/Text'
import FlexCol from '../../components/FlexCol'
import SheetModal from '../../components/SheetModal'
import { defaultPassword, isMainnet } from '../../lib/constants'
import { isBiometricsSupported } from '../../lib/biometrics'
import { createPasskeyWallet, loginWithPasskey, PasskeyNotConfirmed, type PasskeyWallet } from '../../lib/passkey'
import { consoleError } from '../../lib/logs'
import { OnboardStaggerChild } from '../../components/OnboardLoadIn'
import { motion } from 'framer-motion'
import { onboardStaggerContainer, EASE_OUT_QUINT_TUPLE } from '../../lib/animations'
import { useReducedMotion } from '../../hooks/useReducedMotion'
import OnboardingLogo from '../../components/OnboardingLogo'
import SignalField from '../../components/SignalField'
import SmallLogo from '../../components/SmallLogo'
import BoltOutlineIcon from '../../icons/BoltOutline'
import GlobeOutlineIcon from '../../icons/GlobeOutline'
import ShieldCheckOutlineIcon from '../../icons/ShieldCheckOutline'
import { WalletContext } from '../../providers/wallet'
import { DevModeContext } from '../../providers/devMode'
import Toggle from '../../components/Toggle'
import { useTranslation } from '../../providers/language'
import '../Wallet/home-en-registro.css'

function BulletPoint({ icon, text }: { icon: ReactElement; text: string }) {
  return (
    <div className='dw-init-bullet'>
      <div className='dw-init-bullet__icon' aria-hidden='true'>
        {icon}
      </div>
      <p className='dw-init-bullet__text'>{text}</p>
    </div>
  )
}

export default function Init() {
  const { operatorInfo } = useContext(OperatorContext)
  const { setInitInfo } = useContext(FlowContext)
  const { navigate } = useContext(NavigationContext)
  const { authState, wallet } = useContext(WalletContext)
  const { devMode, handleTap } = useContext(DevModeContext)

  const prefersReduced = useReducedMotion()
  const { t } = useTranslation()
  const [error, setError] = useState(false)
  const [showPasskeyUI, setShowPasskeyUI] = useState(false)
  const [showCreateOptions, setShowCreateOptions] = useState(false)
  const [passkeyError, setPasskeyError] = useState('')
  const [passkeyStep, setPasskeyStep] = useState<'intro' | 'waiting' | PasskeyWallet | null>(null)
  const [hdRotation, setHdRotation] = useState(false)
  const [contentReady, setContentReady] = useState(prefersReduced)
  const logoTargetRef = useRef<HTMLDivElement>(null)
  const passkeyAttempt = useRef(0)

  // A passkey result that lands after another setup started, or after Init unmounted, belongs to an abandoned
  // attempt; Connect's PRF branch drops any stored secret, so acting on it could delete that setup's words.
  // Closing the options sheet does not count: a drawer that closes under the OS prompt would drop a real login.
  const abandonPasskeyAttempt = () => {
    passkeyAttempt.current += 1
  }
  useEffect(() => abandonPasskeyAttempt, [])

  const operatorReady = !!operatorInfo.signerPubkey || operatorInfo.unreachable

  useEffect(() => {
    if (wallet.pubkey && authState === 'authenticated') navigate(Pages.Wallet)
  }, [wallet.pubkey, authState])

  useEffect(() => {
    setError(operatorInfo.unreachable)
  }, [operatorInfo.unreachable])

  const createWallet = (mode: ServiceWorkerWalletMode) => {
    abandonPasskeyAttempt()
    const mnemonic = generateMnemonic(wordlist)
    setInitInfo({ mnemonic, password: defaultPassword, restoring: false, walletMode: mode })
    navigate(Pages.InitConnect)
  }

  const handleNewWallet = () => {
    if (devMode) return setShowCreateOptions(true)
    createWallet('static')
  }

  const handleOldWallet = () => {
    abandonPasskeyAttempt()
    navigate(Pages.InitRestore)
  }

  const passkeyFailure = (err: unknown) => {
    if (err instanceof PasskeyNotConfirmed) return setPasskeyError(t('init.passkeyNotUsed', { name: err.passkeyName }))
    if (err instanceof PasskeyCancelled) return
    consoleError(err, 'passkey wallet failed')
    setPasskeyError(err instanceof PrfUnavailable ? t('init.passkeyHasNoWords') : t('init.passkeyFailed'))
  }

  const finishPasskeyWallet = (made: PasskeyWallet) => {
    const { passkeyId, passkeyRpId } = made
    if (made.prf) {
      setInitInfo({
        mnemonic: made.mnemonic,
        passkeyPrf: true,
        restoring: false,
        walletMode: 'static',
        passkeyUnlock: { passkeyPrf: true, passkeyId, passkeyRpId, lockedByBiometrics: false },
      })
    } else {
      setInitInfo({
        mnemonic: made.mnemonic,
        password: made.password,
        restoring: false,
        walletMode: 'static',
        passkeyUnlock: { lockedByBiometrics: true, passkeyId, passkeyRpId },
      })
    }
    navigate(Pages.InitConnect)
  }

  const handlePasskeyWallet = async () => {
    setPasskeyError('')
    setPasskeyStep('waiting')
    const attempt = ++passkeyAttempt.current
    try {
      const made = await createPasskeyWallet(isMainnet(operatorInfo.network))
      if (attempt !== passkeyAttempt.current) return
      if (made.prf) return finishPasskeyWallet(made)
      // Never fall back silently: this passkey can't restore the wallet anywhere else.
      setPasskeyStep(made)
    } catch (err) {
      if (attempt !== passkeyAttempt.current) return
      setPasskeyStep(null)
      passkeyFailure(err)
    }
  }

  const declinePasskeyFallback = (made: PasskeyWallet) => {
    setPasskeyStep(null)
    setPasskeyError(t('init.passkeyNotUsed', { name: made.passkeyName }))
  }
  const fallbackWallet = typeof passkeyStep === 'object' ? passkeyStep : null

  const handlePasskeyLogin = async () => {
    setPasskeyError('')
    const attempt = ++passkeyAttempt.current
    try {
      const found = await loginWithPasskey(isMainnet(operatorInfo.network))
      if (attempt !== passkeyAttempt.current) return
      const { passkeyId, passkeyRpId } = found
      setInitInfo({
        mnemonic: found.mnemonic,
        passkeyPrf: true,
        restoring: true,
        walletMode: 'static',
        passkeyUnlock: { passkeyPrf: true, passkeyId, passkeyRpId, lockedByBiometrics: false },
      })
      navigate(Pages.InitConnect)
    } catch (err) {
      if (attempt !== passkeyAttempt.current) return
      passkeyFailure(err)
    }
  }

  const handleLogoComplete = useCallback(() => {
    setContentReady(true)
  }, [])

  return (
    <div className='dw-init-surface'>
      <OnboardingLogo targetRef={logoTargetRef} onComplete={handleLogoComplete} reducedMotion={prefersReduced} />
      <Content className='dw-init-content' noRefresh>
        <Padded>
          <div className='dw-init-layout'>
            <div className='dw-init-plate' aria-hidden='true'>
              <SignalField variant='init' />
              <div className='dw-init-plate__scrim' />
            </div>

            <div className='dw-init-body'>
              <div className='flex flex-col gap-3'>
                <div className='dw-init-brand-row'>
                  <div ref={logoTargetRef} className='dw-init-logo-target'>
                    {contentReady ? <SmallLogo size={32} /> : null}
                  </div>
                  <span className='dw-init-brand-rule' aria-hidden='true' />
                  <p className='dw-init-brand-sub'>SatsPath</p>
                </div>

                <motion.div
                  initial={prefersReduced ? false : { opacity: 0, y: 6 }}
                  animate={
                    contentReady && !prefersReduced
                      ? { opacity: 1, y: 0 }
                      : prefersReduced && contentReady
                        ? { opacity: 1 }
                        : { opacity: 0, y: 6 }
                  }
                  transition={{ duration: 0.3, ease: EASE_OUT_QUINT_TUPLE }}
                >
                  {/* Triple-tap the welcome heading to toggle devMode (hidden gesture) */}
                  <h1 onClick={handleTap} data-testid='onboarding-devmode-tap' className='dw-init-heading'>
                    {t('browser.welcome')}
                  </h1>
                </motion.div>
              </div>

              {/* Bullet points + error — always in DOM for stable layout, animated in when ready */}
              <motion.div
                variants={prefersReduced ? undefined : onboardStaggerContainer}
                initial={prefersReduced ? false : 'initial'}
                animate={
                  contentReady ? (prefersReduced ? undefined : 'animate') : prefersReduced ? undefined : 'initial'
                }
                exit={
                  prefersReduced
                    ? undefined
                    : { opacity: 0, transition: { duration: 0.15, ease: EASE_OUT_QUINT_TUPLE } }
                }
                style={{ width: '100%', visibility: contentReady ? 'visible' : 'hidden' }}
              >
                <div className='dw-init-bullets'>
                  <OnboardStaggerChild>
                    <BulletPoint icon={<BoltOutlineIcon />} text={t('init.tagline1')} />
                  </OnboardStaggerChild>
                  <OnboardStaggerChild>
                    <BulletPoint icon={<GlobeOutlineIcon />} text={t('init.tagline2')} />
                  </OnboardStaggerChild>
                  <OnboardStaggerChild>
                    <BulletPoint icon={<ShieldCheckOutlineIcon />} text={t('init.tagline3')} />
                  </OnboardStaggerChild>
                </div>
              </motion.div>
            </div>
          </div>
        </Padded>
      </Content>

      <div className='dw-init-footer'>
        {error || passkeyError ? (
          <div role='alert' className='dw-init-error'>
            <ErrorMessage text={passkeyError} error={Boolean(passkeyError)} />
            <ErrorMessage
              error={error}
              text={operatorErrorText(operatorInfo, t('init.operatorUnreachable'), t('errors.outdatedWallet'))}
            />
          </div>
        ) : null}
        {isBiometricsSupported() && showPasskeyUI ? (
          <ButtonsOnBottom>
            <Button
              disabled={error || !operatorReady}
              onClick={() => setPasskeyStep('intro')}
              label={t('init.createWithPasskey')}
            />
            <Button disabled={error} onClick={handlePasskeyLogin} label={t('init.logInWithPasskey')} secondary />
            <div className='flex justify-center'>
              <button
                type='button'
                className='dw-init-passkey-link'
                onClick={() => {
                  setPasskeyError('')
                  setShowPasskeyUI(false)
                }}
              >
                {t('init.orUseAMnemonic')}
              </button>
            </div>
          </ButtonsOnBottom>
        ) : (
          <ButtonsOnBottom>
            <Button disabled={error || !operatorReady} onClick={handleNewWallet} label={t('init.createWallet')} />
            <Button disabled={error} onClick={handleOldWallet} label={t('init.restoreWallet')} secondary />
            {isBiometricsSupported() ? (
              <div className='flex justify-center'>
                <button
                  type='button'
                  className='dw-init-passkey-link'
                  onClick={() => {
                    setPasskeyError('')
                    setShowPasskeyUI(true)
                  }}
                >
                  {t('init.orUseAPasskey')}
                </button>
              </div>
            ) : null}
          </ButtonsOnBottom>
        )}
      </div>

      <SheetModal
        isOpen={passkeyStep === 'intro' || passkeyStep === 'waiting'}
        onClose={() => passkeyStep === 'intro' && setPasskeyStep(null)}
      >
        <FlexCol gap='1rem'>
          <Text>{t('init.createWithPasskey')}</Text>
          <Text color='neutral-800' thin wrap>
            {passkeyStep === 'waiting' ? t('init.waitingForPasskey') : t('init.passkeyIntro')}
          </Text>
          <Button loading={passkeyStep === 'waiting'} onClick={handlePasskeyWallet} label={t('init.createPasskey')} />
        </FlexCol>
      </SheetModal>
      <SheetModal isOpen={!!fallbackWallet} onClose={() => fallbackWallet && declinePasskeyFallback(fallbackWallet)}>
        {fallbackWallet ? (
          <FlexCol gap='1rem'>
            <Text wrap>{t('init.passkeyNoKeysTitle')}</Text>
            <Text color='neutral-800' thin wrap>
              {t('init.passkeyNoKeys')}
            </Text>
            <Button onClick={() => finishPasskeyWallet(fallbackWallet)} label={t('init.continueWithPasskey')} />
            <Button onClick={() => declinePasskeyFallback(fallbackWallet)} label={t('common.cancel')} secondary />
          </FlexCol>
        ) : null}
      </SheetModal>
      <SheetModal isOpen={showCreateOptions} onClose={() => setShowCreateOptions(false)}>
        <FlexCol gap='1rem'>
          <Text>{t('init.createWallet')}</Text>
          <Toggle
            checked={hdRotation}
            onClick={() => setHdRotation((v) => !v)}
            text={t('init.rotateReceiveAddresses')}
            subtext={t('init.rotateReceiveSubtext')}
            testId='toggle-hd-rotation'
          />
          <Button label={t('init.createWallet')} onClick={() => createWallet(hdRotation ? 'hd' : 'static')} />
        </FlexCol>
      </SheetModal>
    </div>
  )
}
