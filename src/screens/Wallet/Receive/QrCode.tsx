import { usePrepareOwnerContacts } from '../../../hooks/usePrepareOwnerContacts'
import { useAliasQr } from '../../../hooks/useAliasQr'
import BrandMark from '../../../components/BrandMark'
import { qrSats, satspathQrPrefix } from '../../../lib/satspathQr'
import { useContext, useEffect, useRef, useState } from 'react'
import EnableLightning from '../../../components/EnableLightning'
import Button from '../../../components/Button'
import Padded from '../../../components/Padded'
import { IssueOwnerContact } from '../../../components/OwnerContact'
import QrCode from '../../../components/QrCode'
import { FlowContext, emptyRecvInfo } from '../../../providers/flow'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { WalletContext } from '../../../providers/wallet'
import { NotificationsContext } from '../../../providers/notifications'
import Content from '../../../components/Content'
import { consoleError } from '../../../lib/logs'
import { canBrowserShareData, shareData } from '../../../lib/share'
import FlexCol from '../../../components/FlexCol'
import FlexRow from '../../../components/FlexRow'
import { LimitsContext } from '../../../providers/limits'
import { Asset, Coin, ExtendedVirtualCoin } from '@arkade-os/sdk'
import LoadingLogo from '../../../components/LoadingLogo'
import { encodeBip21, encodeBip21Asset } from '../../../lib/bip21'
import { atomicToUnits, unitsToAtomic } from '../../../lib/assets'
import ErrorMessage from '../../../components/Error'
import { getDisplayAddresses } from '../../../lib/operator'
import { extractError } from '../../../lib/error'
import InputAmount, { type InputAmountMode } from '../../../components/InputAmount'
import Keyboard, { KeyboardInputMode } from '../../../components/Keyboard'
import SheetModal from '../../../components/SheetModal'
import Text, { TextSecondary } from '../../../components/Text'
import { useAliasLightningAddress } from '../../../hooks/useAliasLightningAddress'
import { useReceiveAliases } from '../../../hooks/useReceiveAliases'
import { useCopyToClipboard } from '../../../hooks/useCopyToClipboard'
import {
  canConvertCurrency,
  prettyAmount,
  prettyFiatAmount,
  prettyLongText,
  prettyNumber,
  satsFromEntry,
  textFromSats,
  toSatoshis,
} from '../../../lib/format'
import { hapticSubtle } from '../../../lib/haptics'
import { isMobileBrowser } from '../../../lib/browser'
import { useReducedMotion } from '../../../hooks/useReducedMotion'
import { AssetOption, Currencies, Unit } from '../../../lib/types'
import { EASE_OUT_QUINT } from '../../../lib/animations'
import { designatedAccountAssetIds, walletAssetPresentationForId } from '../../../lib/accountAssets'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { OperatorContext } from '../../../providers/operator'
import { AssetsContext } from '../../../providers/assets'
import { useSwapRail } from '../../../lib/receive/swapRail'
import SwapRailStatus from './SwapRail'
import { useLnurlRail, useLnurlRails, useLnurlServer } from '../../../lib/receive/lnurlRail'
import {
  isUsdStablecoin,
  useLnurlTokenRails,
  type LnurlTokenQuote,
  type LnurlTokenRail,
} from '../../../lib/receive/lnurlTokenRails'
import {
  aliasRequests,
  receiveMethods,
  receiveTarget,
  type ReceiveInputs,
  type ReceiveMethod,
} from '../../../lib/receive/receiveTargets'
import { decodeInvoice } from '../../../lib/bolt11'
import LnurlRailPanel from './LnurlRail'
import ReceiveFormats, { FormatsCard, type FormatAction, type FormatRow } from './ReceiveFormats'
import { useTranslation } from '../../../providers/language'
import { TokenOnChainLogo } from '../../../components/ChainLogo'
import TokenLogo, { tokenLogoTickerForTicker } from '../../../components/TokenLogo'
import AssetAvatar from '../../../components/AssetAvatar'
import { decodeCashInput } from '../../../lib/arkadeCash'
import Scanner from '../../../components/Scanner'
import { CashContext } from '../../../providers/cash'
import ButtonsOnBottom from '@/components/ButtonsOnBottom'
import { Check, ChevronDown, Copy, ScanLine, Share, ShieldCheck, X, Zap } from 'lucide-react'
import '../../sections.css'

const railLogo = (rail: LnurlTokenRail, ring: string) => (
  <TokenOnChainLogo ticker={rail.unit.code} chainId={rail.asset?.chainId ?? ''} ring={ring} />
)

const arkadeMark = (className: string) => (
  <img
    src='/arkade-icon.svg'
    alt=''
    aria-hidden='true'
    draggable={false}
    className={`block shrink-0 rounded-full object-cover select-none ${className}`}
  />
)

const lightningMark = (className: string) => (
  <span
    aria-hidden='true'
    className={`inline-flex shrink-0 items-center justify-center rounded-full bg-yellow-500 text-[var(--brand-ink)] shadow-[inset_0_0_0_1px_rgba(5,5,6,0.12)] ${className}`}
  >
    <Zap className='size-[58%]' fill='currentColor' strokeWidth={1.5} aria-hidden='true' />
  </span>
)

const AButton = (p: {
  label: string
  testId: string
  onClick: () => void
  icon: React.ReactNode
  disabled?: boolean
}) => (
  <button
    type='button'
    aria-label={p.label}
    data-testid={p.testId}
    onClick={p.onClick}
    disabled={p.disabled}
    className='sp-btn-icon sp-btn-icon--muted disabled:opacity-40 [&_svg]:size-4'
  >
    {p.icon}
  </button>
)

const CopyButton = (p: { label: string; testId: string; done: boolean; onClick: () => void; disabled?: boolean }) => (
  <AButton {...p} icon={p.done ? <Check size={16} strokeWidth={1.9} /> : <Copy size={16} strokeWidth={1.75} />} />
)

const ShareButton = (p: { label: string; testId: string; onClick: () => void; disabled?: boolean }) => (
  <AButton {...p} icon={<Share size={15} strokeWidth={1.75} />} />
)

