import IdentityDevices from './IdentityDevices'
import IdentityPasskeys from './IdentityPasskeys'
import { walletAliasAvailable } from '../lib/aliasControl'
import { usePrepareOwnerContacts } from '../hooks/usePrepareOwnerContacts'
import { lightningAddressInput, lightningDraft, type LightningDraft } from '../lib/externalLightning'
import LightningChoice from './LightningChoice'
import { mainnetOffer } from '../lib/bolt12'
import LinkWallet from './LinkWallet'
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react'
import { NavigationContext, Pages } from '../providers/navigation'
import { emptyRecvInfo, FlowContext } from '../providers/flow'
import FoundersButton from './FoundersButton'
import {
  ArrowUpRight,
  AtSign,
  Bitcoin,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Fingerprint,
  KeyRound,
  Link2,
  Orbit,
  Pencil,
  Plus,
  QrCode,
  Settings2,
  ShieldAlert,
  SlidersHorizontal,
  X,
  Zap,
} from 'lucide-react'
import NostrAliasCheck from './NostrAliasCheck'
import AliasRails from './AliasRails'
import { isEligibleRailsContext, isValidBlinkAddress } from '../lib/aliasRails'
import AliasAddress from './AliasAddress'
import BrandMark from './BrandMark'
import Button from './Button'
import SheetModal from './SheetModal'
import './alias-ui.css'
import { useToast } from './Toast'
import {
  clearLocalPublicKeys,
  formatFullAlias,
  FOUNDER_CLAIM_DOMAIN,
  getLocalPublicKeysStorageKey,
  isCanonicalAliasName,
  isExactTesterAuthOrigin,
  isPilotAddress,
  isPilotBitcoinAddress,
  isPilotLnurl,
  readLocalPublicKeys,
  resolveClaimHost,
  saveLocalPublicKeys,
  submitAliasClaim,
  translateAliasClaimError,
  translateLocalPublicKeyError,
  validateCompressedPubkey,
  type LocalPublicKeyField,
  type LocalPublicKeys,
} from '../lib/aliasClaim'
import { copyToClipboard } from '../lib/clipboard'
import { btcRecordAlias } from '../lib/satspath'
import { getDisplayAddresses } from '../lib/operator'
import { readWalletFromStorage } from '../lib/storage'
import { useTranslation } from '../providers/language'
import { OperatorContext } from '../providers/operator'
import { useReceiveAliases } from '../hooks/useReceiveAliases'
import EnableLightning from './EnableLightning'
import { useLnurlRail, useLnurlServer } from '../lib/receive/lnurlRail'
import { ConfigContext } from '../providers/config'
import { WalletContext } from '../providers/wallet'

type AliasTab = 'claim' | 'keys'
type ClaimStep = 'input' | 'confirm'

type KeyDraft = Record<LocalPublicKeyField, string>
type KeyErrors = Partial<Record<LocalPublicKeyField, string>>

const EMPTY_DRAFT: KeyDraft = {
  identityPubkey: '',
  lightningReceiverPubkey: '',
  arkadeOperatorPubkey: '',
}

const KEY_FIELDS: readonly LocalPublicKeyField[] = ['identityPubkey', 'lightningReceiverPubkey', 'arkadeOperatorPubkey']

const draftFromSaved = (saved: LocalPublicKeys): KeyDraft => ({
  identityPubkey: saved.identityPubkey ?? '',
  lightningReceiverPubkey: saved.lightningReceiverPubkey ?? '',
  arkadeOperatorPubkey: saved.arkadeOperatorPubkey ?? '',
})

const hasAnySavedKey = (saved: LocalPublicKeys): boolean =>
  !!saved.lightningAddress || !!saved.bolt12 || KEY_FIELDS.some((field) => Boolean(saved[field]))

const shortPublicScopeId = (walletId: string): string =>
  walletId.length > 12 ? `${walletId.slice(0, 6)}…${walletId.slice(-4)}` : walletId

const readSafeWalletScope = (raw: unknown): { readonly walletId: string; readonly network: string } | null => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as { pubkey?: unknown; network?: unknown }
  if (typeof record.pubkey !== 'string') return null
  const walletId = record.pubkey.trim().toLowerCase()
  if (!walletId) return null
  if (record.network !== undefined && typeof record.network !== 'string') return null
  const network = typeof record.network === 'string' ? record.network.trim().toLowerCase() : ''
  return { walletId, network }
}

