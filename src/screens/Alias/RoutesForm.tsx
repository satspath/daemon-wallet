import { type CSSProperties, type ReactNode, useMemo } from 'react'
import { Bitcoin, Check, Orbit, Zap } from 'lucide-react'
import Button from '../../components/Button'
import Input from '../../components/Input'
import Toggle from '../../components/Toggle'
import { TextSecondary } from '../../components/Text'
import { useTranslation } from '../../providers/language'
import {
  DESCRIPTOR_ADDRESS_COUNT,
  LIGHTNING_PROVIDERS,
  parseArk,
  parseLightning,
  parseOnchain,
  type ArkRoute,
  type ExternalRoutes,
  type LightningRoute,
  type OnchainRoute,
  type Parsed,
} from '../../lib/externalAlias'
import { routeErrorText } from './messages'

export interface RoutesDraft {
  onchain: string
  lightning: string
  ark: string
  fallback?: string
  lightningOff?: boolean
}

export const draftFromRoutes = (routes: ExternalRoutes): RoutesDraft => ({
  onchain:
    routes.onchain?.kind === 'address'
      ? routes.onchain.address
      : routes.onchain?.kind === 'descriptor'
        ? routes.onchain.descriptor
        : '',
  lightning:
    routes.lightning?.kind === 'address'
      ? routes.lightning.address
      : routes.lightning?.kind === 'lnurl'
        ? routes.lightning.lnurl
        : '',
  ark: routes.ark?.address ?? '',
  fallback: routes.lightning?.kind === 'address' ? routes.lightning.fallback : undefined,
  lightningOff: routes.lightning?.kind === 'address' && routes.lightning.enabled === false,
})

export interface ParsedDraft {
  onchain?: Parsed<OnchainRoute>
  lightning?: Parsed<LightningRoute>
  ark?: Parsed<ArkRoute>
  fallbackError?: 'invalid_fallback'
  /** Set when every filled field is valid and at least one is filled. */
  routes?: ExternalRoutes
}

export const parseDraft = (draft: RoutesDraft): ParsedDraft => {
  const onchain = draft.onchain.trim() ? parseOnchain(draft.onchain) : undefined
  const lightning = draft.lightning.trim() ? parseLightning(draft.lightning) : undefined
  const ark = draft.ark.trim() ? parseArk(draft.ark) : undefined
  const primary = lightning?.ok && lightning.value.kind === 'address' ? lightning.value : undefined
  if (primary && draft.lightningOff) primary.enabled = false
  if (draft.fallback?.trim()) {
    const fallback = parseLightning(draft.fallback)
    if (!primary || !fallback.ok || fallback.value.kind !== 'address' || fallback.value.address === primary.address)
      return { onchain, lightning, ark, fallbackError: 'invalid_fallback' }
    primary.fallback = fallback.value.address
  }
  const invalid = (onchain && !onchain.ok) || (lightning && !lightning.ok) || (ark && !ark.ok)
  if (invalid || (!onchain && !lightning && !ark)) return { onchain, lightning, ark }
  const routes: ExternalRoutes = {}
  if (onchain?.ok) routes.onchain = onchain.value
  if (lightning?.ok) routes.lightning = lightning.value
  if (ark?.ok) routes.ark = ark.value
  return { onchain, lightning, ark, routes }
}

const short = (s: string) => (s.length > 22 ? `${s.slice(0, 12)}…${s.slice(-8)}` : s)
const stagger = (index: number) => ({ '--i': index }) as CSSProperties

function RouteCard({
  icon,
  title,
  badge,
  children,
  disabled,
  valid,
  index = 0,
}: {
  icon: JSX.Element
  title: string
  badge?: string
  children: ReactNode
  disabled?: boolean
  valid?: boolean
  index?: number
}) {
  return (
    <section
      className={
        'own-alias-route dw-ap-enter' +
        (disabled ? ' own-alias-route--disabled dw-ap-card' : ' dw-ap-plate') +
        (valid ? ' own-alias-route--valid' : '')
      }
      style={stagger(index)}
    >
      <header className='own-alias-route__head'>
        <span className={'own-alias-route__icon' + (valid ? ' own-alias-route__icon--valid' : '')} aria-hidden='true'>
          {icon}
        </span>
        <h2>{title}</h2>
        {valid ? (
          <span className='own-alias-route__valid dw-ap-pop' aria-hidden='true'>
            <Check size={13} strokeWidth={2.5} />
          </span>
        ) : null}
        {badge ? <span className='own-alias-route__badge'>{badge}</span> : null}
      </header>
      {children}
    </section>
  )
}

