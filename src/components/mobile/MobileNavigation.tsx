import { useContext } from 'react'
import { useIsMobile } from '../../hooks/use-mobile'
import { SettingsOptions, Themes } from '../../lib/types'
import { BackupContext } from '../../providers/backup'
import { ConfigContext } from '../../providers/config'
import { emptyRecvInfo, emptySendInfo, FlowContext } from '../../providers/flow'
import { useTranslation } from '../../providers/language'
import { NavigationContext, Pages } from '../../providers/navigation'
import { OperatorContext } from '../../providers/operator'
import { OptionsContext } from '../../providers/options'
import { SwapsContext } from '../../providers/swaps'
import { WalletContext } from '../../providers/wallet'
import { WalletTools, type Tool } from './WalletTools'
import './mobile-navigation.css'

export default function MobileNavigation({ active }: { active: Tool }) {
  const mobile = useIsMobile()
  const { appIntent } = useContext(FlowContext)
  // A handoff from an app must finish or decline through its own controls.
  return mobile && !appIntent ? <Actions active={active} /> : null
}

function Actions({ active }: { active: Tool }) {
  const { t } = useTranslation()
  const { effectiveTheme, config } = useContext(ConfigContext)
  const { backupAndUpdateConfig } = useContext(BackupContext)
  const { navigate, replace, screen } = useContext(NavigationContext)
  const { setOption } = useContext(OptionsContext)
  const { setSendInfo, setRecvInfo } = useContext(FlowContext)
  const { operatorInfo } = useContext(OperatorContext)
  const { revalidatingOperator, booting, dataReady } = useContext(WalletContext)
  const { swapAvailable } = useContext(SwapsContext)
  const dark = effectiveTheme === Themes.Dark
  const offline = operatorInfo.unreachable || revalidatingOperator
  const disabled: Tool[] = offline ? ['send', 'receive', 'swap'] : swapAvailable ? [] : ['swap']
  if (booting && !dataReady) return null

  const hints: Record<Tool, string> = {
    send: t('mobile.send'),
    receive: t('mobile.receive'),
    scan: t('mobile.scan'),
    activity: t('mobile.activity'),
    contacts: t('mobile.contacts'),
    swap: t('mobile.swap'),
    security: t('mobile.security'),
  }
  const select = (next: Tool) => {
    if (next === active || disabled.includes(next)) return
    if (next === 'contacts' || next === 'security') {
      setOption(next === 'contacts' ? SettingsOptions.Contacts : SettingsOptions.Menu)
      if (screen !== Pages.Settings) replace(Pages.Settings)
      return
    }
    if (next === 'send') setSendInfo(emptySendInfo)
    if (next === 'receive') setRecvInfo(emptyRecvInfo)
    const pages = {
      send: Pages.SendForm,
      receive: Pages.ReceiveQRCode,
      scan: Pages.WalletScan,
      activity: Pages.Activity,
      swap: Pages.WalletSwap,
    }
    // Preserve the settings sub-stack. Never push a stale payment review onto history.
    if (screen === Pages.Settings) navigate(pages[next])
    else replace(pages[next])
  }
  return (
    <WalletTools
      active={active}
      disabled={disabled}
      labels={{
        send: t('wallet.send'),
        receive: t('wallet.receive'),
        scan: t('wallet.scan'),
        activity: t('wallet.activity'),
        contacts: t('contacts.title'),
        swap: t('wallet.swap'),
        security: t('settings.security'),
      }}
      hint={hints[active]}
      navLabel={t('wallet.walletActions')}
      dark={dark}
      themeLabel={t(dark ? 'mobile.light' : 'mobile.dark')}
      onTheme={() => backupAndUpdateConfig({ ...config, theme: dark ? Themes.Light : Themes.Dark })}
      onHome={() => navigate(Pages.Wallet)}
      onSelect={select}
    />
  )
}
