import MobileNavigation from '@/components/mobile/MobileNavigation'
import Header from './Header'
import { options } from '../../providers/options'
import Content from '../../components/Content'
import { ShieldCheck } from 'lucide-react'
import { useIsMobile } from '@/hooks/use-mobile'
import { SettingsOptions, SettingsSections } from '../../lib/types'
import Menu from '../../components/Menu'
import FlexCol from '../../components/FlexCol'
import Padded from '../../components/Padded'
import { NavigationContext, Pages } from '@/providers/navigation'
import { useContext } from 'react'
import { useTranslation } from '../../providers/language'
import '../sections.css'

export default function SettingsMenu() {
  const { navigate } = useContext(NavigationContext)
  const { t } = useTranslation()

  const mobile = useIsMobile()
  const access = [SettingsOptions.Lock, SettingsOptions.Password, SettingsOptions.Backup]
  const displayRows = options.filter((o) => o.section === SettingsSections.General)
  const securityRows = options.filter((o) => o.section === SettingsSections.Security)

  return (
    <>
      <MobileNavigation active='security' />
      <Header text={t(mobile ? 'settings.security' : 'settings.title')} backFunc={() => navigate(Pages.Wallet)} />
      <Content>
        <Padded>
          <FlexCol gap='1.5rem' className='settings-page sp-settings'>
            {mobile ? (
              <>
                <div className='dw-wave w-full'>
                  <h2 className='flex items-center gap-3 font-semibold'>
                    <ShieldCheck size={20} />
                    {t('mobile.protection')}
                  </h2>
                  <p className='mt-3 text-sm'>{t('mobile.recovery')}</p>
                </div>
                <section className='settings-section'>
                  <p className='settings-section-label'>{t('mobile.access')}</p>
                  <Menu rows={options.filter((o) => access.includes(o.option))} styled />
                </section>
                <section className='settings-section'>
                  <p className='settings-section-label'>{t('mobile.sensitive')}</p>
                  <Menu rows={securityRows.filter((o) => o.option === SettingsOptions.Reset)} styled />
                </section>
              </>
            ) : null}
            <section className='settings-section'>
              <p className='settings-section-label'>{t('settings.general')}</p>
              <Menu rows={displayRows} styled />
            </section>
            {!mobile ? (
              <section className='settings-section'>
                <p className='settings-section-label'>{t('settings.security')}</p>
                <Menu rows={securityRows} styled />
              </section>
            ) : null}
          </FlexCol>
        </Padded>
      </Content>
    </>
  )
}
