import { useContext, useEffect, useMemo, useState } from 'react'
import { Copy, Pencil, RefreshCw, LogOut } from 'lucide-react'
import Bip353Panel from '../../components/Bip353Panel'
import Button from '../../components/Button'
import ButtonsOnBottom from '../../components/ButtonsOnBottom'
import Content from '../../components/Content'
import Header from '../../components/Header'
import LightningAliasCheck from '../../components/LightningAliasCheck'
import Padded from '../../components/Padded'
import QrCode from '../../components/QrCode'
import SegmentedControl from '../../components/SegmentedControl'
import { TextSecondary } from '../../components/Text'
import { NavigationContext, Pages } from '../../providers/navigation'
import { useTranslation } from '../../providers/language'
import { copyToClipboard } from '../../lib/clipboard'
import {
  AliasControlFailure,
  checkNewDestinations,
  clearAliasSession,
  readAliasSession,
  saveAliasSession,
  updateAliasRoutes,
  type AliasSession,
} from '../../lib/aliasControl'
import { isLightningActive, publicRoutes, unifiedPaymentUri, type ExternalRoutes } from '../../lib/externalAlias'
import { passkeySigner } from '../../lib/bip353'
import { lightningAliasLnurl } from '../../lib/lightningAlias'
import RoutesForm, { draftFromRoutes, parseDraft, type RoutesDraft } from './RoutesForm'
import { controlErrorText } from './messages'
import '../Wallet/home-en-registro.css'
import './alias.css'

const isHostedService = () => window.location.hostname === 'daemon.satspath.com'

/**
 * A preview alias does not exist on the real domain, where the same name may belong to someone else.
 * Its QR points at the preview's own endpoint, so it can never collect a payment for another person.
 */
const previewOrigin = () => (isHostedService() ? undefined : window.location.origin)

/** Each destination in full, in the order it is used. */
function RouteSummary({ routes }: { routes: ExternalRoutes }) {
  const { t } = useTranslation()
  const { onchain, lightning } = publicRoutes(routes)
  const count = onchain?.addresses.length ?? 0
  return (
    <dl className='own-alias-review'>
      <dt>{t('ownAlias.lightningTitle')}</dt>
      <dd>
        {lightning ? (
          <>
            <code>{lightning.address ?? lightning.lnurl}</code>
            {lightning.fallback ? (
              <p className='own-alias-muted m-0 wrap-anywhere'>
                {t('ownAlias.backup', { address: lightning.fallback })}
              </p>
            ) : null}
            {lightning.enabled === false ? <p className='own-alias-muted m-0'>{t('ownAlias.off')}</p> : null}
          </>
        ) : (
          <span className='own-alias-muted'>{t('ownAlias.notSet')}</span>
        )}
      </dd>
      <dt>{t('ownAlias.onchainTitle')}</dt>
      <dd>
        {onchain ? (
          <>
            <code>{onchain.addresses[0]}</code>
            {count > 1 ? <p className='own-alias-muted m-0'>{t('ownAlias.addressOf', { index: 1, count })}</p> : null}
          </>
        ) : (
          <span className='own-alias-muted'>{t('ownAlias.notSet')}</span>
        )}
      </dd>
    </dl>
  )
}

