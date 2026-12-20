import { describe, it, expect } from 'vitest'
import type { ArkTransaction } from '@arkade-os/sdk'
import {
  arkTransactionToTx,
  destinationAlias,
  normalizePaymentRail,
  paymentRailDisplay,
  resolvePaymentRail,
  sortLocalTxs,
  txidOfArkTransaction,
} from '../../lib/transactionHistory'
import { translate } from '../../lib/i18n'
import { Language, type Tx } from '../../lib/types'

const arkTx = (
  over: Omit<Partial<ArkTransaction>, 'key'> & { key?: Partial<ArkTransaction['key']> } = {},
): ArkTransaction =>
  ({
    amount: 1000,
    createdAt: 1_700_000_000_000,
    settled: true,
    type: 'RECEIVED',
    ...over,
    key: { arkTxid: 'ark-txid', boardingTxid: '', commitmentTxid: '', ...over.key },
  }) as ArkTransaction

describe('txidOfArkTransaction', () => {
  it('prefers the ark txid, then the commitment txid, then the boarding txid', () => {
    expect(txidOfArkTransaction(arkTx({ key: { commitmentTxid: 'commitment' } }))).toBe('ark-txid')
    expect(txidOfArkTransaction(arkTx({ key: { arkTxid: '', commitmentTxid: 'commitment' } }))).toBe('commitment')
    expect(txidOfArkTransaction(arkTx({ key: { arkTxid: '', boardingTxid: 'boarding' } }))).toBe('boarding')
  })
})

describe('arkTransactionToTx', () => {
  it('converts the millisecond timestamp to unix seconds', () => {
    expect(arkTransactionToTx(arkTx({ createdAt: 1_700_000_000_500 })).createdAt).toBe(1_700_000_000)
  })

  it('keeps the amount absolute and the type lowercased', () => {
    expect(arkTransactionToTx(arkTx({ amount: -420, type: 'SENT' as ArkTransaction['type'] }))).toMatchObject({
      amount: 420,
      type: 'sent',
    })
  })

  it('shows every sent tx as settled but leaves received rows alone', () => {
    expect(arkTransactionToTx(arkTx({ settled: false, type: 'SENT' as ArkTransaction['type'] }))).toMatchObject({
      settled: true,
      preconfirmed: true,
    })
    expect(arkTransactionToTx(arkTx({ settled: false })).settled).toBe(false)
  })

  it('grafts the metadata it is handed, gating the sent-only fields on direction', () => {
    const metadata = { assetAction: 'burned' as const, destination: 'tark1dest', networkFee: 7, savedAt: 0 }
    expect(arkTransactionToTx(arkTx({ type: 'SENT' as ArkTransaction['type'] }), metadata)).toMatchObject({
      assetAction: 'burned',
      destination: 'tark1dest',
      networkFee: 7,
    })
    expect(arkTransactionToTx(arkTx(), metadata).destination).toBeUndefined()
  })

  it('keeps the paid alias and actual destination on a send only, never inventing old aliases', () => {
    const sent = arkTx({ type: 'SENT' as ArkTransaction['type'] })
    const metadata = { destination: 'ark-destination', satspathAlias: 'alice@example.com', savedAt: 0 }
    expect(arkTransactionToTx(sent, metadata)).toMatchObject({
      destination: metadata.destination,
      satspathAlias: metadata.satspathAlias,
    })
    expect(arkTransactionToTx(arkTx(), metadata).satspathAlias).toBeUndefined()
    expect(
      arkTransactionToTx(sent, { ...metadata, satspathAlias: 'alice@example.com\n' }).satspathAlias,
    ).toBeUndefined()
    expect(arkTransactionToTx(sent, { destination: metadata.destination, savedAt: 0 }).satspathAlias).toBeUndefined()
  })
})

