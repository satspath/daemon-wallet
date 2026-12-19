import { ReactNode, useContext, useEffect, useState } from 'react'
import { ExternalLink, Loader2 } from 'lucide-react'
import Button from '../../components/Button'
import ButtonsOnBottom from '../../components/ButtonsOnBottom'
import Padded from '../../components/Padded'
import Content from '../../components/Content'
import { WalletContext } from '../../providers/wallet'
import { localizedAgo, localizedDelta, prettyDate, prettyHide, prettyNumber } from '../../lib/format'
import Header from './Header'
import Text, { TextSecondary } from '../../components/Text'
import FlexCol from '../../components/FlexCol'
import { Vtxo } from '../../lib/types'
import FlexRow from '../../components/FlexRow'
import { ConfigContext } from '../../providers/config'
import { extractError } from '../../lib/error'
import ErrorMessage from '../../components/Error'
import Info from '../../components/Info'
import { OperatorContext } from '../../providers/operator'
import Reminder from '../../components/Reminder'
import { operatorErrorText, getInputsToSettle, settleVtxos } from '../../lib/operator'
import LoadingLogo from '../../components/LoadingLogo'
import { LimitsContext } from '../../providers/limits'
import { EmptyCoinsList } from '../../components/Empty'
import WarningBox from '../../components/Warning'
import {
  ExtendedCoin,
  ExtendedVirtualCoin,
  isVtxoExpiringSoon,
  canRecoverOnchain,
  isSubdust,
  TimeHeight,
} from '@arkade-os/sdk'
import { consoleError } from '../../lib/logs'
import * as Sentry from '@sentry/react'
import Grid from '../../components/Grid'
import { prettyAssetAmount } from '../../lib/assets'
import { getAssetURL, getOffchainTxURL, getTxIdURL } from '../../lib/explorers'
import { useTranslation } from '../../providers/language'
import '../sections.css'