export default function ReceiveQRCode() {
  const { operatorInfo } = useContext(OperatorContext)
  const { isRegistered } = useContext(AssetsContext)
  const { config, useFiat } = useContext(ConfigContext)
  const { fromFiat, toFiat, toFiatAmount, fiatDecimals } = useContext(FiatContext)
  const { navigate } = useContext(NavigationContext)
  const { pendingToken: pendingCashToken } = useContext(CashContext)
  const { recvInfo, setRecvInfo } = useContext(FlowContext)
  const { notifyPaymentReceived } = useContext(NotificationsContext)
  const {
    assetBalances,
    assetMetadataCache,
    isVerifiedAsset,
    setCacheEntry,
    svcWallet,
    issueOwnerContact,
    wallet,
    executorSettled,
    executorSettledCount,
  } = useContext(WalletContext)
  const { utxoTxsAllowed, vtxoTxsAllowed } = useContext(LimitsContext)
  const { t } = useTranslation()

  const copyToClipboard = useCopyToClipboard()

  const [assetAmount, setAssetAmount] = useState(BigInt(0))
  const [amountTextValue, setAmountTextValue] = useState('')
  // The sheet's amount as typed, so a denomination switch re-expresses it without the rounding of re-parsing.
  const [sheetSats, setSheetSats] = useState(0)
  const currencyConversionUseful = canConvertCurrency(config.currency, toFiat, fromFiat)
  const [entryMode, setEntryMode] = useState<InputAmountMode>(useFiat && currencyConversionUseful ? 'fiat' : 'unit')
  const fiatEntry = entryMode === 'fiat' && useFiat && currencyConversionUseful
  const textOf = (sats: number, fiat: boolean) => textFromSats(sats, fiat, config.unit, toFiat, fiatDecimals)

  useEffect(() => {
    if (recvInfo.assetId || currencyConversionUseful || entryMode !== 'fiat') return
    setEntryMode('unit')
    setAmountTextValue(sheetSats ? textOf(sheetSats, false) : '')
  }, [recvInfo.assetId, config.unit, currencyConversionUseful, entryMode, sheetSats])

  const [sharing, setSharing] = useState(false)
  const [addressesLoaded, setAddressesLoaded] = useState(false)
  // `offchainAddr` is `getAddress()`, which Receive shows and the LNURL receiver binds: the Executor renewal contract on
  // any wallet with renewal registered, else the wallet's own address.
  const [addresses, setAddresses] = useState<{
    wallet: typeof svcWallet
    offchainAddr: string
    boardingAddr: string
    settledCount: number
  }>()
  const ownAddresses = addresses?.wallet === svcWallet ? addresses : undefined
  const addressesCurrent = addressesLoaded && Boolean(ownAddresses)
  const [qrTransform, setQrTransform] = useState('')

  // Amount sheet state
  const [showAmountSheet, setShowAmountSheet] = useState(false)
  const [showKeys, setShowKeys] = useState(false)

  const [copied, setCopied] = useState('')
  const [showScanner, setShowScanner] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(''), 1500)
    return () => clearTimeout(timer)
  }, [copied])
  const [lnQr, setLnQr] = useState<string>()
  const [qrAmount, setQrAmount] = useState('')
  const aliasSats = qrAmount === '' ? undefined : qrSats(qrAmount)
  const [aliasFormat, setAliasFormat] = useState<string>('SatsPath')
  const [ownerAlias, setOwnerAlias] = useState<string>()
  const [qrAlias, setQrAlias] = useState<string>()
  const [formatsOpen, setFormatsOpen] = useState(false)
  const [assetsOpen, setAssetsOpen] = useState(false)
  // Zero-balance account assets are not in the wallet prefetch. Ask once so they can join the picker.
  const accountMetadataAsked = useRef(new Set<string>())
  useEffect(() => {
    const assets = svcWallet?.assetManager
    if (!assets) return
    let stale = false
    for (const id of designatedAccountAssetIds(operatorInfo.network)) {
      if (!isVerifiedAsset(id) || assetMetadataCache.has(id) || accountMetadataAsked.current.has(id)) continue
      accountMetadataAsked.current.add(id)
      assets.getAssetDetails(id).then(
        (details) => {
          if (!stale && details) setCacheEntry(id, details)
        },
        (err: unknown) => consoleError(err, `error fetching metadata for ${id}`),
      )
    }
    return () => {
      stale = true
    }
  }, [assetMetadataCache, isVerifiedAsset, operatorInfo.network, setCacheEntry, svcWallet])

  const prefersReducedMotion = useReducedMotion()

  // Receive methods
  const { boardingAddr, offchainAddr, satoshis, assetId, addressError } = recvInfo
  const assetMeta = assetId ? assetMetadataCache.get(assetId) : undefined
  const isAssetReceive = assetId && assetId !== ''
  const hasError = Boolean(addressError)

  const [noPaymentMethods, setNoPaymentMethods] = useState(false)
  const [arkAddress, setArkAddress] = useState(offchainAddr)
  const [btcAddress, setBtcAddress] = useState(boardingAddr)
  const [bip21Uri, setBip21Uri] = useState('')

  // Fetch addresses on mount, and again once the Executor registration settles: until then the SDK may answer with
  // the wallet's own boarding address, which the Executor does not watch. The read waits (bounded) for it.
  useEffect(() => {
    if (!svcWallet) return
    const current = ownAddresses?.offchainAddr === offchainAddr && ownAddresses?.boardingAddr === boardingAddr
    // An Executor settle since the last read: read again in place, keeping the QR up.
    const settleOnly = current && ownAddresses?.settledCount !== executorSettledCount
    if (current && !settleOnly) return
    let stale = false
    if (!settleOnly) setAddressesLoaded(false)
    getDisplayAddresses(svcWallet, { settled: executorSettled })
      .then(({ displayOffchainAddr, boardingAddr }) => {
        if (stale) return
        if (!displayOffchainAddr) throw 'Unable to get offchain address'
        if (!boardingAddr) throw 'Unable to get boarding address'
        setAddresses({
          wallet: svcWallet,
          offchainAddr: displayOffchainAddr,
          boardingAddr,
          settledCount: executorSettledCount,
        })
        // Functional: a late settle must not wipe an amount or invoice entered while the read was running
        setRecvInfo((prev) => ({ ...prev, boardingAddr, offchainAddr: displayOffchainAddr, addressError: undefined }))
        setAddressesLoaded(true)
      })
      .catch((err) => {
        if (stale) return
        const error = extractError(err)
        consoleError(error, 'error getting addresses')
        setRecvInfo((prev) => ({ ...prev, addressError: error }))
        setAddressesLoaded(true)
      })
    return () => {
      stale = true
    }
  }, [svcWallet, offchainAddr, boardingAddr, executorSettled, executorSettledCount])

  // A pending Receive-screen claim must not leave a swap invoice taking the QR's lightning= from the LNURL.
  const { server: lnurlServer, publicAvailable, optedIn } = useLnurlServer(operatorInfo.network, wallet.pubkey)
  const lnurlConfigured = Boolean(lnurlServer)
  const lnurlRail = useLnurlRail({
    enabled: lnurlConfigured && !isAssetReceive,
    identity: svcWallet?.identity,
    // `getAddress()`: when it changes, the rail's refresh rebinds the handle to the new address
    arkadeAddress: ownAddresses?.offchainAddr,
    boardingAddress: ownAddresses?.boardingAddr,
    primary: config.lnurlPrimary,
    server: lnurlServer,
    network: operatorInfo.network,
    walletPubkey: wallet.pubkey,
  })
  const swapRailOn =
    !lnurlConfigured ||
    lnurlRail.status === 'failed' ||
    (lnurlRail.status === 'onboarding' && !lnurlRail.choices.includes('self'))
  const swapRail = useSwapRail(swapRailOn)
  const receiver = ownAddresses ? lnurlRail.receiver : undefined
  const lnurl = addressesCurrent ? (lnurlRail.lnurl ?? '') : ''
  const lightningAddress = addressesCurrent ? (receiver?.lightningAddress ?? '') : ''
  // The payment listener writes the paid amount into `satoshis`; re-quoting it would mint an invoice nobody pays.
  const requestedSats = recvInfo.received ? 0 : satoshis
  const lnurlRails = useLnurlRails(receiver, requestedSats, false, {
    arkade: ownAddresses?.offchainAddr ?? '',
    onchain: ownAddresses?.boardingAddr ?? '',
  })
  // A swap invoice left in the flow by an earlier visit isn't this rail's while the LNURL serves Lightning.
  const invoice = addressesCurrent
    ? (swapRailOn ? recvInfo.invoice : undefined) || lnurlRails.targets.lightning || ''
    : ''
  const generatingInvoice = swapRail.generatingInvoice || lnurlRails.generating

  // Not remembered: the sheet says to pick another format only when the payer's wallet asks for it.
  const [method, setMethod] = useState<ReceiveMethod>('lnaddress')
  const [tokenId, setTokenId] = useState<string>()
  // A rail picked before any amount was typed; it is quoted once the amount lands.
  const [pendingToken, setPendingToken] = useState<string>()
  const amountForTokens = Boolean(pendingToken)
  const tokenRails = useLnurlTokenRails(
    receiver,
    requestedSats,
    addressesCurrent && config.receiveViaTokens,
    method === 'token' ? tokenId : undefined,
  )
  const activeToken = tokenRails.rails.find((r) => r.id === tokenId)
  const {
    aliases: receiveAliases,
    managementCandidates = [],
    pending: aliasPending,
    issue: aliasIssue,
    pendingNames,
    retry: retryAlias,
    checkingDirectory,
  } = useReceiveAliases(
    addressesCurrent &&
      !isAssetReceive &&
      !satoshis &&
      method !== 'token' &&
      method !== 'lightning' &&
      method !== 'btc' &&
      vtxoTxsAllowed() &&
      ownAddresses?.settledCount === executorSettledCount
      ? ownAddresses?.offchainAddr
      : undefined,
    operatorInfo.network,
  )
  // Keep the payment link usable without briefly offering a different address to copy.
  const {
    address: unifiedAddress,
    checking: checkingLightning,
    verified: verifiedLightning,
  } = useAliasLightningAddress(
    receiveAliases,
    lnurlRail.status === 'ready' ? lnurl : '',
    checkingDirectory || aliasPending ? '' : lightningAddress,
  )
  const preparedOwners = usePrepareOwnerContacts(receiveAliases)
  const qrNames = [...new Set([...receiveAliases, ...managementCandidates])]
  const [primary, setPrimary] = useState<{ alias: string; wallet: typeof svcWallet; address: string; amount: string }>()
  const selected =
    primary &&
    primary.wallet === svcWallet &&
    primary.address === ownAddresses?.offchainAddr &&
    !isAssetReceive &&
    !satoshis &&
    method !== 'token'
      ? primary
      : undefined
  const isLightningAlias = !!unifiedAddress && receiveAliases.includes(unifiedAddress)
  const activeAlias = qrAlias ?? selected?.alias ?? (isLightningAlias ? unifiedAddress : undefined)
  // A relay can see the requested alias. Consent is limited to this wallet and Receive visit.
  const [qrConsent, setQrConsent] = useState<{
    wallet: typeof svcWallet
    pubkey: typeof wallet.pubkey
    aliases: string[]
    attempt: number
  }>()
  const consentCurrent = qrConsent && qrConsent.wallet === svcWallet && qrConsent.pubkey === wallet.pubkey
  const approved = activeAlias && consentCurrent && qrConsent.aliases.includes(activeAlias)
  const qrCheck = useAliasQr(
    approved && qrNames.includes(activeAlias) ? activeAlias : undefined,
    ownAddresses?.offchainAddr,
    operatorInfo.network,
    svcWallet,
    wallet.pubkey,
    ownAddresses?.boardingAddr,
    qrConsent?.attempt,
  )
  const published = qrCheck?.state
  const qrReady =
    !!published &&
    published.alias === activeAlias &&
    !!qrCheck?.author &&
    (!published.rails.onchain || utxoTxsAllowed()) &&
    (!published.rails.ark || receiveAliases.includes(published.alias))
  const verifyAction =
    activeAlias && qrNames.includes(activeAlias) && (!approved || (qrCheck && !qrReady)) ? (
      <div className='mx-auto flex w-full max-w-72 flex-col gap-2 text-center'>
        <span className='font-mono text-sm font-semibold wrap-anywhere'>{activeAlias}</span>
        <p className='text-xs leading-relaxed text-[var(--sp-muted)]'>{t('satspath.qrNotice')}</p>
        <Button
          label={t('satspath.qrVerify')}
          onClick={() =>
            setQrConsent({
              wallet: svcWallet,
              pubkey: wallet.pubkey,
              aliases: [...new Set([...(consentCurrent ? qrConsent.aliases : []), activeAlias])],
              attempt: (qrConsent?.attempt ?? 0) + 1,
            })
          }
        />
      </div>
    ) : null
  const qrRails = published
    ? [
        published.rails.ark && 'Arkade',
        published.rails.lightning && (published.lightningAddress || 'Lightning'),
        published.rails.onchain && 'Bitcoin',
      ]
        .filter(Boolean)
        .join(' · ')
    : ''
  useEffect(() => {
    setAliasFormat('SatsPath')
  }, [qrAlias, qrAmount])
  const requests: Record<string, string | undefined> =
    qrReady && published && ownAddresses && aliasSats !== null
      ? {
          SatsPath: satspathQrPrefix + published.alias + (aliasSats ? '?sats=' + aliasSats : ''),
          ...aliasRequests(published, ownAddresses.offchainAddr, ownAddresses.boardingAddr, aliasSats),
        }
      : {}
  const preview = requests[aliasFormat]
  const applyAlias = () => {
    if (!qrReady || !qrAlias || aliasSats === null || !ownAddresses) return
    setPrimary({ alias: qrAlias, wallet: svcWallet, address: ownAddresses.offchainAddr, amount: qrAmount })
    setMethod('full')
    setQrAlias(undefined)
  }
  useEffect(() => {
    setQrAlias(undefined)
    setPrimary(undefined)
  }, [svcWallet, ownAddresses?.offchainAddr, operatorInfo.network, isAssetReceive, satoshis])
  useEffect(() => {
    const name = recvInfo.requestedAlias
    if (!name || !receiveAliases.includes(name) || !addressesCurrent) return
    setQrAlias(name)
    setRecvInfo((prev) => ({ ...prev, requestedAlias: undefined }))
  }, [recvInfo.requestedAlias, receiveAliases, addressesCurrent, setRecvInfo])
  const selectQrAlias = (name: string | undefined) => {
    if (recvInfo.requestedAlias) setRecvInfo((prev) => ({ ...prev, requestedAlias: undefined }))
    setQrAlias(name)
  }
  const unifiedReady =
    !isLightningAlias ||
    (qrReady && published?.alias === unifiedAddress && published.rails.lightning && !published.lightningAddress)
  const inputs: ReceiveInputs = {
    ark: addressesCurrent ? arkAddress : '',
    btc: addressesCurrent ? btcAddress : '',
    invoice,
    lnurl,
    lightningAddress: unifiedAddress,
    sats: satoshis,
    quote: tokenRails.quote,
    tokensOffered:
      addressesCurrent &&
      lnurlConfigured &&
      config.receiveViaTokens &&
      (satoshis ? tokenRails.rails : tokenRails.options).length > 0,
  }
  const methods = receiveMethods(inputs)
  // A method with nothing to put in the QR (its invoice failed, its token left the amount's bounds) shows Any wallet;
  // a token's quote error keeps the token, which says why.
  const holdsQr =
    method === 'token' ? Boolean(activeToken) : generatingInvoice || Boolean(receiveTarget(method, inputs))
  const shown: ReceiveMethod =
    methods.includes(method) && holdsQr ? method : methods[0] === 'lnaddress' ? 'lnaddress' : 'full'
  // The bare Arkade address would drop assetid= and have the payer send BTC, so the asset QR is always its link.
  const waitingForAlias = !selected && shown === 'lnaddress' && !unifiedReady
  const target = selected
    ? qrReady && activeAlias === selected.alias
      ? {
          kind: 'lnaddress' as const,
          copy: selected.alias,
          qr: satspathQrPrefix + selected.alias + (selected.amount ? '?sats=' + selected.amount : ''),
        }
      : undefined
    : isAssetReceive
      ? bip21Uri
        ? { qr: bip21Uri, copy: bip21Uri, kind: 'bip21' as const }
        : undefined
      : waitingForAlias
        ? undefined
        : receiveTarget(shown, inputs)
  const aliasQr = !!selected || (shown === 'lnaddress' && target?.kind === 'lnaddress' && isLightningAlias)
  const qrCodeValue = !addressesCurrent
    ? ''
    : selected
      ? (target?.qr ?? '')
      : aliasQr
        ? satspathQrPrefix + unifiedAddress
        : (target?.qr ?? '')
  const canShowLnQr =
    !selected && addressesCurrent && !isAssetReceive && !satoshis && Boolean(unifiedAddress) && unifiedReady
  useEffect(() => {
    if (!canShowLnQr || lnQr !== unifiedAddress) setLnQr(undefined)
  }, [canShowLnQr, lnQr, unifiedAddress])
  const generating = shown === 'token' ? tokenRails.quoting : generatingInvoice
  const createBip21 = (): { ark: string; btc: string; bip21: string } => {
    const ark = vtxoTxsAllowed() ? ownAddresses?.offchainAddr || '' : ''
    const btc = utxoTxsAllowed() ? ownAddresses?.boardingAddr || '' : ''
    const bip21 = isAssetReceive
      ? encodeBip21Asset(ark, assetId, assetAmount, assetMeta?.metadata?.decimals)
      : encodeBip21(btc, ark, invoice, satoshis, lnurl)

    return { ark, btc, bip21 }
  }

  // Build BIP21 URI
  useEffect(() => {
    if (!addressesLoaded) return

    const { ark, btc, bip21 } = createBip21()

    setNoPaymentMethods(!ark && !btc && !isAssetReceive)
    setArkAddress(ark)
    setBtcAddress(btc)
    setBip21Uri(bip21)
    // assetId, not just isAssetReceive: switching one asset for another must re-link the QR to the new one.
  }, [
    assetAmount,
    addressesLoaded,
    isAssetReceive,
    assetId,
    assetMeta?.metadata?.decimals,
    ownAddresses,
    recvInfo.satoshis,
    invoice,
    lnurl,
  ])

  // Payment listener
  useEffect(() => {
    if (!svcWallet) return

    const listenForPayments = (event: MessageEvent) => {
      let sats = 0
      let receivedAssets: Asset[] = []

      if (event.data && event.data.type === 'VTXO_UPDATE') {
        const newVtxos = event.data.payload?.newVtxos
        if (Array.isArray(newVtxos)) {
          sats = (newVtxos as ExtendedVirtualCoin[]).reduce((acc, v) => acc + v.value, 0)
          for (const v of newVtxos as ExtendedVirtualCoin[]) {
            receivedAssets.push(...(v.assets ?? []))
          }
        } else {
          consoleError('VTXO_UPDATE message has unexpected payload shape:', event.data.payload)
        }
      }

      receivedAssets = receivedAssets.reduce((acc, v) => {
        const existing = acc.find((a: Asset) => a.assetId === v.assetId)
        if (existing) {
          existing.amount += v.amount
        } else {
          acc.push(v)
        }
        return acc
      }, [] as Asset[])

      if (event.data && event.data.type === 'UTXO_UPDATE') {
        const coins = event.data.payload?.coins
        if (Array.isArray(coins)) {
          sats = (coins as Coin[]).reduce((acc, v) => acc + v.value, 0)
        } else {
          consoleError('UTXO_UPDATE message has unexpected payload shape:', event.data.payload)
        }
      }

      if (sats || receivedAssets.length > 0) {
        setRecvInfo((prev) => ({ ...prev, received: true, satoshis: sats, receivedAssets }))
        if (!isAssetReceive) notifyPaymentReceived(sats)
        navigate(Pages.ReceiveSuccess)
      }
    }

    navigator.serviceWorker.addEventListener('message', listenForPayments)
    return () => navigator.serviceWorker.removeEventListener('message', listenForPayments)
    // The asset pill switches what this screen receives without remounting it.
  }, [svcWallet, isAssetReceive])

  // Handlers
  const handleShare = () => {
    if (generating) return
    setSharing(true)
    shareData(data)
      .catch(consoleError)
      .finally(() => setSharing(false))
  }

  const handleCopy = async (value: string) => {
    if (generating) return
    if (!prefersReducedMotion) hapticSubtle()
    const copied = await copyToClipboard(value)
    if (copied) setCopied(value)
  }

  const handleAmountConfirm = (value = amountTextValue, inputMode?: KeyboardInputMode) => {
    setShowKeys(false)
    setShowAmountSheet(false)
    if (assetMeta) {
      const decimals = assetMeta.metadata?.decimals
      const cents = unitsToAtomic(value, decimals)
      return setAssetAmount(cents)
    } else {
      const num = Number(value)
      if (Number.isNaN(num) || !Number.isFinite(num)) throw new Error('Invalid amount')
      const shouldConvertFromFiat = inputMode === 'fiat'
      const shouldConvertToSats = inputMode === 'btc' || (!useFiat && config.unit === Unit.BTC)
      const keypadSats = shouldConvertFromFiat ? fromFiat(num) : shouldConvertToSats ? toSatoshis(num) : num
      const sats = inputMode
        ? keypadSats
        : value === amountTextValue
          ? sheetSats
          : satsFromEntry(num, fiatEntry, config.unit, fromFiat)
      if (sats === satoshis) setRecvInfo({ ...recvInfo, satoshis: sats })
      // The negotiated invoice is for the old amount, and the negotiate effect
      // refuses to renegotiate while one exists — so leaving it in place would
      // keep showing an invoice for a number the user just changed. The
      // superseded swap stays monitored until it settles or its window shuts;
      // what must stop is presenting its invoice.
      else setRecvInfo({ ...recvInfo, satoshis: sats, invoice: undefined, pendingLnReceive: undefined })
      // Dropped here, not in an effect, so no render pairs the new amount with the old pick and orders a quote.
      if (method === 'token' && !tokenRails.offers(sats, tokenId)) {
        setMethod('lnaddress')
        setTokenId(undefined)
      }
      if (pendingToken) {
        setPendingToken(undefined)
        if (sats > 0 && tokenRails.offers(sats, pendingToken)) {
          setTokenId(pendingToken)
          setPrimary(undefined)
          setMethod('token')
        } else if (sats > 0) setFormatsOpen(true)
      }
    }
  }

  const handleSheetAmountChange = (value: string) => {
    setAmountTextValue(value)
    if (!assetMeta) setSheetSats(satsFromEntry(Number(value), fiatEntry, config.unit, fromFiat))
  }

  const handleEntryModeChange = (mode: InputAmountMode) => {
    setEntryMode(mode)
    if (!sheetSats) return
    setAmountTextValue(textOf(sheetSats, mode === 'fiat' && useFiat && currencyConversionUseful))
  }

  const handleAmountClear = () => {
    handleAmountConfirm('0')
    setAmountTextValue('')
    setSheetSats(0)
  }

  const openAmountEntry = () => (isMobileBrowser ? setShowKeys(true) : setShowAmountSheet(true))

  const closeAmountEntry = () => {
    setShowKeys(false)
    setShowAmountSheet(false)
    setPendingToken(undefined)
  }

  const pickFormat = (id: string) => {
    setFormatsOpen(false)
    if (id !== 'full') setPrimary(undefined)
    setMethod(id as ReceiveMethod)
    setTokenId(undefined)
  }

  // A stablecoin is quoted for an exact amount, so without one the row asks for it first.
  const pickToken = (id: string) => {
    setPrimary(undefined)
    setFormatsOpen(false)
    if (!satoshis) {
      setPendingToken(id)
      openAmountEntry()
      return
    }
    setTokenId(id)
    setMethod('token')
  }

  // The screen stays mounted, so an amount, format or token typed for the last asset must not carry over.
  const switchAsset = (id: string) => {
    setAssetsOpen(false)
    if (id === (assetId ?? '')) return
    setAssetAmount(BigInt(0))
    setAmountTextValue('')
    setSheetSats(0)
    setMethod('lnaddress')
    setTokenId(undefined)
    setRecvInfo((prev) => ({
      ...emptyRecvInfo,
      boardingAddr: prev.boardingAddr,
      offchainAddr: prev.offchainAddr,
      ...(id ? { assetId: id } : {}),
    }))
  }

  const assetPresentation = walletAssetPresentationForId(
    operatorInfo.network,
    assetId,
    isRegistered,
    assetMeta?.metadata,
    '',
  )
  const assetOption: AssetOption = {
    assetId: assetId ?? '',
    name: assetPresentation.name,
    ticker: assetPresentation.ticker,
    balance: BigInt(0),
    decimals: assetMeta?.metadata?.decimals ?? 0,
    icon: assetPresentation.icon,
    trusted: Boolean(assetId && isRegistered(assetId)),
  }

  const quoteExpired = shown === 'token' && tokenRails.expired
  const data = { title: t('wallet.receive'), text: qrCodeValue }
  const shareDisabled =
    !addressesCurrent ||
    !canBrowserShareData(data) ||
    sharing ||
    hasError ||
    noPaymentMethods ||
    generating ||
    quoteExpired ||
    (shown === 'token' && !tokenRails.quote)
  const copyValue = selected ? qrCodeValue : addressesCurrent ? (target?.copy ?? '') : ''
  const copyDisabled = hasError || !addressesCurrent || !copyValue || generating || quoteExpired || noPaymentMethods

  // Whether an amount is currently requested. Keyed off assetMeta to match how
  // handleAmountConfirm/handleAmountClear decide between asset units and sats.
  const hasAmount = assetMeta ? assetAmount > BigInt(0) : satoshis > 0
  const prettySats = (sats: number) =>
    useFiat && currencyConversionUseful
      ? prettyFiatAmount(toFiat(sats), config.currency, { bitcoinUnit: config.unit })
      : prettyAmount(sats)
  const amountHeadline = !hasAmount
    ? ''
    : assetMeta
      ? `${atomicToUnits(assetAmount, assetOption.decimals)} ${assetPresentation.ticker}`
      : prettySats(satoshis)

  // Mobile keyboard — bypass sheet on save, go straight to QR
  if (showKeys) {
    return (
      <Keyboard
        hideBalance
        asset={assetOption}
        back={closeAmountEntry}
        initialValue={assetAmount || satoshis}
        onClear={hasAmount ? handleAmountClear : undefined}
        title={amountForTokens ? t('receive.setAmountFirst') : undefined}
        subtitle={amountForTokens ? t('receive.setAmountFirstSub') : undefined}
        onSave={(value: string, inputMode: KeyboardInputMode) => {
          setShowKeys(false)
          setShowAmountSheet(false)
          handleAmountConfirm(value, inputMode)
        }}
      />
    )
  }

  const amountLabel = hasAmount ? t('receive.editAmount') : t('receive.addAmount')
  const unitLabel = assetMeta ? assetPresentation.ticker : 'sats'

  if (showScanner)
    return (
      <Scanner
        label={t('receive.claimVoucher')}
        close={() => setShowScanner(false)}
        onData={(data) => {
          try {
            pendingCashToken.current = decodeCashInput(data).toString()
            setShowScanner(false)
            navigate(Pages.CashClaim)
          } catch (error) {
            consoleError(error, 'receive voucher scan')
          }
        }}
        onError={(error) => consoleError(error, 'receive voucher scanner')}
      />
    )

  const invoiceMinutes = (() => {
    if (!satoshis || !invoice) return 0
    try {
      return Math.floor((decodeInvoice(invoice).expiresAt * 1000 - Date.now()) / 60_000)
    } catch {
      return 0
    }
  })()
  const formatInfo: Record<Exclude<ReceiveMethod, 'token'>, Omit<FormatRow, 'id'>> = {
    full: {
      icon: <ScanLine size={18} strokeWidth={1.65} aria-hidden='true' />,
      title: selected ? t('satspath.qrTitle') : t('receive.anyWallet'),
      subtitle: selected ? selected.alias : t('receive.anyWalletSub'),
    },
    lnaddress: {
      icon: isLightningAlias ? <BrandMark size={24} /> : lightningMark('size-6'),
      title: isLightningAlias ? t('alias.lightningAlias') : t('receive.unifiedAddress'),
      subtitle: isLightningAlias ? undefined : t('receive.lnAddressSub'),
    },
    lightning: satoshis
      ? {
          icon: lightningMark('size-6'),
          title: t('receive.lightningInvoice'),
          subtitle:
            invoiceMinutes > 0
              ? t('receive.invoiceExpires', { amount: amountHeadline, minutes: invoiceMinutes })
              : t('receive.invoiceFor', { amount: amountHeadline }),
        }
      : {
          icon: lightningMark('size-6'),
          title: t('receive.methodLightning'),
          subtitle: t('receive.hintLnAddress'),
        },
    ark: {
      icon: arkadeMark('size-6'),
      title: t('receive.arkadeAddress'),
      subtitle: t('receive.arkadeSub'),
    },
    btc: {
      icon: (
        <span className='flex size-6 [&>svg]:size-full'>
          <TokenLogo ticker='BTC' />
        </span>
      ),
      title: t('receive.bitcoinAddress'),
      subtitle: t('receive.bitcoinSub'),
    },
  }
  const formatRows: FormatRow[] = methods.flatMap((m, i) =>
    m === 'token' ? [] : [{ id: m, ...formatInfo[m], ...(i ? {} : { badge: t('receive.defaultFormat') }) }],
  )
  const usd = toFiatAmount(satoshis, Currencies.USD)
  const tokenRows: FormatRow[] = !inputs.tokensOffered
    ? []
    : (satoshis ? tokenRails.rails : tokenRails.options).map((r) => ({
        id: r.id,
        icon: <span className='flex size-7'>{railLogo(r, 'var(--background-color)')}</span>,
        title: t('receive.methodToken', { unit: r.unit.code, chain: r.chain }),
        // The wallet's own price, so every row reads the same and the provider's spread shows in the quote.
        subtitle: !satoshis
          ? t('receive.setAmountFirst')
          : isUsdStablecoin(r.unit.code) && usd > 0
            ? t('receive.tokenAbout', { amount: prettyNumber(usd, 2, true, 2), unit: r.unit.code })
            : t('receive.tokenVia', { provider: r.provider }),
      }))

  const copyLabel = target
    ? {
        bip21: t('receive.partLink'),
        lnaddress: aliasQr ? t('alias.lightningAlias') : t('settings.lightningAddress'),
        lnurl: t('receive.partLnurl'),
        invoice: t('receive.lightningInvoice'),
        ark: t('receive.arkadeAddress'),
        btc: t('receive.bitcoinAddress'),
        token: activeToken
          ? t('receive.tokenDepositAddress', { token: `${activeToken.unit.code} (${activeToken.chain})` })
          : '',
      }[target.kind]
    : ''
  const caption = waitingForAlias
    ? !approved
      ? ''
      : t(qrCheck ? 'satspath.qrMismatch' : 'satspath.qrChecking')
    : selected
      ? target
        ? [qrRails, selected.amount && selected.amount + ' sats'].filter(Boolean).join(' · ')
        : qrCheck || !qrNames.includes(selected.alias)
          ? t('satspath.qrMismatch')
          : t('satspath.qrChecking')
      : isAssetReceive
        ? t('receive.arkadeSub')
        : {
            full: (satoshis ? invoice : lnurl) ? t('receive.anyWalletHint') : t('receive.bitcoinWalletHint'),
            lnaddress: aliasQr ? qrRails : t('receive.anyWalletHint'),
            lightning: satoshis ? t('receive.lnInvoiceHint') : t('receive.hintLnAddress'),
            ark: t('receive.arkadeSub'),
            btc: t('receive.bitcoinSub'),
            token: '',
          }[shown]
  // Where a Lightning wallet can pay, the fee follows the caption on the same line.
  const feeNote =
    !selected && lnurlRails.lightningFee && lnurlRails.lightningFee > 0 && (shown === 'lightning' || shown === 'full')
      ? t('receive.lightningDepositFee', { fee: prettySats(lnurlRails.lightningFee) })
      : ''
  // Only a registered asset gets an official logo: a self-reported ticker could claim any.
  const assetRow = (id: string): FormatRow => {
    const p = id
      ? walletAssetPresentationForId(operatorInfo.network, id, isRegistered, assetMetadataCache.get(id)?.metadata, '')
      : { name: t('send.bitcoin'), ticker: 'BTC' }
    const logo = !id ? 'BTC' : isRegistered(id) ? tokenLogoTickerForTicker(p.ticker) : undefined
    return {
      id,
      title: p.name || p.ticker,
      subtitle: p.ticker,
      icon: (
        <span className='flex size-7 shrink-0 [&>svg]:size-full'>
          {logo ? <TokenLogo ticker={logo} /> : <AssetAvatar name={p.name} ticker={p.ticker} size={28} />}
        </span>
      ),
    }
  }
  // Opened from its detail screen, an asset is listed even with no balance. A held one waits for its metadata:
  // without decimals an amount typed here would be read as sats. Account assets (USD, BRL) wait the same way.
  const known = (id: string) => typeof assetMetadataCache.get(id)?.metadata?.decimals === 'number'
  const held = assetBalances
    .filter((a) => a.amount > 0 && known(a.assetId) && isVerifiedAsset(a.assetId))
    .map((a) => a.assetId)
  const accounts = designatedAccountAssetIds(operatorInfo.network).filter((id) => isVerifiedAsset(id) && known(id))
  const assetIds = new Set([assetId ?? '', ...held, ...accounts])
  const assetRows = ['', ...[...assetIds].filter(Boolean)].map(assetRow)
  const current = assetRows.find((r) => r.id === (assetId ?? '')) ?? assetRows[0]
  const pill = (
    <>
      {current.icon}
      <span className='truncate'>{current.title}</span>
      {assetRows.length > 1 ? (
        <ChevronDown size={15} strokeWidth={1.75} className='shrink-0' aria-hidden='true' />
      ) : null}
    </>
  )
  const pillClass = 'sp-receive-asset'
  const showingQr = addressesCurrent && !hasError && !noPaymentMethods && Boolean(bip21Uri)
  const qrActions: FormatAction[] = []
  if (showingQr && !generating && canShowLnQr) {
    qrActions.push({
      id: 'receive-lightning-qr',
      icon: lightningMark('size-6'),
      title: `${t('settings.lightningAddress')} · QR`,
      onClick: () => setLnQr(unifiedAddress),
    })
  }
  if (showingQr && !generating && qrNames.length) {
    qrActions.push({
      id: 'receive-satspath-qr',
      icon: <BrandMark size={24} />,
      title: t('satspath.qrTitle'),
      onClick: () => {
        setQrAmount(selected?.amount ?? '')
        selectQrAlias(
          selected && qrNames.includes(selected.alias)
            ? selected.alias
            : isLightningAlias
              ? unifiedAddress
              : qrNames[0],
        )
      },
    })
  }
  const canIssueOwner = showingQr && !generating && operatorInfo.network === 'bitcoin' && !!receiveAliases.length
  if (canIssueOwner && issueOwnerContact) {
    qrActions.push({
      id: 'receive-identity-qr',
      icon: <ShieldCheck size={24} />,
      title: t('satspath.ownerQr'),
      onClick: () => setOwnerAlias(receiveAliases[0]),
    })
  }
  const qrLogo = isAssetReceive
    ? undefined
    : shown === 'token' && activeToken
      ? railLogo(activeToken, '#ffffff')
      : target?.kind === 'ark'
        ? arkadeMark('size-full')
        : target?.kind === 'lnaddress' || target?.kind === 'invoice' || target?.kind === 'lnurl'
          ? lightningMark('size-full')
          : undefined

  return (
    <>
      <div className='sp-receive-topbar'>
        <button
          type='button'
          onClick={() => navigate(Pages.Wallet)}
          aria-label={t('common.back')}
          data-testid='header-back-btn'
          className='sp-receive-close'
        >
          <X size={18} strokeWidth={1.75} aria-hidden='true' />
        </button>
        {assetRows.length > 1 ? (
          <button
            type='button'
            onClick={() => setAssetsOpen(true)}
            aria-haspopup='dialog'
            data-testid='receive-asset-pill'
            className={pillClass}
          >
            {pill}
          </button>
        ) : (
          <span className={pillClass} data-testid='receive-asset-pill'>
            {pill}
          </span>
        )}
      </div>
      <Content noFade>
        <Padded>
          <FlexCol gap='0.75rem' centered>
            {hasError ? (
              <ErrorMessage error text={t('receive.failedToGetAddress', { error: addressError ?? '' })} />
            ) : !addressesCurrent || (!bip21Uri && !noPaymentMethods) ? (
              <LoadingLogo text={t('common.loading')} />
            ) : noPaymentMethods ? (
              <p>{t('receive.noPaymentMethods')}</p>
            ) : (
              <>
                {amountHeadline ? (
                  <p className='text-heading-xl font-semibold' data-testid='receive-amount'>
                    {amountHeadline}
                  </p>
                ) : null}
                <SwapRailStatus rail={swapRail} />
                {/* Only where Lightning is in play: a stablecoin, Arkade or Bitcoin code never carried the invoice. */}
                {lnurlRails.errors.lightning && (shown === 'full' || shown === 'lightning') ? (
                  <TextSecondary>
                    {t('receive.noInvoiceForAmount', { error: lnurlRails.errors.lightning })}
                  </TextSecondary>
                ) : null}
                <div
                  className='sp-receive-qr-stage receive-invoice-stage w-full max-w-85 grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)] overflow-hidden aspect-square'
                  data-generating={generating}
                >
                  <div
                    className='receive-invoice-loading flex flex-col items-center justify-center gap-2 p-4 text-center'
                    aria-hidden={!generating}
                  >
                    <div className='sp-receive-loader' aria-hidden='true'>
                      <span className='sp-receive-loader__bar' />
                    </div>
                    <div role='status' aria-live='polite'>
                      <Text medium wrap>
                        {shown === 'token' ? t('receive.gettingQuote') : t('receive.generatingInvoice')}
                      </Text>
                    </div>
                    <Text small color='neutral-500' wrap>
                      {generating
                        ? t('receive.requestingAmount', { amount: prettyNumber(satoshis, 0), unit: unitLabel })
                        : '\u00a0'}
                    </Text>
                  </div>
                  {quoteExpired ? (
                    <div className='receive-invoice-expired flex flex-col items-center justify-center gap-2 p-4 text-center'>
                      <Text bold>{t('receive.quoteExpired')}</Text>
                      <TextSecondary centered>{t('receive.quoteExpiredSub')}</TextSecondary>
                      <Button
                        label={t('receive.getNewQuote')}
                        onClick={tokenRails.regenerate}
                        disabled={tokenRails.quoting}
                      />
                    </div>
                  ) : shown === 'token' && tokenRails.error ? (
                    <div className='receive-invoice-expired flex flex-col items-center justify-center gap-2 p-4 text-center'>
                      <TextSecondary centered>{t('receive.noTokenQuote', { error: tokenRails.error })}</TextSecondary>
                      <Button label={t('receive.getNewQuote')} onClick={tokenRails.regenerate} />
                    </div>
                  ) : waitingForAlias || (selected && !target) ? (
                    <div role='status' className='flex aspect-square flex-col items-center justify-center gap-3'>
                      <BrandMark size={40} />
                      {!qrAlias && verifyAction}
                    </div>
                  ) : (
                    <button
                      type='button'
                      className='receive-invoice-qr focusable'
                      disabled={generating || !qrCodeValue}
                      aria-hidden={generating}
                      onClick={() => handleCopy(qrCodeValue)}
                      onPointerDown={() => setQrTransform(prefersReducedMotion ? '' : 'scale(0.97)')}
                      onPointerUp={() => setQrTransform('')}
                      onPointerLeave={() => setQrTransform('')}
                      onPointerCancel={() => setQrTransform('')}
                      aria-label={t('receive.copyQrCode')}
                      data-testid='receive-qr'
                      style={{
                        padding: 0,
                        width: '100%',
                        border: 'none',
                        display: 'block',
                        cursor: generating ? 'default' : 'pointer',
                        WebkitTapHighlightColor: 'transparent',
                        touchAction: 'manipulation',
                      }}
                    >
                      <div
                        style={{
                          transform: qrTransform,
                          transition: prefersReducedMotion
                            ? 'none'
                            : `transform 240ms cubic-bezier(${EASE_OUT_QUINT.join(',')})`,
                        }}
                      >
                        <QrCode
                          key={qrCodeValue}
                          value={qrCodeValue}
                          plain={aliasQr}
                          logo={aliasQr ? undefined : qrLogo}
                        />
                      </div>
                    </button>
                  )}
                </div>
                <div
                  className='flex min-h-10 w-full max-w-85 flex-col items-center gap-2'
                  aria-hidden={generating}
                  style={{ visibility: generating ? 'hidden' : 'visible' }}
                >
                  {target && copyValue && !generating ? (
                    <div className='sp-receive-address-bar w-full'>
                      {target.kind === 'lnaddress' ? (
                        <button
                          type='button'
                          className='min-h-11 min-w-0 flex-1 text-left wrap-anywhere'
                          data-testid='receive-lightning-address'
                          onClick={() => handleCopy(selected?.alias ?? copyValue)}
                          disabled={copyDisabled}
                        >
                          <span className='block text-xs text-muted-foreground'>{copyLabel}</span>
                          <span className='block font-mono text-sm font-medium text-foreground'>
                            {selected?.alias ?? copyValue}
                          </span>
                        </button>
                      ) : (
                        <div className='min-w-0 flex-1 text-left'>
                          <span className='block text-xs text-muted-foreground'>{copyLabel}</span>
                          <span className='block truncate font-mono text-xs text-foreground'>
                            {prettyLongText(copyValue, 12)}
                          </span>
                        </div>
                      )}
                      <CopyButton
                        label={
                          selected
                            ? t('ownAlias.copyRequest')
                            : aliasQr
                              ? t('alias.copyReceiveAlias')
                              : t('receive.copyAria', { title: copyLabel })
                        }
                        testId={`${target.kind}-address-copy`}
                        done={copied === copyValue}
                        onClick={() => handleCopy(copyValue)}
                        disabled={copyDisabled}
                      />
                      <ShareButton
                        label={t('receive.share')}
                        testId={`${target.kind}-address-share`}
                        onClick={handleShare}
                        disabled={shareDisabled}
                      />
                    </div>
                  ) : null}
                  {shown === 'token' && activeToken && tokenRails.quote ? (
                    <TokenQuoteNote rail={activeToken} quote={tokenRails.quote} copied={copied} onCopy={handleCopy} />
                  ) : caption ? (
                    <Text small color='neutral-500' wrap centered>
                      {feeNote ? `${caption}. ${feeNote}` : caption}
                    </Text>
                  ) : null}
                </div>
              </>
            )}
            {showingQr && !generating && (aliasPending || pendingNames?.length) ? (
              <div role='status' className='max-w-85 px-3 text-center text-xs text-muted-foreground'>
                {pendingNames?.map((name) => (
                  <p key={name} className='font-mono break-all'>
                    {name}
                  </p>
                ))}
                <p>
                  {aliasIssue ? t('alias.receiveAliasFailure', { code: aliasIssue }) : t('alias.receiveAliasPending')}
                </p>
                <button type='button' className='min-h-10 font-medium text-foreground underline' onClick={retryAlias}>
                  {t('common.tryAgain')}
                </button>
              </div>
            ) : null}
            {/* An Ark proof alone does not authorize sharing the alias for Lightning. */}
            {showingQr && !selected && !generating && shown === 'ark' && lnurlConfigured
              ? receiveAliases
                  .filter((name) => !verifiedLightning.includes(name) && name !== copyValue)
                  .map((name) => (
                    <div
                      key={name}
                      className='w-full max-w-85 rounded-xl border border-border px-3 py-2'
                      data-testid='receive-ark-only'
                    >
                      <p className='text-xs text-muted-foreground'>{t('alias.arkVerifiedOnly')}</p>
                      <p className='font-mono text-xs font-semibold wrap-anywhere'>{name}</p>
                    </div>
                  ))
              : null}
            {showingQr && !selected && !generating && (shown === 'ark' || shown === 'full' || shown === 'lnaddress')
              ? receiveAliases
                  .filter(
                    (alias) =>
                      alias !== copyValue &&
                      (verifiedLightning.includes(alias) || (!lnurlConfigured && shown === 'ark')),
                  )
                  .map((alias) => (
                    <div key={alias} data-testid='receive-satspath-alias' className='w-full max-w-85'>
                      <button
                        type='button'
                        className='flex min-h-12 w-full touch-manipulation items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2 text-left'
                        aria-label={t('alias.copyReceiveAlias') + ' · ' + alias}
                        data-testid='receive-alias-copy'
                        onClick={() => handleCopy(alias)}
                      >
                        <span className='min-w-0'>
                          <span className='block text-xs font-medium text-muted-foreground'>
                            {verifiedLightning.includes(alias) ? t('alias.lightningAlias') : 'SatsPath · Arkade'}
                          </span>
                          <span className='block font-mono text-xs font-semibold wrap-anywhere'>{alias}</span>
                        </span>
                        <span className='flex shrink-0 flex-col items-center gap-1 text-xs font-medium'>
                          {copied === alias ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />}
                          {copied === alias ? t('common.copied') : t('alias.copyAlias')}
                        </span>
                      </button>
                    </div>
                  ))
              : null}
            {showingQr &&
            !isAssetReceive &&
            !satoshis &&
            shown !== 'token' &&
            publicAvailable &&
            !optedIn &&
            wallet.pubkey ? (
              <div className='w-full max-w-85'>
                <EnableLightning network={operatorInfo.network} pubkey={wallet.pubkey} />
              </div>
            ) : null}
            {showingQr &&
            !isAssetReceive &&
            !satoshis &&
            !selected &&
            optedIn &&
            (lnurlRail.status === 'loading' ||
              (receiveAliases.length > 0 && lnurlRail.status === 'ready' && !isLightningAlias)) ? (
              <p role='status' className='max-w-85 text-center text-xs text-muted-foreground'>
                {lnurlRail.status === 'loading' || checkingLightning
                  ? t('alias.checkingLightning')
                  : t('alias.lightningUnverified')}
              </p>
            ) : null}
            {showingQr && !selected && !isLightningAlias ? <LnurlRailPanel rail={lnurlRail} /> : null}
            {/* In the flow, not a fixed footer: pinned, it covered the buttons on short phones. */}
            {showingQr && !isAssetReceive ? <FormatsCard onClick={() => setFormatsOpen(true)} /> : null}
          </FlexCol>
          <ReceiveFormats
            open={formatsOpen}
            onClose={() => setFormatsOpen(false)}
            formats={formatRows}
            active={shown}
            onPick={pickFormat}
            actions={qrActions}
            tokens={tokenRows}
            onPickToken={pickToken}
          />
          <ReceiveFormats
            open={assetsOpen}
            onClose={() => setAssetsOpen(false)}
            title={t('swap.chooseAssetToReceive')}
            formats={assetRows}
            active={current.id}
            onPick={switchAsset}
          />
        </Padded>
      </Content>
      <ButtonsOnBottom>
        <FlexRow gap='0.75rem'>
          <Button
            label={amountLabel}
            onClick={
              selected
                ? () => {
                    setQrAmount(selected.amount)
                    selectQrAlias(selected.alias)
                  }
                : hasAmount
                  ? openAmountEntry
                  : () => setShowAmountSheet(true)
            }
            secondary
          />
          <Button label={t('receive.claimVoucher')} onClick={() => navigate(Pages.CashClaim)} secondary />
        </FlexRow>
      </ButtonsOnBottom>

      {lnQr && lnQr === unifiedAddress && canShowLnQr && showingQr && !generating ? (
        <SheetModal isOpen ariaLabel={t('settings.lightningAddress')} onClose={() => setLnQr(undefined)}>
          <div className='sp-sheet text-center' data-vaul-no-drag>
            <h2 className='sp-sheet-title'>{t('settings.lightningAddress')}</h2>
            <div className='mx-auto w-full max-w-72' data-testid='lightning-qr-image'>
              <QrCode plain value={lnQr} logo={lightningMark('size-full')} />
            </div>
            <button
              type='button'
              className='flex min-h-11 items-center justify-center gap-2 font-mono wrap-anywhere'
              onClick={() => handleCopy(lnQr)}
            >
              {lnQr}
              {copied === lnQr ? <Check size={16} className='shrink-0' /> : <Copy size={16} className='shrink-0' />}
            </button>
            <Button label={t('common.close')} onClick={() => setLnQr(undefined)} secondary />
          </div>
        </SheetModal>
      ) : null}
      {canIssueOwner && ownerAlias && receiveAliases.includes(ownerAlias) && issueOwnerContact && svcWallet ? (
        <SheetModal isOpen ariaLabel={t('satspath.ownerQr')} onClose={() => setOwnerAlias(undefined)}>
          <div className='sp-sheet mx-auto flex w-full max-w-sm flex-col gap-3 text-center' data-vaul-no-drag>
            <h2 className='sp-sheet-title'>{t('satspath.ownerQr')}</h2>
            <select
              className='input font-mono'
              aria-label={t('satspath.aliasLabel')}
              value={ownerAlias}
              onChange={(e) => setOwnerAlias(e.target.value)}
            >
              {receiveAliases.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
            <IssueOwnerContact
              prepared={preparedOwners.includes(ownerAlias)}
              key={ownerAlias}
              alias={ownerAlias}
              wallet={svcWallet}
              issue={issueOwnerContact}
            />
            <Button label={t('common.close')} onClick={() => setOwnerAlias(undefined)} secondary />
          </div>
        </SheetModal>
      ) : null}
      {qrAlias && showingQr && !generating && qrNames.includes(qrAlias) ? (
        <SheetModal isOpen ariaLabel={t('satspath.qrTitle')} onClose={() => setQrAlias(undefined)}>
          <div className='sp-sheet mx-auto flex w-full max-w-sm flex-col gap-2 text-center' data-vaul-no-drag>
            <h2 className='sp-sheet-title inline-flex items-center justify-center gap-2 text-lg font-semibold'>
              <BrandMark size={28} />
              {t('satspath.qrTitle')}
            </h2>
            <div className='flex max-h-32 flex-col gap-1 overflow-auto rounded-2xl border border-[var(--sp-rule-strong)] p-1'>
              {qrNames.map((name) => (
                <button
                  key={name}
                  type='button'
                  aria-pressed={qrAlias === name}
                  onClick={() => selectQrAlias(name)}
                  className='flex min-h-11 shrink-0 items-center justify-center gap-1 rounded-xl px-2 motion-safe:transition-colors focus-visible:outline-offset-[-3px] font-mono text-sm break-all aria-pressed:bg-foreground aria-pressed:text-background'
                >
                  {qrAlias === name ? <Check size={16} className='shrink-0' aria-hidden /> : null}
                  {name}
                </button>
              ))}
            </div>
            <p
              aria-live='polite'
              className='border-b border-[var(--sp-rule)] pb-2 font-mono text-xs font-semibold wrap-anywhere'
            >
              {qrReady ? qrRails : qrCheck ? t('satspath.qrMismatch') : approved ? t('satspath.qrChecking') : ''}
            </p>
            {verifyAction}
            {qrReady ? (
              <details className='text-left text-xs'>
                <summary className='cursor-pointer py-2 text-center font-medium'>{t('satspath.qrKeys')}</summary>
                <dl className='grid gap-1 rounded-xl border border-[var(--sp-rule-strong)] p-3'>
                  <dt className='sp-eyebrow'>Nostr · {published?.alias}</dt>
                  <dd className='font-mono break-all select-all'>{qrCheck.author}</dd>
                  <dt className='sp-eyebrow mt-2'>{t('alias.keysIdentityLabel')}</dt>
                  <dd className='font-mono break-all select-all'>{qrCheck.identity}</dd>
                  <dt className='sp-eyebrow mt-2'>{t('satspath.qrWalletKey')}</dt>
                  <dd className='font-mono break-all select-all'>{wallet.pubkey}</dd>
                </dl>
              </details>
            ) : null}
            <label className='mx-auto w-full max-w-72 text-sm font-medium'>
              {t('satspath.qrAmount')}
              <input
                data-testid='satspath-qr-amount'
                className='mt-1 min-h-11 w-full rounded-xl border border-border bg-background px-3 text-center font-mono text-base'
                type='text'
                inputMode='numeric'
                autoComplete='off'
                value={qrAmount}
                aria-invalid={aliasSats === null}
                onChange={(e) => setQrAmount(e.target.value)}
              />
            </label>
            {qrReady && aliasSats !== null ? (
              <div className='flex flex-wrap justify-center gap-2'>
                {Object.entries(requests).map(
                  ([name, value]) =>
                    value && (
                      <button
                        key={name}
                        type='button'
                        aria-pressed={aliasFormat === name}
                        className='min-h-11 rounded-xl border px-3 aria-pressed:font-bold aria-pressed:underline'
                        onClick={() => setAliasFormat(name)}
                      >
                        {name}
                      </button>
                    ),
                )}
              </div>
            ) : null}
            {aliasSats === null ? (
              <p role='alert'>{t('satspath.qrInvalid')}</p>
            ) : preview ? (
              <div className='mx-auto w-full max-w-60 overflow-hidden rounded-2xl' data-testid='satspath-qr-image'>
                <QrCode plain key={preview} value={preview} />
              </div>
            ) : null}
            {preview ? (
              <button type='button' className='min-h-11 break-all text-xs' onClick={() => handleCopy(preview)}>
                {copied === preview ? t('common.copied') : t('ownAlias.copyRequest')} · {preview}
              </button>
            ) : null}
            {aliasFormat === 'SatsPath' && <p className='text-sm text-muted-foreground'>{t('satspath.qrHint')}</p>}
            <div className='flex items-center gap-2'>
              <button
                type='button'
                className='min-h-12 flex-1 rounded-xl border border-[var(--sp-rule-strong)] px-3 text-sm font-medium'
                onClick={() => setQrAlias(undefined)}
              >
                {t('common.close')}
              </button>
              {preview && aliasFormat === 'SatsPath' ? (
                <div className='flex-[2]'>
                  <Button label={t('satspath.qrUse')} onClick={applyAlias} />
                </div>
              ) : null}
            </div>
          </div>
        </SheetModal>
      ) : null}
      {/* Amount bottom sheet */}
      <SheetModal isOpen={showAmountSheet} onClose={closeAmountEntry}>
        <div className='sp-sheet'>
          <div className='sp-sheet-header'>
            <h2 className='sp-sheet-title'>{amountForTokens ? t('receive.setAmountFirst') : t('receive.addAmount')}</h2>
            {amountForTokens ? <p className='sp-sheet-subtitle'>{t('receive.setAmountFirstSub')}</p> : null}
          </div>
          <InputAmount
            label={t('receive.amount')}
            asset={assetOption}
            value={amountTextValue}
            focus={!isMobileBrowser}
            readOnly={isMobileBrowser}
            name='receive-amount-sheet'
            onChange={handleSheetAmountChange}
            onModeChange={handleEntryModeChange}
            mode={entryMode}
            switchable
            onEnter={isMobileBrowser ? () => setShowKeys(true) : handleAmountConfirm}
            onClick={isMobileBrowser ? () => setShowKeys(true) : undefined}
          />
          <Button label={t('receive.setAmount')} onClick={() => handleAmountConfirm()} disabled={!amountTextValue} />
          {hasAmount ? <Button label={t('receive.clearAmount')} onClick={handleAmountClear} secondary /> : null}
        </div>
      </SheetModal>
    </>
  )
}

