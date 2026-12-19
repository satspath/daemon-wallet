import { useContext } from 'react'
import Header from './Header'
import { options } from '../../providers/options'
import Content from '../../components/Content'
import { SettingsOptions, SettingsSections } from '../../lib/types'
import Menu from '../../components/Menu'
import { DevModeContext } from '../../providers/devMode'
import { OperatorContext } from '../../providers/operator'
import { WalletContext } from '../../providers/wallet'
import { isMainnet } from '../../lib/constants'
import { useLnurlServer } from '../../lib/receive/lnurlRail'
import Padded from '../../components/Padded'
import { useTranslation } from '../../providers/language'
import '../sections.css'

export default function Advanced() {
  const { devMode } = useContext(DevModeContext)
  const { operatorInfo } = useContext(OperatorContext)
  const { wallet } = useContext(WalletContext)
  const { t } = useTranslation()
  const { server: lnurlServer, publicAvailable } = useLnurlServer(operatorInfo.network, wallet.pubkey)
  const showLnurlSetting = Boolean(lnurlServer) || publicAvailable
  const rows = options
    .filter((o) => o.section === SettingsSections.Advanced)
    .filter((o) => o.option !== SettingsOptions.Contracts || devMode)
    .filter((o) => o.option !== SettingsOptions.Operator || !isMainnet(operatorInfo.network))
    .filter((o) => o.option !== SettingsOptions.Lnurl || showLnurlSetting)

  return (
    <>
      <Header text={t('settings.advanced')} back />
      <Content>
        <Padded>
          <div className='settings-page sp-settings'>
            <section className='settings-section'>
              <p className='settings-section-label'>{t('settings.advanced')}</p>
              <Menu rows={rows} styled />
            </section>
          </div>
        </Padded>
      </Content>
    </>
  )
}
