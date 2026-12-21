import { ChangeEvent, useContext, useState } from 'react'
import { Fingerprint, LockKeyhole } from 'lucide-react'
import ErrorMessage from './Error'
import Button from './Button'
import Padded from './Padded'
import Content from './Content'
import FlexCol from './FlexCol'
import { consoleError } from '../lib/logs'
import InputPassword from './InputPassword'
import ButtonsOnBottom from './ButtonsOnBottom'
import { WalletContext } from '../providers/wallet'
import { authenticateUser } from '../lib/biometrics'
import { useTranslation } from '../providers/language'

interface NeedsPasswordProps {
  error: string
  pending?: boolean
  onPassword: (password: string) => void | Promise<void>
  /** Opens a wallet whose words come from its passkey; such a wallet has no password. */
  onPasskey?: () => void | Promise<void>
}

export default function NeedsPassword({ error, pending = false, onPassword, onPasskey }: NeedsPasswordProps) {
  const { wallet } = useContext(WalletContext)
  const { t } = useTranslation()
  const [password, setPassword] = useState('')

  const usesPasskey = wallet.lockedByBiometrics || (wallet.passkeyPrf && onPasskey)
  const handleBiometrics = () =>
    wallet.passkeyPrf && onPasskey
      ? Promise.resolve(onPasskey()).catch(consoleError)
      : authenticateUser(wallet.passkeyId, wallet.passkeyRpId).then(onPassword).catch(consoleError)
  const handleChange = (ev: ChangeEvent<HTMLInputElement>) => setPassword(ev.target.value)
  const handleClick = () => onPassword(password)

  return (
    <>
      <Content>
        <Padded>
          {usesPasskey ? (
            <button
              className='focusable flex min-h-16 w-full items-center justify-center gap-3 rounded-xl'
              type='button'
              disabled={pending}
              onClick={handleBiometrics}
            >
              <Fingerprint size={28} aria-hidden='true' />
              {t('unlock.unlockWithPasskey')}
            </button>
          ) : (
            <FlexCol gap='1rem' testId='password'>
              <InputPassword
                focus
                label={t('unlock.insertPassword')}
                onChange={handleChange}
                onEnter={pending ? undefined : handleClick}
                placeholder={t('unlock.passwordPlaceholder')}
              />
            </FlexCol>
          )}
          {Boolean(error) && (
            <div role='alert' className='mt-3'>
              <ErrorMessage text={error} error />
            </div>
          )}
        </Padded>
      </Content>
      <ButtonsOnBottom>
        <Button
          disabled={pending}
          loading={pending}
          onClick={usesPasskey ? handleBiometrics : handleClick}
          icon={<LockKeyhole size={17} aria-hidden='true' />}
          label={t('unlock.unlockWallet')}
        />
      </ButtonsOnBottom>
    </>
  )
}
