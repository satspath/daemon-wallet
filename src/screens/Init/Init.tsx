import { ReactElement, useContext, useEffect, useRef, useState } from 'react'
import { isExactTesterAuthOrigin } from '../../lib/aliasClaim'
import { PasskeyCancelled, PrfUnavailable, type ServiceWorkerWalletMode } from '@arkade-os/sdk'
import Button from '../../components/Button'
import FoundersButton from '../../components/FoundersButton'
import { AtSign, ChevronDown, Fingerprint, Globe, KeyRound, LogIn, Moon, Plus, RotateCcw, Sun } from 'lucide-react'
import { NavigationContext, Pages } from '../../providers/navigation'
import { OperatorContext } from '../../providers/operator'
import { operatorErrorText } from '../../lib/operator'
import ErrorMessage from '../../components/Error'
import { FlowContext } from '../../providers/flow'
import Text from '../../components/Text'
import FlexCol from '../../components/FlexCol'
import SheetModal from '../../components/SheetModal'
import { isMainnet } from '../../lib/constants'
import { isBiometricsSupported } from '../../lib/biometrics'
import { createPasskeyWallet, loginWithPasskey, PasskeyNotConfirmed, type PasskeyWallet } from '../../lib/passkey'
import { consoleError } from '../../lib/logs'
import BrandMark from '../../components/BrandMark'
import BoltOutlineIcon from '../../icons/BoltOutline'
import GlobeOutlineIcon from '../../icons/GlobeOutline'
import ShieldCheckOutlineIcon from '../../icons/ShieldCheckOutline'
import { WalletContext } from '../../providers/wallet'
import { DevModeContext } from '../../providers/devMode'
import Toggle from '../../components/Toggle'
import { translate, useTranslation } from '../../providers/language'
import { ConfigContext } from '../../providers/config'
import { Language, Themes } from '../../lib/types'
import { AliasControlFailure, aliasServiceAvailable, signInWithAliasPasskey } from '../../lib/aliasControl'
import { controlErrorText } from '../Alias/messages'
import '../Wallet/home-en-registro.css'

function BulletPoint({ icon, title, text }: { icon: ReactElement; title: string; text: string }) {
  return (
    <li className='dw-init-bullet'>
      <span className='dw-init-bullet__icon' aria-hidden='true'>
        {icon}
      </span>
      <div>
        <h2 className='dw-init-bullet__title'>{title}</h2>
        <p className='dw-init-bullet__text'>{text}</p>
      </div>
    </li>
  )
}

function WelcomeTheme() {
  const { config, effectiveTheme, updateConfig } = useContext(ConfigContext)
  const { t } = useTranslation()
  const Icon = effectiveTheme === Themes.Dark ? Moon : Sun

  return (
    <div className='dw-init-theme'>
      <Icon size={18} aria-hidden='true' />
      <select
        aria-label={t('settings.theme')}
        title={t('settings.theme')}
        value={config.theme}
        onChange={(event) => updateConfig({ ...config, theme: event.target.value as Themes })}
      >
        <option value={Themes.Auto}>{t('settings.auto')}</option>
        <option value={Themes.Light}>{t('settings.light')}</option>
        <option value={Themes.Dark}>{t('settings.dark')}</option>
      </select>
    </div>
  )
}

function WelcomeLanguage() {
  const { config, updateConfig } = useContext(ConfigContext)
  const { language, t } = useTranslation()
  return (
    <div className='dw-init-language'>
      <Globe size={16} aria-hidden='true' />
      <select
        aria-label={t('settings.language')}
        value={language}
        onChange={(event) => updateConfig({ ...config, language: event.target.value as Language })}
      >
        <option value={Language.English} lang='en'>
          {translate(Language.English, 'settings.english')}
        </option>
        <option value={Language.Spanish} lang='es'>
          {translate(Language.Spanish, 'settings.spanish')}
        </option>
        <option value={Language.Portuguese} lang='pt'>
          {translate(Language.Portuguese, 'settings.portuguese')}
        </option>
      </select>
      <ChevronDown size={14} aria-hidden='true' />
    </div>
  )
}

