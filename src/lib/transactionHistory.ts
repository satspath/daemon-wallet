import { canonicalizeSatspathAlias, historyAlias } from './satspathHistory'
import { isBtcAddress, type ArkTransaction } from '@arkade-os/sdk'
import { isValidInvoice } from './bolt11'
import { isBurn, isIssuance } from './format'
import type { TransactionActivityMetadata } from './storage'
import type { PaymentRail, Tx } from './types'

type Translate = (key: string, params?: Record<string, string | number>) => string

export const normalizePaymentRail = (value: unknown): PaymentRail | undefined => {
  if (typeof value !== 'string') return undefined
  switch (value.trim().toLowerCase()) {
    case 'lightning':
    case 'lnurl-lightning':
    case 'bolt11':
      return 'lightning'
    case 'ark':
    case 'arkade':
    case 'lnurl-arkade':
      return 'arkade'
    case 'onchain':
    case 'onchain-swap':
    case 'bitcoin':
      return 'onchain'
    default:
      return undefined
  }
}

const isOnchainAddress = (value: string): boolean => {
  try {
    return isBtcAddress(value)
  } catch {
    return false
  }
}

const isNonPaymentTx = (tx: Tx): boolean =>
  tx.type === 'swap' ||
  Boolean(tx.assetSwap) ||
  Boolean(tx.cash) ||
  Boolean(tx.assetAction) ||
  isIssuance(tx) ||
  isBurn(tx)

/** Returns a send's alias-shaped destination when no resolver or verified SatsPath alias is attached. */
export const destinationAlias = (tx: Tx): string | undefined => {
  if (tx.type !== 'sent' || tx.satspathAlias || tx.lnurl?.address || tx.boardingTxid || isNonPaymentTx(tx)) {
    return undefined
  }
  if (!tx.destination || !canonicalizeSatspathAlias(tx.destination)) return undefined
  return tx.destination
}

/** Resolves the real payment rail when deducible without mislabeling swaps or internal asset operations. */
export const resolvePaymentRail = (tx: Tx): PaymentRail | undefined => {
  if (isNonPaymentTx(tx)) return undefined
  if (tx.type === 'exit' || Boolean(tx.boardingTxid)) return 'onchain'

  if (tx.lnSwap) {
    const fromCorridor = normalizePaymentRail(tx.lnSwap.corridor)
    if (fromCorridor) return fromCorridor
    if (tx.lnSwap.label === 'Lightning send' || tx.lnSwap.label === 'Lightning receive') return 'lightning'
    if (tx.lnSwap.label === 'Onchain send') return 'onchain'
  }

  if (tx.lnSend) return 'lightning'

  const fromLnurl = normalizePaymentRail(tx.lnurl?.rail)
  if (fromLnurl) return fromLnurl

  const fromMetadata = normalizePaymentRail(tx.paymentRail)
  if (fromMetadata) return fromMetadata

  if (tx.type === 'sent' && tx.destination && !canonicalizeSatspathAlias(tx.destination)) {
    if (tx.destination.startsWith('ark1') || tx.destination.startsWith('tark1')) return 'arkade'
    if (isValidInvoice(tx.destination)) return 'lightning'
    if (isOnchainAddress(tx.destination)) return 'onchain'
  }

  if (tx.txTag === 'boarding' || tx.txTag === 'exit') return 'onchain'
  if (tx.txTag === 'offchain') return 'arkade'

  return undefined
}

export const paymentRailLabel = (rail: PaymentRail, t: Translate): string => {
  switch (rail) {
    case 'lightning':
      return t('transaction.railLightning')
    case 'arkade':
      return t('transaction.railArkade')
    case 'onchain':
      return t('transaction.railOnchain')
  }
}

export const paymentRailDisplay = (tx: Tx, t: Translate): string | undefined => {
  const rail = resolvePaymentRail(tx)
  if (rail) return paymentRailLabel(rail, t)
  if (isNonPaymentTx(tx)) return undefined
  return tx.type !== 'sent' ? tx.lnurl?.rail : undefined
}

/** The key `buildActivities` buckets untagged rows on, and the one the swap
 * resolvers correlate against. */
export const txidOfArkTransaction = (tx: ArkTransaction): string =>
  tx.key.arkTxid || tx.key.commitmentTxid || tx.key.boardingTxid

/** Local metadata is passed in rather than read here: the activity path runs
 * this inside a `useMemo` and owns its snapshot. */
export const arkTransactionToTx = (tx: ArkTransaction, activityMetadata?: TransactionActivityMetadata): Tx => {
  const date = new Date(tx.createdAt)
  const unix = Math.floor(date.getTime() / 1000)
  const { key, settled, type, amount } = tx
  const explorable = key.boardingTxid ? key.boardingTxid : key.commitmentTxid ? key.commitmentTxid : undefined
  const assets = tx.assets?.map((a) => ({ assetId: a.assetId, amount: a.amount }))
  return {
    amount: Math.abs(amount),
    assetAction: activityMetadata?.assetAction,
    assets,
    boardingTxid: key.boardingTxid,
    destination: type === 'SENT' ? activityMetadata?.destination : undefined,
    satspathAlias:
      type === 'SENT' && activityMetadata?.destination ? historyAlias(activityMetadata.satspathAlias) : undefined,
    paymentRail: type === 'SENT' ? normalizePaymentRail(activityMetadata?.paymentRail) : undefined,
    lnSend: type === 'SENT' ? activityMetadata?.lnSend : undefined,
    redeemTxid: key.arkTxid,
    roundTxid: key.commitmentTxid,
    createdAt: unix,
    explorable,
    networkFee: activityMetadata?.networkFee,
    preconfirmed: !settled,
    settled: type === 'SENT' ? true : settled, // show all sent tx as settled
    txTag: tx.tag,
    type: type.toLowerCase(),
  }
}

// sort by date, if have same date, put 'received' txs first
export const sortLocalTxs = (txs: Tx[]): Tx[] =>
  [...txs].sort((a, b) => {
    if (a.createdAt === b.createdAt) return a.type === 'sent' ? -1 : 1
    if (b.createdAt === 0) return 1 // tx with no date go to the top
    if (a.createdAt === 0) return -1 // tx with no date go to the top
    return a.createdAt > b.createdAt ? -1 : 1
  })
