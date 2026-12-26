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
import { Check, Copy, QrCode, KeyRound, ShieldAlert, X } from 'lucide-react'
import NostrAliasCheck from './NostrAliasCheck'
import AliasRails from './AliasRails'
import { isEligibleRailsContext, isValidBlinkAddress } from '../lib/aliasRails'
import BrandMark from './BrandMark'
import Button from './Button'
import SheetModal from './SheetModal'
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
  const railsSectionRef = useRef<HTMLDivElement | null>(null)
  const claimNameInputRef = useRef<HTMLInputElement | null>(null)
  const claimConfirmRef = useRef<HTMLDivElement | null>(null)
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

  const openSheet = (tab: AliasTab, useFounder = false, alias?: string) => {
    setSelectedName(alias)
    setRailsTarget(alias)
    resetClaimFlow()
    setClaimName('')
    setFounder(useFounder && activePilot && network === 'bitcoin')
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

  const scrollToRails = () => {
    const disclosure = railsSectionRef.current?.closest('details')
    if (disclosure) disclosure.open = true
    const target = railsSectionRef.current?.querySelector('section')
    target?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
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
  return (
    <>
      <section
        aria-label='SatsPath'
        data-testid='alias-panel'
        className='dw-alias-panel w-full rounded-[1.25rem] border border-border p-4 lg:p-6'
      >
        <div className='flex flex-col gap-3 lg:gap-5'>
          <div className='flex min-w-0 items-center gap-3'>
            <div className='flex size-10 shrink-0 items-center justify-center rounded-xl bg-[var(--dw-ink)] lg:size-12'>
              <BrandMark size={26} variant='light' />
            </div>
            <div className='min-w-0 flex-1'>
              <h2 className='dw-section__title'>SatsPath</h2>
              {aliases.length > 0 ? (
                aliases.map((name) => (
                  <div key={name} className='mt-2'>
                    <p className='font-mono text-sm font-semibold break-all select-all' data-testid='alias-home-value'>
                      {name}
                    </p>
                    <p className='flex items-center gap-1 text-xs text-muted-foreground'>
                      <Check size={14} aria-hidden />
                      {t('alias.arkVerifiedOnly')}
                    </p>
                    <div className='mt-2 flex flex-wrap gap-2'>
                      <button
                        type='button'
                        aria-label={t('alias.copyReceiveAlias') + ' ' + name}
                        className='inline-flex min-h-11 items-center gap-2 rounded-full border border-border px-3 text-xs font-medium hover:bg-muted/60'
                        onClick={() => handleCopyPublicValue(`alias:${name}`, name)}
                      >
                        <Copy size={14} aria-hidden />
                        {copiedField === `alias:${name}` ? t('common.copied') : t('common.copy')}
                      </button>
                      <button
                        type='button'
                        aria-label={t('satspath.qrTitle') + ' ' + name}
                        className='inline-flex min-h-11 items-center gap-2 rounded-full border border-border px-3 text-xs font-medium hover:bg-muted/60'
                        onClick={() => {
                          setRecvInfo({ ...emptyRecvInfo, requestedAlias: name })
                          navigate(Pages.ReceiveQRCode)
                        }}
                      >
                        <QrCode size={15} aria-hidden />
                        QR
                      </button>
                    </div>
                  </div>
                ))
              ) : (
                <div role='status' className='mt-1 text-[13px] leading-snug text-muted-foreground lg:text-sm'>
                  {pending ? (
                    <>
                      {pendingNames?.map((name) => (
                        <p key={name} className='font-mono break-all'>
                          {name}
                        </p>
                      ))}
                      <p>{issue ? t('alias.receiveAliasFailure', { code: issue }) : t('alias.receiveAliasPending')}</p>
                      <button type='button' className='min-h-10 font-medium text-foreground underline' onClick={retry}>
                        {t('common.tryAgain')}
                      </button>
                    </>
                  ) : checkingDirectory ? (
                    t('alias.lookingUp')
                  ) : (
                    t('alias.cardDescription')
                  )}
                </div>
              )}
            </div>
          </div>

          {aliases.length > 0 && (issue || pendingNames?.length) ? (
            <div role='status' className='text-xs text-muted-foreground'>
              {pendingNames?.map((name) => (
                <p key={name} className='font-mono break-all'>
                  {name}
                </p>
              ))}
              {issue ? t('alias.partialVerification') : t('alias.receiveAliasPending')}{' '}
              <button type='button' className='min-h-10 underline' onClick={retry}>
                {t('common.tryAgain')}
              </button>
            </div>
          ) : null}

          {current && isEligibleRailsContext(network) && !hasNetworkMismatch && arkDisabledAliases.length > 0 ? (
            <div className='flex flex-col gap-1 border-t border-border pt-2' data-testid='alias-ark-disabled'>
              <h3 className='text-xs font-medium text-muted-foreground'>{t('alias.arkDisabled')}</h3>
              {arkDisabledAliases.map((alias) => (
                <button
                  key={alias}
                  type='button'
                  className='flex min-h-11 items-center justify-between gap-3 rounded-lg text-left text-xs hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)]'
                  onClick={() => openSheet('keys', false, alias)}
                >
                  <span className='font-mono break-all text-muted-foreground'>{alias}</span>
                  <span className='shrink-0 font-medium text-foreground underline'>{t('alias.manage')}</span>
                </button>
              ))}
            </div>
          ) : null}

          <div className='grid grid-cols-2 gap-2 lg:gap-2.5'>
            <button
              type='button'
              data-testid='alias-open-claim'
              onClick={() => openSheet('claim')}
              className='min-h-11 min-w-0 rounded-full bg-primary px-2 py-2 text-center text-[13px] font-medium leading-tight text-primary-foreground transition-transform duration-150 active:scale-[0.98] lg:col-span-2 lg:text-sm motion-safe:hover:-translate-y-0.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] motion-reduce:transition-none motion-reduce:active:scale-100'
            >
              {t('alias.claimAction')}
            </button>
            <button
              type='button'
              data-testid='alias-open-keys'
              onClick={() => openSheet('keys')}
              className='inline-flex min-h-11 min-w-0 items-center justify-center gap-1.5 rounded-full border border-border bg-background px-2 py-2 text-center text-[13px] font-medium leading-tight text-foreground transition duration-150 hover:bg-muted/60 active:scale-[0.98] lg:col-span-2 lg:text-sm motion-safe:hover:-translate-y-0.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] motion-reduce:transition-none motion-reduce:active:scale-100'
            >
              <KeyRound size={13} strokeWidth={1.75} aria-hidden className='shrink-0' />
              <span className='min-w-0'>{t('alias.keysAction')}</span>
            </button>
          </div>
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
          aliases={aliases}
          lnurl={stableLnurl}
          valid={isActiveWalletScopeValid}
        />
      ) : null}

      <SheetModal ariaLabel={t('alias.sheetTitle')} dismissible={!railsBusy} isOpen={isOpen} onClose={handleClose}>
        <div
          className='flex max-h-[calc(82dvh-3.75rem-env(safe-area-inset-bottom,0px))] flex-col gap-3 overflow-y-auto overscroll-contain pr-1 [scrollbar-gutter:stable] [scrollbar-width:thin] [scrollbar-color:var(--border)_transparent]'
          data-vaul-no-drag
        >
          <div className='flex items-center justify-between gap-3 border-b border-border pb-2.5'>
            <div className='flex min-w-0 items-center gap-2.5'>
              <BrandMark size={32} variant='auto' />
              <h2 className='truncate font-heading text-lg font-semibold tracking-[-0.02em] text-foreground'>
                {founder && activeTab === 'claim' ? 'SatsPath Founders' : t('alias.sheetTitle')}
              </h2>
            </div>
            <button
              type='button'
              onClick={handleClose}
              aria-label={t('alias.closeSheet')}
              data-testid='alias-close-sheet'
              className='inline-flex size-11 shrink-0 items-center justify-center rounded-[10px] border border-transparent text-muted-foreground transition-colors hover:border-border hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] motion-reduce:transition-none'
            >
              <X size={18} strokeWidth={1.75} aria-hidden />
            </button>
          </div>

          <div
            role='tablist'
            aria-label={t('alias.tabsLabel')}
            onKeyDown={handleTabKeyDown}
            className='grid grid-cols-2 border-b border-border'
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
              className={
                activeTab === 'claim'
                  ? 'relative min-h-11 px-2 text-xs font-semibold text-foreground focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--brand-focus)]'
                  : 'relative min-h-11 px-2 text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--brand-focus)]'
              }
            >
              {t('alias.tabClaim')}
              {activeTab === 'claim' ? (
                <span aria-hidden className='absolute inset-x-0 -bottom-px h-0.5 bg-[var(--brand-red)]' />
              ) : null}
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
              className={
                activeTab === 'keys'
                  ? 'relative min-h-11 px-2 text-xs font-semibold text-foreground focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--brand-focus)]'
                  : 'relative min-h-11 px-2 text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--brand-focus)]'
              }
            >
              {t('alias.keysAction')}
              {activeTab === 'keys' ? (
                <span aria-hidden className='absolute inset-x-0 -bottom-px h-0.5 bg-[var(--brand-red)]' />
              ) : null}
            </button>
          </div>

          {railsGuardNotice ? (
            <p
              role='alert'
              data-testid='alias-rails-busy-guard'
              className='rounded-[10px] border border-[var(--brand-red-text)]/35 bg-background px-3 py-2 text-xs leading-snug text-[var(--brand-red-text)]'
            >
              {t('alias.railsBusyGuard')}
            </p>
          ) : null}

          {activeTab === 'claim' ? (
            <div
              id='alias-panel-claim'
              role='tabpanel'
              aria-labelledby='alias-tab-claim'
              data-testid='alias-claim-panel'
              className='flex flex-col gap-3'
            >
              {activePilot &&
              network === 'bitcoin' &&
              !hasNetworkMismatch &&
              !founder &&
              !registeredAlias &&
              claimStep === 'input' &&
              !claiming ? (
                <FoundersButton onClick={() => openSheet('claim', true)} />
              ) : null}
              <div className='grid grid-cols-6 items-center gap-2 rounded-[10px] border border-border bg-background px-3 py-2'>
                <span className='col-span-2 font-mono text-[10px] tracking-[0.12em] text-muted-foreground uppercase'>
                  {isPreviewHost ? t('alias.claimPreviewTargetLabel') : t('alias.claimDomainLabel')}
                </span>
                <span
                  data-testid='alias-claim-domain'
                  className='col-span-4 text-right font-mono text-xs break-all text-foreground'
                >
                  {displayDomain}
                </span>
              </div>

              {isPreviewHost ? (
                <div
                  role='note'
                  data-testid='alias-preview-notice'
                  className='flex items-start gap-2 rounded-[10px] border border-border bg-background px-3 py-2 text-xs leading-snug text-foreground'
                >
                  <ShieldAlert
                    size={14}
                    strokeWidth={1.75}
                    aria-hidden
                    className='mt-0.5 shrink-0 text-[var(--brand-red-text)]'
                  />
                  <span>{t('alias.claimPreviewNotice')}</span>
                </div>
              ) : null}

              <p className='text-xs leading-snug text-muted-foreground'>
                {t(isTesterAuthHost ? 'alias.publishScope' : 'alias.claimScopeNote')}
              </p>

              {isTesterAuthHost ? (
                <p className='text-xs leading-snug text-muted-foreground' data-testid='alias-nostr-publication'>
                  {t('alias.nostrPublication')}
                </p>
              ) : null}
              {registeredAlias ? (
                <div className='flex flex-col gap-3'>
                  <div
                    role='status'
                    aria-live='polite'
                    data-testid='alias-claim-registered'
                    className='flex flex-col gap-1.5 rounded-[12px] border border-border bg-background p-3.5'
                  >
                    <div className='flex items-center gap-2'>
                      <span aria-hidden className='size-1.5 rounded-full bg-[var(--brand-red)]' />
                      <span className='font-mono text-[10px] font-medium tracking-[0.14em] text-foreground uppercase'>
                        {t('alias.claimRegisteredLabel')}
                      </span>
                    </div>
                    <p className='font-mono text-sm font-semibold break-all text-foreground select-all'>
                      {registeredAlias}
                    </p>
                    <p className='text-xs leading-relaxed text-muted-foreground'>
                      {t(isTesterAuthHost ? 'alias.published' : 'alias.claimRegisteredNote')}
                    </p>
                    {isTesterAuthHost && !reviewed?.bolt12
                      ? (() => {
                          const btcAlias = btcRecordAlias(registeredAlias)
                          if (!btcAlias) return null
                          return (
                            <div
                              data-testid='alias-claim-btc-alias'
                              className='mt-1.5 flex flex-col gap-1 border-t border-border pt-2'
                            >
                              <div className='flex items-center justify-between gap-2'>
                                <span className='text-[11px] font-semibold text-foreground'>
                                  {t('alias.onchainBip353Label')}
                                </span>
                                <button
                                  type='button'
                                  data-testid='alias-claim-btc-copy'
                                  onClick={() => void handleCopyPublicValue('btcAlias', btcAlias)}
                                  className='inline-flex min-h-9 shrink-0 items-center gap-1 rounded-[8px] border border-border bg-card px-2 font-mono text-[10px] text-foreground uppercase hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)]'
                                >
                                  {copiedField === 'btcAlias' ? (
                                    <Check size={12} strokeWidth={1.75} aria-hidden />
                                  ) : (
                                    <Copy size={12} strokeWidth={1.75} aria-hidden />
                                  )}
                                  <span>{copiedField === 'btcAlias' ? t('common.copied') : t('common.copy')}</span>
                                </button>
                              </div>
                              <code
                                data-testid='alias-claim-btc-value'
                                className='font-mono text-xs break-all text-foreground select-all'
                              >
                                {btcAlias}
                              </code>
                              <p className='text-[11px] leading-snug text-muted-foreground'>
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
                <div className='flex flex-col gap-2.5'>
                  <div className='flex flex-col gap-1'>
                    <label
                      htmlFor='alias-claim-name'
                      className='font-mono text-[10px] tracking-[0.12em] text-muted-foreground uppercase'
                    >
                      {t('alias.claimNameLabel')}
                    </label>
                    <div className='flex min-w-0 flex-col overflow-hidden rounded-[10px] border border-border bg-background focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[var(--brand-focus)] sm:flex-row sm:items-stretch'>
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
                        aria-describedby='alias-claim-name-hint'
                        data-testid='alias-claim-name-input'
                        onChange={(event) => handleClaimNameChange(event.target.value)}
                        className='min-w-0 flex-1 bg-transparent px-3 py-2 font-mono text-base text-foreground placeholder:text-muted-foreground/70 focus:outline-none disabled:opacity-60 sm:text-sm'
                      />
                      <span className='flex min-w-0 items-center border-t border-border bg-muted/40 px-3 py-1.5 font-mono text-xs break-all text-muted-foreground sm:shrink-0 sm:border-t-0 sm:border-l sm:py-0'>
                        @{displayDomain}
                      </span>
                    </div>
                    <p id='alias-claim-name-hint' className='text-xs leading-snug text-muted-foreground'>
                      {t('alias.claimNameHint')}
                    </p>
                  </div>

                  {previewFullAlias && (claimStep === 'confirm' || isPreviewHost) ? (
                    <div
                      ref={claimConfirmRef}
                      tabIndex={-1}
                      data-testid='alias-claim-confirm-card'
                      className='flex flex-col gap-1 rounded-[12px] border border-border bg-background p-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)]'
                    >
                      <span className='font-mono text-[10px] tracking-[0.12em] text-muted-foreground uppercase'>
                        {t('alias.claimPreviewHeading')}
                      </span>
                      <p
                        data-testid='alias-claim-preview-value'
                        className='font-mono text-sm font-semibold break-all text-foreground'
                      >
                        {previewFullAlias}
                      </p>
                      {isTesterAuthHost ? (
                        <>
                          <span className='text-xs text-muted-foreground'>Arkade · Bitcoin mainnet</span>
                          <p className='font-mono text-xs break-all select-all' data-testid='alias-reviewed-address'>
                            {reviewed?.arkAddress}
                          </p>
                          <span className='text-xs text-muted-foreground'>Bitcoin · On-chain</span>
                          <p className='font-mono text-xs break-all select-all' data-testid='alias-reviewed-btc'>
                            {reviewed?.onchainAddress}
                          </p>
                          {reviewed?.bolt12 ? (
                            <div className='break-all text-xs' data-testid='alias-reviewed-bolt12'>
                              <strong>BOLT 12</strong>
                              <p>{reviewed.bolt12}</p>
                              {t('alias.offerHint')}
                            </div>
                          ) : null}
                          {reviewed?.lightningAddress ? (
                            <div className='break-all text-xs' data-testid='alias-reviewed-external'>
                              <strong>Lightning · {reviewed.lightningAddress}</strong>
                              <p>{t('alias.externalHint')}</p>
                            </div>
                          ) : reviewed?.lnurl ? (
                            <>
                              <span className='text-xs text-muted-foreground'>Lightning · {previewFullAlias}</span>
                              <p className='font-mono text-xs break-all select-all' data-testid='alias-reviewed-ln'>
                                {reviewed.lnurl}
                              </p>
                            </>
                          ) : (
                            <span className='text-xs text-muted-foreground'>{t('alias.noLightning')}</span>
                          )}
                        </>
                      ) : !isPreviewHost && !founder ? (
                        <p className='text-xs leading-relaxed text-muted-foreground'>
                          {t('alias.claimConfirmHint', { alias: previewFullAlias })}
                        </p>
                      ) : null}
                    </div>
                  ) : null}

                  {isTesterAuthHost && founder && claimStep === 'confirm' ? (
                    <div
                      data-testid='alias-tester-auth'
                      className='flex flex-col gap-2 rounded-[12px] border border-border bg-background p-3'
                    >
                      <div className='flex flex-col gap-1'>
                        <label
                          htmlFor='alias-tester-code'
                          className='font-mono text-[10px] tracking-[0.12em] text-muted-foreground uppercase'
                        >
                          {t('alias.founderCode')}
                        </label>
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
                          onChange={() => {
                            setClaimError('')
                          }}
                          className='w-full min-w-0 rounded-[10px] border border-border bg-card px-3 py-2 font-mono text-base text-foreground placeholder:text-muted-foreground/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] disabled:opacity-60 sm:text-sm'
                        />
                      </div>
                      <p id='alias-tester-hint' className='text-xs leading-snug text-muted-foreground'>
                        {t('alias.founderHint', { alias: previewFullAlias })}
                      </p>
                    </div>
                  ) : null}

                  {isTesterAuthHost && claimStep === 'input' ? (
                    <LightningChoice value={offer} onChange={setOffer} disabled={claiming} />
                  ) : null}
                  {isTesterAuthHost && receiverUnavailable ? (
                    <div
                      className='flex min-w-0 flex-col gap-2 text-xs leading-relaxed text-muted-foreground'
                      data-testid='alias-lightning-required'
                    >
                      {!optedIn && publicAvailable ? (
                        <>
                          <p>{t('alias.noLightning')}</p>
                          <EnableLightning network={operatorNetwork} pubkey={wallet.pubkey} />
                        </>
                      ) : (
                        <p role='status'>
                          {receiver.status === 'loading'
                            ? t('alias.checkingLightning')
                            : t('alias.lightningUnavailable')}
                        </p>
                      )}
                    </div>
                  ) : null}
                  {claimError ? (
                    <div
                      role='alert'
                      data-testid='alias-claim-error'
                      className='rounded-[10px] border border-[var(--brand-red-text)]/35 bg-background px-3 py-2.5 text-xs leading-relaxed text-[var(--brand-red-text)]'
                    >
                      {claimError}
                    </div>
                  ) : null}

                  {claiming ? (
                    <p role='status' aria-live='polite' className='font-mono text-xs text-muted-foreground'>
                      {t('alias.claimPending')}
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
                      label={t('alias.claimPreviewAction')}
                      disabled={invalidOffer || !isNameValid || claiming || (isTesterAuthHost && receiverUnavailable)}
                      testId='alias-review-claim'
                      onClick={handleReviewClaim}
                    />
                  )}
                </div>
              )}
            </div>
          ) : (
            <div
              id='alias-panel-keys'
              role='tabpanel'
              aria-labelledby='alias-tab-keys'
              data-testid='alias-keys-panel'
              className='flex flex-col gap-3'
            >
              <section
                aria-label={t('alias.keysAction')}
                data-testid={KEY_FIELDS.some((field) => savedKeys[field]) ? 'alias-saved-keys' : undefined}
                className='rounded-xl border border-border bg-background px-4'
              >
                <div className='py-3'>
                  {alias ? (
                    <h3 className='font-mono text-sm font-semibold break-all'>{alias}</h3>
                  ) : (
                    <p className='text-xs text-muted-foreground'>{t('alias.keysPrivacyNotice')}</p>
                  )}
                </div>
                {KEY_FIELDS.map((field) => {
                  const value = savedKeys[field]
                  return (
                    <div key={field} className='flex items-start gap-2 border-t border-border py-3'>
                      <div className='min-w-0 flex-1'>
                        <p className='text-sm font-medium'>{keyLabels[field]}</p>
                        {value ? (
                          <details key={value} className='mt-1'>
                            <summary className='cursor-pointer font-mono text-xs text-muted-foreground'>
                              {value.slice(0, 10)}…{value.slice(-8)}
                            </summary>
                            <p
                              className='mt-2 font-mono text-xs break-all select-all'
                              data-testid={`alias-saved-${field}`}
                            >
                              {value}
                            </p>
                          </details>
                        ) : (
                          <p className='mt-1 text-xs text-muted-foreground'>{t('ownAlias.notSet')}</p>
                        )}
                      </div>
                      {!!value && (
                        <button
                          type='button'
                          aria-label={t('alias.keysCopyAria', { label: keyFieldLabel(field) })}
                          data-testid={`alias-copy-${field}`}
                          onClick={() => handleCopyPublicValue(field, value)}
                          className='inline-flex size-11 items-center justify-center rounded-xl bg-muted/60 hover:bg-muted focus-visible:outline-2 focus-visible:outline-[var(--brand-focus)]'
                        >
                          {copiedField === field ? <Check size={17} aria-hidden /> : <Copy size={17} aria-hidden />}
                        </button>
                      )}
                    </div>
                  )
                })}
                {KEY_FIELDS.some((field) => savedKeys[field]) && (
                  <p className='border-t border-border py-3 text-xs text-muted-foreground'>
                    {t('alias.keysLocalBadge')}
                  </p>
                )}
              </section>
              <details
                className='rounded-xl border border-border px-3 text-xs'
                data-testid='alias-rail-options'
                hidden={!alias || !isEligibleRailsContext(network) || hasNetworkMismatch}
              >
                <summary className='min-h-11 cursor-pointer py-3 font-semibold'>{t('alias.railsTitle')}</summary>
                <div ref={railsSectionRef}>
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
              <details className='rounded-xl border border-border px-3 text-xs' data-testid='alias-advanced'>
                <summary className='min-h-11 cursor-pointer py-3 font-semibold'>{t('alias.advancedKeys')}</summary>
                <div className='flex flex-col gap-3 pb-3'>
                  {canLink ? (
                    <button
                      type='button'
                      className='min-h-11 rounded-full border border-border bg-background px-3 py-2 text-sm font-semibold disabled:opacity-50'
                      disabled={railsBusy}
                      onClick={() => {
                        handleClose()
                        setLinkOpen(true)
                      }}
                    >
                      {t('linkWallet.title')}
                    </button>
                  ) : null}
                  <div className='flex flex-col gap-1 rounded-[10px] border border-border bg-background px-3 py-2'>
                    <p className='text-xs leading-snug text-muted-foreground'>{t('alias.keysPrivacyNotice')}</p>
                  </div>

                  <div
                    data-testid='alias-keys-scope'
                    className='grid grid-cols-6 items-center gap-2 rounded-[10px] border border-border bg-background px-3 py-1.5'
                  >
                    <span className='col-span-2 font-mono text-[10px] tracking-[0.12em] text-muted-foreground uppercase'>
                      {t('alias.keysScopeLabel')}
                    </span>
                    <span className='col-span-4 text-right font-mono text-xs break-all text-foreground'>
                      {walletId && network
                        ? `${alias ? alias + ' · ' : ''}${network} · ${shortPublicScopeId(walletId)}`
                        : '—'}
                    </span>
                  </div>

                  {hasNetworkMismatch ? (
                    <div
                      role='alert'
                      data-testid='alias-keys-network-mismatch'
                      className='rounded-[10px] border border-[var(--brand-red-text)]/35 bg-background px-3 py-2.5 text-xs leading-relaxed text-[var(--brand-red-text)]'
                    >
                      {t('alias.keysNetworkMismatch')}
                    </div>
                  ) : !hasScope || walletResetDetected ? (
                    <div
                      role='note'
                      data-testid='alias-keys-scope-missing'
                      className='rounded-[10px] border border-border bg-background px-3 py-2.5 text-xs leading-relaxed text-muted-foreground'
                    >
                      {t('alias.keysScopeMissing')}
                    </div>
                  ) : null}

                  {keysReadError ? (
                    <div
                      role='alert'
                      data-testid='alias-keys-read-error'
                      className='flex flex-col gap-2 rounded-[10px] border border-[var(--brand-red-text)]/35 bg-background px-3 py-2.5 text-xs leading-relaxed text-[var(--brand-red-text)]'
                    >
                      <span>{t('alias.keysReadError')}</span>
                      <button
                        type='button'
                        data-testid='alias-retry-read-keys'
                        onClick={loadScopedKeys}
                        className='self-start rounded-[8px] border border-border bg-card px-2.5 py-1.5 font-mono text-[10px] tracking-[0.08em] text-foreground uppercase focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)]'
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
                    <details ref={manualKeysRef} data-testid='alias-manual-keys'>
                      <summary className='cursor-pointer font-semibold'>{t('alias.manualKeyOptions')}</summary>
                      {alias ? (
                        <p className='text-sm font-medium break-all'>
                          {alias} · {t('alias.keyChecks')}
                        </p>
                      ) : null}
                      <p className='text-xs font-medium leading-snug text-[var(--brand-red-text)]'>
                        {t('alias.keysNeverPrivate')}
                      </p>

                      {KEY_FIELDS.map((field) => {
                        const label = keyFieldLabel(field)
                        const errorText = keyErrors[field]
                        const inputId = `alias-key-${field}`
                        const errorId = `alias-key-error-${field}`
                        const isIdentityField = field === 'identityPubkey'
                        const helpId = isIdentityField ? 'alias-key-identity-help' : undefined
                        const describedBy = [errorText ? errorId : null, helpId, 'alias-keys-format-hint']
                          .filter(Boolean)
                          .join(' ')
                        const placeholder = isIdentityField ? '02…' : '03…'

                        return (
                          <div key={field} className='flex flex-col gap-1'>
                            <div className='flex items-center justify-between gap-2'>
                              <label
                                htmlFor={inputId}
                                className='font-mono text-[10px] tracking-[0.1em] text-muted-foreground uppercase'
                              >
                                {label}
                              </label>
                              {draftKeys[field] ? (
                                <button
                                  type='button'
                                  data-testid={`alias-remove-${field}`}
                                  aria-label={`${t('alias.keysRemoveAction')} ${label}`}
                                  onClick={() => handleRemoveKeyDraft(field)}
                                  className='rounded-[6px] px-1.5 py-0.5 font-mono text-[10px] tracking-[0.08em] text-[var(--brand-red-text)] uppercase focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)]'
                                >
                                  {t('alias.keysRemoveAction')}
                                </button>
                              ) : null}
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
                              className='w-full min-w-0 rounded-[10px] border border-border bg-background px-3 py-2 font-mono text-base text-foreground placeholder:text-muted-foreground/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] sm:text-xs'
                            />
                            {isIdentityField ? (
                              <p
                                id={helpId}
                                data-testid='alias-identity-key-help'
                                className='text-xs leading-snug text-muted-foreground'
                              >
                                {t('alias.keysIdentityHelp')}
                              </p>
                            ) : null}
                            {errorText ? (
                              <p
                                id={errorId}
                                role='alert'
                                data-testid={`alias-error-${field}`}
                                className='text-xs leading-relaxed text-[var(--brand-red-text)]'
                              >
                                {errorText}
                              </p>
                            ) : null}
                          </div>
                        )
                      })}
                      <p id='alias-keys-format-hint' className='text-xs text-muted-foreground'>
                        {t('alias.keysFormatHint')}
                      </p>
                    </details>
                  </div>

                  {isDirty && canPersistKeys ? (
                    <p role='status' className='font-mono text-[11px] text-muted-foreground'>
                      {t('alias.keysUnsavedHint')}
                    </p>
                  ) : null}

                  {keysStorageError ? (
                    <div
                      role='alert'
                      data-testid='alias-keys-storage-error'
                      className='rounded-[10px] border border-[var(--brand-red-text)]/35 bg-background px-3 py-2.5 text-xs leading-relaxed text-[var(--brand-red-text)]'
                    >
                      {t('alias.keysStorageError')}
                    </div>
                  ) : null}

                  {keysFeedback ? (
                    <div
                      role='status'
                      aria-live='polite'
                      data-testid='alias-keys-feedback'
                      className='flex flex-col gap-2 rounded-[10px] border border-border bg-background px-3 py-2.5 text-xs text-foreground'
                    >
                      <p className='font-mono'>{keysFeedback}</p>
                      {showBlinkGuide &&
                      isEligibleRailsContext(network) &&
                      !hasNetworkMismatch &&
                      managementCandidates.length > 0 ? (
                        <div className='flex flex-col gap-1.5'>
                          <p className='leading-snug text-muted-foreground'>{t('alias.keysBlinkGuide')}</p>
                          <button
                            type='button'
                            data-testid='alias-go-to-rails'
                            onClick={scrollToRails}
                            className='self-start rounded-[8px] border border-border bg-card px-2.5 py-2 text-xs font-semibold text-foreground hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)]'
                          >
                            {t('alias.keysGoToRails')}
                          </button>
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  <div className='flex flex-col gap-1.5'>
                    <Button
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
                      <button type='button' className='text-sm underline' onClick={scrollToRails}>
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
      </SheetModal>
    </>
  )
}
