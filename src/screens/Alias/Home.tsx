import { useContext, useEffect, useMemo, useState } from 'react'
import { Copy, Pencil, RefreshCw, LogOut } from 'lucide-react'
import Button from '../../components/Button'
import ButtonsOnBottom from '../../components/ButtonsOnBottom'
import Content from '../../components/Content'
import Header from '../../components/Header'
import Padded from '../../components/Padded'
import QrCode from '../../components/QrCode'
import { TextSecondary } from '../../components/Text'
import { NavigationContext, Pages } from '../../providers/navigation'
import { useTranslation } from '../../providers/language'
import { copyToClipboard } from '../../lib/clipboard'
import {
  AliasControlFailure,
  clearAliasSession,
  readAliasSession,
  saveAliasSession,
  updateAliasRoutes,
  type AliasSession,
} from '../../lib/aliasControl'
import { aliasLnurl, encodeLnurl, publicRoutes, unifiedPaymentUri, type ExternalRoutes } from '../../lib/externalAlias'
import RoutesForm, { draftFromRoutes, parseDraft, type RoutesDraft } from './RoutesForm'
import { controlErrorText } from './messages'
import '../Wallet/home-en-registro.css'
import './alias.css'

/** Only the hosted service answers LUD-16 for the alias itself; a local preview points at the route directly. */
const isHostedService = () => window.location.hostname === 'daemon.satspath.com'

const lightningForQr = (session: AliasSession): string | undefined => {
  const ln = session.routes.lightning
  if (!ln) return
  if (isHostedService()) return aliasLnurl(session.name, session.domain)
  if (ln.kind === 'lnurl') return ln.lnurl
  const [user, host] = ln.address.split('@')
  return encodeLnurl(`https://${host}/.well-known/lnurlp/${user}`)
}

export default function AliasHome() {
  const { navigate } = useContext(NavigationContext)
  const { t } = useTranslation()
  const [session, setSession] = useState<AliasSession | undefined>(() => readAliasSession())
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<RoutesDraft>({ onchain: '', lightning: '' })
  const [showErrors, setShowErrors] = useState(false)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [copied, setCopied] = useState<'alias' | 'request' | ''>('')

  useEffect(() => {
    if (!session) navigate(Pages.Init)
  }, [session])

  const addresses = useMemo(() => (session ? (publicRoutes(session.routes).onchain?.addresses ?? []) : []), [session])
  const index = session && addresses.length ? session.addressIndex % addresses.length : 0
  const lnurl = session ? lightningForQr(session) : undefined
  const request = unifiedPaymentUri({ onchainAddress: addresses[index], lnurl })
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
    setEditing(true)
  }

  const save = async () => {
    setShowErrors(true)
    let { routes } = parseDraft(draft)
    // Signed in on another device: keep the published on-chain list unless a new one is pasted.
    if (descriptorMissing && !draft.onchain.trim() && session.routes.onchain) {
      const lightning = parseDraft({ onchain: '', lightning: draft.lightning })
      if (draft.lightning.trim() && !lightning.routes) return
      routes = { ...(lightning.routes ?? {}), onchain: session.routes.onchain } as ExternalRoutes
    }
    if (!routes) return
    setSaving(true)
    setError('')
    try {
      setSession(await updateAliasRoutes(session, routes))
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

  const qrCaption =
    addresses.length && lnurl
      ? t('ownAlias.qrBoth')
      : addresses.length
        ? t('ownAlias.qrOnchain')
        : t('ownAlias.qrLightning')

  return (
    <div className='dw-init-sub-surface own-alias'>
      <Header
        text={editing ? t('ownAlias.editRoutes') : t('ownAlias.homeTitle')}
        back={editing ? () => setEditing(false) : undefined}
      />
      <Content noRefresh>
        <Padded>
          <div className='own-alias-body'>
            {!isHostedService() ? <p className='own-alias-note'>{t('ownAlias.localPreview')}</p> : null}
            {editing ? (
              <>
                {descriptorMissing ? <p className='own-alias-note'>{t('ownAlias.descriptorMissing')}</p> : null}
                <RoutesForm draft={draft} onChange={setDraft} showErrors={showErrors} />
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
                  {request ? (
                    <div className='own-alias-qr' data-testid='alias-qr' data-request={request}>
                      <QrCode value={request} />
                    </div>
                  ) : null}
                  <p className='own-alias-muted own-alias-center'>{qrCaption}</p>
                  {addresses.length > 1 ? (
                    <p className='own-alias-muted own-alias-center'>
                      {t('ownAlias.addressOf', { index: index + 1, count: addresses.length })}
                    </p>
                  ) : null}
                  <div className='own-alias-actions'>
                    <Button
                      secondary
                      icon={<Copy size={16} aria-hidden='true' />}
                      label={copied === 'request' ? t('ownAlias.copied') : t('ownAlias.copyRequest')}
                      onClick={() => copy('request', request)}
                    />
                    {addresses.length > 1 ? (
                      <Button
                        secondary
                        icon={<RefreshCw size={16} aria-hidden='true' />}
                        label={t('ownAlias.newAddress')}
                        onClick={nextAddress}
                      />
                    ) : null}
                  </div>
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
        {editing ? (
          <Button label={t('ownAlias.publish')} loading={saving} disabled={saving} onClick={save} />
        ) : (
          <Button label={t('ownAlias.editRoutes')} icon={<Pencil size={16} aria-hidden='true' />} onClick={startEdit} />
        )}
      </ButtonsOnBottom>
    </div>
  )
}
