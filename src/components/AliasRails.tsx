import { useCallback, useContext, useEffect, useLayoutEffect, useId, useMemo, useRef, useState } from 'react'
import type { ServiceWorkerWallet } from '@arkade-os/sdk'
import {
  AlertCircle,
  Bitcoin,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Copy,
  KeyRound,
  Loader2,
  Orbit,
  QrCode,
  RefreshCw,
  Zap,
} from 'lucide-react'
import { Switch } from '@/components/ui/switch'
import { detectAliasKeys } from '../lib/detectAliasKeys'
import { isPilotAddress } from '../lib/aliasClaim'
import {
  publicKeyFields,
  keyValues,
  type AliasPublicKeys,
  fetchAliasRails,
  filterEligibleRailsAliases,
  hasActiveRail,
  isAliasRailsCommitConfirmed,
  isEligibleRailsContext,
  isRailsEqual,
  isValidBlinkAddress,
  saveAliasRails,
  sha256Hex,
  translateAliasRailsError,
  type AliasRails as AliasRailsFlags,
  type AliasRailsState,
} from '../lib/aliasRails'
import { bip353Available } from '../lib/aliasControl'
import { prepareBoarding, walletSigner } from '../lib/bip353'
import { lightningAliasLnurl } from '../lib/lightningAlias'
import { copyToClipboard } from '../lib/clipboard'
import { btcRecordAlias } from '../lib/satspath'
import { useTranslation } from '../providers/language'
import { OperatorContext } from '../providers/operator'
import Bip353Panel from './Bip353Panel'
import Button from './Button'
import LightningAliasCheck from './LightningAliasCheck'
import QrCodeDisplay from './QrCode'
import './alias-ui.css'

type RailKey = keyof AliasRailsFlags
type LightningMode = 'keep' | 'external' | 'native'
type SavePhase = 'signing' | 'posting'
type AwaitingPublish = {
  publicKeys?: AliasPublicKeys
  readonly revision: number
  readonly rails: AliasRailsFlags
  readonly lightningAddress?: string | null
  readonly priorLightningAddress?: string
  readonly priorHasBolt12?: true
  readonly priorLightningDisabled?: true
}

const RAIL_ORDER: readonly RailKey[] = ['lightning', 'ark', 'onchain']
const MAX_AUTO_REFRESH = 4
const AUTO_REFRESH_MS = 10_000

type Props = {
  candidates: readonly string[]
  onSelection?: (alias?: string) => void
  initialAlias?: string
  wallet: ServiceWorkerWallet | undefined
  arkAddress: string | undefined
  network: string | undefined
  hasNetworkMismatch: boolean
  isScopeValid: () => boolean
  scopeKey: string
  savedPublicKeys?: AliasPublicKeys
  savedLightningAddress?: string
  onBusyChange?: (busy: boolean) => void
  onPublished?: () => void
}

type EditorProps = {
  alias: string
  aliases: readonly string[]
  onSelectAlias: (alias: string) => void
  wallet: ServiceWorkerWallet | undefined
  arkAddress: string | undefined
  network: string | undefined
  isScopeValid: () => boolean
  savedPublicKeys?: AliasPublicKeys
  savedLightningAddress?: string
  awaiting: AwaitingPublish | undefined
  confirmed: AliasRailsState | undefined
  onAwaitPublish: (alias: string, awaiting: AwaitingPublish) => void
  onClearAwaiting: (alias: string) => void
  onConfirmed: (alias: string, info: AliasRailsState) => void
  onClearConfirmed: (alias: string) => void
  onLegacyPendingCleared: () => void
  onBusyChange: (busy: boolean) => void
}

