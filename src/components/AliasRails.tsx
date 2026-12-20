import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ServiceWorkerWallet } from '@arkade-os/sdk'
import { RefreshCw } from 'lucide-react'
import { Switch } from '@/components/ui/switch'
import { isPilotAddress } from '../lib/aliasClaim'
import {
  fetchAliasRails,
  filterEligibleRailsAliases,
  hasActiveRail,
  isEligibleRailsContext,
  isRailsEqual,
  saveAliasRails,
  sha256Hex,
  translateAliasRailsError,
  type AliasRails as AliasRailsFlags,
  type AliasRailsState,
} from '../lib/aliasRails'
import { useTranslation } from '../providers/language'
import { OperatorContext } from '../providers/operator'
import Button from './Button'

type RailKey = keyof AliasRailsFlags
const RAIL_ORDER: readonly RailKey[] = ['lightning', 'ark', 'onchain']
const MAX_AUTO_REFRESH = 4
const AUTO_REFRESH_MS = 10_000

type Props = {
  candidates: readonly string[]
  wallet: ServiceWorkerWallet | undefined
  arkAddress: string | undefined
  network: string | undefined
  hasNetworkMismatch: boolean
  isScopeValid: () => boolean
  scopeKey: string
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
  awaitingRevision: number | undefined
  onAwaitRevision: (alias: string, revision: number) => void
  onConfirmed: (alias: string) => void
}