describe('payment rail helpers', () => {
  const en = (key: string, params?: Record<string, string | number>) => translate(Language.English, key, params)
  const es = (key: string, params?: Record<string, string | number>) => translate(Language.Spanish, key, params)

  it('normalizes known rail aliases and rejects unknown ones', () => {
    expect(normalizePaymentRail('lightning')).toBe('lightning')
    expect(normalizePaymentRail('lnurl-lightning')).toBe('lightning')
    expect(normalizePaymentRail('bolt11')).toBe('lightning')
    expect(normalizePaymentRail('ark')).toBe('arkade')
    expect(normalizePaymentRail('lnurl-arkade')).toBe('arkade')
    expect(normalizePaymentRail('onchain-swap')).toBe('onchain')
    expect(normalizePaymentRail('bitcoin')).toBe('onchain')
    expect(normalizePaymentRail('destination')).toBeUndefined()
  })

  it('derives real protocols and never mislabels swaps or internal operations', () => {
    const base: Tx = {
      amount: 1000,
      boardingTxid: '',
      createdAt: 1,
      explorable: undefined,
      preconfirmed: false,
      redeemTxid: 'tx',
      roundTxid: '',
      settled: true,
      type: 'received',
    }
    expect(resolvePaymentRail({ ...base, boardingTxid: 'b' })).toBe('onchain')
    expect(resolvePaymentRail({ ...base, type: 'exit' })).toBe('onchain')
    expect(resolvePaymentRail({ ...base, txTag: 'offchain' })).toBe('arkade')
    expect(resolvePaymentRail({ ...base, txTag: 'batch' })).toBeUndefined()
    expect(resolvePaymentRail({ ...base, txTag: 'gated' })).toBeUndefined()
    expect(resolvePaymentRail({ ...base, lnSwap: { label: 'Lightning receive' } })).toBe('lightning')
    expect(resolvePaymentRail({ ...base, lnSwap: { corridor: 'bitcoin' } })).toBe('onchain')
    expect(resolvePaymentRail({ ...base, type: 'sent', lnSend: { swapPkScript: '5120aa' } })).toBe('lightning')
    expect(resolvePaymentRail({ ...base, type: 'sent', destination: 'ark1qexample' })).toBe('arkade')
    expect(resolvePaymentRail({ ...base, type: 'sent', destination: 'lnbc10u1ptest' })).toBeUndefined()
    expect(resolvePaymentRail({ ...base, type: 'sent', destination: 'lnbcarlos@example.com' })).toBeUndefined()
    expect(resolvePaymentRail({ ...base, type: 'sent', paymentRail: 'onchain' })).toBe('onchain')
    // Valid alias-shaped destination without verified SatsPath stays distinguishable
    expect(destinationAlias({ ...base, type: 'sent', destination: 'lnbcarlos@example.com' })).toBe(
      'lnbcarlos@example.com',
    )
    expect(destinationAlias({ ...base, type: 'sent', destination: 'ark1qexample' })).toBeUndefined()
    expect(
      destinationAlias({
        ...base,
        type: 'sent',
        destination: 'alice@example.com',
        satspathAlias: 'alice@example.com',
      }),
    ).toBeUndefined()
    expect(
      destinationAlias({
        ...base,
        type: 'sent',
        destination: 'alice@example.com',
        lnurl: { address: 'alice@example.com', rail: 'lnurl-lightning' },
      }),
    ).toBeUndefined()
    // Non-payment ops stay unlabeled
    expect(resolvePaymentRail({ ...base, type: 'swap', txTag: 'offchain' })).toBeUndefined()
    expect(resolvePaymentRail({ ...base, cash: { id: 'v', direction: 'issued' }, txTag: 'offchain' })).toBeUndefined()
    expect(resolvePaymentRail({ ...base, assetAction: 'issued', txTag: 'offchain' })).toBeUndefined()
    expect(resolvePaymentRail({ ...base, assetAction: 'burned', txTag: 'offchain' })).toBeUndefined()

    expect(paymentRailDisplay({ ...base, boardingTxid: 'b' }, en)).toBe('Bitcoin on-chain')
    expect(paymentRailDisplay({ ...base, boardingTxid: 'b' }, es)).toBe('Bitcoin en cadena')
    expect(paymentRailDisplay({ ...base, lnurl: { rail: 'custom-rail' } }, en)).toBe('custom-rail')
    expect(paymentRailDisplay({ ...base, type: 'sent', lnurl: { rail: 'custom-rail' } }, en)).toBeUndefined()
  })

  it('preserves txTag and gates paymentRail metadata on sends only', () => {
    const metadata = { paymentRail: 'arkade' as const, savedAt: 0 }
    expect(
      arkTransactionToTx(arkTx({ type: 'SENT' as ArkTransaction['type'], tag: 'offchain' }), metadata),
    ).toMatchObject({ txTag: 'offchain', paymentRail: 'arkade' })
    expect(arkTransactionToTx(arkTx({ tag: 'offchain' }), metadata).paymentRail).toBeUndefined()
  })
})

describe('sortLocalTxs', () => {
  const tx = (createdAt: number, type = 'received'): Tx => ({ createdAt, type }) as Tx

  it('floats undated rows to the top, sorts the rest newest first, and ties sent before received', () => {
    const sorted = sortLocalTxs([tx(10), tx(0), tx(30), tx(30, 'sent')])
    expect(sorted.map((t) => [t.createdAt, t.type])).toEqual([
      [0, 'received'],
      [30, 'sent'],
      [30, 'received'],
      [10, 'received'],
    ])
  })

  it('does not mutate its input', () => {
    const input = [tx(10), tx(30)]
    sortLocalTxs(input)
    expect(input.map((t) => t.createdAt)).toEqual([10, 30])
  })
})