export default function Vtxos() {
  const { operatorInfo, calcBestMarketHour } = useContext(OperatorContext)
  const { config } = useContext(ConfigContext)
  const { utxoTxsAllowed, vtxoTxsAllowed } = useContext(LimitsContext)
  const { assetMetadataCache, reloadWallet, vtxos, vtxoManager, wallet, svcWallet, revalidatingOperator } =
    useContext(WalletContext)
  const operatorUnavailable = operatorInfo.unreachable || revalidatingOperator
  const { language, t } = useTranslation()

  const defaultLabel = t('vtxos.renewVirtualCoins')

  const [aboveDust, setAboveDust] = useState(false)
  const [allUtxos, setAllUtxos] = useState<ExtendedCoin[]>([])
  const [allVtxos, setAllVtxos] = useState<ExtendedVirtualCoin[]>([])
  const [duration, setDuration] = useState(0)
  const [error, setError] = useState('')
  const [hasInputsToSettle, setHasInputsToSettle] = useState(false)
  const [hideUtxos, setHideUtxos] = useState(false)
  const [label, setLabel] = useState(defaultLabel)
  const [loading, setLoading] = useState(true)
  const [rollingover, setRollingover] = useState(false)
  const [reminderIsOpen, setReminderIsOpen] = useState(false)
  const [showList, setShowList] = useState(false)
  const [startTime, setStartTime] = useState(0)
  const [success, setSuccess] = useState(false)
  const [hasVtxosToSettle, setHasVtxosToSettle] = useState(false)
  const [hasBoardingUtxosToSettle, setHasBoardingUtxosToSettle] = useState(false)

  // Update error state if operatorInfo.unreachable changes
  useEffect(() => {
    setError(
      operatorInfo.unreachable
        ? operatorErrorText(operatorInfo, t('init.operatorUnreachable'), t('errors.outdatedWallet'))
        : '',
    )
  }, [operatorInfo.unreachable, operatorInfo.outdated, t])

  // Update label based on rolling over state and dust status
  useEffect(() => {
    setLabel(
      !aboveDust
        ? t('vtxos.belowDustLimit')
        : hasVtxosToSettle && hasBoardingUtxosToSettle && !hideUtxos
          ? t('vtxos.completeBoardingAndRenew')
          : hasVtxosToSettle
            ? t('transaction.renew')
            : hasBoardingUtxosToSettle && !hideUtxos
              ? t('vtxos.completeBoarding')
              : '',
    )
  }, [rollingover, aboveDust, hasVtxosToSettle, hasBoardingUtxosToSettle, hideUtxos, t])

  // Calculate best market hour when wallet.nextRollover changes
  useEffect(() => {
    const bestMarketHour = calcBestMarketHour(wallet.nextRollover)
    if (bestMarketHour) {
      setStartTime(Number(bestMarketHour.nextStartTime))
      setDuration(Number(bestMarketHour.duration))
    } else {
      setStartTime(wallet.nextRollover)
      setDuration(0)
    }
  }, [wallet.nextRollover])

  // Fetch all VTXOs and all UTXOs
  useEffect(() => {
    if (!operatorInfo || !svcWallet) return
    // get all VTXOs including recoverable ones
    const fetchData = async () => {
      try {
        const [vtxosData, utxosData] = await Promise.all([
          svcWallet.getVtxos({
            withRecoverable: true,
            withUnrolled: false,
          }),
          svcWallet.getBoardingUtxos(),
        ])
        const ordered = [...vtxosData].sort((a, b) => a.value - b.value)
        setAllVtxos(ordered)
        setAllUtxos(utxosData)
        setLoading(false)
      } catch (err) {
        consoleError(err)
        setError(t('vtxos.failedToFetchCoins'))
        setLoading(false)
      }
    }
    fetchData()
  }, [operatorInfo, vtxos, svcWallet, wallet.thresholdMs, t])

  // Fetch inputs to settle
  useEffect(() => {
    if (!operatorInfo || !svcWallet || !vtxoManager) return
    let cancelled = false
    const fetchInputs = async () => {
      try {
        const { boardingUtxos, inputs, vtxos } = await getInputsToSettle(svcWallet, vtxoManager, wallet.thresholdMs)
        if (cancelled) return
        setHasBoardingUtxosToSettle(boardingUtxos.length > 0)
        setHasInputsToSettle(inputs.length > 0)
        setHasVtxosToSettle(vtxos.length > 0)
        const amount = inputs.reduce((a, v) => a + v.value, 0) || 0
        setAboveDust(amount > operatorInfo.dust)
      } catch (err) {
        if (cancelled) return
        consoleError(err)
      }
    }
    fetchInputs()
    return () => {
      cancelled = true
    }
  }, [allUtxos, allVtxos, operatorInfo, svcWallet, vtxoManager, wallet.thresholdMs])

  // Automatically reset `success` after 5s, with cleanup on unmount or re-run
  useEffect(() => {
    if (!success) return
    setHideUtxos(true)
    const timeoutId = setTimeout(() => setSuccess(false), 5_000)
    return () => clearTimeout(timeoutId)
  }, [success])

  if (!svcWallet || !vtxoManager || loading) return <LoadingLogo text={t('common.loading')} />

  const listableVtxos = allVtxos.filter((vtxo) => vtxo.isSpent === false)

  const handleRollover = async () => {
    if (operatorUnavailable) return
    try {
      setRollingover(true)
      await settleVtxos(svcWallet, vtxoManager, operatorInfo.dust, wallet.thresholdMs, operatorInfo.fees?.intentFee)
      await reloadWallet()
      setRollingover(false)
      setSuccess(true)
    } catch (err) {
      Sentry.captureException(err, {
        tags: { function: 'renewVtxos:handleRollover' },
      })
      setError(extractError(err))
      setRollingover(false)
    }
  }

  const Box = ({ children }: { children: ReactNode }) => (
    <div className='sp-ledger-card'>
      <FlexRow between>{children}</FlexRow>
    </div>
  )

  const Tags = {
    settled: <span className='sp-status-tag sp-status-tag--green'>{t('vtxos.settled')}</span>,
    subdust: <span className='sp-status-tag sp-status-tag--warn'>{t('vtxos.subdust')}</span>,
    recoverable: <span className='sp-status-tag sp-status-tag--warn'>{t('vtxos.swept')}</span>,
    unconfirmed: <span className='sp-status-tag sp-status-tag--warn'>{t('vtxos.unconfirmed')}</span>,
    expiring: <span className='sp-status-tag sp-status-tag--danger'>{t('vtxos.expiringSoon')}</span>,
  }

  const ExplorerLinkIcon = ({ url }: { url: string }) => (
    <span
      onClick={() => window.open(url, '_blank', 'noreferrer')}
      style={{ cursor: 'pointer', color: 'var(--sp-muted)', display: 'inline-flex' }}
    >
      <ExternalLink size={13} strokeWidth={1.75} aria-hidden='true' />
    </span>
  )

  const CoinLine = ({
    amount,
    assets,
    expiry,
    onchain,
    tags,
    txid,
  }: {
    amount: string
    assets?: { text: string; assetId: string }[]
    expiry: string
    onchain: boolean
    tags: React.ReactNode
    txid: string
  }) => {
    const txUrl = onchain ? getTxIdURL(txid, wallet) : getOffchainTxURL(txid, wallet)
    return (
      <div className='sp-ledger-card'>
        <FlexCol gap='0.5rem'>
          <Grid>
            <FlexRow gap='0.375rem'>
              <span className='sp-mono-data text-sm font-medium text-foreground'>{amount}</span>
              {txUrl ? <ExplorerLinkIcon url={txUrl} /> : null}
            </FlexRow>
            <div>{tags}</div>
            <div className='text-right font-mono text-xs text-[var(--sp-muted)]'>{expiry}</div>
          </Grid>
          {assets && assets.length > 0 ? (
            <FlexCol gap='0.375rem' className='border-t border-[var(--sp-rule)] pt-2'>
              {assets?.map((a) => {
                const url = getAssetURL(a.assetId, wallet)
                return (
                  <FlexRow key={a.assetId} gap='0.375rem'>
                    <span className='sp-mono-data text-xs text-[var(--sp-muted)]'>{a.text}</span>
                    {url ? <ExplorerLinkIcon url={url} /> : null}
                  </FlexRow>
                )
              })}
            </FlexCol>
          ) : null}
        </FlexCol>
      </div>
    )
  }

  const VtxoLine = ({ vtxo }: { vtxo: Vtxo }) => {
    const now: TimeHeight = { timestamp: new Date() }
    const expiryMs = vtxo.expiresAt?.getTime()
    const satsAmount = config.showBalance ? prettyNumber(vtxo.value) : prettyHide(vtxo.value)
    const assetsAmounts = vtxo.assets?.length
      ? vtxo.assets.map((a) => {
          const meta = assetMetadataCache.get(a.assetId)?.metadata
          const decimals = meta?.decimals ?? 0
          const shortId = `${a.assetId.slice(0, 8)}...`
          const label = meta?.ticker ? `${meta.ticker} (${shortId})` : shortId
          return { text: `${prettyAssetAmount(a.amount, decimals)} ${label}`, assetId: a.assetId }
        })
      : []
    const expiry = expiryMs ? localizedAgo(expiryMs, t) : t('common.unknown')
    const tags = (
      <FlexRow centered>
        {isSubdust(vtxo, operatorInfo.dust)
          ? Tags.subdust
          : canRecoverOnchain(vtxo, now)
            ? Tags.recoverable
            : wallet.thresholdMs && isVtxoExpiringSoon(vtxo, wallet.thresholdMs)
              ? Tags.expiring
              : !vtxo.isSpent && !vtxo.isSwept && !vtxo.isPreconfirmed
                ? Tags.settled
                : null}
      </FlexRow>
    )
    return (
      <CoinLine
        amount={`${satsAmount} ${t('common.sats')}`}
        assets={assetsAmounts}
        expiry={expiry}
        onchain={false}
        tags={tags}
        txid={vtxo.txid}
      />
    )
  }

  const UtxoLine = ({ utxo }: { utxo: ExtendedCoin }) => {
    const expiration = Number(operatorInfo.boardingExitDelay)
    const amount = config.showBalance ? prettyNumber(utxo.value) : prettyHide(utxo.value)
    const expiry = utxo.status.block_time ? localizedAgo(utxo.status.block_time + expiration, t) : ''
    const tags = (
      <FlexRow centered>
        {!utxo.status.block_time ? Tags.unconfirmed : isSubdust(utxo, operatorInfo.dust) ? Tags.subdust : null}
      </FlexRow>
    )
    return <CoinLine amount={`${amount} ${t('common.sats')}`} expiry={expiry} onchain tags={tags} txid={utxo.txid} />
  }

  return (
    <>
      <Header
        auxFunc={() => setShowList(!showList)}
        auxText={showList ? t('vtxos.date') : t('vtxos.coins')}
        back
        text={showList ? t('vtxos.title') : t('vtxos.nextRenewal')}
      />
      <Content>
        <Padded>
          <FlexCol className='scroll-fade settings-page sp-settings' gap='1.25rem'>
            <ErrorMessage error={Boolean(error)} text={error} />
            {rollingover ? (
              <Info
                color='brand-red-text'
                icon={<Loader2 size={16} strokeWidth={1.75} className='animate-spin motion-reduce:animate-none' />}
                title={t('vtxos.renewing')}
              >
                <Text wrap>{t('loading.renewing')}</Text>
              </Info>
            ) : null}
            {listableVtxos.length + allUtxos.length === 0 ? (
              <EmptyCoinsList />
            ) : showList ? (
              <FlexCol gap='1.5rem'>
                {success ? <WarningBox green text={t('vtxos.coinsRenewed')} /> : null}
                {listableVtxos.length > 0 ? (
                  <FlexCol gap='0.625rem'>
                    <p className='sp-eyebrow'>{t('vtxos.coinsWithAmount')}</p>
                    {listableVtxos.map((v: ExtendedVirtualCoin) => (
                      <VtxoLine key={v.txid} vtxo={v} />
                    ))}
                  </FlexCol>
                ) : null}
                {!hideUtxos && allUtxos.length > 0 ? (
                  <FlexCol gap='0.625rem'>
                    <p className='sp-eyebrow'>{t('vtxos.boardingUtxos')}</p>
                    {allUtxos.map((u: ExtendedCoin) => (
                      <UtxoLine key={u.txid} utxo={u} />
                    ))}
                  </FlexCol>
                ) : null}
              </FlexCol>
            ) : (
              <>
                <FlexCol gap='0.625rem'>
                  <p className='sp-eyebrow'>{t('vtxos.nextRenewal')}</p>
                  <Box>
                    <span className='font-sans text-sm font-medium text-foreground'>
                      {prettyDate(wallet.nextRollover, language)}
                    </span>
                    <span className='sp-mono-data text-xs text-[var(--sp-muted)]'>
                      {localizedAgo(wallet.nextRollover, t)}
                    </span>
                  </Box>
                  {success ? <WarningBox green text={t('vtxos.coinsRenewed')} /> : null}
                </FlexCol>
                <FlexCol gap='0.5rem' className='border-t border-[var(--sp-rule)] pt-4'>
                  <TextSecondary>
                    {t('vtxos.firstExpiration', { time: localizedAgo(wallet.nextRollover, t) })}
                  </TextSecondary>
                  {wallet.thresholdMs ? (
                    <TextSecondary>
                      {t('vtxos.automaticRenewal', { time: localizedDelta(Math.floor(wallet.thresholdMs / 1_000), t) })}
                    </TextSecondary>
                  ) : null}
                  {startTime && duration ? (
                    <>
                      <TextSecondary>{t('vtxos.settlementFees')}</TextSecondary>
                      <TextSecondary>
                        {t('vtxos.nextMarketHour', {
                          date: prettyDate(startTime, language),
                          ago: localizedAgo(startTime, t),
                          duration: localizedDelta(duration, t),
                        })}
                      </TextSecondary>
                    </>
                  ) : null}
                </FlexCol>
              </>
            )}
          </FlexCol>
        </Padded>
      </Content>
      {utxoTxsAllowed() && vtxoTxsAllowed() ? (
        <>
          <ButtonsOnBottom>
            {hasInputsToSettle && !hideUtxos ? (
              <Button
                onClick={handleRollover}
                label={label}
                disabled={rollingover || !aboveDust || operatorUnavailable}
              />
            ) : null}
            {wallet.nextRollover ? (
              <Button onClick={() => setReminderIsOpen(true)} label={t('transaction.addReminder')} secondary />
            ) : null}
          </ButtonsOnBottom>
          <Reminder
            callback={() => setReminderIsOpen(false)}
            duration={duration}
            isOpen={reminderIsOpen}
            name={t('vtxos.virtualCoinRenewal')}
            startTime={wallet.nextRollover}
          />
        </>
      ) : null}
    </>
  )
}
