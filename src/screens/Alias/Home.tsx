import WalletPayments from './WalletPayments'
import { WalletContext } from '../../providers/wallet'
import { type CSSProperties, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, Bitcoin, Check, Copy, LogOut, Orbit, Pencil, RefreshCw, Zap } from 'lucide-react'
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
  endSession,
  walletAliasSession,
  readAliasSession,
  storeSession,
  updateAliasRoutes,
  type AliasSession,
} from '../../lib/aliasControl'
import { isLightningActive, publicRoutes, unifiedPaymentUri, type ExternalRoutes } from '../../lib/externalAlias'
import { passkeySigner } from '../../lib/bip353'
import { hostedRecipient } from '../../lib/hostedRecipient'
import { lightningAliasLnurl } from '../../lib/lightningAlias'
import RoutesForm, { draftFromRoutes, parseDraft, type RoutesDraft } from './RoutesForm'
import { controlErrorText } from './messages'
import '../Wallet/home-en-registro.css'
import '../../components/alias-ui.css'
import './alias.css'

const stagger = (index: number) => ({ '--i': index }) as CSSProperties
const isHostedService = () => window.location.hostname === 'daemon.satspath.com'

/**
 * A preview alias does not exist on the real domain, where the same name may belong to someone else.
 * Its QR points at the preview's own endpoint, so it can never collect a payment for another person.
 */
const previewOrigin = () => (isHostedService() ? undefined : window.location.origin)