export default function AliasPanel() {
  const { t } = useTranslation()
  const { toast } = useToast()
  const { wallet, svcWallet, executorSettled, executorSettledCount } = useContext(WalletContext)
  const { operatorInfo } = useContext(OperatorContext)

  const { navigate } = useContext(NavigationContext)
  const { initInfo, setInitInfo, setRecvInfo } = useContext(FlowContext)
  const [isOpen, setIsOpen] = useState(false)
  const [activeTab, setActiveTab] = useState<AliasTab>('claim')
  const [railsTarget, setRailsTarget] = useState<string>()
  const [railsBusy, setRailsBusy] = useState(false)
  const [railsGuardNotice, setRailsGuardNotice] = useState(false)
  const [showBlinkGuide, setShowBlinkGuide] = useState(false)

  // Claim drafts stay local. Only independently verified names can be used for receiving.
  const [founder, setFounder] = useState(false)
  const [claimName, setClaimName] = useState('')
  const [claimStep, setClaimStep] = useState<ClaimStep>('input')
  const [claiming, setClaiming] = useState(false)
  const [claimError, setClaimError] = useState('')
  const [registeredAlias, setRegisteredAlias] = useState<string | null>(null)
  const [reviewed, setReviewed] = useState<{
    arkAddress: string
    onchainAddress: string
    lnurl: string
    bolt12?: string
    lightningAddress?: string
  }>()

  const claimInFlightRef = useRef(false)
  const claimRequestIdRef = useRef(0)
  const claimAbortRef = useRef<AbortController | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const claimTabRef = useRef<HTMLButtonElement | null>(null)
  const keysTabRef = useRef<HTMLButtonElement | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const railsSectionRef = useRef<HTMLDivElement | null>(null)
  const claimNameInputRef = useRef<HTMLInputElement | null>(null)
  const claimConfirmRef = useRef<HTMLDivElement | null>(null)
  // The confirmation input unmounts when switching tabs. Never persist its draft.
  const founderCodeDraft = useRef('')
  const founderCodeInputRef = useRef<HTMLInputElement | null>(null)
  const pendingInputFocusRef = useRef(false)
  const prevClaimStepRef = useRef<ClaimStep>('input')
  const walletResetRef = useRef(false)

  // Local public keys state (prefer persisted wallet.network and block persistence on disagreement).
  const walletId = (wallet.pubkey ?? '').trim().toLowerCase()
  const walletNetwork = (wallet.network ?? '').trim().toLowerCase()
  const operatorNetwork = (operatorInfo.network ?? '').trim().toLowerCase()
  const hasNetworkMismatch = Boolean(walletNetwork && operatorNetwork && walletNetwork !== operatorNetwork)
  const network = walletNetwork || operatorNetwork
  const hasScope = Boolean(walletId && network && !hasNetworkMismatch)
  const [publicationVersion, setPublicationVersion] = useState(0)
  const [selectedName, setSelectedName] = useState<string>()
  const alias = activeTab === 'keys' ? selectedName : undefined
  const scope = useMemo(() => ({ walletId, network, alias }), [walletId, network, alias])
  const scopeKey = `${walletId}:${network}:${hasNetworkMismatch ? 'mismatch' : 'ok'}`
  const currentStorageKey = useMemo(() => (hasScope ? getLocalPublicKeysStorageKey(scope) : null), [hasScope, scope])

  const [offer, setOffer] = useState<LightningDraft>()
  const bolt12 = offer?.kind === 'bolt12' ? mainnetOffer(offer.value, true) : undefined
  const lightningAddress = offer?.kind === 'address' ? lightningAddressInput(offer.value) : undefined
  const invalidOffer = offer !== undefined && !bolt12 && !lightningAddress
  const [savedKeys, setSavedKeys] = useState<LocalPublicKeys>({})
  const [draftKeys, setDraftKeys] = useState<KeyDraft>(EMPTY_DRAFT)
  const [keyErrors, setKeyErrors] = useState<KeyErrors>({})
  const manualKeysRef = useRef<HTMLDetailsElement>(null)
  useLayoutEffect(() => {
    if (manualKeysRef.current && Object.keys(keyErrors).length) manualKeysRef.current.open = true
  }, [keyErrors])
  const [keysStorageError, setKeysStorageError] = useState(false)
  const [keysReadError, setKeysReadError] = useState(false)
  const [walletResetDetected, setWalletResetDetected] = useState(false)
  const [keysFeedback, setKeysFeedback] = useState('')
  const [copiedField, setCopiedField] = useState<LocalPublicKeyField | 'btcAlias' | `alias:${string}` | null>(null)

  const canPersistKeys = hasScope && !keysReadError && !walletResetDetected

  const host = resolveClaimHost()
  const isPreviewHost = host.mode === 'preview'
  const isTesterAuthHost = isExactTesterAuthOrigin()
  const displayDomain = founder ? FOUNDER_CLAIM_DOMAIN : host.mode === 'live' ? host.domain : host.previewDomain
  const isNameValid = isCanonicalAliasName(claimName)
  const previewFullAlias = isNameValid ? formatFullAlias(claimName, displayDomain) : ''

  const { config } = useContext(ConfigContext)
  const { optedIn, server, publicAvailable } = useLnurlServer(operatorNetwork, wallet.pubkey)
  const [display, setDisplay] = useState<{
    owner: typeof svcWallet
    scope: string
    ark: string
    bitcoin: string
    settled: number
  }>()
  const activePilot = isTesterAuthHost || window.location.origin === 'http://127.0.0.1:18983'
  useEffect(() => {
    setDisplay(undefined)
    if (!activePilot || !svcWallet || !hasScope || operatorNetwork !== 'bitcoin' || walletResetDetected) return
    let stale = false
    void getDisplayAddresses(svcWallet, { settled: executorSettled })
      .then(({ displayOffchainAddr: ark, boardingAddr: bitcoin }) => {
        if (!stale && isPilotAddress(ark))
          setDisplay({ owner: svcWallet, scope: scopeKey, ark, bitcoin, settled: executorSettledCount })
      })
      .catch(() => {})
    return () => {
      stale = true
    }
  }, [
    svcWallet,
    activePilot,
    hasScope,
    operatorNetwork,
    scopeKey,
    executorSettledCount,
    executorSettled,
    walletResetDetected,
    registeredAlias,
  ])
  const current =
    hasScope &&
    !walletResetDetected &&
    display &&
    display.owner === svcWallet &&
    display.scope === scopeKey &&
    display.settled === executorSettledCount
      ? display
      : undefined
  const {
    aliases,
    managementCandidates = [],
    arkDisabledAliases = [],
    pending,
    checkingDirectory,
    pendingNames,
    issue,
    retry,
    refresh,
  } = useReceiveAliases(current?.ark, operatorNetwork)
  usePrepareOwnerContacts(aliases)
  const [linkOpen, setLinkOpen] = useState(false)
  const canLink = isTesterAuthHost && svcWallet && current && network === 'bitcoin' && !hasNetworkMismatch
  const access =
    canLink && walletAliasAvailable()
      ? {
          wallet: svcWallet,
          ark: current.ark,
          delay: operatorInfo.unilateralExitDelay,
          valid: () => isActiveWalletScopeValid(),
        }
      : null
  const receiver = useLnurlRail({
    enabled: isTesterAuthHost && (linkOpen || (isOpen && activeTab === 'claim')) && optedIn && !!current,
    identity: svcWallet?.identity,
    arkadeAddress: current?.ark,
    boardingAddress: current?.bitcoin,
    primary: config.lnurlPrimary,
    network: operatorNetwork,
    walletPubkey: wallet.pubkey,
    server,
  })
  const stableLnurl = optedIn && receiver.status === 'ready' ? receiver.receiver?.lnurl?.toUpperCase() : undefined
  const receiverUnavailable = !isPilotLnurl(stableLnurl)
  const currentLnurl = useRef(stableLnurl)
  currentLnurl.current = stableLnurl

  const clearFounderCode = () => {
    founderCodeDraft.current = ''
    if (founderCodeInputRef.current) founderCodeInputRef.current.value = ''
  }

  const cancelInFlightClaim = () => {
    claimRequestIdRef.current += 1
    claimInFlightRef.current = false
    claimAbortRef.current?.abort()
    claimAbortRef.current = null
    setClaiming(false)
  }

  const resetClaimFlow = () => {
    setReviewed(undefined)
    cancelInFlightClaim()
    clearFounderCode()
    setClaimStep('input')
    setClaimError('')
    setRegisteredAlias(null)
  }

  const clearCachedKeyState = () => {
    setOffer(undefined)
    setSavedKeys({})
    setDraftKeys(EMPTY_DRAFT)
    setKeyErrors({})
    setKeysStorageError(false)
    setKeysReadError(false)
    setKeysFeedback('')
    setShowBlinkGuide(false)
    setCopiedField(null)
  }

  const isActiveWalletScopeValid = (): boolean => {
    if (!hasScope || walletResetRef.current) return false
    const persisted = readSafeWalletScope(readWalletFromStorage())
    if (!persisted) return false
    if (persisted.walletId !== walletId) return false
    if (persisted.network && persisted.network !== network) return false
    return true
  }

  const loadScopedKeys = () => {
    if (!hasScope) {
      setOffer(undefined)
      setSavedKeys({})
      setDraftKeys(EMPTY_DRAFT)
      setKeysReadError(false)
      return
    }
    const loaded = readLocalPublicKeys(scope)
    if (!loaded.ok) {
      setOffer(undefined)
      setSavedKeys({})
      setDraftKeys(EMPTY_DRAFT)
      setKeysReadError(loaded.code === 'storage_failed')
      return
    }
    setKeysReadError(false)
    if (!isActiveWalletScopeValid()) {
      walletResetRef.current = true
      setWalletResetDetected(true)
      setOffer(undefined)
      setSavedKeys({})
      setDraftKeys(EMPTY_DRAFT)
      return
    }
    setOffer(lightningDraft(loaded.keys))
    setSavedKeys(loaded.keys)
    setDraftKeys(draftFromSaved(loaded.keys))
  }

  const markWalletResetStale = () => {
    walletResetRef.current = true
    setWalletResetDetected(true)
    clearCachedKeyState()
    resetClaimFlow()
    setClaimName('')
    pendingInputFocusRef.current = false
  }

  // Always reset claim flow and stale-tab marker when wallet or network scope changes, even while open.
  useEffect(() => {
    walletResetRef.current = false
    setWalletResetDetected(false)
    setRailsBusy(false)
    setRailsGuardNotice(false)
    setShowBlinkGuide(false)
    resetClaimFlow()
    setClaimName('')
    pendingInputFocusRef.current = false
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey, svcWallet])

  // Reload scoped keys and reset transient state whenever the sheet opens or scope changes.
  useLayoutEffect(() => {
    if (!isOpen) return
    setKeyErrors({})
    setKeysStorageError(false)
    setKeysFeedback('')
    setCopiedField(null)
    loadScopedKeys()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, hasScope, scope, scopeKey])

  // Abort in-flight claims and clear ephemeral state when closing.
  useEffect(() => {
    if (isOpen) return
    resetClaimFlow()
    setClaimName('')
    pendingInputFocusRef.current = false
    clearCachedKeyState()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen])

  // Sync or discard cached/staged keys when another tab clears storage or switches wallets.
  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== localStorage) return
      if (event.key === null) {
        markWalletResetStale()
        return
      }
      if (event.key === 'wallet') {
        const persisted = readSafeWalletScope(readWalletFromStorage())
        if (!persisted || persisted.walletId !== walletId || (persisted.network && persisted.network !== network)) {
          markWalletResetStale()
        }
        return
      }
      if (currentStorageKey && event.key === currentStorageKey) {
        if (isOpen) {
          setKeyErrors({})
          setKeysStorageError(false)
          setKeysFeedback('')
          setShowBlinkGuide(false)
          setCopiedField(null)
          loadScopedKeys()
        } else {
          clearCachedKeyState()
        }
      }
    }

    window.addEventListener('storage', handleStorage)
    return () => window.removeEventListener('storage', handleStorage)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentStorageKey, hasScope, isOpen, network, scope, walletId])

  // A long disclosure can leave the next panel scrolled past its heading.
  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }, [activeTab, claimStep, registeredAlias, founder])

  // Move focus intentionally when transitioning between claim input and confirmation steps.
  useEffect(() => {
    const prev = prevClaimStepRef.current
    prevClaimStepRef.current = claimStep
    if (!isOpen || activeTab !== 'claim' || registeredAlias || prev === claimStep) return
    if (claimStep === 'confirm') {
      pendingInputFocusRef.current = false
      claimConfirmRef.current?.focus({ preventScroll: true })
    } else if (pendingInputFocusRef.current) {
      pendingInputFocusRef.current = false
      claimNameInputRef.current?.focus({ preventScroll: true })
    }
  }, [claimStep, isOpen, activeTab, registeredAlias])

  useEffect(() => {
    if (!isOpen || activeTab !== 'claim' || claimStep !== 'confirm' || !isTesterAuthHost || !founder) return
    founderCodeInputRef.current?.focus({ preventScroll: true })
  }, [isOpen, activeTab, claimStep, isTesterAuthHost, founder])

  // Cleanup active timers and claim abort controller on unmount.
  useEffect(() => {
    return () => {
      claimRequestIdRef.current += 1
      claimInFlightRef.current = false
      claimAbortRef.current?.abort()
      claimAbortRef.current = null
      clearFounderCode()
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const openSheet = (tab: AliasTab, alias?: string) => {
    setSelectedName(alias)
    setRailsTarget(alias)
    resetClaimFlow()
    setClaimName('')
    setFounder(false)
    setActiveTab(tab)
    setIsOpen(true)
  }

  useEffect(() => {
    const draft = initInfo.aliasDraft
    if (!draft || !svcWallet || !isTesterAuthHost || !hasScope || network !== 'bitcoin' || hasNetworkMismatch) return
    setClaimName(draft.name)
    setFounder(draft.founder)
    setIsOpen(true)
    setInitInfo({ ...initInfo, aliasDraft: undefined })
  }, [initInfo, setInitInfo, svcWallet, isTesterAuthHost, hasScope, network, hasNetworkMismatch])

  const handleRailsBusyChange = useCallback((busy: boolean) => {
    setRailsBusy(busy)
    if (!busy) setRailsGuardNotice(false)
  }, [])

  const switchClaimDomain = (useFounder: boolean) => {
    resetClaimFlow()
    setFounder(useFounder)
    claimNameInputRef.current?.focus({ preventScroll: true })
  }

  const openManualKeys = () => {
    const manual = manualKeysRef.current
    const advanced = manual?.parentElement?.closest('details')
    if (!manual || !advanced) return
    advanced.open = true
    manual.open = true
    manual.querySelector('summary')?.focus({ preventScroll: true })
    manual.scrollIntoView?.({
      behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
      block: 'start',
    })
  }

  const scrollToRails = () => {
    const disclosure = railsSectionRef.current?.closest('details')
    if (disclosure) disclosure.open = true
    const target = railsSectionRef.current?.querySelector('section')
    target?.scrollIntoView?.({
      behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
      block: 'start',
    })
    target?.focus({ preventScroll: true })
  }

  useEffect(() => {
    if (!isOpen || activeTab !== 'keys' || !railsTarget) return
    const frame = requestAnimationFrame(scrollToRails)
    return () => cancelAnimationFrame(frame)
  }, [isOpen, activeTab, railsTarget])

  const handleClose = () => {
    if (railsBusy) {
      setRailsGuardNotice(true)
      return
    }
    setRailsGuardNotice(false)
    cancelInFlightClaim()
    clearFounderCode()
    setIsOpen(false)
  }

  const switchTab = (nextTab: AliasTab) => {
    if (nextTab === activeTab) return
    if (railsBusy) {
      setRailsGuardNotice(true)
      return
    }
    setRailsGuardNotice(false)
    setActiveTab(nextTab)
  }

  const handleTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault()
      const nextTab: AliasTab = activeTab === 'claim' ? 'keys' : 'claim'
      if (railsBusy) {
        setRailsGuardNotice(true)
        return
      }
      setRailsGuardNotice(false)
      setActiveTab(nextTab)
      if (nextTab === 'claim') claimTabRef.current?.focus()
      else keysTabRef.current?.focus()
    } else if (event.key === 'Home') {
      event.preventDefault()
      if (railsBusy && activeTab !== 'claim') {
        setRailsGuardNotice(true)
        return
      }
      setRailsGuardNotice(false)
      setActiveTab('claim')
      claimTabRef.current?.focus()
    } else if (event.key === 'End') {
      event.preventDefault()
      setRailsGuardNotice(false)
      setActiveTab('keys')
      keysTabRef.current?.focus()
    }
  }

  const handleClaimNameChange = (value: string) => {
    if (claiming) return
    clearFounderCode()
    setClaimName(value)
    setClaimStep('input')
    setClaimError('')
    setRegisteredAlias(null)
  }

  const receiveAddress = async () => {
    if (!svcWallet || network !== 'bitcoin' || operatorNetwork !== 'bitcoin' || !isActiveWalletScopeValid()) return
    try {
      const { displayOffchainAddr: arkAddress, boardingAddr: onchainAddress } = await getDisplayAddresses(svcWallet, {
        settled: executorSettled,
      })
      if (!isPilotAddress(arkAddress) || !isPilotBitcoinAddress(onchainAddress) || !isActiveWalletScopeValid()) return
      if (
        !optedIn ||
        !isPilotLnurl(stableLnurl) ||
        stableLnurl !== currentLnurl.current ||
        current?.ark !== arkAddress ||
        current?.bitcoin !== onchainAddress
      )
        return
      return { arkAddress, onchainAddress, lnurl: stableLnurl, bolt12, lightningAddress }
    } catch {
      return
    }
  }

  const handleReviewClaim = async () => {
    if (isPreviewHost || claiming || invalidOffer) return
    if (!isCanonicalAliasName(claimName)) {
      setClaimError(t('alias.errorInvalidName'))
      return
    }
    setClaimError('')
    setRegisteredAlias(null)
    if (isTesterAuthHost) {
      const id = ++claimRequestIdRef.current
      setClaiming(true)
      const address = await receiveAddress()
      if (claimRequestIdRef.current !== id) return
      setClaiming(false)
      if (!address)
        return setClaimError(t(receiverUnavailable ? 'alias.lightningUnavailable' : 'alias.addressUnavailable'))
      setReviewed(address)
    }
    setClaimStep('confirm')
  }

  const handleConfirmClaim = async () => {
    if (isPreviewHost) {
      setClaimError(t('alias.errorPreviewHost'))
      return
    }
    if (claimInFlightRef.current || claiming) return
    if (!isCanonicalAliasName(claimName)) {
      setClaimStep('input')
      setClaimError(t('alias.errorInvalidName'))
      return
    }

    const requestId = claimRequestIdRef.current + 1
    claimRequestIdRef.current = requestId
    const controller = new AbortController()
    claimAbortRef.current = controller
    claimInFlightRef.current = true
    setClaiming(true)
    setClaimError('')
    setRegisteredAlias(null)

    let founderCode: string | undefined
    if (founder) {
      founderCode = founderCodeInputRef.current?.value
      clearFounderCode()
      if (!isTesterAuthHost || !founderCode || !/^[ -~]{1,96}$/.test(founderCode)) {
        cancelInFlightClaim()
        setClaimError(t('alias.founderInvalid'))
        return
      }
    }
    if (isTesterAuthHost) {
      const address = await receiveAddress()
      if (claimRequestIdRef.current !== requestId) return
      if (
        !address ||
        !reviewed ||
        address.arkAddress !== reviewed.arkAddress ||
        address.onchainAddress !== reviewed.onchainAddress ||
        address.bolt12 !== reviewed.bolt12 ||
        address.lightningAddress !== reviewed.lightningAddress ||
        address.lnurl !== reviewed.lnurl
      ) {
        resetClaimFlow()
        setClaimError(t(receiverUnavailable ? 'alias.lightningUnavailable' : 'alias.addressUnavailable'))
        return
      }
    }
    const result = await submitAliasClaim({
      name: claimName,
      signal: controller.signal,
      ...(isTesterAuthHost ? { founderCode, ...reviewed, timeoutMs: 70_000 } : {}),
    })

    if (claimRequestIdRef.current !== requestId) return
    claimInFlightRef.current = false
    claimAbortRef.current = null
    setClaiming(false)
    clearFounderCode()

    if (!result.ok) {
      if (result.code === 'aborted') return
      if (founder && result.code === 'unauthorized') {
        setClaimError(t('alias.founderInvalid'))
        return
      }
      if (isTesterAuthHost && ['timeout', 'unavailable', 'request_failed'].includes(result.code)) {
        setClaimError(t('alias.publicationIncomplete'))
        return
      }
      setClaimError(translateAliasClaimError(result.code, t))
      return
    }

    setRegisteredAlias(result.alias)
    setClaimStep('input')
  }

  const handleKeyInputChange = (field: LocalPublicKeyField, value: string) => {
    setDraftKeys((prev) => ({ ...prev, [field]: value }))
    setKeyErrors((prev) => {
      if (!prev[field]) return prev
      const next = { ...prev }
      delete next[field]
      return next
    })
    setKeysStorageError(false)
    setKeysFeedback('')
    setShowBlinkGuide(false)
  }

  const handleRemoveKeyDraft = (field: LocalPublicKeyField) => {
    handleKeyInputChange(field, '')
  }

  const handleSaveKeys = (review = false) => {
    setKeysStorageError(false)
    setKeysFeedback('')

    if (!canPersistKeys || invalidOffer) return
    if (!isActiveWalletScopeValid()) {
      markWalletResetStale()
      return
    }

    const nextErrors: KeyErrors = {}
    for (const field of KEY_FIELDS) {
      const trimmed = draftKeys[field].trim()
      if (!trimmed) continue
      const check = validateCompressedPubkey(trimmed)
      if (!check.ok) {
        nextErrors[field] = translateLocalPublicKeyError(field, t)
      }
    }

    if (Object.keys(nextErrors).length > 0) {
      setKeyErrors(nextErrors)
      return
    }

    setKeyErrors({})
    const result = saveLocalPublicKeys(scope, { ...draftKeys, bolt12, lightningAddress })
    if (!result.ok) {
      if (result.code === 'invalid_offer') return setKeysFeedback(t('alias.offerInvalid'))
      if (result.code === 'invalid_key') {
        setKeyErrors({ [result.field]: translateLocalPublicKeyError(result.field, t) })
        return
      }
      setKeysStorageError(true)
      return
    }

    setOffer(lightningDraft(result.keys))
    setSavedKeys(result.keys)
    setDraftKeys(draftFromSaved(result.keys))
    setShowBlinkGuide(isValidBlinkAddress(result.keys.lightningAddress))
    if (review) requestAnimationFrame(scrollToRails)
    setKeysFeedback(hasAnySavedKey(result.keys) ? t('alias.keysSavedFeedback') : t('alias.keysClearedFeedback'))
  }

  const handleClearSavedKeys = () => {
    setKeysStorageError(false)
    setKeysFeedback('')
    setShowBlinkGuide(false)
    if (!canPersistKeys) return
    if (!isActiveWalletScopeValid()) {
      markWalletResetStale()
      return
    }

    const result = clearLocalPublicKeys(scope)
    if (!result.ok) {
      setKeysStorageError(true)
      return
    }
    setOffer(undefined)
    setSavedKeys({})
    setDraftKeys(EMPTY_DRAFT)
    setKeyErrors({})
    setKeysFeedback(t('alias.keysClearedFeedback'))
  }

  const handleCopyPublicValue = async (field: LocalPublicKeyField | 'btcAlias' | `alias:${string}`, value: string) => {
    const copied = await copyToClipboard(value)
    if (!copied) {
      toast(t('common.failedToCopy'))
      return
    }
    setCopiedField(field)
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => setCopiedField(null), 1_800)
  }

  const keyFieldLabel = (field: LocalPublicKeyField): string => {
    if (field === 'identityPubkey') return t('alias.keysIdentityLabel')
    if (field === 'lightningReceiverPubkey') return t('alias.keysLightningLabel')
    return t('alias.keysOperatorLabel')
  }

  const isDirty =
    invalidOffer ||
    bolt12 !== savedKeys.bolt12 ||
    lightningAddress !== savedKeys.lightningAddress ||
    KEY_FIELDS.some((field) => draftKeys[field].trim().toLowerCase() !== (savedKeys[field] ?? '').toLowerCase())
  const keyLabels = {
    identityPubkey: t('alias.shortIdentity'),
    lightningReceiverPubkey: 'Lightning',
    arkadeOperatorPubkey: t('alias.shortOperator'),
  }
  const keyIcons = {
    identityPubkey: Fingerprint,
    lightningReceiverPubkey: Zap,
    arkadeOperatorPubkey: Orbit,
  }
  const savedKeyCount = KEY_FIELDS.filter((field) => Boolean(savedKeys[field])).length
  const hasSavedKeyField = savedKeyCount > 0
  const [aliasName, aliasDomain] = alias?.split('@') ?? []

  return (
    <>
      <section
        aria-label='SatsPath'
        data-testid='alias-panel'
        className='dw-alias-panel dw-ap-plate w-full rounded-[1.25rem] p-4 lg:p-5'
      >
        <div className='flex flex-col gap-3.5 lg:gap-4'>
          <div className='flex min-w-0 items-start gap-3'>
            <div className='flex size-10 shrink-0 items-center justify-center rounded-xl border border-[var(--dw-rule-strong)] bg-[var(--dw-ink)] lg:size-11'>
              <BrandMark size={24} variant='light' />
            </div>
            <div className='min-w-0 flex-1'>
              <div className='flex items-center gap-2'>
                <h2 className='dw-section__title'>SatsPath</h2>
                {aliases.length > 0 ? (
                  <span className='dw-section__count' aria-hidden='true'>
                    {aliases.length}
                  </span>
                ) : null}
              </div>
              {aliases.length === 0 ? (
                <div role='status' className='mt-1 text-[13px] leading-snug text-[var(--dw-muted)] lg:text-sm'>
                  {pending ? (
                    <>
                      {pendingNames?.map((name) => (
                        <p key={name} className='font-mono break-all text-[var(--dw-text)]'>
                          {name}
                        </p>
                      ))}
                      <p>{issue ? t('alias.receiveAliasFailure', { code: issue }) : t('alias.receiveAliasPending')}</p>
                      <button
                        type='button'
                        className='inline-flex min-h-11 items-center font-medium text-[var(--dw-text)] underline underline-offset-4'
                        onClick={retry}
                      >
                        {t('common.tryAgain')}
                      </button>
                    </>
                  ) : checkingDirectory ? (
                    t('alias.lookingUp')
                  ) : (
                    t('alias.cardDescription')
                  )}
                </div>
              ) : null}
            </div>
          </div>

          {aliases.length > 0 ? (
            <div className='flex flex-col gap-2'>
              {aliases.map((name) => (
                <div
                  key={name}
                  className='flex flex-col gap-2.5 rounded-xl border border-[var(--dw-rule)] bg-[var(--dw-surface)] p-3'
                >
                  <div className='min-w-0'>
                    <p
                      className='font-mono text-sm font-semibold break-all text-[var(--dw-text)] select-all'
                      data-testid='alias-home-value'
                    >
                      {name}
                    </p>
                    <p className='mt-1 flex items-center gap-1.5 text-xs text-[var(--dw-muted)]'>
                      <Check size={14} strokeWidth={2.2} aria-hidden className='shrink-0 text-[var(--success)]' />
                      <span>{t('alias.arkVerifiedOnly')}</span>
                    </p>
                  </div>
                  <div className='flex flex-wrap gap-2'>
                    <button
                      type='button'
                      aria-label={t('alias.copyReceiveAlias') + ' ' + name}
                      className={`inline-flex min-h-11 items-center gap-1.5 rounded-full border px-3.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] motion-reduce:transition-none ${
                        copiedField === `alias:${name}`
                          ? 'border-[var(--success)]/45 bg-[var(--success)]/10 text-[var(--success)]'
                          : 'border-[var(--dw-rule-strong)] bg-[var(--dw-plate-bg)] text-[var(--dw-text)] hover:bg-[var(--dw-surface-hover)]'
                      }`}
                      onClick={() => handleCopyPublicValue(`alias:${name}`, name)}
                    >
                      {copiedField === `alias:${name}` ? (
                        <Check size={14} strokeWidth={2.2} aria-hidden className='dw-ap-pop shrink-0' />
                      ) : (
                        <Copy size={14} strokeWidth={1.75} aria-hidden className='shrink-0' />
                      )}
                      <span>{copiedField === `alias:${name}` ? t('common.copied') : t('common.copy')}</span>
                    </button>
                    <button
                      type='button'
                      aria-label={t('satspath.qrTitle') + ' ' + name}
                      className='inline-flex min-h-11 items-center gap-1.5 rounded-full border border-[var(--dw-rule-strong)] bg-[var(--dw-plate-bg)] px-3.5 text-xs font-medium text-[var(--dw-text)] transition-colors hover:bg-[var(--dw-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] motion-reduce:transition-none'
                      onClick={() => {
                        setRecvInfo({ ...emptyRecvInfo, requestedAlias: name })
                        navigate(Pages.ReceiveQRCode)
                      }}
                    >
                      <QrCode size={15} strokeWidth={1.75} aria-hidden className='shrink-0' />
                      <span>QR</span>
                    </button>
                  </div>
                  {access ? <IdentityPasskeys key={scopeKey + access.ark} {...access} alias={name} /> : null}
                </div>
              ))}
            </div>
          ) : null}

          {aliases.length > 0 && (issue || pendingNames?.length) ? (
            <div role='status' className='dw-ap-callout dw-ap-callout--warning text-xs text-[var(--dw-muted)]'>
              {pendingNames?.map((name) => (
                <p key={name} className='font-mono break-all text-[var(--dw-text)]'>
                  {name}
                </p>
              ))}
              <p>{issue ? t('alias.partialVerification') : t('alias.receiveAliasPending')}</p>
              <button
                type='button'
                className='mt-0.5 inline-flex min-h-11 items-center font-medium text-[var(--dw-text)] underline underline-offset-4'
                onClick={retry}
              >
                {t('common.tryAgain')}
              </button>
            </div>
          ) : null}

          {current && isEligibleRailsContext(network) && !hasNetworkMismatch && arkDisabledAliases.length > 0 ? (
            <div
              className='flex flex-col gap-1.5 rounded-xl border border-[var(--dw-rule)] bg-[var(--dw-tint)]/65 p-3'
              data-testid='alias-ark-disabled'
            >
              <h3 className='dw-ap-eyebrow'>{t('alias.arkDisabled')}</h3>
              <div className='flex flex-col divide-y divide-[var(--dw-rule)]'>
                {arkDisabledAliases.map((disabledAlias) => (
                  <div key={disabledAlias}>
                    <button
                      type='button'
                      className='group flex min-h-11 items-center justify-between gap-3 rounded-lg px-1.5 py-2 text-left text-xs transition-colors hover:bg-[var(--dw-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] motion-reduce:transition-none'
                      onClick={() => openSheet('keys', disabledAlias)}
                    >
                      <span className='min-w-0 font-mono break-all text-[var(--dw-muted)]'>{disabledAlias}</span>
                      <span className='inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--dw-rule-strong)] bg-[var(--dw-surface)] px-2.5 py-1 font-medium text-[var(--dw-text)]'>
                        <span>{t('alias.manage')}</span>
                        <ChevronRight
                          size={13}
                          strokeWidth={2}
                          aria-hidden
                          className='shrink-0 transition-transform motion-safe:group-hover:translate-x-0.5 motion-reduce:transition-none'
                        />
                      </span>
                    </button>
                    {access ? <IdentityPasskeys key={scopeKey + access.ark} {...access} alias={disabledAlias} /> : null}
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          <div className='grid grid-cols-2 gap-2 lg:gap-2.5'>
            <button
              type='button'
              data-testid='alias-open-claim'
              onClick={() => openSheet('claim')}
              className='dw-ap-btn-shine inline-flex min-h-11 min-w-0 items-center justify-center gap-1.5 rounded-full bg-primary px-3 py-2 text-center text-[13px] font-medium leading-tight text-primary-foreground transition-transform duration-150 active:scale-[0.98] lg:col-span-2 lg:text-sm motion-safe:hover:-translate-y-0.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] motion-reduce:transition-none motion-reduce:active:scale-100'
            >
              <span>{t('alias.claimAction')}</span>
              <ArrowUpRight size={14} strokeWidth={2} aria-hidden className='shrink-0 opacity-85' />
            </button>
            <button
              type='button'
              data-testid='alias-open-keys'
              onClick={() => openSheet('keys')}
              className='inline-flex min-h-11 min-w-0 items-center justify-center gap-1.5 rounded-full border border-[var(--dw-rule-strong)] bg-[var(--dw-surface)] px-3 py-2 text-center text-[13px] font-medium leading-tight text-[var(--dw-text)] transition duration-150 hover:bg-[var(--dw-surface-hover)] active:scale-[0.98] lg:col-span-2 lg:text-sm motion-safe:hover:-translate-y-0.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] motion-reduce:transition-none motion-reduce:active:scale-100'
            >
              <KeyRound size={14} strokeWidth={1.75} aria-hidden className='shrink-0 text-[var(--dw-muted)]' />
              <span className='min-w-0'>{t('alias.keysAction')}</span>
            </button>
          </div>
          {canLink && (!access || !(aliases.length + arkDisabledAliases.length)) ? (
            <button type='button' className='min-h-11 text-sm underline' onClick={() => setLinkOpen(true)}>
              {t('linkWallet.title')}
            </button>
          ) : null}
          {access && aliases.length + arkDisabledAliases.length > 0 ? (
            <IdentityDevices
              key={scopeKey + access.ark + JSON.stringify([aliases, arkDisabledAliases])}
              access={access}
              aliases={[...new Set([...aliases, ...arkDisabledAliases])]}
              transfer={() => setLinkOpen(true)}
            />
          ) : null}
          {access ? <IdentityPasskeys key={scopeKey + access.ark} {...access} /> : null}
        </div>
      </section>

      {canLink ? (
        <LinkWallet
          key={scopeKey + current.ark}
          open={linkOpen}
          toggle={setLinkOpen}
          wallet={svcWallet}
          ark={current.ark}
          bitcoin={current.bitcoin}
          aliases={[...new Set([...aliases, ...arkDisabledAliases])]}
          lnurl={stableLnurl}
          valid={isActiveWalletScopeValid}
        />
      ) : null}

      <SheetModal ariaLabel={t('alias.sheetTitle')} dismissible={!railsBusy} isOpen={isOpen} onClose={handleClose}>
        <div
          className='dw-ap-sheet flex min-h-0 max-h-[calc(80dvh-2.75rem-env(safe-area-inset-bottom,0px))] flex-col gap-2'
          data-vaul-no-drag
        >
          <div className='dw-ap-sheet-header flex shrink-0 items-center justify-between gap-3 border-b border-[var(--dw-rule)] pb-2.5'>
            <div className='relative z-[1] flex min-w-0 items-center gap-2.5'>
              <BrandMark size={30} variant='auto' />
              <h2 className='truncate text-[var(--dw-text)]'>
                {founder && activeTab === 'claim' ? 'SatsPath Founders' : t('alias.sheetTitle')}
              </h2>
            </div>
            <button
              type='button'
              onClick={handleClose}
              aria-label={t('alias.closeSheet')}
              data-testid='alias-close-sheet'
              className='relative z-[1] inline-flex size-11 shrink-0 items-center justify-center rounded-full border border-[var(--dw-rule)] bg-[var(--dw-surface)] text-[var(--dw-muted)] transition-colors hover:border-[var(--dw-rule-strong)] hover:bg-[var(--dw-surface-hover)] hover:text-[var(--dw-text)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] motion-reduce:transition-none'
            >
              <X size={18} strokeWidth={1.75} aria-hidden />
            </button>
          </div>

          <div
            role='tablist'
            aria-label={t('alias.tabsLabel')}
            onKeyDown={handleTabKeyDown}
            className='dw-ap-tablist dw-ap-tabs shrink-0'
          >
            <button
              ref={claimTabRef}
              id='alias-tab-claim'
              type='button'
              role='tab'
              aria-selected={activeTab === 'claim'}
              aria-controls='alias-panel-claim'
              tabIndex={activeTab === 'claim' ? 0 : -1}
              data-testid='alias-tab-claim'
              onClick={() => switchTab('claim')}
              className='dw-ap-tab'
            >
              <AtSign size={14} strokeWidth={1.9} aria-hidden className='shrink-0' />
              <span className='truncate'>{t('alias.tabClaim')}</span>
            </button>
            <button
              ref={keysTabRef}
              id='alias-tab-keys'
              type='button'
              role='tab'
              aria-selected={activeTab === 'keys'}
              aria-controls='alias-panel-keys'
              tabIndex={activeTab === 'keys' ? 0 : -1}
              data-testid='alias-tab-keys'
              onClick={() => switchTab('keys')}
              className='dw-ap-tab'
            >
              <KeyRound size={14} strokeWidth={1.9} aria-hidden className='shrink-0' />
              <span className='truncate'>{t('alias.keysAction')}</span>
            </button>
          </div>

          {railsGuardNotice ? (
            <p
              role='alert'
              data-testid='alias-rails-busy-guard'
              className='dw-ap-callout dw-ap-callout--danger flex shrink-0 items-start gap-2'
            >
              <ShieldAlert size={15} strokeWidth={1.75} aria-hidden className='mt-0.5 shrink-0' />
              <span>{t('alias.railsBusyGuard')}</span>
            </p>
          ) : null}

          <div
            ref={scrollRef}
            className='dw-ap-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-0.5 pb-1 [scrollbar-width:thin] [scrollbar-color:var(--border)_transparent]'
          >
            {activeTab === 'claim' ? (
              <div
                id='alias-panel-claim'
                role='tabpanel'
                aria-labelledby='alias-tab-claim'
                data-testid='alias-claim-panel'
                className='dw-ap-enter flex flex-col gap-2'
              >
                {activePilot &&
                network === 'bitcoin' &&
                !hasNetworkMismatch &&
                !founder &&
                !registeredAlias &&
                claimStep === 'input' &&
                !claiming ? (
                  <FoundersButton onClick={() => switchClaimDomain(true)} />
                ) : null}
                {!registeredAlias && !isPreviewHost ? (
                  <ol className='dw-ap-steps dw-ap-claim-steps' aria-label={t('alias.tabClaim')}>
                    <li
                      className={`dw-ap-step${claimStep === 'confirm' ? ' dw-ap-step--done' : ' dw-ap-step--active'}`}
                      aria-current={claimStep === 'input' ? 'step' : undefined}
                    >
                      <span className='dw-ap-step__num' aria-hidden>
                        {claimStep === 'confirm' ? <Check size={12} strokeWidth={2.5} /> : '01'}
                      </span>
                      <span className='truncate'>{t('alias.claimNameLabel')}</span>
                    </li>
                    <li aria-hidden className='dw-ap-step__line' />
                    <li
                      className={`dw-ap-step${claimStep === 'confirm' ? ' dw-ap-step--active' : ''}`}
                      aria-current={claimStep === 'confirm' ? 'step' : undefined}
                    >
                      <span className='dw-ap-step__num' aria-hidden>
                        02
                      </span>
                      <span className='truncate'>{t('alias.claimPreviewHeading')}</span>
                    </li>
                  </ol>
                ) : null}

                {registeredAlias ? (
                  <div className='dw-ap-plate flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-3 py-2.5'>
                    <span className='dw-ap-eyebrow shrink-0'>
                      {isPreviewHost ? t('alias.claimPreviewTargetLabel') : t('alias.claimDomainLabel')}
                    </span>
                    <span
                      data-testid='alias-claim-domain'
                      className='dw-ap-well inline-flex max-w-full items-center overflow-x-auto px-2.5 py-1 text-[11px] whitespace-nowrap sm:text-xs'
                    >
                      {displayDomain}
                    </span>
                  </div>
                ) : null}

                {isPreviewHost ? (
                  <div
                    role='note'
                    data-testid='alias-preview-notice'
                    className='dw-ap-callout dw-ap-callout--warning flex items-start gap-2'
                  >
                    <ShieldAlert
                      size={15}
                      strokeWidth={1.75}
                      aria-hidden
                      className='mt-0.5 shrink-0 text-[var(--warning)]'
                    />
                    <span>{t('alias.claimPreviewNotice')}</span>
                  </div>
                ) : null}

                {registeredAlias ? (
                  <div className='flex flex-col gap-2.5'>
                    <div
                      role='status'
                      aria-live='polite'
                      data-testid='alias-claim-registered'
                      className='dw-ap-plate dw-ap-enter flex flex-col gap-3 p-4'
                    >
                      <div className='flex items-start gap-3'>
                        <span
                          aria-hidden
                          className='dw-ap-pop flex size-10 shrink-0 items-center justify-center rounded-full border border-[var(--success)]/30 bg-[var(--success)]/12 text-[var(--success)]'
                        >
                          <Check size={20} strokeWidth={2.25} />
                        </span>
                        <div className='min-w-0 flex-1'>
                          <span className='dw-ap-eyebrow text-[var(--success)]'>{t('alias.claimRegisteredLabel')}</span>
                          <p className='mt-0.5 font-mono text-base font-semibold break-all text-[var(--dw-text)] select-all'>
                            {registeredAlias}
                          </p>
                        </div>
                      </div>
                      <p className='text-xs leading-relaxed text-[var(--dw-muted)]'>
                        {t(isTesterAuthHost ? 'alias.published' : 'alias.claimRegisteredNote')}
                      </p>
                      {isTesterAuthHost && !reviewed?.bolt12
                        ? (() => {
                            const btcAlias = btcRecordAlias(registeredAlias)
                            if (!btcAlias) return null
                            return (
                              <div
                                data-testid='alias-claim-btc-alias'
                                className='flex flex-col gap-2 rounded-xl border border-[var(--dw-rule)] bg-[var(--dw-surface)] p-3'
                              >
                                <div className='flex items-center justify-between gap-2.5'>
                                  <span className='flex min-w-0 items-start gap-1.5 text-xs font-semibold leading-snug text-[var(--dw-text)]'>
                                    <Bitcoin
                                      size={14}
                                      strokeWidth={1.75}
                                      aria-hidden
                                      className='mt-0.5 shrink-0 text-[var(--dw-muted)]'
                                    />
                                    <span className='min-w-0 leading-snug'>{t('alias.onchainBip353Label')}</span>
                                  </span>
                                  <button
                                    type='button'
                                    data-testid='alias-claim-btc-copy'
                                    onClick={() => void handleCopyPublicValue('btcAlias', btcAlias)}
                                    className={`inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] motion-reduce:transition-none ${
                                      copiedField === 'btcAlias'
                                        ? 'border-[var(--success)]/45 bg-[var(--success)]/10 text-[var(--success)]'
                                        : 'border-[var(--dw-rule-strong)] bg-[var(--dw-plate-bg)] text-[var(--dw-text)] hover:bg-[var(--dw-surface-hover)]'
                                    }`}
                                  >
                                    {copiedField === 'btcAlias' ? (
                                      <Check size={14} strokeWidth={2.2} aria-hidden className='dw-ap-pop shrink-0' />
                                    ) : (
                                      <Copy size={14} strokeWidth={1.75} aria-hidden className='shrink-0' />
                                    )}
                                    <span>{copiedField === 'btcAlias' ? t('common.copied') : t('common.copy')}</span>
                                  </button>
                                </div>
                                <code
                                  data-testid='alias-claim-btc-value'
                                  className='dw-ap-well px-2.5 py-2 font-mono text-xs break-all select-all'
                                >
                                  {btcAlias}
                                </code>
                                <p className='text-[11px] leading-snug text-[var(--dw-muted)]'>
                                  {t('alias.onchainBip353Hint')}
                                </p>
                              </div>
                            )
                          })()
                        : null}
                    </div>
                    <Button
                      label={t('alias.claimAnotherAction')}
                      secondary
                      testId='alias-claim-another'
                      onClick={() => {
                        resetClaimFlow()
                        setClaimName('')
                      }}
                    />
                  </div>
                ) : (
                  <div className='flex flex-col gap-2'>
                    {claimStep === 'input' || isPreviewHost ? (
                      <div className='dw-ap-plate dw-ap-plate--engraved'>
                        <div className='flex min-w-0 flex-col gap-2 px-3.5 py-3'>
                          <div className='flex items-center justify-between gap-2'>
                            <label htmlFor='alias-claim-name' className='dw-ap-eyebrow'>
                              {t('alias.claimNameLabel')}
                            </label>
                            <span aria-hidden className='font-mono text-xs tabular-nums text-[var(--dw-muted)]'>
                              {claimName.length}/63
                            </span>
                          </div>
                          <span id='alias-claim-target' className='sr-only'>
                            {isPreviewHost ? t('alias.claimPreviewTargetLabel') : t('alias.claimDomainLabel')}{' '}
                            {displayDomain}
                          </span>
                          <div
                            className={`dw-ap-input-shell flex min-w-0 flex-col overflow-hidden sm:flex-row sm:items-stretch${isNameValid ? ' dw-ap-input-shell--valid' : ''}`}
                          >
                            <div className='relative flex min-w-0 flex-1 items-center'>
                              <input
                                ref={claimNameInputRef}
                                id='alias-claim-name'
                                type='text'
                                autoComplete='off'
                                autoCorrect='off'
                                autoCapitalize='none'
                                spellCheck={false}
                                placeholder='chelo'
                                value={claimName}
                                disabled={claiming || claimStep === 'confirm'}
                                aria-invalid={Boolean(claimName && !isNameValid)}
                                aria-describedby='alias-claim-target alias-claim-name-hint'
                                data-testid='alias-claim-name-input'
                                onChange={(event) => handleClaimNameChange(event.target.value)}
                                className='min-h-11 w-full min-w-0 flex-1 bg-transparent py-2.5 pl-3 pr-9 font-mono text-base font-medium text-[var(--dw-text)] placeholder:text-[var(--dw-muted)]/60 focus:outline-none disabled:opacity-60'
                              />
                              {isNameValid ? (
                                <Check
                                  size={16}
                                  strokeWidth={2.25}
                                  aria-hidden
                                  className='dw-ap-pop pointer-events-none absolute right-2.5 text-[var(--success)]'
                                />
                              ) : null}
                            </div>
                            <span className='flex min-w-0 items-center border-t border-[var(--dw-rule)] bg-[var(--dw-tint)] px-3 py-1.5 font-mono text-xs break-all text-[var(--dw-muted)] sm:shrink-0 sm:border-t-0 sm:border-l'>
                              @<span data-testid='alias-claim-domain'>{displayDomain}</span>
                            </span>
                          </div>
                          {isPreviewHost && previewFullAlias ? (
                            <p
                              data-testid='alias-claim-preview-value'
                              className='font-mono text-sm break-all select-all'
                            >
                              {previewFullAlias}
                            </p>
                          ) : null}
                          <p id='alias-claim-name-hint' className='text-xs leading-snug text-[var(--dw-muted)]'>
                            {claimName && !isNameValid ? (
                              <span className='text-[var(--dw-action-text)]'>{t('alias.errorInvalidName')}</span>
                            ) : (
                              t('alias.claimNameHint')
                            )}
                          </p>
                        </div>
                        {founder && !claiming ? (
                          <button
                            type='button'
                            data-testid='alias-use-public-domain'
                            className='min-h-11 w-full border-t border-[var(--dw-rule)] px-3 text-xs font-semibold text-[var(--dw-action-text)] hover:bg-[var(--dw-surface-hover)] focus-visible:outline-2 focus-visible:-outline-offset-2'
                            onClick={() => switchClaimDomain(false)}
                          >
                            {t('alias.publicDomain', {
                              domain: host.mode === 'live' ? host.domain : host.previewDomain,
                            })}
                          </button>
                        ) : null}
                      </div>
                    ) : null}

                    {previewFullAlias && claimStep === 'confirm' && !isPreviewHost ? (
                      <div
                        ref={claimConfirmRef}
                        tabIndex={-1}
                        data-testid='alias-claim-confirm-card'
                        className='dw-ap-plate dw-ap-plate--engraved dw-ap-enter flex flex-col gap-1.5 p-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)]'
                      >
                        <p data-testid='alias-claim-preview-value' className='select-all'>
                          <AliasAddress name={claimName} domain={displayDomain} domainTestId='alias-claim-domain' />
                        </p>
                        {isTesterAuthHost ? (
                          <div className='divide-y divide-[var(--dw-rule)] border-t border-[var(--dw-rule)]'>
                            <div className='flex items-start gap-2 py-1 last:pb-0'>
                              <span
                                aria-hidden
                                className='flex size-6 shrink-0 items-center justify-center rounded-md border border-[var(--dw-rule)] bg-[var(--dw-tint)] text-[var(--dw-muted)]'
                              >
                                <Orbit size={13} strokeWidth={1.75} />
                              </span>
                              <div className='min-w-0 flex-1'>
                                <span className='block text-[11px] leading-tight font-semibold text-[var(--dw-text)]'>
                                  Arkade · Bitcoin mainnet
                                </span>
                                <p
                                  className='mt-0.5 font-mono text-[11px] leading-tight break-all text-[var(--dw-muted)] select-all'
                                  data-testid='alias-reviewed-address'
                                >
                                  {reviewed?.arkAddress}
                                </p>
                              </div>
                            </div>
                            <div className='flex items-start gap-2 py-1 last:pb-0'>
                              <span
                                aria-hidden
                                className='flex size-6 shrink-0 items-center justify-center rounded-md border border-[var(--dw-rule)] bg-[var(--dw-tint)] text-[var(--dw-muted)]'
                              >
                                <Bitcoin size={13} strokeWidth={1.75} />
                              </span>
                              <div className='min-w-0 flex-1'>
                                <span className='block text-[11px] leading-tight font-semibold text-[var(--dw-text)]'>
                                  Bitcoin · On-chain
                                </span>
                                <p
                                  className='mt-0.5 font-mono text-[11px] leading-tight break-all text-[var(--dw-muted)] select-all'
                                  data-testid='alias-reviewed-btc'
                                >
                                  {reviewed?.onchainAddress}
                                </p>
                              </div>
                            </div>
                            {reviewed?.bolt12 ? (
                              <div className='flex items-start gap-2 py-1 last:pb-0'>
                                <span
                                  aria-hidden
                                  className='flex size-6 shrink-0 items-center justify-center rounded-md border border-[var(--dw-rule)] bg-[var(--dw-tint)] text-[var(--dw-muted)]'
                                >
                                  <Zap size={13} strokeWidth={1.75} />
                                </span>
                                <div
                                  className='min-w-0 flex-1 text-[11px] leading-tight break-all'
                                  data-testid='alias-reviewed-bolt12'
                                >
                                  <strong className='text-[var(--dw-text)]'>BOLT 12</strong>
                                  <p className='mt-0.5 font-mono text-[var(--dw-muted)] select-all'>
                                    {reviewed.bolt12}
                                  </p>
                                  <p className='mt-0.5 text-[var(--dw-muted)]'>{t('alias.offerHint')}</p>
                                </div>
                              </div>
                            ) : null}
                            <div className='flex items-start gap-2 py-1 last:pb-0'>
                              <span
                                aria-hidden
                                className='flex size-6 shrink-0 items-center justify-center rounded-md border border-[var(--dw-rule)] bg-[var(--dw-tint)] text-[var(--dw-muted)]'
                              >
                                <Zap size={13} strokeWidth={1.75} />
                              </span>
                              <div className='min-w-0 flex-1'>
                                {reviewed?.lightningAddress ? (
                                  <div
                                    className='text-[11px] leading-tight break-all'
                                    data-testid='alias-reviewed-external'
                                  >
                                    <strong className='text-[var(--dw-text)]'>
                                      Lightning · {reviewed.lightningAddress}
                                    </strong>
                                    <p className='mt-0.5 text-[var(--dw-muted)]'>{t('alias.externalHint')}</p>
                                  </div>
                                ) : reviewed?.lnurl ? (
                                  <>
                                    <span className='block text-[11px] leading-tight font-semibold wrap-anywhere text-[var(--dw-text)]'>
                                      Lightning · {previewFullAlias}
                                    </span>
                                    <p
                                      className='mt-0.5 font-mono text-[11px] leading-tight break-all text-[var(--dw-muted)] select-all'
                                      data-testid='alias-reviewed-ln'
                                    >
                                      {reviewed.lnurl}
                                    </p>
                                  </>
                                ) : (
                                  <span className='text-[11px] text-[var(--dw-muted)]'>{t('alias.noLightning')}</span>
                                )}
                              </div>
                            </div>
                          </div>
                        ) : !isPreviewHost && !founder ? (
                          <p className='border-t border-[var(--dw-rule)] pt-2 text-xs leading-relaxed text-[var(--dw-muted)]'>
                            {t('alias.claimConfirmHint', { alias: previewFullAlias })}
                          </p>
                        ) : null}
                      </div>
                    ) : null}

                    {isTesterAuthHost && founder && claimStep === 'confirm' ? (
                      <div
                        data-testid='alias-tester-auth'
                        className='dw-ap-callout dw-ap-callout--founders dw-ap-enter flex flex-col gap-1.5 p-3'
                      >
                        <div className='flex flex-col gap-1.5'>
                          <div className='flex items-center gap-2'>
                            <span
                              aria-hidden
                              className='flex size-6 shrink-0 items-center justify-center rounded-md border border-[var(--dw-founders)]/35 bg-[var(--dw-founders)]/12 text-[var(--dw-founders)]'
                            >
                              <KeyRound size={13} strokeWidth={1.85} />
                            </span>
                            <label htmlFor='alias-tester-code' className='dw-ap-eyebrow text-[var(--dw-text)]'>
                              {t('alias.founderCode')}
                            </label>
                          </div>
                          <input
                            ref={founderCodeInputRef}
                            id='alias-tester-code'
                            type='password'
                            autoComplete='off'
                            autoCorrect='off'
                            autoCapitalize='none'
                            spellCheck={false}
                            disabled={claiming}
                            aria-describedby='alias-tester-hint'
                            data-testid='alias-tester-code-input'
                            defaultValue={founderCodeDraft.current}
                            onChange={(event) => {
                              founderCodeDraft.current = event.currentTarget.value
                              setClaimError('')
                            }}
                            className='dw-ap-input-shell min-h-11 w-full min-w-0 px-3 py-2 font-mono text-base text-[var(--dw-text)] placeholder:text-[var(--dw-muted)]/60 disabled:opacity-60 sm:text-sm'
                          />
                        </div>
                        <p
                          id='alias-tester-hint'
                          className='text-[11px] leading-snug wrap-anywhere text-[var(--dw-muted)]'
                        >
                          {t('alias.founderHint', { alias: previewFullAlias })}
                        </p>
                      </div>
                    ) : null}

                    {isTesterAuthHost && receiverUnavailable ? (
                      <div
                        className='flex min-w-0 flex-col gap-2 text-xs leading-relaxed text-[var(--dw-muted)]'
                        data-testid='alias-lightning-required'
                      >
                        {!optedIn && publicAvailable ? (
                          <>
                            <p>{t('alias.noLightning')}</p>
                            <EnableLightning network={operatorNetwork} pubkey={wallet.pubkey} />
                          </>
                        ) : (
                          <p role='status' className='dw-ap-callout dw-ap-callout--info'>
                            {receiver.status === 'loading'
                              ? t('alias.checkingLightning')
                              : t('alias.lightningUnavailable')}
                          </p>
                        )}
                      </div>
                    ) : null}
                    {isTesterAuthHost && claimStep === 'input' ? (
                      <LightningChoice value={offer} onChange={setOffer} disabled={claiming} />
                    ) : null}

                    {claimError ? (
                      <div
                        role='alert'
                        data-testid='alias-claim-error'
                        className='dw-ap-callout dw-ap-callout--danger flex items-start gap-2'
                      >
                        <ShieldAlert size={15} strokeWidth={1.75} aria-hidden className='mt-0.5 shrink-0' />
                        <span>{claimError}</span>
                      </div>
                    ) : null}

                    {claiming ? (
                      <p
                        role='status'
                        aria-live='polite'
                        className='dw-ap-callout dw-ap-callout--info flex items-center gap-2 font-mono text-xs text-[var(--dw-muted)]'
                      >
                        <span
                          aria-hidden
                          className='size-1.5 shrink-0 rounded-full bg-[var(--dw-signal)] motion-safe:animate-pulse'
                        />
                        <span>{t(claimStep === 'input' ? 'ownAlias.checkingDest' : 'alias.claimPending')}</span>
                      </p>
                    ) : null}

                    {isPreviewHost ? (
                      <Button
                        label={t('alias.claimConfirmAction')}
                        disabled
                        testId='alias-confirm-claim'
                        onClick={handleConfirmClaim}
                      />
                    ) : claimStep === 'confirm' ? (
                      <div className='flex flex-col gap-1.5'>
                        <Button
                          className='dw-ap-btn-shine'
                          label={t('alias.claimConfirmAction')}
                          disabled={claiming || (isTesterAuthHost && receiverUnavailable)}
                          loading={claiming}
                          testId='alias-confirm-claim'
                          onClick={handleConfirmClaim}
                        />
                        <Button
                          label={t('alias.claimEditAction')}
                          secondary
                          disabled={claiming}
                          testId='alias-edit-claim'
                          onClick={() => {
                            pendingInputFocusRef.current = true
                            clearFounderCode()
                            setClaimStep('input')
                            setClaimError('')
                          }}
                        />
                      </div>
                    ) : (
                      <Button
                        className='dw-ap-btn-shine'
                        label={t(claiming ? 'ownAlias.checkingDest' : 'alias.claimPreviewAction')}
                        disabled={invalidOffer || !isNameValid || claiming || (isTesterAuthHost && receiverUnavailable)}
                        testId='alias-review-claim'
                        onClick={handleReviewClaim}
                      />
                    )}

                    <div className='dw-ap-footnote flex flex-col gap-1.5'>
                      <p>{t(isTesterAuthHost ? 'alias.publishScope' : 'alias.claimScopeNote')}</p>
                      {isTesterAuthHost ? (
                        <p data-testid='alias-nostr-publication'>{t('alias.nostrPublication')}</p>
                      ) : null}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div
                id='alias-panel-keys'
                role='tabpanel'
                aria-labelledby='alias-tab-keys'
                data-testid='alias-keys-panel'
                className='dw-ap-enter flex flex-col'
              >
                <section
                  aria-label={t('alias.keysAction')}
                  data-testid={hasSavedKeyField ? 'alias-saved-keys' : undefined}
                  className='mb-2 overflow-hidden rounded-2xl border border-[var(--dw-plate-rim)] bg-[var(--dw-plate-bg)]'
                >
                  <div className='flex min-w-0 flex-col gap-1 px-3.5 pt-1.5 pb-3'>
                    <div className='flex min-h-11 flex-wrap items-center justify-between gap-x-2'>
                      <div className='flex items-center gap-2'>
                        <span className='text-sm font-semibold text-[var(--dw-text)]'>{t('alias.localKeys')}</span>
                        <span
                          role='meter'
                          aria-label={t('alias.localKeys')}
                          aria-valuemin={0}
                          aria-valuemax={KEY_FIELDS.length}
                          aria-valuenow={savedKeyCount}
                          className='font-mono text-xs tabular-nums text-[var(--dw-muted)]'
                        >
                          {savedKeyCount}/{KEY_FIELDS.length}
                        </span>
                      </div>
                      {canPersistKeys ? (
                        <button
                          type='button'
                          data-testid='alias-manage-keys'
                          onClick={openManualKeys}
                          className='inline-flex min-h-11 items-center gap-1.5 rounded-lg px-2 text-sm font-semibold text-[var(--dw-action-text)] hover:bg-[var(--dw-tint)] focus-visible:outline-2 focus-visible:outline-[var(--dw-focus)]'
                        >
                          {hasSavedKeyField ? <Pencil size={15} aria-hidden /> : <Plus size={16} aria-hidden />}
                          {t(hasSavedKeyField ? 'alias.editKeys' : 'alias.addKeys')}
                        </button>
                      ) : null}
                    </div>
                    {aliasName && aliasDomain ? (
                      <h3>
                        <AliasAddress name={aliasName} domain={aliasDomain} />
                      </h3>
                    ) : (
                      <p className='text-xs leading-snug text-[var(--dw-muted)]'>
                        {t(hasSavedKeyField ? 'alias.keysPrivacyNotice' : 'alias.emptyLocalKeys')}
                      </p>
                    )}
                    {hasSavedKeyField ? (
                      <span className='inline-flex items-center gap-1.5 text-xs font-medium text-[var(--success)]'>
                        <Check size={13} strokeWidth={2.25} aria-hidden className='shrink-0' />
                        <span>{t('alias.keysLocalBadge')}</span>
                      </span>
                    ) : null}
                  </div>
                  {KEY_FIELDS.map((field) => {
                    const value = savedKeys[field]
                    const FieldIcon = keyIcons[field]
                    return (
                      <div key={field} className='dw-ap-key-row'>
                        <span aria-hidden className={`dw-ap-key-icon${value ? ' dw-ap-key-icon--saved' : ''}`}>
                          <FieldIcon size={18} strokeWidth={1.75} />
                        </span>
                        {value ? (
                          <>
                            <details key={value} className='dw-ap-key-details'>
                              <summary className='dw-ap-key-summary'>
                                <span className='min-w-0'>
                                  <span className='block text-sm font-medium text-[var(--dw-text)]'>
                                    {keyLabels[field]}
                                  </span>
                                  <span className='block font-mono text-xs wrap-anywhere'>
                                    {value.slice(0, 10)}…{value.slice(-8)}
                                  </span>
                                </span>
                                <ChevronDown size={15} strokeWidth={1.75} aria-hidden className='dw-ap-key-chevron' />
                              </summary>
                              <p
                                className='dw-ap-well mt-2 px-2.5 py-2 font-mono text-xs break-all select-all'
                                data-testid={`alias-saved-${field}`}
                              >
                                {value}
                              </p>
                            </details>
                            <button
                              type='button'
                              aria-label={t('alias.keysCopyAria', { label: keyFieldLabel(field) })}
                              data-testid={`alias-copy-${field}`}
                              onClick={() => handleCopyPublicValue(field, value)}
                              className={`inline-flex size-11 shrink-0 items-center justify-center rounded-full border transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] motion-reduce:transition-none ${
                                copiedField === field
                                  ? 'border-[var(--success)]/45 bg-[var(--success)]/10 text-[var(--success)]'
                                  : 'border-[var(--dw-rule)] bg-[var(--dw-tint)] text-[var(--dw-text)] hover:border-[var(--dw-rule-strong)] hover:bg-[var(--dw-surface-hover)]'
                              }`}
                            >
                              {copiedField === field ? (
                                <Check size={17} strokeWidth={2.2} aria-hidden className='dw-ap-pop' />
                              ) : (
                                <Copy size={17} strokeWidth={1.75} aria-hidden />
                              )}
                            </button>
                          </>
                        ) : (
                          <div className='flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5'>
                            <p className='text-sm font-medium text-[var(--dw-text)]'>{keyLabels[field]}</p>
                            <p className='text-xs text-[var(--dw-muted)]'>{t('ownAlias.notSet')}</p>
                          </div>
                        )}
                      </div>
                    )
                  })}
                </section>
                <details
                  className='dw-ap-disclosure'
                  data-testid='alias-rail-options'
                  hidden={!alias || !isEligibleRailsContext(network) || hasNetworkMismatch}
                >
                  <summary className='dw-ap-disclosure__summary'>
                    <span className='dw-ap-disclosure__icon' aria-hidden>
                      <SlidersHorizontal size={15} strokeWidth={1.75} />
                    </span>
                    <span className='min-w-0'>{t('alias.railsTitle')}</span>
                    <ChevronDown size={16} strokeWidth={1.75} aria-hidden className='dw-ap-disclosure__chevron' />
                  </summary>
                  <div ref={railsSectionRef} className='px-3 pt-1 pb-3 text-xs'>
                    <AliasRails
                      candidates={managementCandidates}
                      initialAlias={railsTarget}
                      onSelection={setSelectedName}
                      wallet={svcWallet}
                      arkAddress={current?.ark}
                      network={network}
                      hasNetworkMismatch={hasNetworkMismatch}
                      isScopeValid={isActiveWalletScopeValid}
                      scopeKey={scopeKey}
                      savedPublicKeys={savedKeys}
                      savedLightningAddress={savedKeys.lightningAddress}
                      onBusyChange={handleRailsBusyChange}
                      onPublished={() => {
                        setPublicationVersion((version) => version + 1)
                        const reload = refresh ?? retry
                        void reload?.()
                      }}
                    />
                  </div>
                </details>
                <NostrAliasCheck
                  key={JSON.stringify([scopeKey, publicationVersion, KEY_FIELDS.map((field) => savedKeys[field])])}
                  aliases={aliases}
                  saved={savedKeys}
                />
                <details className='dw-ap-disclosure' data-testid='alias-advanced'>
                  <summary className='dw-ap-disclosure__summary'>
                    <span className='dw-ap-disclosure__icon' aria-hidden>
                      <Settings2 size={15} strokeWidth={1.75} />
                    </span>
                    <span className='min-w-0'>{t('alias.advancedKeys')}</span>
                    <ChevronDown size={16} strokeWidth={1.75} aria-hidden className='dw-ap-disclosure__chevron' />
                  </summary>
                  <div className='flex flex-col gap-3 px-3 pt-1 pb-3 text-xs'>
                    {canLink ? (
                      <button
                        type='button'
                        className='group inline-flex min-h-11 w-full items-center gap-2.5 rounded-xl border border-[var(--dw-rule-strong)] bg-[var(--dw-surface)] px-3 py-2 text-left text-sm font-semibold text-[var(--dw-text)] transition-colors hover:bg-[var(--dw-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] disabled:opacity-50 motion-reduce:transition-none'
                        disabled={railsBusy}
                        onClick={() => {
                          handleClose()
                          setLinkOpen(true)
                        }}
                      >
                        <span
                          aria-hidden
                          className='flex size-8 shrink-0 items-center justify-center rounded-lg border border-[var(--dw-rule)] bg-[var(--dw-tint)] text-[var(--dw-muted)]'
                        >
                          <Link2 size={15} strokeWidth={1.75} />
                        </span>
                        <span className='min-w-0 flex-1'>{t('linkWallet.title')}</span>
                        <ChevronRight
                          size={16}
                          strokeWidth={1.75}
                          aria-hidden
                          className='shrink-0 text-[var(--dw-muted)] transition-transform duration-150 motion-safe:group-hover:translate-x-0.5 motion-reduce:transition-none'
                        />
                      </button>
                    ) : null}
                    <p className='dw-ap-callout dw-ap-callout--info text-[var(--dw-muted)]'>
                      {t('alias.keysPrivacyNotice')}
                    </p>

                    <div
                      data-testid='alias-keys-scope'
                      className='dw-ap-well flex flex-col items-start gap-0.5 px-3 py-2'
                    >
                      <span className='dw-ap-eyebrow shrink-0'>{t('alias.keysScopeLabel')}</span>
                      <span className='min-w-0 font-mono text-xs break-words text-[var(--dw-text)]'>
                        {walletId && network ? (
                          <>
                            {alias ? `${alias} · ` : ''}
                            {network} · <span className='whitespace-nowrap'>{shortPublicScopeId(walletId)}</span>
                          </>
                        ) : (
                          '—'
                        )}
                      </span>
                    </div>

                    {hasNetworkMismatch ? (
                      <div
                        role='alert'
                        data-testid='alias-keys-network-mismatch'
                        className='dw-ap-callout dw-ap-callout--danger flex items-start gap-2'
                      >
                        <ShieldAlert size={15} strokeWidth={1.75} aria-hidden className='mt-0.5 shrink-0' />
                        <span>{t('alias.keysNetworkMismatch')}</span>
                      </div>
                    ) : !hasScope || walletResetDetected ? (
                      <div
                        role='note'
                        data-testid='alias-keys-scope-missing'
                        className='dw-ap-callout dw-ap-callout--info text-[var(--dw-muted)]'
                      >
                        {t('alias.keysScopeMissing')}
                      </div>
                    ) : null}

                    {keysReadError ? (
                      <div
                        role='alert'
                        data-testid='alias-keys-read-error'
                        className='dw-ap-callout dw-ap-callout--danger flex flex-col gap-2'
                      >
                        <span className='flex items-start gap-2'>
                          <ShieldAlert size={15} strokeWidth={1.75} aria-hidden className='mt-0.5 shrink-0' />
                          <span>{t('alias.keysReadError')}</span>
                        </span>
                        <button
                          type='button'
                          data-testid='alias-retry-read-keys'
                          onClick={loadScopedKeys}
                          className='inline-flex min-h-11 items-center self-start rounded-full border border-[var(--dw-rule-strong)] bg-[var(--dw-surface)] px-4 font-mono text-[11px] font-medium tracking-[0.06em] text-[var(--dw-text)] uppercase transition-colors hover:bg-[var(--dw-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] motion-reduce:transition-none'
                        >
                          {t('common.tryAgain')}
                        </button>
                      </div>
                    ) : null}

                    <div className='flex flex-col gap-2.5'>
                      {network === 'bitcoin' && (
                        <LightningChoice
                          value={offer}
                          onChange={(next) => {
                            setOffer(next)
                            setKeysFeedback('')
                            setShowBlinkGuide(false)
                          }}
                          disabled={!canPersistKeys}
                        />
                      )}
                      <details ref={manualKeysRef} data-testid='alias-manual-keys' className='dw-ap-disclosure'>
                        <summary className='dw-ap-disclosure__summary'>
                          <span className='dw-ap-disclosure__icon' aria-hidden>
                            <KeyRound size={15} strokeWidth={1.75} />
                          </span>
                          <span className='min-w-0'>{t('alias.manualKeyOptions')}</span>
                          <ChevronDown size={16} strokeWidth={1.75} aria-hidden className='dw-ap-disclosure__chevron' />
                        </summary>
                        <div className='flex flex-col gap-3 px-0.5 pt-1 pb-2'>
                          {alias ? (
                            <p className='text-xs leading-relaxed text-[var(--dw-muted)]'>
                              <span className='font-mono font-semibold break-words text-[var(--dw-text)]'>{alias}</span>{' '}
                              · {t('alias.keyChecks')}
                            </p>
                          ) : null}
                          <p className='dw-ap-callout dw-ap-callout--danger flex items-start gap-2 font-medium'>
                            <ShieldAlert size={15} strokeWidth={1.75} aria-hidden className='mt-0.5 shrink-0' />
                            <span>{t('alias.keysNeverPrivate')}</span>
                          </p>

                          <div className='divide-y divide-[var(--dw-rule)]'>
                            {KEY_FIELDS.map((field) => {
                              const label = keyFieldLabel(field)
                              const trimmed = draftKeys[field].trim()
                              const isAddress = /^(ark:)?ark1/i.test(trimmed) || !!lightningAddressInput(trimmed)
                              const errorText = isAddress ? t('alias.keysAddressHelp') : keyErrors[field]
                              const inputId = `alias-key-${field}`
                              const errorId = `alias-key-error-${field}`
                              const isIdentityField = field === 'identityPubkey'
                              const helpId = isIdentityField ? 'alias-key-identity-help' : undefined
                              const describedBy = [errorText ? errorId : null, helpId, 'alias-keys-format-hint']
                                .filter(Boolean)
                                .join(' ')
                              const placeholder = isIdentityField ? '02…' : '03…'
                              const validKey = Boolean(trimmed && validateCompressedPubkey(trimmed).ok)

                              return (
                                <div key={field} className='flex flex-col gap-1.5 py-3 first:pt-1 last:pb-1'>
                                  <div className='flex flex-wrap items-center justify-between gap-2'>
                                    <label
                                      htmlFor={inputId}
                                      className='min-w-0 flex-1 text-sm font-medium leading-snug text-[var(--dw-text)]'
                                    >
                                      <span className='sr-only'>{label}</span>
                                      <span aria-hidden>
                                        {keyLabels[field]}
                                        {!isIdentityField ? ' · ' + t('alias.optionalKey') : ''}
                                      </span>
                                    </label>
                                    <div className='flex shrink-0 items-center gap-2'>
                                      {validKey ? (
                                        <span
                                          aria-hidden
                                          className='inline-flex items-center gap-1 rounded-full border border-[var(--success)]/35 bg-[var(--success)]/10 px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-[var(--success)]'
                                        >
                                          <Check size={12} strokeWidth={2.5} />
                                          <span>66/66</span>
                                        </span>
                                      ) : (
                                        <span
                                          aria-hidden
                                          className='font-mono text-[11px] tabular-nums text-[var(--dw-muted)]'
                                        >
                                          {trimmed.length}/66
                                        </span>
                                      )}
                                      {draftKeys[field] ? (
                                        <button
                                          type='button'
                                          data-testid={`alias-remove-${field}`}
                                          aria-label={`${t('alias.keysRemoveAction')} ${label}`}
                                          onClick={() => handleRemoveKeyDraft(field)}
                                          className='inline-flex min-h-11 items-center rounded-lg px-2 text-xs font-medium text-[var(--danger)] transition-colors hover:bg-[var(--danger)]/14 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] motion-reduce:transition-none'
                                        >
                                          {t('alias.keysRemoveAction')}
                                        </button>
                                      ) : null}
                                    </div>
                                  </div>
                                  <input
                                    id={inputId}
                                    type='text'
                                    autoComplete='off'
                                    autoCorrect='off'
                                    autoCapitalize='none'
                                    spellCheck={false}
                                    placeholder={placeholder}
                                    value={draftKeys[field]}
                                    aria-invalid={Boolean(errorText)}
                                    aria-describedby={describedBy}
                                    data-testid={`alias-input-${field}`}
                                    onChange={(event) => handleKeyInputChange(field, event.target.value)}
                                    className={`dw-ap-input-shell${validKey ? ' dw-ap-input-shell--valid' : ''} min-h-11 w-full min-w-0 px-3 py-2 font-mono text-base text-[var(--dw-text)] placeholder:text-[var(--dw-muted)]/60 sm:text-xs`}
                                  />
                                  {isIdentityField ? (
                                    <p
                                      id={helpId}
                                      data-testid='alias-identity-key-help'
                                      className='text-xs leading-snug text-[var(--dw-muted)]'
                                    >
                                      {t('alias.keysIdentityHelp')}
                                    </p>
                                  ) : null}
                                  {errorText ? (
                                    <p
                                      id={errorId}
                                      role='alert'
                                      data-testid={`alias-error-${field}`}
                                      className='dw-ap-callout dw-ap-callout--danger mt-0.5 text-xs'
                                    >
                                      {errorText}
                                    </p>
                                  ) : null}
                                </div>
                              )
                            })}
                          </div>
                          <p id='alias-keys-format-hint' className='text-xs leading-snug text-[var(--dw-muted)]'>
                            {t('alias.keysFormatHint')}
                          </p>
                        </div>
                      </details>
                    </div>

                    {isDirty && canPersistKeys ? (
                      <p role='status' className='flex items-center gap-2 font-mono text-[11px] text-[var(--dw-muted)]'>
                        <span aria-hidden className='size-1.5 shrink-0 rounded-full bg-[var(--warning)]' />
                        <span>{t('alias.keysUnsavedHint')}</span>
                      </p>
                    ) : null}

                    {keysStorageError ? (
                      <div
                        role='alert'
                        data-testid='alias-keys-storage-error'
                        className='dw-ap-callout dw-ap-callout--danger flex items-start gap-2'
                      >
                        <ShieldAlert size={15} strokeWidth={1.75} aria-hidden className='mt-0.5 shrink-0' />
                        <span>{t('alias.keysStorageError')}</span>
                      </div>
                    ) : null}

                    {keysFeedback ? (
                      <div
                        role='status'
                        aria-live='polite'
                        data-testid='alias-keys-feedback'
                        className={`dw-ap-callout flex flex-col gap-2 ${
                          hasAnySavedKey(savedKeys) ? 'dw-ap-callout--success' : 'dw-ap-callout--info'
                        }`}
                      >
                        <p className='font-mono text-xs'>{keysFeedback}</p>
                        {showBlinkGuide &&
                        isEligibleRailsContext(network) &&
                        !hasNetworkMismatch &&
                        managementCandidates.length > 0 ? (
                          <div className='flex flex-col gap-2 border-t border-[var(--dw-rule)] pt-2'>
                            <p className='leading-snug text-[var(--dw-muted)]'>{t('alias.keysBlinkGuide')}</p>
                            <button
                              type='button'
                              data-testid='alias-go-to-rails'
                              onClick={scrollToRails}
                              className='inline-flex min-h-11 items-center gap-1.5 self-start rounded-full border border-[var(--dw-rule-strong)] bg-[var(--dw-surface)] px-4 py-2 text-xs font-semibold text-[var(--dw-text)] transition-colors hover:bg-[var(--dw-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] motion-reduce:transition-none'
                            >
                              <span>{t('alias.keysGoToRails')}</span>
                              <ChevronRight size={14} strokeWidth={2} aria-hidden />
                            </button>
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    <div className='flex flex-col gap-1.5'>
                      <Button
                        className='dw-ap-btn-shine'
                        label={t('alias.keysSaveAction')}
                        disabled={!canPersistKeys || invalidOffer}
                        testId='alias-save-keys'
                        onClick={() => handleSaveKeys()}
                      />
                      {alias && isDirty && KEY_FIELDS.some((field) => draftKeys[field].trim()) ? (
                        <Button
                          label={t('alias.keysReview', { alias })}
                          disabled={!canPersistKeys || invalidOffer}
                          testId='alias-review-keys'
                          onClick={() => handleSaveKeys(true)}
                        />
                      ) : null}
                      {alias && !isDirty && !showBlinkGuide ? (
                        <button
                          type='button'
                          className='inline-flex min-h-11 w-full items-center justify-center rounded-full px-3 text-sm font-medium text-[var(--dw-action-text)] underline underline-offset-4 transition-colors hover:bg-[var(--dw-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] motion-reduce:transition-none'
                          onClick={scrollToRails}
                        >
                          {t('alias.keysGoToRails')}
                        </button>
                      ) : null}
                      {hasAnySavedKey(savedKeys) ? (
                        <Button
                          label={t('alias.keysClearAllAction')}
                          secondary
                          disabled={!canPersistKeys}
                          testId='alias-clear-keys'
                          onClick={handleClearSavedKeys}
                        />
                      ) : null}
                    </div>
                  </div>
                </details>
              </div>
            )}
          </div>
        </div>
      </SheetModal>
    </>
  )
}