function AliasRailsEditor({
  alias,
  aliases,
  onSelectAlias,
  wallet,
  arkAddress,
  network,
  isScopeValid,
  savedPublicKeys,
  savedLightningAddress,
  awaiting,
  confirmed,
  onAwaitPublish,
  onClearAwaiting,
  onConfirmed,
  onClearConfirmed,
  onLegacyPendingCleared,
  onBusyChange,
}: EditorProps) {
  const { t } = useTranslation()
  const { operatorInfo } = useContext(OperatorContext)
  const selectId = useId()
  const minHintId = useId()
  const lightningId = useId()
  const arkId = useId()
  const onchainId = useId()
  const receiverGroupName = useId()

  const [state, setState] = useState<AliasRailsState>()
  const [draft, setDraft] = useState<AliasRailsFlags>()
  const [lightningMode, setLightningMode] = useState<LightningMode>('keep')
  const [selectedExternal, setSelectedExternal] = useState<string>()
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [savePhase, setSavePhase] = useState<SavePhase>()
  const [digestMismatch, setDigestMismatch] = useState(false)
  const [error, setError] = useState<string>()
  const [btcCopied, setBtcCopied] = useState(false)

  const mountedRef = useRef(true)
  const awaitingRef = useRef(awaiting)
  awaitingRef.current = awaiting
  const wasPendingRef = useRef(false)
  const readSeqRef = useRef(0)
  const readAbortRef = useRef<AbortController | null>(null)
  const saveSeqRef = useRef(0)
  const saveAbortRef = useRef<AbortController | null>(null)
  const timerRef = useRef<number | undefined>(undefined)
  const btcCopyTimerRef = useRef<number | undefined>(undefined)
  const autoCountRef = useRef(0)
  const onBusyChangeRef = useRef(onBusyChange)
  onBusyChangeRef.current = onBusyChange

  const validBlinkProposal = isValidBlinkAddress(savedLightningAddress) ? savedLightningAddress : undefined

  const clearTimer = useCallback(() => {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current)
      timerRef.current = undefined
    }
  }, [])

  const loadRails = useCallback(
    async (opts?: { preserveError?: boolean; isAuto?: boolean }) => {
      clearTimer()
      readSeqRef.current += 1
      readAbortRef.current?.abort()
      const seq = readSeqRef.current
      const controller = new AbortController()
      readAbortRef.current = controller
      if (!opts?.isAuto) autoCountRef.current = 0
      setLoading(true)
      if (!opts?.preserveError) setError(undefined)

      const res = await fetchAliasRails(alias, { network, signal: controller.signal })
      if (!mountedRef.current || readSeqRef.current !== seq) return
      readAbortRef.current = null
      setLoading(false)

      if (!res.ok) {
        if (res.code === 'aborted') return
        if (awaitingRef.current === undefined) {
          setState(undefined)
          setDraft(undefined)
          setLightningMode('keep')
          setSelectedExternal(undefined)
        } else if (autoCountRef.current < MAX_AUTO_REFRESH) {
          autoCountRef.current += 1
          timerRef.current = window.setTimeout(() => void loadRails({ isAuto: true }), AUTO_REFRESH_MS)
        }
        if (!opts?.preserveError) setError(translateAliasRailsError(res.code, t))
        return
      }

      let mismatch = false
      if (arkAddress && isPilotAddress(arkAddress)) {
        mismatch = (await sha256Hex(arkAddress)) !== res.state.digest
        if (!mountedRef.current || readSeqRef.current !== seq) return
      }

      setDigestMismatch(mismatch)
      setState(res.state)
      setDraft({ ...res.state.rails })
      setLightningMode('keep')
      setSelectedExternal(undefined)
      if (mismatch) {
        setError(t('alias.railsErrorDigestMismatch'))
        return
      }

      if (res.state.pending) onClearConfirmed(alias)

      const currentAwaiting = awaitingRef.current
      if (currentAwaiting !== undefined) {
        const stillPending = res.state.pending || res.state.revision < currentAwaiting.revision
        if (stillPending) {
          wasPendingRef.current = true
          if (autoCountRef.current < MAX_AUTO_REFRESH) {
            autoCountRef.current += 1
            timerRef.current = window.setTimeout(() => void loadRails({ isAuto: true }), AUTO_REFRESH_MS)
          }
          return
        }

        wasPendingRef.current = false
        awaitingRef.current = undefined
        autoCountRef.current = 0
        if (isAliasRailsCommitConfirmed(res.state, currentAwaiting)) {
          onConfirmed(alias, res.state)
          if (!opts?.preserveError) setError(undefined)
        } else {
          onClearAwaiting(alias)
          onClearConfirmed(alias)
          setError(t('alias.railsErrorConflict'))
        }
        return
      }

      if (res.state.pending) {
        wasPendingRef.current = true
        if (autoCountRef.current < MAX_AUTO_REFRESH) {
          autoCountRef.current += 1
          timerRef.current = window.setTimeout(() => void loadRails({ isAuto: true }), AUTO_REFRESH_MS)
        }
        return
      }

      if (wasPendingRef.current) {
        wasPendingRef.current = false
        onLegacyPendingCleared()
      }
      autoCountRef.current = 0
      if (!opts?.preserveError) setError(undefined)
    },
    [alias, arkAddress, clearTimer, network, onClearAwaiting, onClearConfirmed, onConfirmed, onLegacyPendingCleared, t],
  )

  useEffect(() => {
    mountedRef.current = true
    void loadRails()
    return () => {
      mountedRef.current = false
      clearTimer()
      if (btcCopyTimerRef.current !== undefined) {
        window.clearTimeout(btcCopyTimerRef.current)
        btcCopyTimerRef.current = undefined
      }
      readSeqRef.current += 1
      readAbortRef.current?.abort()
      saveSeqRef.current += 1
      saveAbortRef.current?.abort()
      onBusyChangeRef.current(false)
    }
  }, [clearTimer, loadRails])

  useEffect(() => {
    setBtcCopied(false)
    if (btcCopyTimerRef.current !== undefined) {
      window.clearTimeout(btcCopyTimerRef.current)
      btcCopyTimerRef.current = undefined
    }
  }, [alias])

  const handleCopyBtcAlias = async (value: string) => {
    if (!(await copyToClipboard(value)) || !mountedRef.current) return
    setBtcCopied(true)
    if (btcCopyTimerRef.current !== undefined) window.clearTimeout(btcCopyTimerRef.current)
    btcCopyTimerRef.current = window.setTimeout(() => {
      if (mountedRef.current) setBtcCopied(false)
    }, 1500)
  }

  useEffect(() => {
    onBusyChangeRef.current(saving)
  }, [saving])

  // Prevent stale destination selection if the saved proposal changes or is removed.
  useEffect(() => {
    if (lightningMode === 'external' && (!validBlinkProposal || selectedExternal !== validBlinkProposal)) {
      setLightningMode('keep')
      setSelectedExternal(undefined)
    }
  }, [lightningMode, selectedExternal, validBlinkProposal])

  // Prevent stale destination selection when LN is disabled or alias has a BOLT12 offer.
  useEffect(() => {
    if (lightningMode !== 'keep' && (!draft?.lightning || state?.hasBolt12)) {
      setLightningMode('keep')
      setSelectedExternal(undefined)
    }
  }, [draft?.lightning, lightningMode, state?.hasBolt12])

  const isPending = Boolean(state?.pending || awaiting !== undefined)
  const locked = loading || saving || !state || !draft || isPending || digestMismatch

  const canSelectExternal = Boolean(
    state &&
      draft &&
      !state.hasBolt12 &&
      draft.lightning &&
      validBlinkProposal &&
      state.lightningAddress !== validBlinkProposal,
  )
  const canSelectNative = Boolean(
    state &&
      draft &&
      !state.hasBolt12 &&
      draft.lightning &&
      (state.lightningAddress !== undefined || !state.rails.lightning),
  )

  const requestedLightningAddress: string | null | undefined =
    state && draft && !state.hasBolt12 && draft.lightning
      ? lightningMode === 'external' &&
        selectedExternal &&
        selectedExternal === validBlinkProposal &&
        selectedExternal !== state.lightningAddress
        ? selectedExternal
        : lightningMode === 'native' && canSelectNative
          ? null
          : undefined
      : undefined

  const confirmationMatches =
    confirmed &&
    state &&
    !digestMismatch &&
    confirmed.alias === alias &&
    confirmed.revision === state.revision &&
    isRailsEqual(confirmed.rails, state.rails) &&
    confirmed.lightningAddress === state.lightningAddress &&
    confirmed.hasBolt12 === state.hasBolt12
  const isRailsDirty = Boolean(state && draft && !isRailsEqual(draft, state.rails))
  const isDestinationDirty = requestedLightningAddress !== undefined
  const proposal = Object.fromEntries(
    publicKeyFields.flatMap((field) => (savedPublicKeys?.[field] ? [[field, savedPublicKeys[field]]] : [])),
  )
  const [approval, setApproval] = useState<string>()
  const review = JSON.stringify([alias, state?.revision, proposal])
  const changedKeys = keyValues(proposal) !== keyValues(state?.publicKeys)
  const includeKeys = changedKeys && approval === review
  const isDirty = isRailsDirty || isDestinationDirty || includeKeys
  const activeCount = draft ? (draft.ark ? 1 : 0) + (draft.lightning ? 1 : 0) + (draft.onchain ? 1 : 0) : 0
  const canSign = Boolean(wallet && arkAddress && isPilotAddress(arkAddress))

  const showReceiverSection = Boolean(
    state &&
      draft &&
      (state.hasBolt12 ||
        state.lightningAddress !== undefined ||
        savedLightningAddress !== undefined ||
        (!state.rails.lightning && draft.lightning)),
  )

  const handleToggle = (rail: RailKey, next: boolean) => {
    if (locked || !draft) return
    const updated = { ...draft, [rail]: next }
    if (!hasActiveRail(updated)) return
    setDraft(updated)
    if (rail === 'lightning' && !next) {
      setLightningMode('keep')
      setSelectedExternal(undefined)
    }
    onClearConfirmed(alias)
    setError(undefined)
  }

  const handleLightningModeChange = (mode: LightningMode) => {
    if (locked || !state || !draft || state.hasBolt12 || !draft.lightning) return
    if (mode === 'external') {
      if (!canSelectExternal || !validBlinkProposal) return
      setLightningMode('external')
      setSelectedExternal(validBlinkProposal)
    } else if (mode === 'native') {
      if (!canSelectNative) return
      setLightningMode('native')
      setSelectedExternal(undefined)
    } else {
      setLightningMode('keep')
      setSelectedExternal(undefined)
    }
    onClearConfirmed(alias)
    setError(undefined)
  }

  const handleSave = async (automatic = false) => {
    if (locked || !state || !draft || (automatic ? isDirty : !isDirty) || !hasActiveRail(draft)) return
    if (!wallet || !arkAddress || !isPilotAddress(arkAddress)) {
      setError(t('alias.railsErrorWalletMismatch'))
      return
    }
    const nextLightningAddress = requestedLightningAddress
    saveSeqRef.current += 1
    saveAbortRef.current?.abort()
    const seq = saveSeqRef.current
    const controller = new AbortController()
    saveAbortRef.current = controller
    onClearConfirmed(alias)
    setSaving(true)
    setSavePhase('signing')
    onBusyChangeRef.current(true)
    setError(undefined)

    let keys = includeKeys ? proposal : undefined
    if (automatic) {
      try {
        const boarding = state.rails.onchain ? await wallet.getBoardingAddress() : ''
        if (controller.signal.aborted || !isScopeValid()) throw Error()
        keys = await detectAliasKeys(state, arkAddress, boarding, controller.signal)
        if (
          !isScopeValid() ||
          controller.signal.aborted ||
          (state.rails.onchain && boarding !== (await wallet.getBoardingAddress()))
        )
          throw Error()
        if (publicKeyFields.some((field) => state.publicKeys?.[field] && state.publicKeys[field] !== keys?.[field]))
          throw Error()
      } catch {
        if (mountedRef.current && saveSeqRef.current === seq) {
          saveAbortRef.current = null
          setSaving(false)
          setSavePhase(undefined)
          onBusyChangeRef.current(false)
          setError(t('alias.autoKeyError'))
        }
        return
      }
    }
    const res = await saveAliasRails({
      alias,
      state,
      rails: draft,
      ...(keys ? { publicKeys: keys } : {}),
      ...(nextLightningAddress !== undefined ? { lightningAddress: nextLightningAddress } : {}),
      wallet,
      arkAddress,
      unilateralExitDelay: operatorInfo.unilateralExitDelay,
      network,
      isScopeValid,
      signal: controller.signal,
      onPhaseChange: (phase) => {
        if (mountedRef.current && saveSeqRef.current === seq) setSavePhase(phase)
      },
    })
    if (!mountedRef.current || saveSeqRef.current !== seq) return
    saveAbortRef.current = null
    setSaving(false)
    setSavePhase(undefined)
    onBusyChangeRef.current(false)

    if (!res.ok) {
      if (res.code === 'aborted') return
      setError(translateAliasRailsError(res.code, t))
      if (res.code === 'conflict') void loadRails({ preserveError: true })
      return
    }

    const nextAwaiting: AwaitingPublish = {
      revision: res.revision,
      rails: { ...draft },
      ...(keys ? { publicKeys: keys } : {}),
      ...(nextLightningAddress !== undefined ? { lightningAddress: nextLightningAddress } : {}),
      ...(state.lightningAddress !== undefined ? { priorLightningAddress: state.lightningAddress } : {}),
      ...(state.hasBolt12 === true ? { priorHasBolt12: true as const } : {}),
      ...(!state.rails.lightning ? { priorLightningDisabled: true as const } : {}),
    }
    setApproval(undefined)
    awaitingRef.current = nextAwaiting
    setDraft({ ...state.rails })
    setLightningMode('keep')
    setSelectedExternal(undefined)
    onAwaitPublish(alias, nextAwaiting)
    void loadRails()
  }

  const railMeta: Record<RailKey, { label: string; id: string; testId: string; icon: typeof Zap }> = {
    lightning: { label: t('receive.methodLightning'), id: lightningId, testId: 'alias-rail-lightning', icon: Zap },
    ark: { label: t('receive.methodArkade'), id: arkId, testId: 'alias-rail-ark', icon: Orbit },
    onchain: {
      label: `${t('receive.methodBitcoin')} on-chain`,
      id: onchainId,
      testId: 'alias-rail-onchain',
      icon: Bitcoin,
    },
  }

  return (
    <section
      tabIndex={-1}
      aria-label={t('alias.railsTitle')}
      data-testid='alias-rails-section'
      className='flex flex-col gap-3 rounded-[14px] border border-[var(--dw-rule)] bg-background p-3.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)]'
    >
      <h3 className='sr-only'>{t('alias.railsTitle')}</h3>
      <div className='flex items-start justify-between gap-3'>
        <p className='m-0 min-w-0 pt-1 text-xs leading-relaxed text-[var(--dw-muted)]'>{t('alias.railsScopeNotice')}</p>
        <button
          type='button'
          data-testid='alias-rails-refresh'
          disabled={loading || saving}
          onClick={() => void loadRails()}
          className='inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-[var(--dw-rule-strong)] bg-[var(--dw-surface)] px-3.5 text-xs font-medium text-[var(--dw-text)] transition-colors hover:bg-[var(--dw-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] disabled:cursor-not-allowed disabled:opacity-50'
        >
          <RefreshCw
            size={13}
            strokeWidth={1.85}
            aria-hidden
            className={loading ? 'motion-safe:animate-spin' : undefined}
          />
          <span>{t('alias.railsRefresh')}</span>
        </button>
      </div>

      <label htmlFor={selectId} className='sr-only'>
        {t('alias.railsSelectLabel')}
      </label>
      <div className='dw-ap-select-wrap'>
        <select
          id={selectId}
          data-testid='alias-rails-select'
          value={alias}
          disabled={saving}
          onChange={(e) => onSelectAlias(e.target.value)}
          className='min-h-11 w-full min-w-0 cursor-pointer rounded-xl border border-[var(--dw-rule-strong)] bg-[var(--dw-plate-bg)] px-3 font-mono text-xs text-[var(--dw-text)] transition-colors hover:border-[var(--dw-plate-rim)] focus:border-[var(--dw-text)] focus-visible:border-[var(--dw-text)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] disabled:cursor-not-allowed disabled:opacity-60'
        >
          {aliases.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </div>

      {saving ? (
        <p
          role='status'
          aria-live='polite'
          data-testid='alias-rails-signing'
          className='dw-ap-callout dw-ap-callout--info m-0 flex items-center gap-2 text-xs leading-snug'
        >
          <Loader2
            size={14}
            strokeWidth={1.85}
            aria-hidden
            className='shrink-0 text-[var(--dw-muted)] motion-safe:animate-spin'
          />
          <span className='min-w-0'>
            {savePhase === 'posting' ? t('alias.railsPostingStatus') : t('alias.railsSigningStatus')}
          </span>
        </p>
      ) : null}

      {isPending ? (
        <p
          role='status'
          aria-live='polite'
          data-testid='alias-rails-pending'
          className='dw-ap-callout dw-ap-callout--warning m-0 flex items-start gap-2 text-xs leading-snug'
        >
          <Clock size={14} strokeWidth={1.85} aria-hidden className='mt-0.5 shrink-0 text-[var(--warning)]' />
          <span className='min-w-0'>
            <span className='font-mono font-semibold wrap-anywhere'>{alias}</span> · {t('alias.railsPendingNotice')}
          </span>
        </p>
      ) : null}

      {!isPending && !saving && confirmationMatches ? (
        <div
          role='status'
          aria-live='polite'
          data-testid='alias-rails-confirmed'
          className='dw-ap-callout dw-ap-callout--success dw-ap-enter flex items-start gap-2 text-xs leading-snug wrap-anywhere'
        >
          <CheckCircle2 size={15} strokeWidth={1.85} aria-hidden className='mt-0.5 shrink-0 text-[var(--success)]' />
          <div className='flex min-w-0 flex-1 flex-col gap-1'>
            <p className='m-0 font-medium text-[var(--dw-text)]'>
              {t('alias.railsConfirmedNotice', { alias: confirmed.alias })}
            </p>
            {confirmed.rails.lightning && !confirmed.hasBolt12 ? (
              <p className='m-0 font-mono text-[11px] wrap-anywhere text-[var(--dw-muted)]'>
                {confirmed.lightningAddress === undefined
                  ? t('alias.railsConfirmedNative')
                  : t('alias.railsConfirmedExternal', { destination: confirmed.lightningAddress })}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}

      {state && draft ? (
        <div className='flex flex-col divide-y divide-[var(--dw-rule)] border-y border-[var(--dw-rule)]'>
          {RAIL_ORDER.map((rail) => {
            const meta = railMeta[rail]
            const Icon = meta.icon
            const checked = draft[rail]
            const isLast = checked && activeCount <= 1
            return (
              <div key={rail} className='flex min-h-12 items-center justify-between gap-3 py-2.5'>
                <div className='flex min-w-0 items-center gap-2.5'>
                  <span
                    aria-hidden
                    className={
                      checked
                        ? 'inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-[var(--dw-rule-strong)] bg-[var(--dw-tint)] text-[var(--dw-text)] transition-colors'
                        : 'inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-[var(--dw-rule)] bg-[var(--dw-tint)] text-[var(--dw-muted)] opacity-70 transition-colors'
                    }
                  >
                    <Icon size={15} strokeWidth={1.75} aria-hidden />
                  </span>
                  <span id={meta.id} className='min-w-0 text-[13px] leading-snug font-medium text-[var(--dw-text)]'>
                    {meta.label}
                  </span>
                </div>
                <Switch
                  checked={checked}
                  disabled={locked || isLast}
                  onCheckedChange={(next) => handleToggle(rail, next)}
                  aria-labelledby={meta.id}
                  aria-describedby={isLast ? minHintId : undefined}
                  data-testid={meta.testId}
                  size='lg'
                />
              </div>
            )
          })}
        </div>
      ) : loading ? (
        <p
          role='status'
          data-testid='alias-rails-loading'
          className='dw-ap-well m-0 flex items-center gap-2 px-3 py-2.5 text-xs text-[var(--dw-muted)]'
        >
          <Loader2 size={14} strokeWidth={1.85} aria-hidden className='shrink-0 motion-safe:animate-spin' />
          <span>{t('alias.railsLoading')}</span>
        </p>
      ) : null}

      {state && !state.hasBolt12 && state.rails.onchain
        ? (() => {
            const btcAlias = btcRecordAlias(alias)
            if (!btcAlias) return null
            return (
              <div
                data-testid='alias-rails-btc-alias'
                className='flex flex-col gap-2.5 rounded-xl border border-[var(--dw-rule)] bg-[var(--dw-surface)] p-3'
              >
                <div className='flex items-center justify-between gap-2'>
                  <span className='dw-ap-eyebrow'>{t('alias.onchainBip353Label')}</span>
                  <button
                    type='button'
                    data-testid='alias-rails-btc-copy'
                    onClick={() => void handleCopyBtcAlias(btcAlias)}
                    className={`inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-3.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] motion-reduce:transition-none ${
                      btcCopied
                        ? 'border-[var(--success)]/45 bg-[var(--success)]/10 text-[var(--success)]'
                        : 'border-[var(--dw-rule-strong)] bg-[var(--dw-plate-bg)] text-[var(--dw-text)] hover:bg-[var(--dw-surface-hover)]'
                    }`}
                  >
                    {btcCopied ? (
                      <Check size={14} strokeWidth={2.2} aria-hidden className='dw-ap-pop shrink-0' />
                    ) : (
                      <Copy size={14} strokeWidth={1.75} aria-hidden className='shrink-0' />
                    )}
                    <span>{btcCopied ? t('common.copied') : t('common.copy')}</span>
                  </button>
                </div>
                <code
                  data-testid='alias-rails-btc-value'
                  className='dw-ap-well block px-2.5 py-2 text-xs leading-relaxed break-all select-all'
                >
                  {btcAlias}
                </code>
                <p className='m-0 text-[11px] leading-relaxed text-[var(--dw-muted)]'>{t('alias.onchainBip353Hint')}</p>
              </div>
            )
          })()
        : null}

      {showReceiverSection && state && draft ? (
        <fieldset
          data-testid='alias-rails-lightning-receiver'
          className='m-0 flex min-w-0 flex-col gap-2.5 border-0 border-t border-[var(--dw-rule)] bg-transparent p-0 pt-3'
        >
          <legend className='max-w-full pr-2 text-xs font-semibold wrap-anywhere text-[var(--dw-text)]'>
            {t('alias.railsLightningLegend', { alias })}
          </legend>

          {state.hasBolt12 ? (
            <p
              data-testid='alias-rails-bolt12-locked'
              className='m-0 text-[11px] leading-relaxed text-[var(--dw-muted)]'
            >
              {t('alias.railsLightningBolt12Locked')}
            </p>
          ) : !draft.lightning ? (
            <p
              data-testid='alias-rails-lightning-disabled'
              className='m-0 text-[11px] leading-relaxed text-[var(--dw-muted)]'
            >
              {t('alias.railsLightningDisabledNote')}
            </p>
          ) : (
            <>
              {state.rails.lightning ? (
                <p
                  data-testid='alias-rails-current-receiver'
                  className='m-0 text-[11px] leading-relaxed wrap-anywhere text-[var(--dw-muted)]'
                >
                  {state.lightningAddress
                    ? t('alias.railsLightningCurrentExternal', { address: state.lightningAddress })
                    : t('alias.railsLightningCurrentNative')}
                </p>
              ) : null}

              <div className='flex flex-col gap-2'>
                <label className='dw-ap-radio-card text-xs'>
                  <input
                    type='radio'
                    name={receiverGroupName}
                    value='keep'
                    checked={lightningMode === 'keep'}
                    disabled={locked}
                    onChange={() => handleLightningModeChange('keep')}
                    data-testid='alias-rails-ln-keep'
                    className='mt-0.5 size-4 shrink-0 accent-[var(--dw-signal)]'
                  />
                  <span className='min-w-0 leading-snug'>{t('alias.railsLightningKeepOption')}</span>
                </label>

                {canSelectExternal && validBlinkProposal ? (
                  <label className='dw-ap-radio-card text-xs'>
                    <input
                      type='radio'
                      name={receiverGroupName}
                      value='external'
                      checked={lightningMode === 'external'}
                      disabled={locked}
                      onChange={() => handleLightningModeChange('external')}
                      data-testid='alias-rails-ln-external'
                      className='mt-0.5 size-4 shrink-0 accent-[var(--dw-signal)]'
                    />
                    <span className='min-w-0 leading-snug wrap-anywhere'>
                      {t('alias.railsLightningUseSaved', { address: validBlinkProposal })}
                    </span>
                  </label>
                ) : null}

                {canSelectNative ? (
                  <label className='dw-ap-radio-card text-xs'>
                    <input
                      type='radio'
                      name={receiverGroupName}
                      value='native'
                      checked={lightningMode === 'native'}
                      disabled={locked}
                      onChange={() => handleLightningModeChange('native')}
                      data-testid='alias-rails-ln-native'
                      className='mt-0.5 size-4 shrink-0 accent-[var(--dw-signal)]'
                    />
                    <span className='min-w-0 leading-snug'>{t('alias.railsLightningNativeOption')}</span>
                  </label>
                ) : null}
              </div>

              {savedLightningAddress && !validBlinkProposal ? (
                <p
                  data-testid='alias-rails-blink-only-note'
                  className='m-0 text-[11px] leading-relaxed text-[var(--dw-muted)]'
                >
                  {t('alias.railsLightningOnlyBlink')}
                </p>
              ) : null}
            </>
          )}
        </fieldset>
      ) : null}

      {state?.rails.lightning && !isPending && !digestMismatch ? (
        <details data-testid='alias-rails-lnurl' className='dw-ap-disclosure'>
          <summary className='dw-ap-disclosure__summary'>
            <span className='dw-ap-disclosure__icon' aria-hidden='true'>
              <QrCode size={15} strokeWidth={1.75} aria-hidden />
            </span>
            <span>{t('lightningAlias.title')}</span>
            <span className='dw-ap-disclosure__chevron' aria-hidden='true'>
              <ChevronDown size={16} strokeWidth={1.75} aria-hidden />
            </span>
          </summary>
          <div className='flex flex-col gap-3 px-0.5 pt-1 pb-3.5'>
            <div className='mx-auto w-full max-w-[16rem] rounded-xl border border-[var(--dw-rule)] bg-background p-3'>
              <QrCodeDisplay value={`lightning:${lightningAliasLnurl(alias)}`} />
            </div>
            <p className='m-0 text-center text-[11px] leading-relaxed text-[var(--dw-muted)]'>
              {t('lightningAlias.hint')}
            </p>
            <Button
              secondary
              label={t('lightningAlias.copy')}
              onClick={() => void copyToClipboard(lightningAliasLnurl(alias))}
              testId='alias-rails-lnurl-copy'
            />
            <LightningAliasCheck key={state.revision} alias={alias} />
          </div>
        </details>
      ) : null}

      {requestedLightningAddress !== undefined ? (
        <div
          role='note'
          data-testid='alias-rails-destination-review'
          className='dw-ap-callout dw-ap-callout--info flex flex-col gap-1'
        >
          <p className='m-0 text-xs font-semibold text-[var(--dw-text)]'>{t('alias.railsReviewHeading')}</p>
          <p className='m-0 text-xs leading-relaxed wrap-anywhere text-[var(--dw-muted)]'>
            {requestedLightningAddress === null
              ? t('alias.railsReviewNative', { alias })
              : t('alias.railsReviewExternal', { alias, address: requestedLightningAddress })}
          </p>
        </div>
      ) : null}

      {state && draft && (isDirty || activeCount <= 1) ? (
        <p id={minHintId} className='m-0 px-0.5 text-[11px] leading-snug text-[var(--dw-muted)]'>
          {isDirty && !isPending ? t('alias.railsUnsavedHint') : t('alias.railsMinimumHint')}
        </p>
      ) : null}

      {error ? (
        <p
          role='alert'
          data-testid='alias-rails-error'
          className='dw-ap-callout dw-ap-callout--danger m-0 flex items-start gap-2 text-xs leading-snug'
        >
          <AlertCircle size={15} strokeWidth={1.85} aria-hidden className='mt-0.5 shrink-0' />
          <span className='min-w-0'>{error}</span>
        </p>
      ) : null}

      {state &&
      canSign &&
      !digestMismatch &&
      (!state.publicKeys?.identityPubkey || (state.rails.ark && !state.publicKeys.arkadeOperatorPubkey)) ? (
        <div className='dw-ap-plate dw-ap-plate--engraved flex flex-col gap-2.5 p-3.5'>
          <div className='relative z-[1] flex items-start gap-3'>
            <span
              aria-hidden
              className='inline-flex size-9 shrink-0 items-center justify-center rounded-xl border border-[var(--dw-signal)]/30 bg-[var(--dw-signal)]/10 text-[var(--dw-action-text)]'
            >
              {state.rails.ark ? (
                <Orbit size={17} strokeWidth={1.85} aria-hidden />
              ) : (
                <KeyRound size={17} strokeWidth={1.85} aria-hidden />
              )}
            </span>
            <p className='m-0 min-w-0 text-xs leading-relaxed text-[var(--dw-text)]'>
              {t(state.rails.ark ? 'alias.autoKeyArk' : 'alias.autoKeyIdentity')}
            </p>
          </div>
          <div className='relative z-[1]'>
            <Button
              className='dw-ap-btn-shine'
              label={t('alias.autoKeyPublish', { alias })}
              disabled={locked || isDirty}
              testId='alias-auto-keys'
              onClick={() => void handleSave(true)}
            />
          </div>
        </div>
      ) : null}
      {state && !digestMismatch && (changedKeys || state.publicKeys) ? (
        <div className='flex flex-col gap-1 pt-1 text-xs'>
          <strong className='font-heading text-[13px] font-semibold wrap-anywhere text-[var(--dw-text)]'>
            {t('alias.tabKeys')} · {alias}
          </strong>
          <details className='dw-ap-disclosure'>
            <summary className='dw-ap-disclosure__summary'>
              <span className='dw-ap-disclosure__icon' aria-hidden='true'>
                <KeyRound size={15} strokeWidth={1.75} aria-hidden />
              </span>
              <span>{t('alias.manualKeyOptions')}</span>
              <span className='dw-ap-disclosure__chevron' aria-hidden='true'>
                <ChevronDown size={16} strokeWidth={1.75} aria-hidden />
              </span>
            </summary>
            <div className='flex flex-col gap-2.5 px-0.5 pt-1 pb-3'>
              {publicKeyFields.map((field, i) =>
                !state.publicKeys?.[field] && !proposal[field] ? null : (
                  <div
                    key={field}
                    className='flex flex-col gap-1.5 border-t border-[var(--dw-rule)] pt-2.5 first:border-t-0 first:pt-0'
                  >
                    <span className='dw-ap-eyebrow'>
                      {t(
                        (['alias.keysIdentityLabel', 'alias.keysLightningLabel', 'alias.keysOperatorLabel'] as const)[
                          i
                        ],
                      )}
                    </span>
                    <code className='dw-ap-well block px-2.5 py-2 text-[11px] leading-relaxed break-all'>
                      <span className='text-[var(--dw-muted)]'>{state.publicKeys?.[field] ?? '—'}</span>
                    </code>
                    {state.publicKeys?.[field] !== proposal[field] && (
                      <code className='block rounded-lg border border-[var(--dw-plate-rim)] border-l-2 border-l-[var(--dw-signal)] bg-[var(--dw-plate-bg)] px-2.5 py-2 font-mono text-[11px] leading-relaxed break-all text-[var(--dw-text)]'>
                        → {proposal[field] ?? '—'}
                      </code>
                    )}
                  </div>
                ),
              )}
              {changedKeys ? (
                <label className='dw-ap-radio-card min-h-11 items-center text-xs font-medium'>
                  <input
                    type='checkbox'
                    data-testid='alias-publish-keys'
                    disabled={locked}
                    checked={includeKeys}
                    onChange={(e) => setApproval(e.target.checked ? review : undefined)}
                    className='size-4 shrink-0 accent-[var(--dw-signal)]'
                  />
                  <span className='min-w-0 leading-snug'>{t('alias.publishKeys')}</span>
                </label>
              ) : null}
            </div>
          </details>
        </div>
      ) : null}
      <Button
        className='dw-ap-btn-shine'
        label={saving ? t('alias.railsSaving') : t('alias.railsSaveAction')}
        disabled={locked || !isDirty || !draft || !hasActiveRail(draft) || !canSign}
        loading={saving}
        testId='alias-rails-save'
        onClick={() => void handleSave()}
      />

      {canSign && wallet && arkAddress && !digestMismatch && bip353Available() ? (
        <Bip353Panel
          key={alias}
          alias={alias}
          boarding={
            state?.rails.onchain && !locked && !isDirty && network === 'bitcoin'
              ? () =>
                  prepareBoarding(
                    wallet,
                    alias,
                    arkAddress,
                    operatorInfo.unilateralExitDelay,
                    operatorInfo.boardingExitDelay,
                    isScopeValid,
                  )
              : undefined
          }
          autoPublish={Boolean(confirmationMatches)}
          lightning={state?.rails.lightning}
          sign={walletSigner(wallet, arkAddress, operatorInfo.unilateralExitDelay)}
        />
      ) : null}
    </section>
  )
}

export default function AliasRails({
  candidates,
  onSelection,
  initialAlias,
  wallet,
  arkAddress,
  network,
  hasNetworkMismatch,
  isScopeValid,
  scopeKey,
  savedPublicKeys,
  savedLightningAddress,
  onBusyChange,
  onPublished,
}: Props) {
  const eligible = isEligibleRailsContext(network) && !hasNetworkMismatch
  const aliases = useMemo(
    () => (eligible ? filterEligibleRailsAliases(candidates, network) : []),
    [candidates, eligible, network],
  )
  const scopeId = `${scopeKey}|${arkAddress ?? ''}`
  const onPublishedRef = useRef(onPublished)
  onPublishedRef.current = onPublished
  const onBusyChangeRef = useRef(onBusyChange)
  onBusyChangeRef.current = onBusyChange

  const [remembered, setRemembered] = useState<{ scopeId: string; aliases: string[]; selected: string }>({
    scopeId,
    aliases: [],
    selected: initialAlias ?? '',
  })
  const [awaitingState, setAwaitingState] = useState<{ scopeId: string; map: Record<string, AwaitingPublish> }>({
    scopeId,
    map: {},
  })
  const [confirmedState, setConfirmedState] = useState<{ scopeId: string; map: Record<string, AliasRailsState> }>({
    scopeId,
    map: {},
  })

  useEffect(() => {
    if (!eligible || aliases.length === 0) return
    setRemembered((prev) => {
      const prevSelected = prev.scopeId === scopeId ? prev.selected : ''
      const selected = aliases.includes(prevSelected) ? prevSelected : aliases[0]
      if (
        prev.scopeId === scopeId &&
        prev.selected === selected &&
        prev.aliases.length === aliases.length &&
        prev.aliases.every((a, i) => a === aliases[i])
      ) {
        return prev
      }
      return { scopeId, aliases, selected }
    })
  }, [aliases, eligible, scopeId])

  useEffect(() => {
    if (!eligible) onBusyChangeRef.current?.(false)
  }, [eligible])

  const handleSelectAlias = useCallback(
    (next: string) => {
      setRemembered((prev) => ({
        scopeId,
        aliases: prev.scopeId === scopeId ? prev.aliases : aliases,
        selected: next,
      }))
    },
    [aliases, scopeId],
  )

  const handleAwait = useCallback(
    (alias: string, awaiting: AwaitingPublish) => {
      setAwaitingState((prev) => ({
        scopeId,
        map: { ...(prev.scopeId === scopeId ? prev.map : {}), [alias]: awaiting },
      }))
    },
    [scopeId],
  )

  const handleClearAwaiting = useCallback(
    (alias: string) => {
      setAwaitingState((prev) => {
        if (prev.scopeId !== scopeId || !(alias in prev.map)) return prev
        const next = { ...prev.map }
        delete next[alias]
        return { scopeId, map: next }
      })
    },
    [scopeId],
  )

  const handleConfirmed = useCallback(
    (alias: string, info: AliasRailsState) => {
      setAwaitingState((prev) => {
        if (prev.scopeId !== scopeId || !(alias in prev.map)) return prev
        const next = { ...prev.map }
        delete next[alias]
        return { scopeId, map: next }
      })
      setConfirmedState((prev) => ({
        scopeId,
        map: { ...(prev.scopeId === scopeId ? prev.map : {}), [alias]: info },
      }))
      onPublishedRef.current?.()
    },
    [scopeId],
  )

  const handleClearConfirmed = useCallback(
    (alias: string) => {
      setConfirmedState((prev) => {
        if (prev.scopeId !== scopeId || !(alias in prev.map)) return prev
        const next = { ...prev.map }
        delete next[alias]
        return { scopeId, map: next }
      })
    },
    [scopeId],
  )

  const handleLegacyPendingCleared = useCallback(() => {
    onPublishedRef.current?.()
  }, [])

  const handleBusyChange = useCallback((busy: boolean) => {
    onBusyChangeRef.current?.(busy)
  }, [])

  const effectiveAliases =
    eligible && aliases.length > 0 ? aliases : eligible && remembered.scopeId === scopeId ? remembered.aliases : []

  const preferredSelected = remembered.scopeId === scopeId ? remembered.selected : ''
  const activeAlias = effectiveAliases.includes(preferredSelected) ? preferredSelected : effectiveAliases[0]
  useLayoutEffect(() => {
    onSelection?.(activeAlias)
  }, [activeAlias, onSelection])
  if (!eligible || !activeAlias) return null
  const awaitingMap = awaitingState.scopeId === scopeId ? awaitingState.map : {}
  const confirmedMap = confirmedState.scopeId === scopeId ? confirmedState.map : {}

  return (
    <AliasRailsEditor
      key={`${scopeId}|${activeAlias}`}
      alias={activeAlias}
      aliases={effectiveAliases}
      onSelectAlias={handleSelectAlias}
      wallet={wallet}
      arkAddress={arkAddress}
      network={network}
      isScopeValid={isScopeValid}
      savedPublicKeys={savedPublicKeys}
      savedLightningAddress={savedLightningAddress}
      awaiting={awaitingMap[activeAlias]}
      confirmed={confirmedMap[activeAlias]}
      onAwaitPublish={handleAwait}
      onClearAwaiting={handleClearAwaiting}
      onConfirmed={handleConfirmed}
      onClearConfirmed={handleClearConfirmed}
      onLegacyPendingCleared={handleLegacyPendingCleared}
      onBusyChange={handleBusyChange}
    />
  )
}
