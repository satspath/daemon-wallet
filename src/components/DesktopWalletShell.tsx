import { useCallback, useContext, useEffect, useState } from 'react'
import { motion } from 'framer-motion'
import { useReducedMotion } from '../hooks/useReducedMotion'
import { EASE_OUT_QUINT_TUPLE } from '../lib/animations'
import { History, Home, Settings, Users } from 'lucide-react'
import { useTranslation } from '../providers/language'
import SmallLogo from './SmallLogo'
import { hapticLight } from '../lib/haptics'
import { setDesktopLogoAnchor } from '../lib/logoAnchor'
import { SettingsOptions } from '../lib/types'
import { NavigationContext, Pages } from '../providers/navigation'
import { WalletContext } from '../providers/wallet'
import { OptionsContext } from '../providers/options'
import { cn } from '@/lib/utils'

const DESKTOP_MEDIA_QUERY = '(min-width: 64rem)'

function readIsDesktop(): boolean {
  if (typeof window === 'undefined') return true
  if (typeof window.matchMedia === 'function') return window.matchMedia(DESKTOP_MEDIA_QUERY).matches
  return window.innerWidth >= 1024
}

function useIsDesktop(): boolean {
  const [isDesktop, setIsDesktop] = useState(readIsDesktop)

  useEffect(() => {
    if (typeof window === 'undefined') return

    const sync = () => setIsDesktop(readIsDesktop())
    sync()

    const mql = typeof window.matchMedia === 'function' ? window.matchMedia(DESKTOP_MEDIA_QUERY) : null
    window.addEventListener('resize', sync)

    if (mql) {
      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', sync)
        return () => {
          mql.removeEventListener('change', sync)
          window.removeEventListener('resize', sync)
        }
      }
      mql.addListener(sync)
      return () => {
        mql.removeListener(sync)
        window.removeEventListener('resize', sync)
      }
    }

    return () => window.removeEventListener('resize', sync)
  }, [])

  return isDesktop
}

interface DesktopWalletShellProps {
  logoVisible: boolean
  page: Pages
}

export default function DesktopWalletShell({ logoVisible, page }: DesktopWalletShellProps) {
  const { navigate } = useContext(NavigationContext)
  const { booting, dataReady } = useContext(WalletContext)
  const homeBusy = Boolean(booting) && !dataReady
  const { setOption, option } = useContext(OptionsContext)
  const isDesktop = useIsDesktop()
  const reducedMotion = useReducedMotion()
  const indicator = (
    <motion.span
      aria-hidden='true'
      className='desktop-wallet-nav__indicator'
      layoutId={reducedMotion ? undefined : 'wallet-nav-indicator'}
      transition={{ duration: 0.26, ease: EASE_OUT_QUINT_TUPLE }}
    />
  )

  const logoRef = useCallback((element: HTMLDivElement | null) => setDesktopLogoAnchor(element), [])
  const { t } = useTranslation()

  const activityActive = page === Pages.Activity || page === Pages.Transaction
  const settingsActive = page === Pages.Settings || page === Pages.Vtxos
  const contactsActive = page === Pages.Settings && option === SettingsOptions.Contacts
  const settingsMenuActive = page === Pages.Settings && option === SettingsOptions.Menu
  const homeActive = !activityActive && !settingsActive
  const showMobileDock =
    page === Pages.Wallet ||
    page === Pages.Activity ||
    (page === Pages.Settings && (option === SettingsOptions.Menu || option === SettingsOptions.Contacts))

  const goHome = () => {
    if (page === Pages.Wallet) return
    hapticLight()
    navigate(Pages.Wallet)
  }

  const goToActivity = () => {
    if (homeBusy || page === Pages.Activity) return
    hapticLight()
    navigate(Pages.Activity)
  }

  const goToContacts = () => {
    if (homeBusy || contactsActive) return
    hapticLight()
    setOption(SettingsOptions.Contacts)
    if (page !== Pages.Settings) navigate(Pages.Settings)
  }

  const goToSettings = () => {
    if (homeBusy || settingsMenuActive) return
    hapticLight()
    setOption(SettingsOptions.Menu)
    if (page !== Pages.Settings) navigate(Pages.Settings)
  }

  return (
    <header
      className={cn('desktop-wallet-shell', !showMobileDock && 'sp-masthead--hide-mobile')}
      aria-label='Wallet navigation'
    >
      <div className='sp-masthead__inner'>
        <button
          type='button'
          className='desktop-wallet-brand'
          onClick={goHome}
          aria-label='Daemon Wallet'
          style={{ visibility: logoVisible ? 'visible' : 'hidden' }}
        >
          <div ref={logoRef} className='desktop-wallet-brand__mark'>
            <SmallLogo size={32} />
          </div>
          <span className='desktop-wallet-brand__copy'>
            <span className='desktop-wallet-brand__name'>Daemon Wallet</span>
            <span className='desktop-wallet-brand__sub'>SatsPath</span>
          </span>
        </button>
        <nav className='desktop-wallet-nav' aria-label='Primary navigation'>
          <button
            type='button'
            className={cn('desktop-wallet-nav__item', homeActive && 'desktop-wallet-nav__item--active')}
            aria-current={homeActive ? 'page' : undefined}
            data-testid='desktop-nav-home'
            onClick={goHome}
          >
            <span className='desktop-wallet-nav__icon' aria-hidden='true'>
              <Home size={18} strokeWidth={1.65} />
            </span>
            <span className='desktop-wallet-nav__label'>{t('common.home')}</span>
            {homeActive ? indicator : null}
          </button>
          <button
            type='button'
            className={cn('desktop-wallet-nav__item', activityActive && 'desktop-wallet-nav__item--active')}
            aria-current={activityActive ? 'page' : undefined}
            data-testid={isDesktop ? 'desktop-nav-activity' : 'top-right-activity'}
            disabled={homeBusy}
            onClick={goToActivity}
          >
            <span className='desktop-wallet-nav__icon' aria-hidden='true'>
              <History size={18} strokeWidth={1.65} />
            </span>
            <span className='desktop-wallet-nav__label'>{t('wallet.activity')}</span>
            {activityActive ? indicator : null}
          </button>
          <button
            type='button'
            className={cn('desktop-wallet-nav__item', contactsActive && 'desktop-wallet-nav__item--active')}
            aria-current={contactsActive ? 'page' : undefined}
            data-testid='desktop-nav-contacts'
            disabled={homeBusy}
            onClick={goToContacts}
          >
            <span className='desktop-wallet-nav__icon' aria-hidden='true'>
              <Users size={18} strokeWidth={1.65} />
            </span>
            <span className='desktop-wallet-nav__label'>{t('contacts.title')}</span>
            {contactsActive ? indicator : null}
          </button>
          <button
            type='button'
            className={cn(
              'desktop-wallet-nav__item',
              settingsActive && !contactsActive && 'desktop-wallet-nav__item--active',
            )}
            aria-current={settingsActive && !contactsActive ? 'page' : undefined}
            data-testid={isDesktop ? 'desktop-nav-settings' : 'top-right-settings'}
            disabled={homeBusy}
            onClick={goToSettings}
          >
            <span className='desktop-wallet-nav__icon' aria-hidden='true'>
              <Settings size={18} strokeWidth={1.65} />
            </span>
            <span className='desktop-wallet-nav__label'>{t('settings.title')}</span>
            {settingsActive && !contactsActive ? indicator : null}
          </button>
        </nav>
      </div>
    </header>
  )
}
