import LoadingLogo from '../../components/LoadingLogo'
import { useContext, useState } from 'react'
import { PasskeyCancelled } from '@arkade-os/sdk'
import { OperatorContext } from '../../providers/operator'
import { WalletContext } from '../../providers/wallet'
import { consoleError } from '../../lib/logs'
import BrandMark from '../../components/BrandMark'
import NeedsPassword from '../../components/NeedsPassword'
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
    <main className='dw-unlock-shell' aria-label={t('unlock.title')}>
      <div className='dw-unlock-panel'>
        <header className='dw-unlock-plate'>
          <SignalField variant='unlock' />
          <div className='dw-unlock-plate__brand'>
            <BrandMark size={36} variant='light' />
            SatsPath
          </div>
          <h1>Daemon Wallet</h1>
        </header>
        <NeedsPassword pending={checkingOperator} error={error} onPassword={handleUnlock} onPasskey={handlePasskey} />
      </div>
    </main>
  )
}
