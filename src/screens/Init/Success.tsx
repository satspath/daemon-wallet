import { useContext } from 'react'
import BrandMark from '../../components/BrandMark'
import Button from '../../components/Button'
import Header from '../../components/Header'
import Content from '../../components/Content'
import SignalField from '../../components/SignalField'
import Success from '../../components/Success'
import { FlowContext } from '../../providers/flow'
import ButtonsOnBottom from '../../components/ButtonsOnBottom'
import { NavigationContext, Pages } from '../../providers/navigation'
import { ConfigContext } from '../../providers/config'
import { useTranslation } from '../../providers/language'
import '../Wallet/home-en-registro.css'

export default function InitSuccess() {
  const { config } = useContext(ConfigContext)
  const { initInfo } = useContext(FlowContext)
  const { navigate } = useContext(NavigationContext)
  const { t } = useTranslation()

  const headline = initInfo.restoring ? t('init.walletRestored') : t('init.newWalletLive')

  const text = initInfo.restoring
    ? config.nostrBackup
      ? t('init.restoreSuccessText')
      : t('init.restoreReadyText')
    : t('init.createReadyText')

  return (
    <div className='dw-init-sub-surface'>
      <Header text={t('init.createNewWallet')} />
      <div className='dw-sub-plate-wrap'>
        <div className='dw-sub-plate' aria-hidden='true'>
          <div className='dw-hero-plate__art'>
            <SignalField variant='unlock' />
          </div>
          <div className='dw-sub-plate__scrim' />
          <div className='dw-sub-plate__brand'>
            <BrandMark size={32} variant='light' />
            <span className='dw-sub-plate__label'>SatsPath</span>
          </div>
        </div>
      </div>
      <Content noRefresh>
        <Success headline={headline} text={text} />
      </Content>
      <ButtonsOnBottom>
        <Button onClick={() => navigate(Pages.InitConnect)} label={t('init.goToWallet')} />
      </ButtonsOnBottom>
    </div>
  )
}
