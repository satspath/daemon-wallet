import {
  type ComponentType,
  ReactNode,
  Suspense,
  createContext,
  lazy,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import Init from '../screens/Init/Init'
import InitConnect from '../screens/Init/Connect'
import ErrorBoundary from '../components/ErrorBoundary'
import LoadingLogo from '../components/LoadingLogo'
import NotesSuccess from '../screens/Wallet/Notes/Success'
import ReceiveSuccess from '../screens/Wallet/Receive/Success'
import SendSuccess from '../screens/Wallet/Send/Success'
import Transaction from '../screens/Wallet/Transaction'
import Unlock from '../screens/Wallet/Unlock'
import Activity from '../screens/Wallet/Activity'
import Wallet from '../screens/Wallet/Index'
import InitSuccess from '../screens/Init/Success'
import AppAssetMintSuccess from '../screens/Apps/Assets/MintSuccess'
import InAppBrowser from '../screens/Wallet/InAppBrowser'
import Unavailable from '../screens/Wallet/Unavailable'
import AppIntentScreen from '../screens/AppIntent/Index'
import CashClaim from '../screens/Wallet/Cash/Claim'

// A failed download should leave Back available without reloading the wallet.
function lazyPage(load: () => Promise<{ default: ComponentType }>) {
  const Screen = lazy(load)
  return function DeferredPage() {
    return (
      <ErrorBoundary back>
        <Suspense fallback={<LoadingLogo />}>
          <Screen />
        </Suspense>
      </ErrorBoundary>
    )
  }
}

// Keep startup, local history, and payment receipts available without a second download.
const InitRestore = lazyPage(() => import('../screens/Init/Restore'))
const InitPassword = lazyPage(() => import('../screens/Init/Password'))
const NotesRedeem = lazyPage(() => import('../screens/Wallet/Notes/Redeem'))
const NotesForm = lazyPage(() => import('../screens/Wallet/Notes/Form'))
const ReceiveQRCode = lazyPage(() => import('../screens/Wallet/Receive/QrCode'))
const SendForm = lazyPage(() => import('../screens/Wallet/Send/Form'))
const SendDetails = lazyPage(() => import('../screens/Wallet/Send/Details'))
const Vtxos = lazyPage(() => import('../screens/Settings/Vtxos'))
const BitcoinDetail = lazyPage(() => import('../screens/Wallet/BitcoinDetail'))
const AccountDetail = lazyPage(() => import('../screens/Wallet/AccountDetail'))
const WalletSwap = lazyPage(() => import('../screens/Wallet/Swap/Index'))
const Settings = lazyPage(() => import('../screens/Settings/Index'))
const AppAssets = lazyPage(() => import('../screens/Apps/Assets/Index'))
const AppAssetDetail = lazyPage(() => import('../screens/Apps/Assets/Detail'))
const AppAssetImport = lazyPage(() => import('../screens/Apps/Assets/Import'))
const AppAssetMint = lazyPage(() => import('../screens/Apps/Assets/Mint'))
const AppAssetReissue = lazyPage(() => import('../screens/Apps/Assets/Reissue'))
const AppAssetBurn = lazyPage(() => import('../screens/Apps/Assets/Burn'))
const AppAssetsSettings = lazyPage(() => import('../screens/Apps/Assets/Settings'))
const AppDfx = lazyPage(() => import('../screens/Apps/Dfx/Index'))
const WalletScan = lazyPage(() => import('@/screens/Wallet/Scan'))
const Cash = lazyPage(() => import('../screens/Wallet/Cash/Index'))
const CashIssue = lazyPage(() => import('../screens/Wallet/Cash/Issue'))
const CashDetail = lazyPage(() => import('../screens/Wallet/Cash/Detail'))
const AliasCreate = lazyPage(() => import('../screens/Alias/Create'))
const AliasHome = lazyPage(() => import('../screens/Alias/Home'))

export type NavigationDirection = 'forward' | 'back' | 'none'

export enum Pages {
  Activity,
  AccountDetail,
  BitcoinDetail,
  Cash,
  CashIssue,
  CashClaim,
  CashDetail,
  AppAssets,
  AppAssetDetail,
  AppAssetImport,
  AppAssetMint,
  AppAssetMintSuccess,
  AppAssetReissue,
  AppAssetBurn,
  AppAssetsSettings,
  AppDfx,
  AppIntent,
  Init,
  InitRestore,
  InitPassword,
  InitConnect,
  InAppBrowser,
  InitSuccess,
  Loading,
  NotesRedeem,
  NotesForm,
  NotesSuccess,
  ReceiveQRCode,
  ReceiveSuccess,
  SendForm,
  SendDetails,
  SendSuccess,
  Settings,
  Transaction,
  Unavailable,
  Unlock,
  Vtxos,
  Wallet,
  WalletScan,
  WalletSwap,
  AliasCreate,
  AliasHome,
  AliasFounders,
}

// Root pages - switches between these get no animation
const ROOT_PAGES = new Set([Pages.Wallet])

// Boot pages: arriving home from one plays the wallet load-in stagger;
// returning from an in-app page (Swap, Send, ...) must not replay it.
const BOOT_PAGES = new Set([Pages.Init, Pages.InitConnect, Pages.Loading, Pages.Unavailable, Pages.Unlock])

// Coordination point for sub-navigation (e.g., Settings options)
// Sub-navigation providers register here so the main popstate handler can delegate
// Shared flag: set by goBack() before calling history.back(), read by popstate handler
// Lets us distinguish back-button presses (animate) from swipe gestures (no animation)
export const isButtonBack = { current: false }

// Coordination point for sub-navigation (e.g., Settings options)
export const subNavHandler = {
  canGoBack: () => false as boolean,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  goBack: (_fromButton: boolean) => {},
  getDepth: () => 0,
  reset: () => {},
}

export const pageComponent = (page: Pages): JSX.Element => {
  switch (page) {
    case Pages.Activity:
      return <Activity />
    case Pages.Cash:
      return <Cash />
    case Pages.CashIssue:
      return <CashIssue />
    case Pages.CashClaim:
      return <CashClaim />
    case Pages.CashDetail:
      return <CashDetail />
    case Pages.AccountDetail:
      return <AccountDetail />
    case Pages.BitcoinDetail:
      return <BitcoinDetail />
    case Pages.AppAssets:
      return <AppAssets />
    case Pages.AppAssetDetail:
      return <AppAssetDetail />
    case Pages.AppAssetImport:
      return <AppAssetImport />
    case Pages.AppAssetMint:
      return <AppAssetMint />
    case Pages.AppAssetMintSuccess:
      return <AppAssetMintSuccess />
    case Pages.AppAssetReissue:
      return <AppAssetReissue />
    case Pages.AppAssetBurn:
      return <AppAssetBurn />
    case Pages.AppAssetsSettings:
      return <AppAssetsSettings />
    case Pages.AppDfx:
      return <AppDfx />
    case Pages.AppIntent:
      return <AppIntentScreen />
    case Pages.Init:
      return <Init />
    case Pages.AliasFounders:
    case Pages.AliasCreate:
      return <AliasCreate />
    case Pages.AliasHome:
      return <AliasHome />
    case Pages.InitConnect:
      return <InitConnect />
    case Pages.InitRestore:
      return <InitRestore />
    case Pages.InitPassword:
      return <InitPassword />
    case Pages.InAppBrowser:
      return <InAppBrowser />
    case Pages.InitSuccess:
      return <InitSuccess />
    case Pages.Loading:
      return <LoadingLogo />
    case Pages.NotesRedeem:
      return <NotesRedeem />
    case Pages.NotesForm:
      return <NotesForm />
    case Pages.NotesSuccess:
      return <NotesSuccess />
    case Pages.ReceiveQRCode:
      return <ReceiveQRCode />
    case Pages.ReceiveSuccess:
      return <ReceiveSuccess />
    case Pages.SendForm:
      return <SendForm />
    case Pages.SendDetails:
      return <SendDetails />
    case Pages.SendSuccess:
      return <SendSuccess />
    case Pages.Settings:
      return <Settings />
    case Pages.Transaction:
      return <Transaction />
    case Pages.Unavailable:
      return <Unavailable />
    case Pages.Unlock:
      return <Unlock />
    case Pages.Vtxos:
      return <Vtxos />
    case Pages.Wallet:
      return <Wallet />
    case Pages.WalletScan:
      return <WalletScan />
    case Pages.WalletSwap:
      return <WalletSwap />
    default:
      return <></>
  }
}

interface NavigationContextProps {
  direction: NavigationDirection
  goBack: () => void
  isInitialLoad: boolean
  navigate: (arg0: Pages) => void
  replace: (page: Pages, backTo?: Pages | Pages[]) => void
  screen: Pages
}

export const NavigationContext = createContext<NavigationContextProps>({
  direction: 'none',
  goBack: () => {},
  isInitialLoad: false,
  navigate: () => {},
  replace: () => {},
  screen: Pages.Init,
})

export const NavigationProvider = ({ children }: { children: ReactNode }) => {
  const [screen, setScreen] = useState(Pages.Init)
  const [direction, setDirection] = useState<NavigationDirection>('none')

  const screenRef = useRef(Pages.Init)
  const backStack = useRef<Pages[]>([])
  const previousPage = useRef<Pages>(Pages.Init)
  const skipNextPopstate = useRef(false)

  const isInitialLoad = screen === Pages.Wallet && BOOT_PAGES.has(previousPage.current)

  const handlePopState = useCallback(() => {
    const fromButton = isButtonBack.current
    isButtonBack.current = false

    if (skipNextPopstate.current) {
      skipNextPopstate.current = false
      return
    }

    // delegate to sub-navigation (e.g., Settings options) if it can handle this
    if ([Pages.Settings].includes(screenRef.current) && subNavHandler.canGoBack()) {
      subNavHandler.goBack(fromButton)
      return
    }

    const stack = backStack.current
    if (stack.length === 0) return

    const prevPage = stack[stack.length - 1]

    // prevent going back to InitConnect or to a loading screen
    if ([Pages.InitConnect, Pages.Loading].includes(prevPage)) {
      stack.pop()
      history.pushState({}, '', '')
      return
    }

    stack.pop()
    previousPage.current = screenRef.current
    setDirection(fromButton ? 'back' : 'none')
    screenRef.current = prevPage
    setScreen(prevPage)
  }, [])

  useEffect(() => {
    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [handlePopState])

  const goBack = useCallback(() => {
    if (backStack.current.length > 0 || subNavHandler.canGoBack()) {
      isButtonBack.current = true
      history.back()
    }
  }, [])

  const navigate = useCallback((page: Pages) => {
    if (page === screenRef.current && backStack.current.length === 0 && subNavHandler.getDepth() === 0) return

    const isRootNavigation = ROOT_PAGES.has(page)

    previousPage.current = screenRef.current

    if (isRootNavigation) {
      // tab switch or return to root: clear back stack + sub-nav + remove browser history entries
      const mainEntries = backStack.current.length
      const subEntries = subNavHandler.getDepth()
      const entriesToRemove = mainEntries + subEntries
      backStack.current = []
      if (subEntries > 0) subNavHandler.reset()
      if (entriesToRemove > 0) {
        skipNextPopstate.current = true
        history.go(-entriesToRemove)
      }
      const isFromRoot = ROOT_PAGES.has(screenRef.current)
      setDirection(isFromRoot ? 'none' : 'back')
    } else {
      // forward navigation: push to back stack AND browser history
      backStack.current.push(screenRef.current)
      history.pushState({}, '', '')
      setDirection('forward')
    }

    screenRef.current = page
    setScreen(page)
  }, [])

  const replace = useCallback((page: Pages, backTo?: Pages | Pages[]) => {
    previousPage.current = screenRef.current

    if (backTo !== undefined) {
      const targets = Array.isArray(backTo) ? backTo : [backTo]
      const targetIndex = Math.max(...targets.map((target) => backStack.current.lastIndexOf(target)))
      if (targetIndex >= 0) {
        backStack.current = backStack.current.slice(0, targetIndex + 1)
      }
    }

    screenRef.current = page
    setDirection('back')
    setScreen(page)
  }, [])

  useEffect(() => {
    if (!import.meta.env.DEV) return

    const navWindow = window as typeof window & {
      __ARKADE_E2E_NAVIGATE__?: (page: keyof typeof Pages) => void
    }
    navWindow.__ARKADE_E2E_NAVIGATE__ = (page) => navigate(Pages[page])

    return () => {
      delete navWindow.__ARKADE_E2E_NAVIGATE__
    }
  }, [navigate])

  return (
    <NavigationContext.Provider value={{ direction, goBack, isInitialLoad, navigate, replace, screen }}>
      {children}
    </NavigationContext.Provider>
  )
}
