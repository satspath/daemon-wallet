import { useMemo } from 'react'
import { Bitcoin, Zap, Orbit } from 'lucide-react'
import Input from '../../components/Input'
import { TextSecondary } from '../../components/Text'
import { useTranslation } from '../../providers/language'
import {
  DESCRIPTOR_ADDRESS_COUNT,
  parseLightning,
  parseOnchain,
  type ExternalRoutes,
  type LightningRoute,
  type OnchainRoute,
  type Parsed,
} from '../../lib/externalAlias'
import { routeErrorText } from './messages'

export interface RoutesDraft {
  onchain: string
  lightning: string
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
})

export interface ParsedDraft {
  onchain?: Parsed<OnchainRoute>
  lightning?: Parsed<LightningRoute>
  /** Set when every filled field is valid and at least one is filled. */
  routes?: ExternalRoutes
}

export const parseDraft = (draft: RoutesDraft): ParsedDraft => {
  const onchain = draft.onchain.trim() ? parseOnchain(draft.onchain) : undefined
  const lightning = draft.lightning.trim() ? parseLightning(draft.lightning) : undefined
  const invalid = (onchain && !onchain.ok) || (lightning && !lightning.ok)
  if (invalid || (!onchain && !lightning)) return { onchain, lightning }
  const routes: ExternalRoutes = {}
  if (onchain?.ok) routes.onchain = onchain.value
  if (lightning?.ok) routes.lightning = lightning.value
  return { onchain, lightning, routes }
}

const short = (s: string) => (s.length > 22 ? `${s.slice(0, 12)}…${s.slice(-8)}` : s)

function RouteCard({
  icon,
  title,
  badge,
  children,
  disabled,
}: {
  icon: JSX.Element
  title: string
  badge?: string
  children: React.ReactNode
  disabled?: boolean
}) {
  return (
    <section className={'own-alias-route' + (disabled ? ' own-alias-route--disabled' : '')}>
      <header className='own-alias-route__head'>
        <span className='own-alias-route__icon' aria-hidden='true'>
          {icon}
        </span>
        <h2>{title}</h2>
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
}: {
  draft: RoutesDraft
  onChange: (draft: RoutesDraft) => void
  showErrors: boolean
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
      <RouteCard icon={<Bitcoin size={18} />} title={t('ownAlias.onchainTitle')}>
        <Input
          label={t('ownAlias.onchainLabel')}
          value={draft.onchain}
          onChange={(v: string) => onChange({ ...draft, onchain: v })}
          error={err(parsed.onchain)}
          testId='alias-onchain'
        />
        {onchainNote ? <TextSecondary wrap>{onchainNote}</TextSecondary> : null}
      </RouteCard>
      <RouteCard icon={<Zap size={18} />} title={t('ownAlias.lightningTitle')}>
        <Input
          label={t('ownAlias.lightningLabel')}
          value={draft.lightning}
          onChange={(v: string) => onChange({ ...draft, lightning: v })}
          error={err(parsed.lightning)}
          testId='alias-lightning'
        />
      </RouteCard>
      <RouteCard icon={<Orbit size={18} />} title={t('ownAlias.arkTitle')} badge={t('ownAlias.comingSoon')} disabled>
        <TextSecondary wrap>{t('ownAlias.arkHint')}</TextSecondary>
      </RouteCard>
      {showErrors && !parsed.onchain && !parsed.lightning ? (
        <p role='alert' className='own-alias-error'>
          {routeErrorText('no_routes', t)}
        </p>
      ) : null}
    </div>
  )
}
