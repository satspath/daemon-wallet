import { hostedRecipient } from '../../../lib/hostedRecipient'
import { translateRecipientError, verifyRecipient } from '../../../lib/recipientTrust'
import { paidAlias } from '../../../lib/satspathHistory'
import { useContext, useEffect, useRef, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import Button from '../../../components/Button'
import '../../sections.css'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { FlowContext } from '../../../providers/flow'
import Padded from '../../../components/Padded'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import Details, { DetailsProps } from '../../../components/Details'
import ErrorMessage from '../../../components/Error'
import { WalletContext } from '../../../providers/wallet'
import { OperatorContext } from '../../../providers/operator'
import { SwapsContext } from '../../../providers/swaps'
import Header from '../../../components/Header'
import { defaultFee } from '../../../lib/constants'
import { prettyDate, prettyNumber } from '../../../lib/format'
import Content from '../../../components/Content'
import FlexCol from '../../../components/FlexCol'
import { operatorErrorText, InsufficientFundsError, maxCollaborativeExit, sendOffChain } from '../../../lib/operator'
import {
  ASSET_RAIL,
  LIGHTNING_RAIL,
  LNURL_ARKADE_RAIL,
  LNURL_LIGHTNING_RAIL,
  ONCHAIN_ROUTE_LOG,
  ONCHAIN_SWAP_RAIL,
  WALLET_EXIT_RAIL,
  fundedResult,
  isLnurlRail,
  previewOnchainCost,
  quoteIsForThisInvoice,
  quoteIsForThisSend,
  withinPricingBudget,
} from '../../../lib/sendRouter'
import { extractError } from '../../../lib/error'
import LoadingLogo from '../../../components/LoadingLogo'
import { consoleError, consoleLog } from '../../../lib/logs'
import type { RouteQuote } from '@arkade-os/sdk'
import { lnurlQuoteMeta } from '@arkade-os/lnurl-client/arkade'
import { LimitsContext } from '../../../providers/limits'
import { FeesContext } from '../../../providers/fees'
import { ConfigContext } from '../../../providers/config'
import { Unit } from '../../../lib/types'
import { buildTransactionAmountDisplay } from '../../../lib/transactionAmountDisplay'
import { useAmountDisplayContext } from '../../../hooks/useTransactionAmountDisplay'
import TransactionAmountSummary from '../../../components/TransactionAmountSummary'
import { saveTransactionActivityMetadata } from '../../../lib/storage'
import { lnurlSends, recordLnurlSend, watchLnurlConfirmation } from '../../../lib/lnurlSends'
import { useTranslation } from '../../../providers/language'
import { readContacts, rememberSentDestination } from '../../../lib/contacts'
import { BackupContext } from '../../../providers/backup'
import {
  consumeSatspathApproval,
  isSatspathApprovalConsumed,
  matchesArkOperator,
  satspathQuoteDeadline,
  satspathRailLabel,
  satspathWalletSession,
  scheduleProofExpiry,
  translateSatspathError,
  validateSatspathBinding,
  type SatspathVerification,
} from '../../../lib/satspath'

class SafeSatspathError extends Error {}

export default function SendDetails() {
  const displayContext = useAmountDisplayContext()
  const { navigate, replace } = useContext(NavigationContext)
  const { appIntent, sendInfo, setAppIntent, setSendInfo } = useContext(FlowContext)
  const { calcOnchainOutputFee, intentFee } = useContext(FeesContext)
  const { config, useFiat } = useContext(ConfigContext)
  const isAssetSend = Boolean(sendInfo.account || sendInfo.assets?.length)
  const { utxoTxsAllowed, vtxoTxsAllowed } = useContext(LimitsContext)
  const {
    assetMetadataCache,
    availableBalance,
    balance,
    reloadWallet,
    svcWallet,
    revalidatingOperator,
    operatorRevalidationFailed,
  } = useContext(WalletContext)
  const { operatorInfo } = useContext(OperatorContext)
  const { sendRouter } = useContext(SwapsContext)
  const { backupContacts } = useContext(BackupContext)
  const { language, t } = useTranslation()
  const operatorError = operatorInfo.unreachable
    ? operatorErrorText(operatorInfo, t('init.operatorUnreachable'), t('errors.outdatedWallet'))
    : revalidatingOperator
      ? t(operatorRevalidationFailed ? 'wallet.operatorSignerUnverified' : 'wallet.syncing')
      : ''

  const assetId = sendInfo.account?.assetId ?? sendInfo.assets?.[0]?.assetId
  const assetMeta = assetId ? assetMetadataCache.get(assetId) : undefined
  const assetDecimals = sendInfo.account?.decimals ?? assetMeta?.metadata?.decimals ?? 0
  const assetAmountValue = sendInfo.account?.amount ?? sendInfo.assets?.[0]?.amount ?? BigInt(0)

  const [buttonLabel, setButtonLabel] = useState('')
  const [details, setDetails] = useState<DetailsProps>()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [pricing, setPricing] = useState(false)
  const [sending, setSending] = useState(false)
  const [sendDone, setSendDone] = useState(false)
  const [satspathNowSec, setSatspathNowSec] = useState(() => Math.floor(Date.now() / 1000))

  const { address, arkAddress, invoice, lnUrl, pendingLnSend, satoshis, satspath } = sendInfo
  const lnurlRoute = Boolean(lnUrl && pendingLnSend && isLnurlRail(pendingLnSend.railId))

  const mounted = useRef(false)
  const inFlightRef = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const liveContext = {
    ...sendInfo,
    svcWallet,
    network: operatorInfo.network,
    operatorUrl: operatorInfo.url,
    operatorSigner: operatorInfo.signerPubkey,
    availableBalance,
    isAssetSend,
    hasAppIntent: appIntent?.status === 'send',
    offchainAllowed: vtxoTxsAllowed() && !operatorError,
    onchainAllowed: utxoTxsAllowed(),
  }
  const liveContextRef = useRef(liveContext)
  liveContextRef.current = liveContext

  const quoteDeadline =
    satspath?.rail === 'lightning' && pendingLnSend ? satspathQuoteDeadline(pendingLnSend) : undefined
  useEffect(() => {
    if (!satspath || satspath.expiresAt === null || isSatspathApprovalConsumed(satspath)) return
    const deadline = Math.min(satspath.expiresAt, quoteDeadline ?? Infinity)
    if (!Number.isSafeInteger(deadline)) return
    setSatspathNowSec(Math.floor(Date.now() / 1000))
    return scheduleProofExpiry(deadline, () => setSatspathNowSec(Math.floor(Date.now() / 1000)))
  }, [satspath, quoteDeadline])

  const checkApproval = (now?: number) => {
    if (!satspath) return null
    const live = liveContextRef.current
    if (live.svcWallet !== svcWallet || live.satspath !== satspath) return 'invalid_binding'
    if (
      satspath.autoWalletSession !== undefined &&
      satspath.autoWalletSession !== satspathWalletSession(live.svcWallet)
    )
      return 'invalid_binding'
    const failure = validateSatspathBinding(satspath, live, now)
    if (failure) return failure
    if (!details || details.destination !== satspath.address || details.satoshis !== satspath.amountSats)
      return 'invalid_binding'
    if (
      satspath.rail === 'lightning' &&
      (!live.pendingLnSend ||
        live.pendingLnSend !== pendingLnSend ||
        live.pendingLnSend.total !== details.total ||
        live.pendingLnSend.fee !== details.fees)
    )
      return 'invalid_quote'
    if (satspath.rail === 'ark' && details.total !== satspath.amountSats) return 'amount_mismatch'
    if (
      satspath.autoFeeSats !== undefined &&
      (details.fees !== satspath.autoFeeSats || details.total !== satspath.amountSats + satspath.autoFeeSats)
    )
      return 'invalid_quote'
    return null
  }
  const satspathBindingCode = checkApproval(satspathNowSec)
  const satspathError = satspathBindingCode ? translateSatspathError(satspathBindingCode, t) : ''
  const amountDisplay = buildTransactionAmountDisplay({
    ...displayContext,
    assets: sendInfo.account
      ? [{ assetId: sendInfo.account.assetId, amount: sendInfo.account.amount }]
      : sendInfo.assets,
    metadataForAsset: (id) => {
      const metadata = assetMetadataCache.get(id)?.metadata
      return id === assetId ? { ...metadata, decimals: assetDecimals } : metadata
    },
    satoshis: details?.satoshis ?? satoshis ?? 0,
  })

  const offerToSign = (total: number) => {
    // SatsPath exact-amount sends must fit within spendable availableBalance, not total balance.
    const spendable = satspath ? liveContextRef.current.availableBalance : balance
    if (spendable < total) {
      setButtonLabel(t('send.insufficientFunds'))
      setError(t('send.insufficientFundsDetail', { balance: prettyNumber(spendable) }))
    } else {
      setButtonLabel(t('send.tapToSign'))
    }
  }

  useEffect(() => {
    if (!address && !arkAddress && !invoice && !lnurlRoute) return setError(t('send.missingAddress'))
    if (isAssetSend) {
      if (!assetAmountValue) return setError(t('send.missingAssetAmount'))
      const destination = arkAddress ?? ''
      const feeInSats = defaultFee
      setDetails({
        assetId,
        destination,
        direction: t('send.directionSendingAssets'),
        fees: feeInSats,
        satoshis: 0,
        total: feeInSats,
      })
      setButtonLabel(t('send.tapToSign'))
      setError('')
      return
    }
    if (!satoshis) return setError(t('send.missingAmount'))
    const destination =
      lnurlRoute && vtxoTxsAllowed()
        ? lnUrl!
        : arkAddress && vtxoTxsAllowed()
          ? arkAddress
          : invoice && pendingLnSend && vtxoTxsAllowed()
            ? invoice
            : address && utxoTxsAllowed()
              ? address
              : ''
    // Routing is a protocol decision; it must never depend on a localized string,
    // otherwise fee math and labels drift when the language changes.
    const destinationType =
      lnurlRoute && destination === lnUrl
        ? pendingLnSend?.railId === LNURL_ARKADE_RAIL
          ? 'arkade'
          : 'lightning'
        : destination === arkAddress
          ? 'arkade'
          : destination === invoice
            ? 'lightning'
            : destination === address
              ? 'mainnet'
              : 'none'
    // `direction` is display-only; keep logic keyed on `destinationType`.
    const direction =
      destinationType === 'arkade'
        ? t('send.payingInsideArkade')
        : destinationType === 'lightning'
          ? t('send.payingToLightning')
          : destinationType === 'mainnet'
            ? t('send.payingToMainnet')
            : ''

    if (satspath?.autoFeeSats !== undefined) {
      const autoTotal = satspath.amountSats + satspath.autoFeeSats
      const validAuto =
        Number.isSafeInteger(satspath.autoFeeSats) &&
        satspath.autoFeeSats >= 0 &&
        Number.isSafeInteger(autoTotal) &&
        (satspath.rail !== 'ark' || satspath.autoFeeSats === 0)
      setPricing(false)
      if (!validAuto) {
        setDetails(undefined)
        setError(translateSatspathError('invalid_quote', t))
        return
      }
      setDetails({
        destination,
        direction,
        fees: satspath.autoFeeSats,
        satoshis: satspath.amountSats,
        total: autoTotal,
      })
      offerToSign(autoTotal)
      return
    }
    // The RFQ lockup carries exactly the invoice amount (exact-out, fee_bps
    // from the card; 0 today), so total == satoshis on the Lightning path.
    // Onchain, the amount typed arrives and the output fee goes on top; send-max pays it out of the amount.
    // Both are provisional until the router prices the send below.
    const outputFee = destinationType === 'mainnet' ? calcOnchainOutputFee() : 0
    // SatsPath binds an exact delivered satoshi amount, so never deduct fees from it on send-max.
    const sendMax = !satspath && satoshis === availableBalance
    const total = pendingLnSend ? pendingLnSend.total : satoshis + (sendMax ? 0 : outputFee)
    const amount = sendMax ? satoshis - outputFee : satoshis
    const fees = total - amount > 0 ? total - amount : 0
    setDetails({
      destination,
      direction,
      fees,
      satoshis: amount,
      total,
    })
    // Provisional on this path until the router settles it below.
    if (destinationType === 'mainnet' && amount > 0) {
      setButtonLabel(t('send.gettingQuote'))
      return setPricing(true)
    }
    offerToSign(total)
  }, [sendInfo])

  useEffect(() => {
    if (!pricing || !details?.destination || !details.satoshis || satspath?.autoFeeSats !== undefined) return
    let live = true
    const asked = details.satoshis
    type Priced = { cost: Pick<RouteQuote, 'amount' | 'fee' | 'total'>; most?: number }
    const settle = (priced?: Priced) => {
      if (!live) return
      const cost = priced?.cost
      if (cost)
        setDetails((prev) => (prev ? { ...prev, satoshis: cost.amount, fees: cost.fee, total: cost.total } : prev))
      if (cost && cost.amount < asked) setNotice(t('send.feesDeductedFromAmount'))
      setPricing(false)
      if (priced?.most === undefined) return offerToSign(cost?.total ?? details.total ?? 0)
      setButtonLabel(t('send.insufficientFunds'))
      setError(t('send.insufficientFundsMax', { max: prettyNumber(priced.most) }))
    }
    const priced = sendRouter({ outputFee: calcOnchainOutputFee, intentFee })
      .then(async (router): Promise<Priced | undefined> => {
        // Send-max is priced on the exit alone: a solver charging more than the balance must not block it.
        const sendMax = !satspath && satoshis === availableBalance
        const rail = sendMax ? WALLET_EXIT_RAIL : undefined
        const cost = await previewOnchainCost(router, details.destination!, asked, rail)
        if (cost || !svcWallet) return cost && { cost }
        const most =
          (await maxCollaborativeExit(svcWallet, intentFee(), Number(operatorInfo.dust))) - calcOnchainOutputFee()
        // `most` is what the exit can deliver, so the exit prices it.
        const atMost =
          most > 0 && most < asked
            ? await previewOnchainCost(router, details.destination!, most, WALLET_EXIT_RAIL)
            : undefined
        if (!atMost) return undefined
        // Max asks for the whole balance, so the fees can only come out of the amount, as the exit fee does.
        // SatsPath sends must never silently reduce the recipient's bound amount.
        if (sendMax) return { cost: atMost }
        // Any other amount stays as asked, at the fee of spending every coin: more than they hold.
        return { cost: { amount: asked, fee: atMost.fee, total: asked + atMost.fee }, most }
      })
      .catch((err) => {
        // The exit rail's own figures stay on screen, and it is what will pay.
        consoleError(err, `${ONCHAIN_ROUTE_LOG} could not price the send`)
        return undefined
      })
    withinPricingBudget(priced)
      .then(settle)
      .catch((err) => consoleError(err, `${ONCHAIN_ROUTE_LOG} could not price the send`))
    return () => {
      live = false
    }
  }, [pricing, details?.destination, details?.satoshis])

  const handleTxid = (txid: string) => {
    if (!txid) return handleError(t('send.errorSendingTransaction'))
    rememberDestination()
    saveTransactionActivityMetadata(txid, {
      destination: details?.destination,
      satspathAlias: paidAlias(satspath, details?.destination, isAssetSend ? undefined : 'ark'),
      paymentRail: isAssetSend ? undefined : 'arkade',
      networkFee: details?.fees,
    })
    // Refresh now instead of waiting on the worker's VTXO_UPDATE broadcast:
    // that message rides on the indexer subscription, and for a transaction
    // this wallet submitted itself it can arrive late or not at all, leaving
    // the balance and the history a payment behind until a manual refresh.
    // The worker persists the spent inputs and the change VTXO before it hands
    // back the txid, so its cache is already current — and the metadata saved
    // just above is what the refreshed history grafts onto this row.
    reloadWallet().catch(consoleError)
    setSendInfo(
      satspath?.autoFeeSats !== undefined
        ? {
            ...sendInfo,
            address: undefined,
            arkAddress: satspath.address,
            invoice: undefined,
            lnUrl: undefined,
            pendingLnSend: undefined,
            recipient: undefined,
            satoshis: satspath.amountSats,
            total: satspath.amountSats,
            txid,
            railId: undefined,
            swapId: undefined,
            satspath,
          }
        : { ...sendInfo, total: details?.total, txid },
    )
    setSendDone(true)
  }

  /** Every reusable destination becomes a recent; only the opt-in tick makes
   *  it a contact, so the list stays a choice rather than a side effect. */
  const rememberDestination = () => {
    if (!rememberSentDestination(sendInfo)) return
    backupContacts(readContacts()).catch((err) => consoleError(err, 'failed to backup contacts'))
  }

  /** Unlike {@link handleTxid} a missing txid is not an error: the solver rail
   *  commits by funding. The fee comes off the QUOTE, not the screen — a rail
   *  may charge less than was displayed.
   *
   *  No fallback key: the store and every row builder are keyed BY the funding
   *  txid, so anything else would never be looked up. What made this miss was
   *  WHEN it ran — on the terminal outcome, minutes after the user had gone. */
  const handleSent = (txid: string | undefined, total: number, fee: number, railId: string, swapId?: string) => {
    rememberDestination()
    if (txid) {
      const rail =
        railId === LIGHTNING_RAIL
          ? 'lightning'
          : railId === ONCHAIN_SWAP_RAIL || railId === WALLET_EXIT_RAIL
            ? 'onchain'
            : undefined
      const paymentRail =
        railId === LIGHTNING_RAIL || railId === LNURL_LIGHTNING_RAIL
          ? 'lightning'
          : railId === LNURL_ARKADE_RAIL
            ? 'arkade'
            : railId === ONCHAIN_SWAP_RAIL || railId === WALLET_EXIT_RAIL
              ? 'onchain'
              : undefined
      saveTransactionActivityMetadata(txid, {
        destination: details?.destination,
        satspathAlias: paidAlias(satspath, details?.destination, rail),
        paymentRail,
        networkFee: fee,
      })
    }
    reloadWallet().catch(consoleError)
    if (
      railId === ONCHAIN_SWAP_RAIL &&
      appIntent?.status === 'send' &&
      appIntent.callback &&
      sendInfo.recipient === appIntent.request &&
      !appIntent.committedOnchain
    ) {
      setAppIntent({ ...appIntent, committedOnchain: { swapId, fundingTxid: txid } })
    }
    setSendInfo(
      satspath?.autoFeeSats !== undefined
        ? {
            ...sendInfo,
            address: satspath.rail === 'onchain' ? satspath.address : undefined,
            arkAddress: undefined,
            invoice: satspath.rail === 'lightning' ? satspath.address : undefined,
            lnUrl: undefined,
            pendingLnSend: undefined,
            recipient: undefined,
            satoshis: satspath.amountSats,
            total,
            txid,
            railId,
            swapId,
            satspath,
          }
        : { ...sendInfo, total, txid, railId, swapId },
    )
    setSendDone(true)
  }

  const handleExitComplete = () => {
    if (error) {
      inFlightRef.current = false
      return setSending(false)
    }
    if (satspath?.autoFeeSats !== undefined) {
      replace(Pages.SendSuccess, Pages.Wallet)
    } else {
      navigate(Pages.SendSuccess)
    }
  }

  const handleError = (err: any) => {
    if (satspath && (satspath.rail !== 'onchain' || satspath.autoFeeSats !== undefined)) {
      if (satspath.autoFeeSats !== undefined && err instanceof SafeSatspathError) {
        setError(err.message)
      } else {
        // A provider may include the destination, invoice, or quote details in its exception.
        setError(t('send.errorSendingTransaction'))
      }
    } else {
      consoleError(err, 'error sending payment')
      setError(extractError(err))
    }
    setSendDone(true)
  }

  /** Fund the covenant, then return; both swap rails end here. Funding IS
   *  acceptance, so waiting for the TERMINAL outcome only made the user watch
   *  the counterparty's pipeline — the swaps provider observes that and
   *  outlives this screen. An on-chain send must still claim its L1 HTLC, which
   *  is why the success copy says "on the way" for both rails. The invoice is
   *  re-checked because the quote came from the previous screen. */
  const payLightning = async (
    quote: RouteQuote,
    shownInvoice: string,
    shownAmount: number | undefined,
    capturedSatspath?: SatspathVerification,
  ) => {
    if (!quoteIsForThisInvoice(quote, shownInvoice)) return handleError(t('send.quoteForDifferentInvoice'))
    if (shownAmount === undefined || quote.amount !== shownAmount) {
      return handleError(t('send.quoteForDifferentPayment'))
    }
    if (capturedSatspath?.autoFeeSats !== undefined && !consumeSatspathApproval(capturedSatspath)) {
      return handleError(new SafeSatspathError(translateSatspathError('invalid_binding', t)))
    }
    const result = await fundedResult(await quote.send())
    handleSent(result?.txid, quote.total, quote.fee, quote.railId, result?.swapId)
  }

  /** The quote came from the previous screen, so it is held to what this one shows. */
  const payLnurl = async (quote: RouteQuote, target: string) => {
    const lnurlMeta = lnurlQuoteMeta(quote)
    if (lnurlMeta?.target !== target || quote.amount !== satoshis)
      return handleError(t('send.quoteForDifferentPayment'))
    const handle = await quote.send()
    recordLnurlSend(handle, quote, target)
    const result = await fundedResult(handle)
    // A rail whose destination cannot identify the payment supplies no verify
    // URL, and absence is "no answer available" rather than a failure.
    if (result?.txid && lnurlMeta.verify)
      watchLnurlConfirmation(
        result.txid,
        lnurlMeta.verify,
        lnurlMeta.verifyBatch,
        lnurlSends().find((sent) => sent.txid === result.txid)?.createdAt,
        lnurlMeta.expect,
      )
    handleSent(result?.txid, quote.total, quote.fee, quote.railId)
  }

  /** One rail and no counterparty; routed so every branch here has one shape. */
  const payAssets = async (arkAddress: string, assets: NonNullable<typeof sendInfo.assets>) => {
    const router = await sendRouter({ assets })
    const options = await router.options({ raw: arkAddress })
    const route = options.find((option) => option.railId === ASSET_RAIL)
    if (!route) throw new Error('No route for this payment')
    const quote = await route.quote()
    const result = await (await quote.send()).settled()
    handleTxid(result.txid ?? '')
  }

  /** Pay an L1 address through the router. The request is built from `address` —
   *  what THIS screen is showing — at the moment of the spend, so no carried
   *  quote exists to go stale. A rail that cannot quote is skipped. */
  const payOnchain = async (address: string, shown: DetailsProps, capturedSatspath = satspath): Promise<void> => {
    const approvedTotal =
      capturedSatspath?.autoFeeSats !== undefined
        ? capturedSatspath.amountSats + capturedSatspath.autoFeeSats
        : undefined
    const assertSatspathLive = (targetAmount: number | undefined, quoteTotal?: number, nowSec?: number) => {
      if (!capturedSatspath) return
      const live = liveContextRef.current
      if (!mounted.current || live.svcWallet !== svcWallet || live.satspath !== capturedSatspath) {
        throw new SafeSatspathError(translateSatspathError('invalid_binding', t))
      }
      if (
        capturedSatspath.autoWalletSession !== undefined &&
        capturedSatspath.autoWalletSession !== satspathWalletSession(live.svcWallet)
      ) {
        throw new SafeSatspathError(translateSatspathError('invalid_binding', t))
      }
      const failure = validateSatspathBinding(capturedSatspath, live, nowSec)
      if (address !== live.address || targetAmount !== live.satoshis) {
        throw new SafeSatspathError(t('satspath.errorAmountMismatch'))
      }
      if (failure) throw new SafeSatspathError(translateSatspathError(failure, t))
      if (
        approvedTotal !== undefined &&
        (shown.destination !== capturedSatspath.address ||
          shown.satoshis !== capturedSatspath.amountSats ||
          shown.fees !== capturedSatspath.autoFeeSats ||
          shown.total !== approvedTotal)
      ) {
        throw new SafeSatspathError(translateSatspathError('invalid_quote', t))
      }
      if (quoteTotal !== undefined && live.availableBalance < quoteTotal) {
        throw new SafeSatspathError(t('send.insufficientFundsDetail', { balance: prettyNumber(live.availableBalance) }))
      }
    }
    const matchesAutoQuoteShape = (
      quote: RouteQuote,
      optionRailId: string,
      expectedRailId: string | undefined,
      expectedAmount: number,
      nowSec: number,
    ): boolean => {
      const deadline = satspathQuoteDeadline(quote)
      return (
        quote.railId === optionRailId &&
        optionRailId === expectedRailId &&
        (optionRailId === WALLET_EXIT_RAIL || optionRailId === ONCHAIN_SWAP_RAIL) &&
        typeof quote.send === 'function' &&
        !quote.assets &&
        Number.isSafeInteger(quote.amount) &&
        quote.amount === expectedAmount &&
        Number.isSafeInteger(quote.fee) &&
        quote.fee >= 0 &&
        Number.isSafeInteger(quote.total) &&
        quote.total === quote.amount + quote.fee &&
        (deadline === undefined || deadline > nowSec)
      )
    }

    const router = await sendRouter(
      approvedTotal !== undefined
        ? { outputFee: calcOnchainOutputFee, intentFee, satspathExact: true }
        : { outputFee: calcOnchainOutputFee, intentFee },
    )
    assertSatspathLive(shown.satoshis)
    // Receiver-exact: `details` shows what arrives.
    const options = await router.options({ raw: address, amount: shown.satoshis! })
    assertSatspathLive(shown.satoshis)
    let repriced: RouteQuote | undefined
    let invalidAutoQuote = false
    let insufficient = false
    let otherwiseRefused = false

    for (const option of options) {
      if (capturedSatspath && approvedTotal !== undefined && option.railId !== capturedSatspath.autoOnchainRailId) {
        continue
      }
      let quote
      try {
        quote = await option.quote()
      } catch (err) {
        if (approvedTotal !== undefined) {
          consoleLog(`${ONCHAIN_ROUTE_LOG} ${option.railId} could not quote`)
        } else {
          consoleError(err, `${ONCHAIN_ROUTE_LOG} ${option.railId} could not quote`)
        }
        if (err instanceof InsufficientFundsError) insufficient = true
        else otherwiseRefused = true
        if (approvedTotal !== undefined) break
        continue
      }
      // Abort immediately if proof expired or network/provider changed while quoting.
      const quoteNowSec = Math.floor(Date.now() / 1000)
      assertSatspathLive(shown.satoshis, undefined, quoteNowSec)
      if (capturedSatspath && approvedTotal !== undefined) {
        const validShape = matchesAutoQuoteShape(
          quote,
          option.railId,
          capturedSatspath.autoOnchainRailId,
          capturedSatspath.amountSats,
          quoteNowSec,
        )
        if (!validShape || quote.fee !== capturedSatspath.autoFeeSats || quote.total !== approvedTotal) {
          if (validShape && quoteIsForThisSend({ ...quote, total: shown.total ?? 0 }, shown, address)) {
            repriced ??= quote
          } else {
            invalidAutoQuote = true
            otherwiseRefused = true
          }
          consoleLog(
            validShape
              ? `${ONCHAIN_ROUTE_LOG} ${option.railId} refused: quote changed from approved price`
              : `${ONCHAIN_ROUTE_LOG} ${option.railId} refused: invalid quote`,
          )
          break
        }
      } else if (!quoteIsForThisSend(quote, shown, address)) {
        if (quoteIsForThisSend({ ...quote, total: shown.total ?? 0 }, shown, address)) repriced ??= quote
        else otherwiseRefused = true
        consoleLog(
          `${ONCHAIN_ROUTE_LOG} ${option.railId} refused: quote pays ${quote.amount} for ${quote.total}, ` +
            `screen shows ${shown.satoshis} for ${shown.total} to ${shown.destination}`,
        )
        continue
      }
      assertSatspathLive(quote.amount, quote.total, quoteNowSec)
      if (capturedSatspath) {
        await confirmRecipient(capturedSatspath)
        assertSatspathLive(quote.amount, quote.total)
        const deadline = satspathQuoteDeadline(quote)
        if (
          (deadline !== undefined && deadline <= Math.floor(Date.now() / 1000)) ||
          !quoteIsForThisSend(quote, shown, address) ||
          (approvedTotal !== undefined && (quote.fee !== capturedSatspath.autoFeeSats || quote.total !== approvedTotal))
        )
          throw new SafeSatspathError(t('satspath.invalidQuote'))
      }
      if (capturedSatspath && approvedTotal !== undefined && !consumeSatspathApproval(capturedSatspath)) {
        throw new SafeSatspathError(translateSatspathError('invalid_binding', t))
      }
      consoleLog(`${ONCHAIN_ROUTE_LOG} paying via ${option.railId}`)
      // Deliberately NOT caught, and the funding is why: this reaches
      // `ServiceWorkerWallet.send`, whose worker submits the Ark tx and only
      // then replies (#949), so a rejection here can mean a covenant that IS
      // funded. Trying the exit rail next would pay the recipient twice.
      const result = await fundedResult(await quote.send())
      return handleSent(result?.txid, quote.total, quote.fee, option.railId, result?.swapId)
    }
    if (repriced) {
      if (approvedTotal !== undefined) throw new SafeSatspathError(t('satspath.invalidQuote'))
      return askToSignAgain(repriced)
    }
    if (insufficient && !otherwiseRefused && !invalidAutoQuote) {
      throw new SafeSatspathError(t('send.insufficientFunds'))
    }
    if (approvedTotal !== undefined) throw new SafeSatspathError(t('satspath.invalidQuote'))
    throw new SafeSatspathError('No route for this payment')
  }

  /** A rail that now costs more is shown, never paid: the new total needs its own tap. */
  const askToSignAgain = ({ fee, total }: Pick<RouteQuote, 'fee' | 'total'>) => {
    setDetails((prev) => (prev ? { ...prev, fees: fee, total } : prev))
    setNotice(t('send.feeChanged'))
    offerToSign(total)
    inFlightRef.current = false
    setSending(false)
  }

  const confirmRecipient = async (binding: SatspathVerification) => {
    const current = () =>
      mounted.current && !checkApproval() && liveContextRef.current.availableBalance >= (details?.total ?? Infinity)
    try {
      await verifyRecipient(binding, 'confirm', current, svcWallet)
    } catch (error) {
      throw new SafeSatspathError(translateRecipientError(error, t))
    }
    if (!current()) throw new SafeSatspathError(translateSatspathError(checkApproval() ?? 'invalid_binding', t))
  }

  const handleContinue = async () => {
    if (sending || inFlightRef.current || !details || !svcWallet || pricing || operatorError || satspathError) return
    if (!isAssetSend && (!details.total || !details.satoshis)) return
    if (isAssetSend && !arkAddress) {
      setError(t('send.assetsOnlyToArkade'))
      return
    }

    if (hostedRecipient(lnUrl) !== undefined || (!satspath && hostedRecipient(sendInfo.recipient) !== undefined)) {
      setError(t('satspath.mixedRecipient'))
      return
    }
    if (satspath) {
      const freshFailure = checkApproval()
      if (freshFailure) {
        setError(translateSatspathError(freshFailure, t))
        return
      }
      if (
        (satspath.rail !== 'onchain' || satspath.autoFeeSats !== undefined) &&
        details.total &&
        availableBalance < details.total
      ) {
        setError(t('send.insufficientFundsDetail', { balance: prettyNumber(availableBalance) }))
        return
      }
    }

    setNotice('')
    inFlightRef.current = true
    setSending(true)

    if (satspath?.rail === 'lightning') {
      try {
        await confirmRecipient(satspath)
      } catch (error) {
        if (mounted.current) handleError(error)
        return
      }
    }
    if (isAssetSend && arkAddress) {
      if (!sendInfo.assets || sendInfo.assets.length === 0) return handleError('Missing assets list')
      payAssets(arkAddress, sendInfo.assets).catch(handleError)
    } else if (lnurlRoute && details.destination === lnUrl) {
      payLnurl(pendingLnSend!, lnUrl!).catch(handleError)
    } else if (lnurlRoute && !address) {
      return handleError(t('send.sendingOffchainNotAllowed'))
    } else if (arkAddress) {
      if (!details.total) return handleError(t('send.missingTotalAmount'))
      if (satspath?.rail === 'ark') {
        // Re-read the wallet operator before committing, then recheck anything that changed during the await.
        const ownAddress = await Promise.resolve()
          .then(() => svcWallet.getAddress())
          .catch(() => undefined)
        if (!mounted.current) return
        const failure = checkApproval()
        if (
          failure ||
          !ownAddress ||
          !satspath.operatorPin ||
          !matchesArkOperator(ownAddress, satspath.operatorPin, satspath.network)
        ) {
          inFlightRef.current = false
          setSending(false)
          return setError(translateSatspathError(failure ?? 'invalid_operator_pin', t))
        }
        if (liveContextRef.current.availableBalance < satspath.amountSats) {
          inFlightRef.current = false
          setSending(false)
          return setError(t('send.insufficientFunds'))
        }
        try {
          await confirmRecipient(satspath)
        } catch (error) {
          if (mounted.current) handleError(error)
          return
        }
        if (satspath.autoFeeSats !== undefined && !consumeSatspathApproval(satspath)) {
          inFlightRef.current = false
          setSending(false)
          return setError(translateSatspathError('invalid_binding', t))
        }
      }
      sendOffChain(svcWallet, details.total, arkAddress)
        .then((txId: string) => handleTxid(txId))
        .catch(handleError)
    } else if (invoice && pendingLnSend) {
      // RFQ Lightning send. The address the rail funds is the wallet's OWN
      // derivation of the lockup covenant (the client refuses a mismatched
      // quote), so funding it IS the acceptance — no further message exists.
      payLightning(pendingLnSend, invoice, details.satoshis, satspath).catch(handleError)
    } else if (address) {
      if (!details.total) return handleError(t('send.missingTotalAmount'))
      if (!details.satoshis) return handleError(t('send.missingSatoshisAmount'))
      // Blanked by the limit, not by routing: every rail fails `quoteIsForThisSend`.
      if (!details.destination) return handleError('On-chain sends are not permitted on this account')
      payOnchain(address, details, satspath).catch(handleError)
    }
  }

  return (
    <>
      <Header text={t('send.signTransaction')} back />
      <Content>
        {sending ? (
          <LoadingLogo
            text={
              lnurlRoute && details?.destination === lnUrl
                ? details?.direction || 'Paying'
                : details?.destination === invoice
                  ? t('send.payingToLightning')
                  : details?.destination === arkAddress
                    ? t('send.payingInsideArkade')
                    : t('send.payingToMainnet')
            }
            done={sendDone}
            exitMode='fly-up'
            onExitComplete={handleExitComplete}
          />
        ) : (
          <Padded>
            <FlexCol className='sp-receipt-screen'>
              <div role='status'>
                <ErrorMessage
                  error={Boolean(operatorError || satspathError || error || notice)}
                  text={
                    operatorError ||
                    (satspath && isSatspathApprovalConsumed(satspath) && error ? error : satspathError) ||
                    error ||
                    notice
                  }
                />
              </div>
              {satspath && !satspathError ? (
                <div data-testid='satspath-details-evidence' className='sp-dossier'>
                  <div className='sp-dossier__head'>
                    <span className='sp-dossier__title'>
                      <ShieldCheck
                        size={15}
                        strokeWidth={1.75}
                        className='text-[var(--sp-signal-text)]'
                        aria-hidden='true'
                      />
                      {t('satspath.verifiedBannerTitle')}
                    </span>
                    <span className='sp-signal-dot' aria-hidden='true' />
                  </div>
                  <dl className='sp-dossier__grid'>
                    <div className='sp-dossier__row'>
                      <dt className='sp-dossier__key'>{t('satspath.railLabel')}</dt>
                      <dd className='sp-dossier__val'>{satspathRailLabel(satspath.rail, t)}</dd>
                    </div>
                    {satspath.autoFeeSats === undefined && (satspath.receiverPin || satspath.operatorPin) ? (
                      <div className='sp-dossier__row sp-dossier__row--stack'>
                        <dt className='sp-dossier__key'>
                          {satspath.rail === 'ark' ? t('satspath.operatorPinLabel') : t('satspath.receiverPinLabel')}
                        </dt>
                        <dd className='sp-dossier__val'>{satspath.receiverPin ?? satspath.operatorPin}</dd>
                      </div>
                    ) : null}
                    <div className='sp-dossier__row sp-dossier__row--stack'>
                      <dt className='sp-dossier__key'>{t('satspath.aliasLabel')}</dt>
                      <dd className='sp-dossier__val'>{satspath.displayAlias}</dd>
                    </div>
                    <div className='sp-dossier__row'>
                      <dt className='sp-dossier__key'>{t('satspath.sourceLabel')}</dt>
                      <dd className='sp-dossier__val'>
                        {satspath.proofSource === 'signed_profile'
                          ? t('satspath.sourceSignedProfile')
                          : t('satspath.sourceDnssec')}
                      </dd>
                    </div>
                    {satspath.recipient ? (
                      <div className='sp-dossier__row sp-dossier__row--stack'>
                        <dt className='sp-dossier__key'>
                          {satspath.recipient.owner
                            ? t('satspath.ownerVerified')
                            : satspath.recipient.firstUse
                              ? t('satspath.newIdentity')
                              : t('satspath.knownIdentity')}
                        </dt>
                        <dd className='sp-dossier__val'>
                          {satspath.recipient.owner?.fingerprint ?? satspath.recipient.identity}
                        </dd>
                      </div>
                    ) : null}
                    {satspath.autoFeeSats === undefined || satspath.proofSource === 'dnssec' ? (
                      <div className='sp-dossier__row sp-dossier__row--stack'>
                        <dt className='sp-dossier__key'>
                          {satspath.proofSource === 'signed_profile'
                            ? t('satspath.identityPinLabel')
                            : t('satspath.dnsNameLabel')}
                        </dt>
                        <dd className='sp-dossier__val'>{satspath.proofSubject}</dd>
                      </div>
                    ) : null}
                    {satspath.autoFeeSats !== undefined && (useFiat || config.unit === Unit.BTC) ? (
                      <>
                        <div className='sp-dossier__row'>
                          <dt className='sp-dossier__key'>{t('satspath.feeLabel')}</dt>
                          <dd className='sp-dossier__val'>{prettyNumber(satspath.autoFeeSats, 0)} sats</dd>
                        </div>
                        <div className='sp-dossier__row'>
                          <dt className='sp-dossier__key'>{t('satspath.totalLabel')}</dt>
                          <dd className='sp-dossier__val'>
                            {prettyNumber(satspath.amountSats + satspath.autoFeeSats, 0)} sats
                          </dd>
                        </div>
                      </>
                    ) : null}
                    <div className='sp-dossier__row'>
                      <dt className='sp-dossier__key'>{t('satspath.expiryLabel')}</dt>
                      <dd className='sp-dossier__val'>
                        {satspath.expiresAt === null
                          ? t('satspath.noExpiry')
                          : prettyDate(satspath.expiresAt, language)}
                      </dd>
                    </div>
                  </dl>
                </div>
              ) : null}
              {details && amountDisplay ? (
                <TransactionAmountSummary amount={amountDisplay} label={t('send.amountToSend')} />
              ) : null}
              <Details
                details={
                  details ? { ...details, amountDisplay, total: isAssetSend ? undefined : details.total } : undefined
                }
              />
            </FlexCol>
          </Padded>
        )}
      </Content>
      <ButtonsOnBottom>
        {sending ? null : (
          <Button
            onClick={handleContinue}
            label={buttonLabel}
            disabled={Boolean(operatorError || satspathError || error) || pricing}
          />
        )}
      </ButtonsOnBottom>
    </>
  )
}
