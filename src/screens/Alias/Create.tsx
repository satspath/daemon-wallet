import { type ChangeEvent, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { Fingerprint } from 'lucide-react'
import Button from '../../components/Button'
import ButtonsOnBottom from '../../components/ButtonsOnBottom'
import Content from '../../components/Content'
import Header from '../../components/Header'
import Input from '../../components/Input'
import InputPassword from '../../components/InputPassword'
import Padded from '../../components/Padded'
import SegmentedControl from '../../components/SegmentedControl'
import { TextSecondary } from '../../components/Text'
import { FlowContext } from '../../providers/flow'
import { isExactTesterAuthOrigin } from '../../lib/aliasClaim'
import { NavigationContext, Pages } from '../../providers/navigation'
import { useTranslation } from '../../providers/language'
import { ALIAS_DOMAINS, FOUNDERS_DOMAIN, isAliasName, publicRoutes, type AliasDomain } from '../../lib/externalAlias'
import {
  AliasControlFailure,
  aliasServiceAvailable,
  checkAvailable,
  checkNewDestinations,
  createAlias,
} from '../../lib/aliasControl'
import RoutesForm, { parseDraft, type RoutesDraft } from './RoutesForm'
import { controlErrorText } from './messages'
import '../Wallet/home-en-registro.css'
import './alias.css'

type Step = 'name' | 'routes' | 'review'
type Availability = 'idle' | 'checking' | 'available' | 'taken' | 'unknown'

export default function AliasCreate() {
  const { navigate, screen } = useContext(NavigationContext)
  const { t } = useTranslation()
  const [step, setStep] = useState<Step>('name')
  const [name, setName] = useState('')
  const [domain, setDomain] = useState<AliasDomain>(
    screen === Pages.AliasFounders ? FOUNDERS_DOMAIN : 'daemon.satspath.com',
  )
  const [foundersCode, setFoundersCode] = useState('')
  const [availability, setAvailability] = useState<Availability>('idle')
  const [draft, setDraft] = useState<RoutesDraft>({ onchain: '', lightning: '' })
  const [showRouteErrors, setShowRouteErrors] = useState(false)
  const [checking, setChecking] = useState(false)
  const [claiming, setClaiming] = useState(false)
  const [error, setError] = useState('')
  const checkSeq = useRef(0)

  const alias = `${name}@${domain}`
  const validName = isAliasName(name)
  const parsed = useMemo(() => parseDraft(draft), [draft])
  const live = aliasServiceAvailable()
  const walletClaim = !live && isExactTesterAuthOrigin()
  const { setInitInfo } = useContext(FlowContext)

  useEffect(
    () => () => {
      checkSeq.current += 1
    },
    [],
  )

  // Debounced availability check; nothing is sent while the name is invalid.
  useEffect(() => {
    if (!validName || !live) return setAvailability('idle')
    setAvailability('checking')
    let stale = false
    const timer = setTimeout(() => {
      checkAvailable(alias)
        .then((ok) => !stale && setAvailability(ok ? 'available' : 'taken'))
        .catch(() => !stale && setAvailability('unknown'))
    }, 400)
    return () => {
      stale = true
      clearTimeout(timer)
    }
  }, [alias, validName, live])

  const needsCode = domain === FOUNDERS_DOMAIN
  const nameReady = walletClaim
    ? validName
    : validName && availability !== 'taken' && availability !== 'checking' && (!needsCode || !!foundersCode)

  const back = () => {
    checkSeq.current += 1
    setChecking(false)
    setError('')
    if (step === 'review') return setStep('routes')
    if (step === 'routes') {
      setFoundersCode('')
      return setStep('name')
    }
    navigate(Pages.Init)
  }

  const nextFromRoutes = async () => {
    setShowRouteErrors(true)
    if (!parsed.routes) return
    const seq = ++checkSeq.current
    setError('')
    setChecking(true)
    try {
      // Before the passkey exists, so a mistyped destination does not leave an orphan credential.
      if (live) await checkNewDestinations(parsed.routes)
      if (checkSeq.current !== seq) return
      setStep('review')
    } catch (e) {
      if (checkSeq.current !== seq) return
      setError(controlErrorText(e instanceof AliasControlFailure ? e.code : 'failed', t))
    } finally {
      if (checkSeq.current === seq) setChecking(false)
    }
  }

  const claim = async () => {
    if (!parsed.routes) return
    setError('')
    setClaiming(true)
    try {
      await createAlias({ name, domain, routes: parsed.routes, foundersCode: needsCode ? foundersCode : undefined })
      navigate(Pages.AliasHome)
    } catch (e) {
      setError(controlErrorText(e instanceof AliasControlFailure ? e.code : 'failed', t))
      if (e instanceof AliasControlFailure && (e.code === 'taken' || e.code === 'founders_code')) {
        setFoundersCode('')
        setStep('name')
      }
    } finally {
      setClaiming(false)
    }
  }

  const nameStatus =
    !name || validName
      ? availability === 'checking'
        ? t('ownAlias.checking')
        : availability === 'available'
          ? t('ownAlias.available', { alias })
          : availability === 'taken'
            ? t('ownAlias.taken', { alias })
            : undefined
      : undefined

  const published = parsed.routes ? publicRoutes(parsed.routes) : undefined

  return (
    <div className='dw-init-sub-surface own-alias'>
      <Header
        text={
          step === 'name'
            ? t('ownAlias.nameTitle')
            : step === 'routes'
              ? t('ownAlias.routesTitle')
              : t('ownAlias.reviewTitle')
        }
        back={!checking && !claiming ? back : undefined}
      />
      <Content noRefresh>
        <Padded>
          <div className='own-alias-body'>
            {!live && !walletClaim ? <p className='own-alias-note'>{t('ownAlias.errPreviewHost')}</p> : null}
            {step === 'name' ? (
              <>
                <Input
                  focus
                  label={t('ownAlias.nameLabel')}
                  value={name}
                  maxLength={63}
                  onChange={(v: string) => setName(v.trim().toLowerCase())}
                  error={name && !validName ? t('ownAlias.errInvalidName') : undefined}
                  right={<span className='own-alias-suffix'>@{domain}</span>}
                  testId='alias-name'
                />
                {nameStatus ? (
                  <p className={'own-alias-status own-alias-status--' + availability} aria-live='polite'>
                    {nameStatus}
                  </p>
                ) : null}
                <div className='own-alias-field'>
                  <TextSecondary>{t('ownAlias.domainLabel')}</TextSecondary>
                  <SegmentedControl
                    options={[...ALIAS_DOMAINS]}
                    selected={domain}
                    onChange={(v) => {
                      if (v !== domain) setFoundersCode('')
                      setDomain(v as AliasDomain)
                    }}
                    getLabel={(v) => '@' + v}
                  />
                </div>
                {needsCode && !walletClaim ? (
                  <div className='own-alias-field'>
                    <InputPassword
                      label={t('ownAlias.foundersLabel')}
                      onChange={(event: ChangeEvent<HTMLInputElement>) => setFoundersCode(event.currentTarget.value)}
                    />
                    <TextSecondary wrap>{t('ownAlias.foundersHint')}</TextSecondary>
                  </div>
                ) : null}
              </>
            ) : null}

            {walletClaim ? <TextSecondary wrap>{t('ownAlias.walletClaim')}</TextSecondary> : null}
            {step === 'routes' ? (
              <>
                <TextSecondary wrap>{t('ownAlias.routesHint')}</TextSecondary>
                <RoutesForm
                  draft={draft}
                  onChange={(next) => !checking && setDraft(next)}
                  showErrors={showRouteErrors}
                />
              </>
            ) : null}

            {step === 'review' && published ? (
              <div className='own-alias-review'>
                <p className='own-alias-review__alias'>{alias}</p>
                <dl>
                  <dt>{t('ownAlias.onchainTitle')}</dt>
                  <dd>
                    {published.onchain ? (
                      <>
                        <code>{published.onchain.addresses[0]}</code>
                        {published.onchain.addresses.length > 1 ? (
                          <span className='own-alias-muted'>
                            {' '}
                            {t('ownAlias.addressOf', { index: 1, count: published.onchain.addresses.length })}
                          </span>
                        ) : null}
                      </>
                    ) : (
                      <span className='own-alias-muted'>{t('ownAlias.notSet')}</span>
                    )}
                  </dd>
                  <dt>{t('ownAlias.lightningTitle')}</dt>
                  <dd>
                    {published.lightning ? (
                      <code>{published.lightning.address ?? published.lightning.lnurl}</code>
                    ) : (
                      <span className='own-alias-muted'>{t('ownAlias.notSet')}</span>
                    )}
                  </dd>
                  <dt>{t('ownAlias.arkTitle')}</dt>
                  <dd>
                    <span className='own-alias-muted'>{t('ownAlias.comingSoon')}</span>
                  </dd>
                </dl>
                <p className='own-alias-warning'>{t('ownAlias.reviewPublic', { alias })}</p>
                <p className='own-alias-note'>{t('ownAlias.reviewControl')}</p>
              </div>
            ) : null}

            {error ? (
              <p role='alert' className='own-alias-error'>
                {error}
              </p>
            ) : null}
          </div>
        </Padded>
      </Content>
      <ButtonsOnBottom>
        {step === 'name' ? (
          <Button
            label={t('ownAlias.continue')}
            disabled={!nameReady}
            onClick={() => {
              if (!walletClaim) return setStep('routes')
              setInitInfo({ walletMode: 'static', aliasDraft: { name, founder: needsCode } })
              navigate(Pages.InitPassword)
            }}
            testId='alias-next'
          />
        ) : step === 'routes' ? (
          <Button
            label={checking ? t('ownAlias.checkingDest') : t('ownAlias.continue')}
            disabled={checking}
            onClick={nextFromRoutes}
            testId='alias-next'
          />
        ) : (
          <Button
            label={claiming ? t('ownAlias.waitingPasskey') : t('ownAlias.claim')}
            icon={<Fingerprint size={18} aria-hidden='true' />}
            loading={claiming}
            disabled={claiming || !live}
            onClick={claim}
            testId='alias-claim'
          />
        )}
      </ButtonsOnBottom>
    </div>
  )
}
