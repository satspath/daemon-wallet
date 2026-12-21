import LoadingLogo from '../../components/LoadingLogo'
import { useContext, useState } from 'react'
import { PasskeyCancelled } from '@arkade-os/sdk'
import { OperatorContext } from '../../providers/operator'
import { WalletContext } from '../../providers/wallet'
import { consoleError } from '../../lib/logs'
import BrandMark from '../../components/BrandMark'
import NeedsPassword from '../../components/NeedsPassword'
import Header from '../../components/Header'
import SignalField from '../../components/SignalField'
import { NavigationContext, Pages } from '../../providers/navigation'
import { useTranslation } from '../../providers/language'
import './home-en-registro.css'

export default function Unlock() {
  const { operatorInfo } = useContext(OperatorContext)
  const checkingOperator = !operatorInfo.signerPubkey && !operatorInfo.unreachable
  const { navigate } = useContext(NavigationContext)
  const { unlockWallet, unlockWithPasskey } = useContext(WalletContext)
  const { t } = useTranslation()

  const [error, setError] = useState('')
  const [unlocking, setUnlocking] = useState(false)

  const handleUnlock = async (password: string) => {
    setError('')
    setUnlocking(true)
    try {
      await unlockWallet(password)
      navigate(Pages.Wallet)
    } catch (err) {
      setUnlocking(false)
      if (err instanceof Error && err.message === 'Invalid password') {
        return setError(t('unlock.invalidPassword'))
      }
      consoleError(err, 'error unlocking wallet')
      setError(t('unlock.connectionFailed'))
    }
  }

  const handlePasskey = async () => {
    setError('')
    setUnlocking(true)
    try {
      await unlockWithPasskey()
      navigate(Pages.Wallet)
    } catch (err) {
      setUnlocking(false)
      if (err instanceof PasskeyCancelled) return
      consoleError(err, 'error unlocking wallet with passkey')
      setError(t('unlock.passkeyFailed'))
    }
  }

  // The passkey/password check can outlast the initial boot overlay.
  if (unlocking) return <LoadingLogo text={t('common.loading')} />

  return (
    <div className='dw-unlock-shell'>
      <Header text={t('unlock.title')} />
      <div className='dw-unlock-plate-wrap'>
        <div className='dw-unlock-plate'>
          <div className='dw-hero-plate__art' aria-hidden='true'>
            <SignalField variant='unlock' />
          </div>
          <div className='dw-unlock-plate__scrim' aria-hidden='true' />
          <div className='dw-unlock-plate__lockup'>
            <BrandMark size={32} variant='light' alt='Daemon Wallet' />
            <div className='dw-unlock-plate__copy'>
              <span className='dw-unlock-plate__name'>Daemon Wallet</span>
              <span className='dw-unlock-plate__sub'>SatsPath</span>
            </div>
          </div>
        </div>
      </div>
      <NeedsPassword pending={checkingOperator} error={error} onPassword={handleUnlock} onPasskey={handlePasskey} />
    </div>
  )
}
