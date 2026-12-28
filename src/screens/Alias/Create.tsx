import { type ChangeEvent, type CSSProperties, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { Bitcoin, Check, Crown, Fingerprint, Orbit, X, Zap } from 'lucide-react'
import AliasAddress from '../../components/AliasAddress'
import Button from '../../components/Button'
import ButtonsOnBottom from '../../components/ButtonsOnBottom'
import Content from '../../components/Content'
import Header from '../../components/Header'
import Input from '../../components/Input'
import InputPassword from '../../components/InputPassword'
import Padded from '../../components/Padded'
import SegmentedControl from '../../components/SegmentedControl'
import { TextSecondary } from '../../components/Text'
import { WalletContext } from '../../providers/wallet'
import { FlowContext } from '../../providers/flow'
import { isExactTesterAuthOrigin } from '../../lib/aliasClaim'
import { NavigationContext, Pages } from '../../providers/navigation'
import { useTranslation } from '../../providers/language'
import { ALIAS_DOMAINS, FOUNDERS_DOMAIN, isAliasName, publicRoutes, type AliasDomain } from '../../lib/externalAlias'
import {
  AliasControlFailure,
  aliasServiceAvailable,
  walletAliasAvailable,
  checkAvailable,
  checkNewDestinations,
  createAlias,
} from '../../lib/aliasControl'
import RoutesForm, { parseDraft, type RoutesDraft } from './RoutesForm'
import { controlErrorText } from './messages'
import '../Wallet/home-en-registro.css'
import '../../components/alias-ui.css'
import './alias.css'

type Step = 'name' | 'routes' | 'review'
type Availability = 'idle' | 'checking' | 'available' | 'taken' | 'unknown'

const STEPS: readonly Step[] = ['name', 'routes', 'review']
const stagger = (index: number) => ({ '--i': index }) as CSSProperties

export default function AliasCreate() {
  const { wallet, svcWallet } = useContext(WalletContext)
  const { navigate, screen, replace } = useContext(NavigationContext)
  const { t } = useTranslation()
  const [step, setStep] = useState<Step>('name')
  const [name, setName] = useState('')
  const [domain, setDomain] = useState<AliasDomain>(
    screen === Pages.AliasFounders ? FOUNDERS_DOMAIN : 'daemon.satspath.com',
  )
  const [foundersCode, setFoundersCode] = useState('')
  const [availability, setAvailability] = useState<Availability>('idle')
  const [draft, setDraft] = useState<RoutesDraft>({ onchain: '', lightning: '', ark: '' })
  const [showRouteErrors, setShowRouteErrors] = useState(false)
  const [checking, setChecking] = useState(false)
  const [claiming, setClaiming] = useState(false)
  const [error, setError] = useState('')
  const checkSeq = useRef(0)

  const alias = `${name}@${domain}`
  const validName = isAliasName(name)
  const parsed = useMemo(() => parseDraft(draft), [draft])
  const live = wallet.pubkey ? !!svcWallet && walletAliasAvailable() : aliasServiceAvailable()
  const walletClaim = !wallet.pubkey && !live && isExactTesterAuthOrigin()
  const { setInitInfo } = useContext(FlowContext)

  useEffect(
    () => () => {
      checkSeq.current += 1
    },
    [svcWallet, wallet.pubkey],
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
    navigate(wallet.pubkey ? Pages.Settings : Pages.Init)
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
    if (!parsed.routes || !live || claiming) return
    const seq = ++checkSeq.current
    setError('')
    setClaiming(true)
    try {
      await createAlias({
        name,
        domain,
        routes: parsed.routes,
        ...(wallet.pubkey ? { wallet: svcWallet, isCurrent: () => checkSeq.current === seq } : {}),
        foundersCode: needsCode ? foundersCode : undefined,
      })
      if (checkSeq.current !== seq) return
      if (wallet.pubkey) replace(Pages.AliasHome, Pages.Settings)
      else navigate(Pages.AliasHome)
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
  const stepIndex = STEPS.indexOf(step)
  const stepTitle =
    step === 'name'
      ? t('ownAlias.nameTitle')
      : step === 'routes'
        ? t('ownAlias.routesTitle')
        : t('ownAlias.reviewTitle')
  const stepLabel = (s: Step) =>
    s === 'name' ? t('ownAlias.nameTitle') : s === 'routes' ? t('ownAlias.routesTitle') : t('ownAlias.reviewTitle')
  const showAvailabilityDot = (!name || validName) && availability !== 'idle'

  return (
    <div className='dw-init-sub-surface own-alias'>
      <Header text={stepTitle} back={!checking && !claiming ? back : undefined} />
      <Content noRefresh>
        <Padded>
          <div className='own-alias-body'>
            <div className='own-alias-stepper dw-ap-enter' style={stagger(0)}>
              <ol className='dw-ap-steps dw-ap-claim-steps' aria-label={stepTitle}>
                {STEPS.map((s, idx) => {
                  const isActive = idx === stepIndex
                  const isDone = idx < stepIndex
                  const num = `0${idx + 1}`
                  return (
                    <li key={s} className='own-alias-stepper__segment'>
                      <span
                        className={
                          'dw-ap-step' + (isActive ? ' dw-ap-step--active' : '') + (isDone ? ' dw-ap-step--done' : '')
                        }
                        aria-current={isActive ? 'step' : undefined}
                      >
                        <span className='dw-ap-step__num' aria-hidden='true'>
                          {isDone ? <Check size={12} strokeWidth={2.5} /> : num}
                        </span>
                        <span className='sr-only'>{`${num} ${stepLabel(s)}`}</span>
                      </span>
                      {idx < STEPS.length - 1 ? <span className='dw-ap-step__line' aria-hidden='true' /> : null}
                    </li>
                  )
                })}
              </ol>
              <span className='own-alias-stepper__count' aria-hidden='true'>
                {`0${stepIndex + 1} / 0${STEPS.length}`}
              </span>
            </div>

            {!live && !walletClaim ? (
              <p className='own-alias-note dw-ap-callout dw-ap-callout--info'>{t('ownAlias.errPreviewHost')}</p>
            ) : null}

            {step === 'name' ? (
              <>
                <div
                  className='own-alias-preview-plate dw-ap-plate dw-ap-plate--engraved dw-ap-enter'
                  style={stagger(1)}
                >
                  <div className='own-alias-preview-plate__top'>
                    <span className='dw-ap-eyebrow'>{t('ownAlias.payMe')}</span>
                    {needsCode || showAvailabilityDot ? (
                      <div className='own-alias-preview-plate__indicators'>
                        {needsCode ? (
                          <span className='own-alias-founders-pill' aria-hidden='true'>
                            <Crown size={11} strokeWidth={2.2} />
                            <span>@{FOUNDERS_DOMAIN}</span>
                          </span>
                        ) : null}
                        {showAvailabilityDot ? (
                          availability === 'checking' ? (
                            <span className='own-alias-dot own-alias-dot--checking' aria-hidden='true' />
                          ) : availability === 'available' ? (
                            <span className='own-alias-badge own-alias-badge--available dw-ap-pop' aria-hidden='true'>
                              <Check size={12} strokeWidth={2.5} />
                            </span>
                          ) : availability === 'taken' ? (
                            <span className='own-alias-badge own-alias-badge--taken dw-ap-pop' aria-hidden='true'>
                              <X size={12} strokeWidth={2.5} />
                            </span>
                          ) : (
                            <span className='own-alias-dot own-alias-dot--unknown' aria-hidden='true' />
                          )
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  <AliasAddress name={name} domain={domain} placeholder='alias' />
                  {nameStatus ? (
                    <div className='own-alias-preview-plate__status'>
                      <p className={'own-alias-status own-alias-status--' + availability} aria-live='polite'>
                        {nameStatus}
                      </p>
                    </div>
                  ) : null}
                </div>

                <div className='own-alias-field dw-ap-enter' style={stagger(2)}>
                  <Input
                    focus
                    label={t('ownAlias.nameLabel')}
                    value={name}
                    maxLength={63}
                    onChange={(v: string) => setName(v.trim().toLowerCase())}
                    error={name && !validName ? t('ownAlias.errInvalidName') : undefined}
                    right={
                      <span className='font-mono text-xs tabular-nums text-[var(--dw-muted)]'>{name.length}/63</span>
                    }
                    testId='alias-name'
                  />
                </div>

                <div className='own-alias-field dw-ap-enter' style={stagger(3)}>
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
                  <div
                    className='own-alias-founders-card dw-ap-callout dw-ap-callout--founders dw-ap-enter'
                    style={stagger(4)}
                  >
                    <div className='own-alias-founders-card__head'>
                      <span className='own-alias-founders-card__icon' aria-hidden='true'>
                        <Crown size={14} strokeWidth={2} />
                      </span>
                      <span className='own-alias-founders-card__tag'>@{FOUNDERS_DOMAIN}</span>
                    </div>
                    <InputPassword
                      label={t('ownAlias.foundersLabel')}
                      onChange={(event: ChangeEvent<HTMLInputElement>) => setFoundersCode(event.currentTarget.value)}
                    />
                    <TextSecondary wrap>{t('ownAlias.foundersHint')}</TextSecondary>
                  </div>
                ) : null}
              </>
            ) : null}

            {walletClaim ? (
              <p className='own-alias-note dw-ap-callout dw-ap-callout--info'>{t('ownAlias.walletClaim')}</p>
            ) : null}

            {step === 'routes' ? (
              <>
                <p className='own-alias-note dw-ap-callout dw-ap-callout--info dw-ap-enter' style={stagger(1)}>
                  {t('ownAlias.routesHint')}
                </p>
                <RoutesForm
                  draft={draft}
                  onChange={(next) => !checking && setDraft(next)}
                  showErrors={showRouteErrors}
                />
              </>
            ) : null}

            {step === 'review' && published ? (
              <>
                <div
                  className='own-alias-review own-alias-plate dw-ap-plate dw-ap-plate--engraved dw-ap-enter'
                  style={stagger(1)}
                >
                  <header className='own-alias-review__head'>
                    <span className='dw-ap-eyebrow'>{t('ownAlias.reviewTitle')}</span>
                    <p className='own-alias-review__alias'>{alias}</p>
                  </header>
                  <dl className='own-alias-ledger'>
                    <div className='own-alias-ledger__row'>
                      <dt className='own-alias-ledger__term'>
                        <span className='own-alias-ledger__icon' aria-hidden='true'>
                          <Bitcoin size={15} strokeWidth={1.9} />
                        </span>
                        <span>{t('ownAlias.onchainTitle')}</span>
                      </dt>
                      <dd className='own-alias-ledger__val'>
                        {published.onchain ? (
                          <>
                            <code className='dw-ap-well own-alias-code'>{published.onchain.addresses[0]}</code>
                            {published.onchain.addresses.length > 1 ? (
                              <span className='own-alias-muted own-alias-tabular'>
                                {t('ownAlias.addressOf', { index: 1, count: published.onchain.addresses.length })}
                              </span>
                            ) : null}
                          </>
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
                        {published.lightning ? (
                          <code className='dw-ap-well own-alias-code'>
                            {published.lightning.address ?? published.lightning.lnurl}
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
                        {published.ark ? (
                          <code className='dw-ap-well own-alias-code'>{published.ark.address}</code>
                        ) : (
                          <span className='own-alias-muted'>{t('ownAlias.notSet')}</span>
                        )}
                      </dd>
                    </div>
                  </dl>
                </div>
                <p className='own-alias-warning dw-ap-callout dw-ap-callout--warning dw-ap-enter' style={stagger(2)}>
                  {t('ownAlias.reviewPublic', { alias })}
                </p>
                <p className='own-alias-note dw-ap-callout dw-ap-callout--info dw-ap-enter' style={stagger(3)}>
                  {t('ownAlias.reviewControl')}
                </p>
              </>
            ) : null}

            {error ? (
              <p role='alert' className='own-alias-error dw-ap-callout dw-ap-callout--danger'>
                {error}
              </p>
            ) : null}
          </div>
        </Padded>
      </Content>
      <ButtonsOnBottom>
        {step === 'name' ? (
          <Button
            className='dw-ap-btn-shine'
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
            className='dw-ap-btn-shine'
            label={checking ? t('ownAlias.checkingDest') : t('ownAlias.continue')}
            disabled={checking}
            onClick={nextFromRoutes}
            testId='alias-next'
          />
        ) : (
          <Button
            className='dw-ap-btn-shine'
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