/** Each destination in full, in the order it is used. */
function RouteSummary({ routes }: { routes: ExternalRoutes }) {
  const { t } = useTranslation()
  const { onchain, lightning, ark } = publicRoutes(routes)
  const count = onchain?.addresses.length ?? 0
  return (
    <dl className='own-alias-review own-alias-ledger'>
      <div className='own-alias-ledger__row'>
        <dt className='own-alias-ledger__term'>
          <span className='own-alias-ledger__icon' aria-hidden='true'>
            <Zap size={15} strokeWidth={1.9} />
          </span>
          <span>{t('ownAlias.lightningTitle')}</span>
        </dt>
        <dd className='own-alias-ledger__val'>
          {lightning ? (
            <>
              <code className='dw-ap-well own-alias-code'>{lightning.address ?? lightning.lnurl}</code>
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
      </div>
      <div className='own-alias-ledger__row'>
        <dt className='own-alias-ledger__term'>
          <span className='own-alias-ledger__icon' aria-hidden='true'>
            <ArkIcon size={15} />
          </span>
          <span>{t('ownAlias.arkTitle')}</span>
        </dt>
        <dd className='own-alias-ledger__val'>
          {ark ? (
            <code className='dw-ap-well own-alias-code'>{ark.address}</code>
          ) : (
            <span className='own-alias-muted'>{t('ownAlias.notSet')}</span>
          )}
        </dd>
      </div>
      <div className='own-alias-ledger__row'>
        <dt className='own-alias-ledger__term'>
          <span className='own-alias-ledger__icon' aria-hidden='true'>
            <Bitcoin size={15} strokeWidth={1.9} />
          </span>
          <span>{t('ownAlias.onchainTitle')}</span>
        </dt>
        <dd className='own-alias-ledger__val'>
          {onchain ? (
            <>
              <code className='dw-ap-well own-alias-code'>{onchain.addresses[0]}</code>
              {count > 1 ? (
                <p className='own-alias-muted own-alias-tabular m-0'>{t('ownAlias.addressOf', { index: 1, count })}</p>
              ) : null}
            </>
          ) : (
            <span className='own-alias-muted'>{t('ownAlias.notSet')}</span>
          )}
        </dd>
      </div>
    </dl>
  )
}

const ArkIcon = ({ size }: { size: number }) => <Orbit size={size} strokeWidth={1.9} />

export default function AliasHome() {
  const { navigate } = useContext(NavigationContext)
  const { wallet, svcWallet } = useContext(WalletContext)
  const inside = !!wallet.pubkey
  const exit = () => navigate(inside ? Pages.Settings : Pages.Init)
  const scope = useRef(inside ? svcWallet : null)
  const { t } = useTranslation()
  const [session, setSession] = useState<AliasSession | undefined>(() =>
    inside ? (svcWallet ? walletAliasSession(svcWallet) : undefined) : readAliasSession(),
  )
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<RoutesDraft>({ onchain: '', lightning: '', ark: '' })
  const [showErrors, setShowErrors] = useState(false)
  const [proposed, setProposed] = useState<ExternalRoutes>()
  const [lightningQr, setLightningQr] = useState(false)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [copied, setCopied] = useState<'alias' | 'request' | ''>('')

  useEffect(() => {
    if (!session) exit()
  }, [session])

  const addresses = useMemo(() => (session ? (publicRoutes(session.routes).onchain?.addresses ?? []) : []), [session])
  const arkAddress = useMemo(() => (session ? publicRoutes(session.routes).ark?.address : undefined), [session])
  const index = session && addresses.length ? session.addressIndex % addresses.length : 0
  const lnurl =
    session && isLightningActive(session.routes) ? lightningAliasLnurl(session.alias, previewOrigin()) : undefined
  const hasBitcoinRail = addresses.length > 0 || !!arkAddress
  const canChoose = !!lnurl && hasBitcoinRail
  const onlyLightning = !!lnurl && (!canChoose || lightningQr)
  // Send verifies hosted Lightning separately and rejects it inside a Bitcoin URI.
  const separateLightning = canChoose && (!!arkAddress || hostedRecipient(lnurl) !== undefined)
  const request = unifiedPaymentUri({
    onchainAddress: onlyLightning ? undefined : addresses[index],
    arkAddress: onlyLightning ? undefined : arkAddress,
    lnurl: separateLightning && !onlyLightning ? undefined : lnurl,
  })
  const descriptorMissing = session?.routes.onchain?.kind === 'descriptor' && !session.routes.onchain.descriptor

  if (!session || scope.current !== (inside ? svcWallet : null)) return null

  const copy = async (what: 'alias' | 'request', text: string) => {
    if (await copyToClipboard(text)) {
      setCopied(what)
      setTimeout(() => setCopied(''), 1500)
    }
  }

  const nextAddress = () => {
    const next = { ...session, addressIndex: (index + 1) % addresses.length }
    storeSession(next, inside ? svcWallet : undefined)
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
      const others = parseDraft({ ...draft, onchain: '' })
      if ((draft.lightning.trim() || draft.fallback?.trim() || draft.ark.trim()) && !others.routes) return
      routes = { ...(others.routes ?? {}), onchain: session.routes.onchain } as ExternalRoutes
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
      setSession(await updateAliasRoutes(session, proposed, inside ? svcWallet : undefined))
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
    endSession(inside ? svcWallet : undefined)
    setSession(undefined)
  }

  if (session.walletRails) {
    const rails = session.walletRails
    return (
      <div className='dw-init-sub-surface own-alias'>
        <Header text={t('ownAlias.homeTitle')} back={inside ? signOut : undefined} />
        <Content noRefresh>
          <Padded>
            <div className='own-alias-body'>
              {session.aliases && session.aliases.length > 1 ? (
                <label className='flex flex-col gap-2 text-sm'>
                  {t('alias.forAlias')}
                  <select
                    className='w-full rounded-xl border border-[var(--dw-rule-strong)] bg-[var(--dw-surface)] p-3 font-mono'
                    value={session.alias}
                    onChange={(e) => {
                      const item = session.aliases?.find((a) => a.alias === e.target.value)
                      if (!item) return
                      const [name, domain] = item.alias.split('@')
                      const next = { ...session, ...item, paymentGrant: item.paymentGrant, name, domain }
                      storeSession(next, inside ? svcWallet : undefined)
                      setSession(next)
                      setCopied('')
                    }}
                  >
                    {session.aliases.map((a) => (
                      <option key={a.alias}>{a.alias}</option>
                    ))}
                  </select>
                </label>
              ) : (
                <h2 className='break-all font-mono text-lg font-semibold'>{session.alias}</h2>
              )}
              {session.paymentGrant ? (
                <>
                  <WalletPayments key={'rails:' + session.alias} session={session} />
                  <Bip353Panel
                    key={session.alias}
                    alias={session.alias}
                    sign={passkeySigner(session)}
                    local={!isHostedService()}
                  />
                </>
              ) : (
                <>
                  {' '}
                  <p className='text-sm leading-relaxed text-[var(--dw-muted)]'>
                    {t(session.aliases ? 'alias.profileScope' : 'alias.accessScope')}
                  </p>
                  <dl className='own-alias-ledger'>
                    {(['ark', 'lightning', 'onchain'] as const).map((rail) => (
                      <div className='own-alias-ledger__row' key={rail}>
                        <dt>
                          {t(
                            rail === 'ark'
                              ? 'ownAlias.arkTitle'
                              : rail === 'lightning'
                                ? 'ownAlias.lightningTitle'
                                : 'ownAlias.onchainTitle',
                          )}
                        </dt>
                        <dd>{rails[rail] ? t('alias.accessOn') : t('ownAlias.off')}</dd>
                      </div>
                    ))}
                  </dl>
                </>
              )}{' '}
              <Button
                secondary
                label={copied ? t('ownAlias.copied') : t('ownAlias.copyAlias')}
                onClick={() => void copy('alias', session.alias)}
              />
              <Button clear label={t('alias.accessLogout')} onClick={signOut} />
            </div>
          </Padded>
        </Content>
      </div>
    )
  }

  const qrCaption = onlyLightning
    ? t('lightningAlias.hint')
    : !hasBitcoinRail
      ? t('ownAlias.nothingToPay')
      : !addresses.length && arkAddress
        ? t('ownAlias.qrArk')
        : arkAddress
          ? t('ownAlias.qrArkBitcoin')
          : !lnurl || separateLightning
            ? t('ownAlias.qrOnchain')
            : t('ownAlias.qrBoth')

  return (
    <div className='dw-init-sub-surface own-alias'>
      <Header
        text={proposed ? t('ownAlias.changeTitle') : editing ? t('ownAlias.editRoutes') : t('ownAlias.homeTitle')}
        back={saving ? undefined : editing ? back : inside ? exit : undefined}
      />
      <Content noRefresh>
        <Padded>
          <div className='own-alias-body'>
            {!isHostedService() ? (
              <p className='own-alias-note dw-ap-callout dw-ap-callout--info'>{t('ownAlias.localPreview')}</p>
            ) : null}

            {proposed ? (
              <div className='own-alias-diff'>
                <section
                  className='own-alias-diff-plate own-alias-diff-plate--current dw-ap-card dw-ap-enter'
                  style={stagger(0)}
                >
                  <header className='own-alias-diff-plate__head'>
                    <span className='own-alias-diff-plate__dot own-alias-diff-plate__dot--current' aria-hidden='true' />
                    <h2 className='own-alias-diff-plate__title dw-ap-eyebrow'>{t('ownAlias.changeNow')}</h2>
                  </header>
                  <RouteSummary routes={session.routes} />
                </section>
                <div className='own-alias-diff-arrow' aria-hidden='true'>
                  <ArrowDown size={15} strokeWidth={2} />
                </div>
                <section
                  className='own-alias-diff-plate own-alias-diff-plate--next dw-ap-plate dw-ap-enter'
                  style={stagger(1)}
                  data-testid='alias-change-next'
                >
                  <header className='own-alias-diff-plate__head'>
                    <span className='own-alias-diff-plate__dot own-alias-diff-plate__dot--next' aria-hidden='true' />
                    <h2 className='own-alias-diff-plate__title dw-ap-eyebrow'>{t('ownAlias.changeNext')}</h2>
                  </header>
                  <RouteSummary routes={proposed} />
                </section>
                <p className='own-alias-warning dw-ap-callout dw-ap-callout--warning dw-ap-enter' style={stagger(2)}>
                  {t('ownAlias.changeWarning', { alias: session.alias })}
                </p>
              </div>
            ) : editing ? (
              <>
                {descriptorMissing ? (
                  <p className='own-alias-note dw-ap-callout dw-ap-callout--info'>{t('ownAlias.descriptorMissing')}</p>
                ) : null}
                <RoutesForm
                  draft={draft}
                  onChange={(next) => !saving && setDraft(next)}
                  showErrors={showErrors}
                  manage
                />
              </>
            ) : (
              <>
                <div className='own-alias-card dw-ap-plate dw-ap-plate--engraved dw-ap-enter' style={stagger(0)}>
                  <span className='dw-ap-eyebrow'>{arkAddress ? t('ownAlias.aliasName') : t('ownAlias.payMe')}</span>
                  <button
                    type='button'
                    className={'own-alias-card__alias' + (copied === 'alias' ? ' own-alias-card__alias--copied' : '')}
                    aria-label={t('ownAlias.copyAlias')}
                    onClick={() => copy('alias', session.alias)}
                  >
                    <span className='own-alias-card__alias-text'>{session.alias}</span>
                    <span className='own-alias-card__copy-icon' aria-hidden='true'>
                      {copied === 'alias' ? (
                        <Check size={15} strokeWidth={2.5} className='dw-ap-pop' />
                      ) : (
                        <Copy size={15} strokeWidth={1.9} />
                      )}
                    </span>
                  </button>
                  {copied === 'alias' ? (
                    <span className='own-alias-status own-alias-status--available dw-ap-pop' role='status'>
                      {t('ownAlias.copied')}
                    </span>
                  ) : null}
                  {arkAddress ? <p className='own-alias-muted own-alias-center'>{t('ownAlias.shareArk')}</p> : null}
                  {canChoose ? (
                    <div className='own-alias-card__switch'>
                      <SegmentedControl
                        options={['unified', 'lightning']}
                        selected={lightningQr ? 'lightning' : 'unified'}
                        onChange={(v) => setLightningQr(v === 'lightning')}
                        getLabel={(v) => {
                          if (v === 'lightning') return 'Lightning'
                          if (!separateLightning) return t('ownAlias.unified')
                          if (!addresses.length) return 'Ark'
                          return arkAddress ? t('ownAlias.qrArkBitcoin') : 'Bitcoin'
                        }}
                      />
                    </div>
                  ) : null}
                  {request ? (
                    <div className='own-alias-qr' data-testid='alias-qr' data-request={request}>
                      <QrCode value={request} />
                    </div>
                  ) : null}
                  <p className='own-alias-muted own-alias-center'>{qrCaption}</p>
                  {addresses.length > 1 && !onlyLightning ? (
                    <span className='own-alias-index-pill'>
                      {t('ownAlias.addressOf', { index: index + 1, count: addresses.length })}
                    </span>
                  ) : null}
                  {request || (addresses.length > 1 && !onlyLightning) ? (
                    <div className='own-alias-actions'>
                      {request ? (
                        <Button
                          secondary
                          icon={
                            copied === 'request' ? (
                              <Check size={16} strokeWidth={2.5} className='dw-ap-pop' aria-hidden='true' />
                            ) : (
                              <Copy size={16} aria-hidden='true' />
                            )
                          }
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
                  ) : null}
                  {lnurl ? (
                    <div className='own-alias-card__check'>
                      <LightningAliasCheck key={session.revision} alias={session.alias} localOrigin={previewOrigin()} />
                    </div>
                  ) : null}
                </div>

                <dl className='own-alias-review own-alias-ledger dw-ap-card dw-ap-enter' style={stagger(1)}>
                  <div className='own-alias-ledger__row'>
                    <dt className='own-alias-ledger__term'>
                      <span className='own-alias-ledger__icon' aria-hidden='true'>
                        <Bitcoin size={15} strokeWidth={1.9} />
                      </span>
                      <span>{t('ownAlias.onchainTitle')}</span>
                    </dt>
                    <dd className='own-alias-ledger__val'>
                      {addresses.length ? (
                        <code className='dw-ap-well own-alias-code'>{addresses[index]}</code>
                      ) : (
                        <span className='own-alias-muted'>{t('ownAlias.notSet')}</span>
                      )}
                    </dd>
                  </div>
                  <div className='own-alias-ledger__row'>
                    <dt className='own-alias-ledger__term'>
                      <span className='own-alias-ledger__icon' aria-hidden='true'>
                        <Zap size={15} strokeWidth={1.9} />
                      </span>
                      <span>{t('ownAlias.lightningTitle')}</span>
                    </dt>
                    <dd className='own-alias-ledger__val'>
                      {session.routes.lightning ? (
                        <code className='dw-ap-well own-alias-code'>
                          {session.routes.lightning.kind === 'address'
                            ? session.routes.lightning.address
                            : session.routes.lightning.lnurl}
                          {lnurl ? '' : ` · ${t('ownAlias.off')}`}
                        </code>
                      ) : (
                        <span className='own-alias-muted'>{t('ownAlias.notSet')}</span>
                      )}
                    </dd>
                  </div>
                  <div className='own-alias-ledger__row'>
                    <dt className='own-alias-ledger__term'>
                      <span className='own-alias-ledger__icon' aria-hidden='true'>
                        <Orbit size={15} strokeWidth={1.9} />
                      </span>
                      <span>{t('ownAlias.arkTitle')}</span>
                    </dt>
                    <dd className='own-alias-ledger__val'>
                      {arkAddress ? (
                        <code className='dw-ap-well own-alias-code'>{arkAddress}</code>
                      ) : (
                        <span className='own-alias-muted'>{t('ownAlias.notSet')}</span>
                      )}
                    </dd>
                  </div>
                </dl>

                <Bip353Panel
                  alias={session.alias}
                  descriptor={session.routes.onchain?.kind === 'descriptor' ? session.routes.onchain.descriptor : ''}
                  sign={passkeySigner(session)}
                  local={!isHostedService()}
                />

                {notice ? (
                  <p
                    className='own-alias-status own-alias-status--available dw-ap-callout dw-ap-callout--success dw-ap-pop'
                    role='status'
                  >
                    {notice}
                  </p>
                ) : null}

                <div className='own-alias-signout-area'>
                  <button type='button' className='own-alias-signout' onClick={signOut}>
                    <LogOut size={15} aria-hidden='true' />
                    {t('ownAlias.signOut')}
                  </button>
                  <TextSecondary wrap>{t('ownAlias.signOutHint')}</TextSecondary>
                </div>
              </>
            )}

            {error ? (
              <p role='alert' className='own-alias-error dw-ap-callout dw-ap-callout--danger'>
                {error}
              </p>
            ) : null}
          </div>
        </Padded>
      </Content>
      <ButtonsOnBottom>
        {proposed ? (
          <Button
            className='dw-ap-btn-shine'
            label={saving ? t('ownAlias.waitingPasskey') : t('ownAlias.publish')}
            loading={saving}
            disabled={saving}
            onClick={publish}
            testId='alias-publish'
          />
        ) : editing ? (
          <Button
            className='dw-ap-btn-shine'
            label={saving ? t('ownAlias.checkingDest') : t('ownAlias.review')}
            disabled={saving}
            onClick={review}
            testId='alias-review'
          />
        ) : (
          <Button
            className='dw-ap-btn-shine'
            label={t('ownAlias.editRoutes')}
            icon={<Pencil size={16} aria-hidden='true' />}
            onClick={startEdit}
          />
        )}
      </ButtonsOnBottom>
    </div>
  )
}