export default function AliasHome() {
  const { navigate } = useContext(NavigationContext)
  const { t } = useTranslation()
  const [session, setSession] = useState<AliasSession | undefined>(() => readAliasSession())
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<RoutesDraft>({ onchain: '', lightning: '' })
  const [showErrors, setShowErrors] = useState(false)
  const [proposed, setProposed] = useState<ExternalRoutes>()
  const [lightningQr, setLightningQr] = useState(false)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [copied, setCopied] = useState<'alias' | 'request' | ''>('')

  useEffect(() => {
    if (!session) navigate(Pages.Init)
  }, [session])

  const addresses = useMemo(() => (session ? (publicRoutes(session.routes).onchain?.addresses ?? []) : []), [session])
  const index = session && addresses.length ? session.addressIndex % addresses.length : 0
  const lnurl =
    session && isLightningActive(session.routes) ? lightningAliasLnurl(session.alias, previewOrigin()) : undefined
  const canChoose = !!lnurl && addresses.length > 0
  const onlyLightning = !!lnurl && (!canChoose || lightningQr)
  const request = unifiedPaymentUri({ onchainAddress: onlyLightning ? undefined : addresses[index], lnurl })
  const descriptorMissing = session?.routes.onchain?.kind === 'descriptor' && !session.routes.onchain.descriptor

  if (!session) return null

  const copy = async (what: 'alias' | 'request', text: string) => {
    if (await copyToClipboard(text)) {
      setCopied(what)
      setTimeout(() => setCopied(''), 1500)
    }
  }

  const nextAddress = () => {
    const next = { ...session, addressIndex: (index + 1) % addresses.length }
    saveAliasSession(next)
    setSession(next)
  }

  const startEdit = () => {
    setDraft(draftFromRoutes(session.routes))
    setShowErrors(false)
    setError('')
    setNotice('')
    setProposed(undefined)
    setEditing(true)
  }

  const back = () => {
    setError('')
    if (proposed) setProposed(undefined)
    else setEditing(false)
  }

  const review = async () => {
    setShowErrors(true)
    let { routes } = parseDraft(draft)
    // Signed in on another device: keep the published on-chain list unless a new one is pasted.
    if (descriptorMissing && !draft.onchain.trim() && session.routes.onchain) {
      const lightning = parseDraft({ ...draft, onchain: '' })
      if ((draft.lightning.trim() || draft.fallback?.trim()) && !lightning.routes) return
      routes = { ...(lightning.routes ?? {}), onchain: session.routes.onchain } as ExternalRoutes
    }
    if (!routes) return
    setSaving(true)
    setError('')
    try {
      await checkNewDestinations(routes, session.routes)
      setProposed(routes)
    } catch (e) {
      setError(controlErrorText(e instanceof AliasControlFailure ? e.code : 'failed', t))
    } finally {
      setSaving(false)
    }
  }

  const publish = async () => {
    if (!proposed) return
    setSaving(true)
    setError('')
    try {
      setSession(await updateAliasRoutes(session, proposed))
      setProposed(undefined)
      setEditing(false)
      setNotice(t('ownAlias.published'))
    } catch (e) {
      setError(controlErrorText(e instanceof AliasControlFailure ? e.code : 'failed', t))
    } finally {
      setSaving(false)
    }
  }

  const signOut = () => {
    clearAliasSession()
    setSession(undefined)
  }

  const qrCaption = onlyLightning
    ? t('lightningAlias.hint')
    : !addresses.length
      ? t('ownAlias.nothingToPay')
      : lnurl
        ? t('ownAlias.qrBoth')
        : t('ownAlias.qrOnchain')

  return (
    <div className='dw-init-sub-surface own-alias'>
      <Header
        text={proposed ? t('ownAlias.changeTitle') : editing ? t('ownAlias.editRoutes') : t('ownAlias.homeTitle')}
        back={editing && !saving ? back : undefined}
      />
      <Content noRefresh>
        <Padded>
          <div className='own-alias-body'>
            {!isHostedService() ? <p className='own-alias-note'>{t('ownAlias.localPreview')}</p> : null}
            {proposed ? (
              <>
                <h2 className='own-alias-status'>{t('ownAlias.changeNow')}</h2>
                <RouteSummary routes={session.routes} />
                <h2 className='own-alias-status'>{t('ownAlias.changeNext')}</h2>
                <div data-testid='alias-change-next'>
                  <RouteSummary routes={proposed} />
                </div>
                <p className='own-alias-warning'>{t('ownAlias.changeWarning', { alias: session.alias })}</p>
              </>
            ) : editing ? (
              <>
                {descriptorMissing ? <p className='own-alias-note'>{t('ownAlias.descriptorMissing')}</p> : null}
                <RoutesForm
                  draft={draft}
                  onChange={(next) => !saving && setDraft(next)}
                  showErrors={showErrors}
                  manage
                />
              </>
            ) : (
              <>
                <div className='own-alias-card'>
                  <TextSecondary>{t('ownAlias.payMe')}</TextSecondary>
                  <button
                    type='button'
                    className='own-alias-card__alias'
                    aria-label={t('ownAlias.copyAlias')}
                    onClick={() => copy('alias', session.alias)}
                  >
                    {session.alias}
                    <Copy size={16} aria-hidden='true' />
                  </button>
                  {copied === 'alias' ? <span className='own-alias-status'>{t('ownAlias.copied')}</span> : null}
                  {canChoose ? (
                    <SegmentedControl
                      options={['unified', 'lightning']}
                      selected={lightningQr ? 'lightning' : 'unified'}
                      onChange={(v) => setLightningQr(v === 'lightning')}
                      getLabel={(v) => (v === 'lightning' ? 'Lightning' : t('ownAlias.unified'))}
                    />
                  ) : null}
                  {request ? (
                    <div className='own-alias-qr' data-testid='alias-qr' data-request={request}>
                      <QrCode value={request} />
                    </div>
                  ) : null}
                  <p className='own-alias-muted own-alias-center'>{qrCaption}</p>
                  {addresses.length > 1 && !onlyLightning ? (
                    <p className='own-alias-muted own-alias-center'>
                      {t('ownAlias.addressOf', { index: index + 1, count: addresses.length })}
                    </p>
                  ) : null}
                  <div className='own-alias-actions'>
                    {request ? (
                      <Button
                        secondary
                        icon={<Copy size={16} aria-hidden='true' />}
                        label={copied === 'request' ? t('ownAlias.copied') : t('ownAlias.copyRequest')}
                        onClick={() => copy('request', request)}
                      />
                    ) : null}
                    {addresses.length > 1 && !onlyLightning ? (
                      <Button
                        secondary
                        icon={<RefreshCw size={16} aria-hidden='true' />}
                        label={t('ownAlias.newAddress')}
                        onClick={nextAddress}
                      />
                    ) : null}
                  </div>
                  {lnurl ? (
                    <LightningAliasCheck key={session.revision} alias={session.alias} localOrigin={previewOrigin()} />
                  ) : null}
                </div>
                <dl className='own-alias-review'>
                  <dt>{t('ownAlias.onchainTitle')}</dt>
                  <dd>
                    {addresses.length ? (
                      <code>{addresses[index]}</code>
                    ) : (
                      <span className='own-alias-muted'>{t('ownAlias.notSet')}</span>
                    )}
                  </dd>
                  <dt>{t('ownAlias.lightningTitle')}</dt>
                  <dd>
                    {session.routes.lightning ? (
                      <code>
                        {session.routes.lightning.kind === 'address'
                          ? session.routes.lightning.address
                          : session.routes.lightning.lnurl}
                        {lnurl ? '' : ` · ${t('ownAlias.off')}`}
                      </code>
                    ) : (
                      <span className='own-alias-muted'>{t('ownAlias.notSet')}</span>
                    )}
                  </dd>
                  <dt>{t('ownAlias.arkTitle')}</dt>
                  <dd>
                    <span className='own-alias-muted'>{t('ownAlias.comingSoon')}</span>
                  </dd>
                </dl>
                <Bip353Panel
                  alias={session.alias}
                  descriptor={session.routes.onchain?.kind === 'descriptor' ? session.routes.onchain.descriptor : ''}
                  sign={passkeySigner(session)}
                  local={!isHostedService()}
                />
                {notice ? <p className='own-alias-status own-alias-status--available'>{notice}</p> : null}
                <button type='button' className='own-alias-signout' onClick={signOut}>
                  <LogOut size={15} aria-hidden='true' />
                  {t('ownAlias.signOut')}
                </button>
                <TextSecondary wrap>{t('ownAlias.signOutHint')}</TextSecondary>
              </>
            )}
            {error ? (
              <p role='alert' className='own-alias-error'>
                {error}
              </p>
            ) : null}
          </div>
        </Padded>
      </Content>
      <ButtonsOnBottom>
        {proposed ? (
          <Button
            label={saving ? t('ownAlias.waitingPasskey') : t('ownAlias.publish')}
            loading={saving}
            disabled={saving}
            onClick={publish}
            testId='alias-publish'
          />
        ) : editing ? (
          <Button
            label={saving ? t('ownAlias.checkingDest') : t('ownAlias.review')}
            disabled={saving}
            onClick={review}
            testId='alias-review'
          />
        ) : (
          <Button label={t('ownAlias.editRoutes')} icon={<Pencil size={16} aria-hidden='true' />} onClick={startEdit} />
        )}
      </ButtonsOnBottom>
    </div>
  )
}