export default function RoutesForm({
  draft,
  onChange,
  showErrors,
  manage,
}: {
  draft: RoutesDraft
  onChange: (draft: RoutesDraft) => void
  showErrors: boolean
  /** Editing a published alias: adds the backup destination and the on/off switch. */
  manage?: boolean
}) {
  const { t } = useTranslation()
  const parsed = useMemo(() => parseDraft(draft), [draft])

  const onchainNote = (() => {
    const r = parsed.onchain
    if (!r) return t('ownAlias.onchainHint', { count: DESCRIPTOR_ADDRESS_COUNT })
    if (!r.ok) return undefined
    return r.value.kind === 'descriptor' && r.value.addresses.length > 1
      ? t('ownAlias.onchainDerived', { count: r.value.addresses.length, first: short(r.value.addresses[0]) })
      : `${t('ownAlias.onchainSingle')} ${r.value.kind === 'address' ? r.value.address : r.value.addresses[0]}`
  })()

  const err = (r?: Parsed<unknown>) => (r && !r.ok && showErrors ? routeErrorText(r.error, t) : undefined)

  return (
    <div className='own-alias-routes'>
      <RouteCard
        icon={<Bitcoin size={18} strokeWidth={1.85} />}
        title={t('ownAlias.onchainTitle')}
        valid={parsed.onchain?.ok}
        index={1}
      >
        <div className='own-alias-route__field'>
          <Input
            label={t('ownAlias.onchainLabel')}
            value={draft.onchain}
            onChange={(v: string) => onChange({ ...draft, onchain: v })}
            error={err(parsed.onchain)}
            testId='alias-onchain'
          />
          {onchainNote ? <TextSecondary wrap>{onchainNote}</TextSecondary> : null}
        </div>
      </RouteCard>
      <RouteCard
        icon={<Zap size={18} strokeWidth={1.85} />}
        title={t('ownAlias.lightningTitle')}
        valid={parsed.lightning?.ok}
        index={2}
      >
        <div className='own-alias-route__field'>
          <Input
            label={t('ownAlias.lightningLabel')}
            value={draft.lightning}
            onChange={(v: string) => onChange({ ...draft, lightning: v })}
            error={err(parsed.lightning)}
            testId='alias-lightning'
          />
          <TextSecondary wrap>{t('ownAlias.approved', { providers: LIGHTNING_PROVIDERS.join(', ') })}</TextSecondary>
        </div>
        {manage ? (
          <div className='own-alias-route__manage'>
            <div className='own-alias-route__field'>
              <Input
                label={t('ownAlias.fallbackLabel')}
                value={draft.fallback ?? ''}
                onChange={(v: string) => onChange({ ...draft, fallback: v })}
                error={parsed.fallbackError && showErrors ? routeErrorText(parsed.fallbackError, t) : undefined}
                testId='alias-lightning-fallback'
              />
              <TextSecondary wrap>{t('ownAlias.fallbackHint')}</TextSecondary>
            </div>
            {draft.lightning.trim() && draft.fallback?.trim() ? (
              <Button
                secondary
                label={t('ownAlias.swap')}
                onClick={() => onChange({ ...draft, lightning: draft.fallback ?? '', fallback: draft.lightning })}
                testId='alias-lightning-swap'
              />
            ) : null}
            {parsed.lightning?.ok && parsed.lightning.value.kind === 'address' ? (
              <Toggle
                checked={!draft.lightningOff}
                onClick={() => onChange({ ...draft, lightningOff: !draft.lightningOff })}
                text={t('ownAlias.receive')}
                subtext={t('ownAlias.receiveHint')}
                testId='alias-lightning-enabled'
              />
            ) : null}
          </div>
        ) : null}
      </RouteCard>
      <RouteCard
        icon={<Orbit size={18} strokeWidth={1.85} />}
        title={t('ownAlias.arkTitle')}
        valid={parsed.ark?.ok}
        index={3}
      >
        <div className='own-alias-route__field'>
          <Input
            label={t('ownAlias.arkLabel')}
            value={draft.ark}
            onChange={(v: string) => onChange({ ...draft, ark: v })}
            error={err(parsed.ark)}
            testId='alias-ark'
          />
          <TextSecondary wrap>{t('ownAlias.arkHint')}</TextSecondary>
        </div>
      </RouteCard>
      {showErrors && !parsed.onchain && !parsed.lightning && !parsed.ark ? (
        <p role='alert' className='own-alias-error dw-ap-callout dw-ap-callout--danger'>
          {routeErrorText('no_routes', t)}
        </p>
      ) : null}
    </div>
  )
}
