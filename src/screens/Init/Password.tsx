import { useContext, useState, useEffect, useRef } from 'react'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english'
import BrandMark from '../../components/BrandMark'
import Button from '../../components/Button'
import ButtonsOnBottom from '../../components/ButtonsOnBottom'
import { NavigationContext, Pages } from '../../providers/navigation'
import Padded from '../../components/Padded'
import NewPassword from '../../components/NewPassword'
import { FlowContext } from '../../providers/flow'
import Content from '../../components/Content'
import Header from '../../components/Header'
import { isBiometricsSupported, registerUser } from '../../lib/biometrics'
import CenterScreen from '../../components/CenterScreen'
import Text from '../../components/Text'
import { defaultPassword } from '../../lib/constants'
import { OnboardStaggerContainer, OnboardStaggerChild } from '../../components/OnboardLoadIn'
import { useTranslation } from '../../providers/language'
import '../Wallet/home-en-registro.css'

enum Method {
  Password = 'password',
  Biometrics = 'biometrics',
}

function PasskeyLockLineIcon() {
  return (
    <svg
      width='24'
      height='24'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='1.6'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <rect x='5' y='11' width='14' height='10' rx='2.5' />
      <path d='M8 11V7.5a4 4 0 0 1 8 0V11' />
      <circle cx='12' cy='16' r='1.2' fill='currentColor' stroke='none' />
    </svg>
  )
}

export default function InitPassword() {
  const { navigate } = useContext(NavigationContext)
  const { initInfo, setInitInfo } = useContext(FlowContext)
  const attempt = useRef(0)
  useEffect(
    () => () => {
      attempt.current++
    },
    [],
  )
  const { t } = useTranslation()

  const [label, setLabel] = useState('')
  const [method, setMethod] = useState<Method>(Method.Password)
  const [password, setPassword] = useState<string | null>(null)

  const finish = (secret: string, passkeyId?: string) => {
    attempt.current++
    setInitInfo({
      walletMode: initInfo.walletMode ?? 'static',
      aliasDraft: initInfo.aliasDraft,
      mnemonic: generateMnemonic(wordlist),
      password: secret,
      restoring: false,
      passkeyUnlock: passkeyId ? { lockedByBiometrics: true, passkeyId } : undefined,
    })
    navigate(Pages.InitConnect)
  }

  const usePassword = () => {
    attempt.current++
    setPassword(null)
    setMethod(Method.Password)
  }

  const registerUserBiometrics = async () => {
    const id = ++attempt.current
    try {
      const result = await registerUser()
      if (id === attempt.current) finish(result.password, result.passkeyId)
    } catch {
      if (id === attempt.current) usePassword()
    }
  }

  const handleContinue = () => {
    if (password !== null) finish(password || defaultPassword)
  }

  return (
    <div className='dw-init-sub-surface'>
      <Header text={t('init.createNewWallet')} back />
      <div className='dw-sub-plate-wrap'>
        <div className='dw-sub-plate' aria-hidden='true'>
          <div className='dw-hero-plate__art' />
          <div className='dw-sub-plate__scrim' />
          <div className='dw-sub-plate__brand'>
            <BrandMark size={32} />
            <span className='dw-sub-plate__label'>SatsPath</span>
          </div>
        </div>
      </div>
      <Content noRefresh>
        <Padded>
          {method === Method.Biometrics ? (
            <CenterScreen onClick={registerUserBiometrics}>
              <OnboardStaggerContainer centered>
                <OnboardStaggerChild>
                  <div className='dw-init-biometric-emblem'>
                    <PasskeyLockLineIcon />
                  </div>
                </OnboardStaggerChild>
                <OnboardStaggerChild>
                  <Text big centered heading>
                    {t('init.createPasskey')}
                  </Text>
                </OnboardStaggerChild>
                <OnboardStaggerChild>
                  <Text centered color='neutral-500' small wrap>
                    {t('init.biometricsDescription')}
                  </Text>
                </OnboardStaggerChild>
              </OnboardStaggerContainer>
            </CenterScreen>
          ) : (
            <OnboardStaggerContainer>
              <OnboardStaggerChild>
                <NewPassword onNewPassword={setPassword} setLabel={setLabel} />
              </OnboardStaggerChild>
            </OnboardStaggerContainer>
          )}
        </Padded>
      </Content>
      <ButtonsOnBottom>
        {method === Method.Password ? (
          <>
            <Button disabled={password === null} onClick={handleContinue} label={label} />
            {isBiometricsSupported() ? (
              <Button onClick={() => setMethod(Method.Biometrics)} label={t('init.useBiometrics')} secondary />
            ) : null}
          </>
        ) : (
          <Button onClick={usePassword} label={t('init.usePassword')} secondary />
        )}
      </ButtonsOnBottom>
    </div>
  )
}
