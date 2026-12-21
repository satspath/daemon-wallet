import { QuickPeople, WalletActions, type ActionKey } from '../../components/mobile/HomeParts'
import { useIsMobile } from '../../hooks/use-mobile'
import { readContacts } from '../../lib/contacts'
import { SettingsOptions } from '../../lib/types'
import { OptionsContext } from '../../providers/options'
import { ReactNode, useContext, useMemo, useState } from 'react'
import SwapComingSoonSheet from '../../components/SwapComingSoonSheet'
import { SwapsContext } from '../../providers/swaps'
import { emptyRecvInfo, emptySendInfo, FlowContext } from '../../providers/flow'
import { NavigationContext, Pages } from '../../providers/navigation'
import { WalletContext } from '../../providers/wallet'
import { hapticLight } from '../../lib/haptics'
import { useTranslation } from '../../providers/language'
import './home-en-registro.css'

interface HomeAction {
  key: ActionKey
  icon: ReactNode
  label: string
  onClick: () => void
  testId: string
  disabled?: boolean
}

function ReceiveLineIcon() {
  return (
    <svg
      width='19'
      height='19'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='1.65'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <path d='M12 4.5v11.25' />
      <path d='M7.5 11.25 12 15.75l4.5-4.5' />
      <path d='M5 19.5h14' />
    </svg>
  )
}

function SendLineIcon() {
  return (
    <svg
      width='19'
      height='19'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='1.65'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <path d='M6.5 17.5 17.5 6.5' />
      <path d='M9.5 6.5h8v8' />
    </svg>
  )
}

function SwapLineIcon() {
  return (
    <svg
      width='19'
      height='19'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='1.65'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <path d='M5 9h14' />
      <path d='M15.5 5.5 19 9l-3.5 3.5' />
      <path d='M19 15H5' />
      <path d='M8.5 11.5 5 15l3.5 3.5' />
    </svg>
  )
}

function ScanLineIcon() {
  return (
    <svg
      width='19'
      height='19'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='1.65'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <path d='M4.5 8.5V6.25a1.75 1.75 0 0 1 1.75-1.75H8.5' />
      <path d='M15.5 4.5h2.25a1.75 1.75 0 0 1 1.75 1.75V8.5' />
      <path d='M19.5 15.5v2.25a1.75 1.75 0 0 1-1.75 1.75H15.5' />
      <path d='M8.5 19.5H6.25a1.75 1.75 0 0 1-1.75-1.75V15.5' />
      <path d='M6.5 12h11' />
    </svg>
  )
}

export default function HomeQuickActions({ operatorUnavailable }: { operatorUnavailable: boolean }) {
  const { navigate } = useContext(NavigationContext)
  const { booting, dataReady } = useContext(WalletContext)
  const homeBusy = Boolean(booting) && !dataReady
  const paymentsUnavailable = homeBusy || operatorUnavailable
  const { setRecvInfo, setSendInfo } = useContext(FlowContext)
  const { swapAvailable } = useContext(SwapsContext)
  const [swapSheetOpen, setSwapSheetOpen] = useState(false)
  const { t } = useTranslation()

  const mobile = useIsMobile()
  const { setOption } = useContext(OptionsContext)
  const contacts = useMemo(() => (mobile && !homeBusy ? readContacts() : []), [mobile, homeBusy])

  const actions: Record<ActionKey, HomeAction> = {
    receive: {
      key: 'receive',
      icon: <ReceiveLineIcon />,
      label: t('wallet.receive'),
      onClick: () => {
        hapticLight()
        setRecvInfo(emptyRecvInfo)
        navigate(Pages.ReceiveQRCode)
      },
      testId: 'home-action-receive',
      disabled: paymentsUnavailable,
    },
    send: {
      key: 'send',
      icon: <SendLineIcon />,
      label: t('wallet.send'),
      onClick: () => {
        hapticLight()
        setSendInfo(emptySendInfo)
        navigate(Pages.SendForm)
      },
      testId: 'home-action-send',
      disabled: paymentsUnavailable,
    },
    swap: {
      key: 'swap',
      icon: <SwapLineIcon />,
      label: mobile ? t('mobile.exchange') : t('wallet.swap'),
      onClick: () => {
        hapticLight()
        if (swapAvailable) navigate(Pages.WalletSwap)
        else setSwapSheetOpen(true)
      },
      testId: 'home-action-swap',
      disabled: paymentsUnavailable,
    },
    scan: {
      key: 'scan',
      icon: <ScanLineIcon />,
      label: t('wallet.scan'),
      onClick: () => {
        hapticLight()
        navigate(Pages.WalletScan)
      },
      testId: 'home-action-scan',
      disabled: homeBusy,
    },
  }

  return (
    <>
      {mobile ? (
        <>
          <WalletActions items={actions} label={t('wallet.walletActions')} />
          <QuickPeople
            people={contacts}
            heading={t('mobile.quick')}
            all={t('contacts.title')}
            more={t('mobile.other')}
            disabled={paymentsUnavailable}
            onMore={actions.send.onClick}
            onAll={() => {
              hapticLight()
              setOption(SettingsOptions.Contacts)
              navigate(Pages.Settings)
            }}
            onPick={(address) => {
              hapticLight()
              setSendInfo({ ...emptySendInfo, recipient: address })
              navigate(Pages.SendForm)
            }}
          />
        </>
      ) : (
        <div className='dw-action-strip' role='toolbar' aria-label={t('wallet.walletActions')}>
          {Object.values(actions).map((action) => (
            <button
              key={action.key}
              type='button'
              className={`dw-action-strip__btn${action.disabled ? ' dw-action-strip__btn--disabled' : ''}`}
              data-action={action.key}
              data-testid={action.testId}
              disabled={action.disabled}
              aria-disabled={action.disabled}
              onClick={action.onClick}
            >
              <span className='dw-action-strip__icon'>{action.icon}</span>
              <span className='dw-action-strip__label'>{action.label}</span>
            </button>
          ))}
        </div>
      )}
      <SwapComingSoonSheet isOpen={swapSheetOpen} onClose={() => setSwapSheetOpen(false)} />
    </>
  )
}