export default function Init() {
  const { operatorInfo } = useContext(OperatorContext)
  const { setInitInfo } = useContext(FlowContext)
  const { navigate } = useContext(NavigationContext)
  const { authState, wallet } = useContext(WalletContext)
  const { devMode, handleTap } = useContext(DevModeContext)

  const { t } = useTranslation()
  const [error, setError] = useState(false)
  const [showPasskeyUI, setShowPasskeyUI] = useState(false)
  const [aliasRestore, setAliasRestore] = useState(false)
  const [showCreateOptions, setShowCreateOptions] = useState(false)
  const [passkeyError, setPasskeyError] = useState('')
  const [passkeyStep, setPasskeyStep] = useState<'intro' | 'waiting' | PasskeyWallet | null>(null)
  const [hdRotation, setHdRotation] = useState(false)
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
    setInitInfo({ walletMode: mode })
    navigate(Pages.InitPassword)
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

  const handleAliasSignIn = async () => {
    setPasskeyError('')
    abandonPasskeyAttempt()
    if (!aliasServiceAvailable()) return setAliasRestore(true)
    try {
      await signInWithAliasPasskey()
      navigate(Pages.AliasHome)
    } catch (err) {
      const code = err instanceof AliasControlFailure ? err.code : 'failed'
      if (code !== 'cancelled') setPasskeyError(controlErrorText(code, t))
    }
  }

  const showAliases = aliasServiceAvailable() || (isExactTesterAuthOrigin() && operatorInfo.network === 'bitcoin')
  const supportsPasskeys = isBiometricsSupported()
  const passkeyMode = supportsPasskeys && showPasskeyUI

  return (
    <main className='dw-init-surface'>
      <section className='dw-init-plate'>
        <header className='dw-init-bar'>
          <div className='dw-init-brand-row'>
            <BrandMark size={40} />
            <span>SatsPath</span>
          </div>
          <div className='dw-init-preferences'>
            <WelcomeTheme />
            <WelcomeLanguage />
          </div>
        </header>
        <div className='dw-init-landscape' aria-hidden='true' />
        <div className='dw-init-intro'>
          <div className='dw-init-copy'>
            {/* Triple-tap the welcome heading to toggle devMode (hidden gesture) */}
            <h1 onClick={handleTap} data-testid='onboarding-devmode-tap' className='dw-init-heading'>
              Daemon Wallet
            </h1>
            <p>{t('init.subtitle')}</p>
          </div>
          <div className='dw-init-actions'>
            {error || passkeyError ? (
              <div role='alert' className='dw-init-error'>
                <ErrorMessage text={passkeyError} error={Boolean(passkeyError)} />
                <ErrorMessage
                  error={error}
                  text={operatorErrorText(operatorInfo, t('init.operatorUnreachable'), t('errors.outdatedWallet'))}
                />
              </div>
            ) : null}
            {showAliases ? (
              <>
                <p className='dw-init-alias-tagline'>{t('ownAlias.tagline')}</p>
                <Button
                  onClick={() => {
                    abandonPasskeyAttempt()
                    navigate(Pages.AliasCreate)
                  }}
                  icon={<AtSign size={18} aria-hidden='true' />}
                  label={t('ownAlias.createAlias')}
                  testId='create-alias'
                />
                <Button
                  onClick={handleAliasSignIn}
                  icon={<LogIn size={17} aria-hidden='true' />}
                  label={t('ownAlias.haveAlias')}
                  secondary
                />
                <FoundersButton
                  onClick={() => {
                    abandonPasskeyAttempt()
                    navigate(Pages.AliasFounders)
                  }}
                />
              </>
            ) : null}
            <Button
              disabled={error || !operatorReady}
              onClick={passkeyMode ? () => setPasskeyStep('intro') : handleNewWallet}
              icon={<Plus size={18} aria-hidden='true' />}
              label={t(passkeyMode ? 'init.createWithPasskey' : 'init.createWallet')}
              clear={showAliases}
            />
            <Button
              clear={showAliases}
              secondary={!showAliases}
              disabled={error}
              onClick={passkeyMode ? handlePasskeyLogin : handleOldWallet}
              icon={
                passkeyMode ? <Fingerprint size={18} aria-hidden='true' /> : <RotateCcw size={17} aria-hidden='true' />
              }
              label={t(passkeyMode ? 'init.logInWithPasskey' : 'init.restoreWallet')}
            />
            {supportsPasskeys ? (
              <button
                type='button'
                className='dw-init-passkey-link'
                onClick={() => {
                  setPasskeyError('')
                  setShowPasskeyUI(!showPasskeyUI)
                }}
              >
                {passkeyMode ? <KeyRound size={17} aria-hidden='true' /> : <Fingerprint size={18} aria-hidden='true' />}
                {t(passkeyMode ? 'init.orUseAMnemonic' : 'init.orUseAPasskey')}
              </button>
            ) : null}
          </div>
        </div>
      </section>
      <ul className='dw-init-bullets'>
        <BulletPoint icon={<BoltOutlineIcon />} title={t('init.payments')} text={t('init.tagline1')} />
        <BulletPoint icon={<GlobeOutlineIcon />} title={t('init.assets')} text={t('init.tagline2')} />
        <BulletPoint icon={<ShieldCheckOutlineIcon />} title={t('init.custody')} text={t('init.tagline3')} />
      </ul>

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
      <SheetModal isOpen={aliasRestore} onClose={() => setAliasRestore(false)}>
        <FlexCol gap='1rem'>
          <Text wrap>{t('ownAlias.haveAlias')}</Text>
          <Text thin wrap>
            {t('ownAlias.walletRestore')}
          </Text>
          <Button onClick={handleOldWallet} label={t('init.restoreWallet')} />
          <Button onClick={() => setAliasRestore(false)} label={t('common.cancel')} secondary />
        </FlexCol>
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
    </main>
  )
}