function TokenQuoteNote(p: {
  rail: LnurlTokenRail
  quote: LnurlTokenQuote
  copied: string
  onCopy: (value: string) => void
}) {
  const { rail, quote } = p
  const { t } = useTranslation()
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(tick)
  }, [])
  const seconds = Math.max(0, Math.ceil((quote.expiresAt - now) / 1000))
  const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
  return (
    <FlexCol gap='0.25rem' centered>
      <div className='flex items-center gap-1'>
        <Text small>
          {t('receive.tokenSendExactly', { amount: quote.amount, unit: rail.unit.code, chain: rail.chain })}
        </Text>
        <CopyButton
          label={t('receive.copyAria', { title: t('receive.tokenAmount', { unit: rail.unit.code }) })}
          testId='token-amount-address-copy'
          done={p.copied === quote.amount}
          onClick={() => p.onCopy(quote.amount)}
        />
      </div>
      <Text small color='neutral-500' wrap centered>
        {t('receive.tokenQuoteValid', { provider: rail.provider, time })}
        {isMobileBrowser && quote.value !== quote.destination ? (
          <>
            {' · '}
            <a href={quote.value} className='font-semibold text-[var(--brand-red-text)]'>
              {t('receive.openInWallet')}
            </a>
          </>
        ) : null}
      </Text>
    </FlexCol>
  )
}