function AliasRailsEditor({
  alias,
  aliases,
  onSelectAlias,
  wallet,
  arkAddress,
  network,
  isScopeValid,
  awaitingRevision,
  onAwaitRevision,
  onConfirmed,
}: EditorProps) {
  const { t } = useTranslation()
  const { operatorInfo } = useContext(OperatorContext)
  const selectId = useId()
  const minHintId = useId()
  const lightningId = useId()
  const arkId = useId()
  const onchainId = useId()

  const [state, setState] = useState<AliasRailsState>()
  const [draft, setDraft] = useState<AliasRailsFlags>()
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [digestMismatch, setDigestMismatch] = useState(false)
  const [error, setError] = useState<string>()

  const mountedRef = useRef(true)
  const awaitingRef = useRef(awaitingRevision)
  awaitingRef.current = awaitingRevision
  const wasPendingRef = useRef(false)
  const readSeqRef = useRef(0)
  const readAbortRef = useRef<AbortController | null>(null)
  const saveSeqRef = useRef(0)
  const saveAbortRef = useRef<AbortController | null>(null)
  const timerRef = useRef<number | undefined>(undefined)
  const autoCountRef = useRef(0)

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
      if (mismatch) {
        setError(t('alias.railsErrorDigestMismatch'))
        return
      }

      const targetRev = awaitingRef.current
      const stillPending = res.state.pending || (targetRev !== undefined && res.state.revision < targetRev)
      if (stillPending) {
        wasPendingRef.current = true
        if (autoCountRef.current < MAX_AUTO_REFRESH) {
          autoCountRef.current += 1
          timerRef.current = window.setTimeout(() => void loadRails({ isAuto: true }), AUTO_REFRESH_MS)
        }
        return
      }

      if (targetRev !== undefined || wasPendingRef.current) {
        wasPendingRef.current = false
        onConfirmed(alias)
      }
      autoCountRef.current = 0
      if (!opts?.preserveError) setError(undefined)
    },
    [alias, arkAddress, clearTimer, network, onConfirmed, t],
  )

  useEffect(() => {
    mountedRef.current = true
    void loadRails()
    return () => {
      mountedRef.current = false
      clearTimer()
      readSeqRef.current += 1
      readAbortRef.current?.abort()
      saveSeqRef.current += 1
      saveAbortRef.current?.abort()
    }
  }, [clearTimer, loadRails])

  const isPending = Boolean(state?.pending || awaitingRevision !== undefined)
  const locked = loading || saving || !state || !draft || isPending || digestMismatch
  const isDirty = Boolean(state && draft && !isRailsEqual(draft, state.rails))
  const activeCount = draft ? (draft.ark ? 1 : 0) + (draft.lightning ? 1 : 0) + (draft.onchain ? 1 : 0) : 0
  const canSign = Boolean(wallet && arkAddress && isPilotAddress(arkAddress))

  const handleToggle = (rail: RailKey, next: boolean) => {
    if (locked || !draft) return
    const updated = { ...draft, [rail]: next }
    if (!hasActiveRail(updated)) return
    setDraft(updated)
    setError(undefined)
  }

  const handleSave = async () => {
    if (locked || !state || !draft || !isDirty || !hasActiveRail(draft)) return
    if (!wallet || !arkAddress || !isPilotAddress(arkAddress)) {
      setError(t('alias.railsErrorWalletMismatch'))
      return
    }
    saveSeqRef.current += 1
    saveAbortRef.current?.abort()
    const seq = saveSeqRef.current
    const controller = new AbortController()
    saveAbortRef.current = controller
    setSaving(true)
    setError(undefined)

    const res = await saveAliasRails({
      alias,
      state,
      rails: draft,
      wallet,
      arkAddress,
      unilateralExitDelay: operatorInfo.unilateralExitDelay,
      network,
      isScopeValid,
      signal: controller.signal,
    })
    if (!mountedRef.current || saveSeqRef.current !== seq) return
    saveAbortRef.current = null
    setSaving(false)

    if (!res.ok) {
      if (res.code === 'aborted') return
      setError(translateAliasRailsError(res.code, t))
      if (res.code === 'conflict') void loadRails({ preserveError: true })
      return
    }

    awaitingRef.current = res.revision
    setDraft({ ...state.rails })
    onAwaitRevision(alias, res.revision)
    void loadRails()
  }

  const railMeta: Record<RailKey, { label: string; id: string; testId: string }> = {
    lightning: { label: t('receive.methodLightning'), id: lightningId, testId: 'alias-rail-lightning' },
    ark: { label: t('receive.methodArkade'), id: arkId, testId: 'alias-rail-ark' },
    onchain: { label: `${t('receive.methodBitcoin')} on-chain`, id: onchainId, testId: 'alias-rail-onchain' },
  }

  return (
    <section
      aria-label={t('alias.railsTitle')}
      data-testid='alias-rails-section'
      className='flex flex-col gap-2 rounded-[12px] border border-border bg-background p-3'
    >
      <div className='flex items-center justify-between gap-2'>
        <h3 className='font-heading text-xs font-semibold text-foreground'>{t('alias.railsTitle')}</h3>
        <button
          type='button'
          data-testid='alias-rails-refresh'
          disabled={loading || saving}
          onClick={() => void loadRails()}
          className='inline-flex min-h-9 shrink-0 items-center gap-1 rounded-[8px] border border-border bg-card px-2 font-mono text-[10px] text-foreground uppercase hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] disabled:opacity-50'
        >
          <RefreshCw size={12} strokeWidth={1.75} aria-hidden className={loading ? 'animate-spin' : undefined} />
          <span>{t('alias.railsRefresh')}</span>
        </button>
      </div>

      <p className='text-[11px] leading-snug text-muted-foreground'>{t('alias.railsScopeNotice')}</p>

      <label htmlFor={selectId} className='sr-only'>
        {t('alias.railsSelectLabel')}
      </label>
      <select
        id={selectId}
        data-testid='alias-rails-select'
        value={alias}
        disabled={saving}
        onChange={(e) => onSelectAlias(e.target.value)}
        className='h-10 w-full min-w-0 rounded-[8px] border border-border bg-card px-2.5 font-mono text-xs text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] disabled:opacity-60'
      >
        {aliases.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </select>

      {isPending ? (
        <p
          role='status'
          aria-live='polite'
          data-testid='alias-rails-pending'
          className='rounded-[8px] border border-border bg-card px-2.5 py-1.5 text-[11px] leading-snug text-foreground'
        >
          {t('alias.railsPendingNotice')}
        </p>
      ) : null}

      {state && draft ? (
        <div className='flex flex-col divide-y divide-border rounded-[10px] border border-border bg-card'>
          {RAIL_ORDER.map((rail) => {
            const meta = railMeta[rail]
            const checked = draft[rail]
            const isLast = checked && activeCount <= 1
            return (
              <div key={rail} className='flex min-h-[44px] items-center justify-between gap-3 px-3'>
                <span id={meta.id} className='text-xs font-medium text-foreground'>
                  {meta.label}
                </span>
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
        <p role='status' data-testid='alias-rails-loading' className='font-mono text-xs text-muted-foreground'>
          {t('alias.railsLoading')}
        </p>
      ) : null}

      {state && draft && (isDirty || activeCount <= 1) ? (
        <p id={minHintId} className='text-[11px] leading-snug text-muted-foreground'>
          {isDirty && !isPending ? t('alias.railsUnsavedHint') : t('alias.railsMinimumHint')}
        </p>
      ) : null}

      {error ? (
        <p
          role='alert'
          data-testid='alias-rails-error'
          className='rounded-[8px] border border-[var(--brand-red-text)]/35 bg-card px-2.5 py-1.5 text-[11px] leading-snug text-[var(--brand-red-text)]'
        >
          {error}
        </p>
      ) : null}

      <Button
        label={saving ? t('alias.railsSaving') : t('alias.railsSaveAction')}
        disabled={locked || !isDirty || !draft || !hasActiveRail(draft) || !canSign}
        loading={saving}
        testId='alias-rails-save'
        onClick={() => void handleSave()}
      />
    </section>
  )
}

export default function AliasRails({
  candidates,
  wallet,
  arkAddress,
  network,
  hasNetworkMismatch,
  isScopeValid,
  scopeKey,
  onPublished,
}: Props) {
  const eligible = isEligibleRailsContext(network) && !hasNetworkMismatch
  const aliases = useMemo(
    () => (eligible ? filterEligibleRailsAliases(candidates, network) : []),
    [candidates, eligible, network],
  )
  const [selectedAlias, setSelectedAlias] = useState('')
  const scopeId = `${scopeKey}|${arkAddress ?? ''}`
  const [awaitingState, setAwaitingState] = useState<{ scopeId: string; map: Record<string, number> }>({
    scopeId,
    map: {},
  })
  const awaitingMap = awaitingState.scopeId === scopeId ? awaitingState.map : {}

  const handleAwait = useCallback(
    (alias: string, revision: number) => {
      setAwaitingState((prev) => ({
        scopeId,
        map: { ...(prev.scopeId === scopeId ? prev.map : {}), [alias]: revision },
      }))
    },
    [scopeId],
  )

  const handleConfirmed = useCallback(
    (alias: string) => {
      setAwaitingState((prev) => {
        if (prev.scopeId !== scopeId || !(alias in prev.map)) return prev
        const next = { ...prev.map }
        delete next[alias]
        return { scopeId, map: next }
      })
      onPublished?.()
    },
    [onPublished, scopeId],
  )

  if (!eligible || aliases.length === 0) return null
  const activeAlias = aliases.includes(selectedAlias) ? selectedAlias : aliases[0]

  return (
    <AliasRailsEditor
      key={`${scopeId}|${activeAlias}`}
      alias={activeAlias}
      aliases={aliases}
      onSelectAlias={setSelectedAlias}
      wallet={wallet}
      arkAddress={arkAddress}
      network={network}
      isScopeValid={isScopeValid}
      awaitingRevision={awaitingMap[activeAlias]}
      onAwaitRevision={handleAwait}
      onConfirmed={handleConfirmed}
    />
  )
}
