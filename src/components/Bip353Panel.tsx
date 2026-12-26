import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { AlertCircle, Bitcoin, Check, ChevronDown, Globe, Zap } from 'lucide-react'
import { useTranslation } from '../providers/language'
import { copyToClipboard } from '../lib/clipboard'
import {
  Bip353Failure,
  activateBip353,
  checkOffer,
  checkReceiveDescriptor,
  disableBip353,
  fetchBip353,
  previewUri,
  requestBip353Proof,
  setBip353Offer,
  type prepareBoarding,
  type AliasSigner,
  type Bip353Proof,
  type Bip353Status,
  type OfferTerms,
} from '../lib/bip353'
import Button from './Button'
import './alias-ui.css'

type T = (key: string, params?: Record<string, string | number>) => string

// Literal keys so the i18n integrity test can see every message in use.
const errorText = (code: string, t: T): string => {
  switch (code) {
    case 'empty':
      return t('ownAlias.errEmpty')
    case 'checksum':
      return t('bip353.errChecksum')
    case 'private_key':
      return t('bip353.errPrivateKey')
    case 'unsupported_network':
      return t('ownAlias.errUnsupportedNetwork')
    case 'descriptor_needed':
      return t('ownAlias.errDescriptorNeeded')
    case 'invalid_descriptor':
      return t('ownAlias.errInvalidDescriptor')
    case 'not_receive_branch':
      return t('bip353.errBranch')
    case 'address_mismatch':
      return t('bip353.errMismatch')
    case 'proof_invalid':
      return t('bip353.errProof')
    case 'proof_inconclusive':
      return t('bip353.errInconclusive')
    case 'proof_expired':
      return t('bip353.errExpired')
    case 'dns_busy':
      return t('bip353.errBusy')
    case 'dns_unavailable':
      return t('bip353.errDns')
    case 'chain_unavailable':
      return t('bip353.errChain')
    case 'timeout':
    case 'unavailable':
      return t('bip353.errTimeout')
    case 'scan_limit':
      return t('bip353.errScan')
    case 'invalid_offer':
      return t('bip353.errOffer')
    case 'offer_not_reusable':
      return t('bip353.errOfferFixed')
    case 'offer_expired':
      return t('bip353.errOfferExpired')
    case 'uri_too_long':
      return t('bip353.errOfferLong')
    case 'bip353_disabled':
      return t('bip353.errDisabled')
    case 'forbidden':
      return t('ownAlias.errForbidden')
    case 'cancelled':
      return t('ownAlias.errCancelled')
    case 'rate_limited':
      return t('ownAlias.errRateLimited')
    case 'offline':
      return t('ownAlias.errOffline')
    default:
      return t('ownAlias.errFailed')
  }
}

const dnsText = ({ dns }: Bip353Status, t: T): string => {
  if (dns.error === 'dns_busy') return t('bip353.errBusy')
  switch (dns.status) {
    case 'published':
      return t('bip353.published')
    case 'retrying':
      return t('bip353.retrying')
    case 'unverified':
      return t('bip353.unverified')
    case 'withdrawn':
      return t('bip353.withdrawn')
    default:
      return t('bip353.propagating')
  }
}

const dnsToneClass = ({ dns }: Bip353Status): string => {
  if (dns.error === 'dns_busy') {
    return 'border-[var(--warning)]/35 bg-[var(--warning)]/10 text-[var(--warning)]'
  }
  switch (dns.status) {
    case 'published':
      return 'border-[var(--success)]/35 bg-[var(--success)]/10 text-[var(--success)]'
    case 'withdrawn':
    case 'off':
      return 'border-[var(--dw-rule-strong)] bg-[var(--dw-tint)] text-[var(--dw-muted)]'
    default:
      return 'border-[var(--warning)]/35 bg-[var(--warning)]/10 text-[var(--warning)]'
  }
}

const REFRESH_MS = 15_000
const field =
  'min-h-11 w-full min-w-0 rounded-xl border border-[var(--dw-rule-strong)] bg-background px-3 py-2.5 font-mono text-xs text-[var(--dw-text)] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] disabled:opacity-60'

interface Props {
  alias: string
  /** Prefills the form when this device already has the descriptor. */
  descriptor?: string
  boarding?: () => ReturnType<typeof prepareBoarding>
  /** The owner just saved the payment rails: publish the wallet's own address if Phoenix keeps working. */
  autoPublish?: boolean
  /** The alias takes Lightning through LNURL, which Phoenix only tries when the name has no record. */
  lightning?: boolean
  sign: AliasSigner
  /** The development mock: nothing reaches DNS. */
  local?: boolean
}

/** BIP-353 at the alias: on-chain wallet, optional BOLT12 offer, and the one URI published for both. */
export default function Bip353Panel({
  alias,
  descriptor = '',
  sign,
  boarding,
  autoPublish = false,
  lightning = true,
  local = false,
}: Props) {
  const { t } = useTranslation()
  const id = useId()
  const [status, setStatus] = useState<Bip353Status>()
  const [native, setNative] = useState<Awaited<ReturnType<typeof prepareBoarding>>>()
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(descriptor)
  const [proof, setProof] = useState<Bip353Proof>()
  const [signature, setSignature] = useState('')
  const [offerText, setOfferText] = useState<string>()
  const [review, setReview] = useState<{ terms: OfferTerms; uri: string }>()
  const [busy, setBusy] = useState(false)
  const [confirmOff, setConfirmOff] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState('')
  const [offerSaved, setOfferSaved] = useState(false)
  const mounted = useRef(true)
  const autoTried = useRef(false)

  const load = useCallback(async () => {
    try {
      const next = await fetchBip353(alias)
      if (mounted.current) setStatus(next)
    } catch {
      // Without an answer nothing is offered, or the last known state stays.
    }
  }, [alias])

  useEffect(() => {
    mounted.current = true
    void load()
    return () => {
      mounted.current = false
    }
  }, [load])

  const enabled = !!status?.dns.uri
  useEffect(() => {
    if (!enabled) return
    const timer = setInterval(() => void load(), REFRESH_MS)
    return () => clearInterval(timer)
  }, [enabled, load])

  useEffect(() => {
    if (!boarding || status?.enabled) setNative(undefined)
  }, [boarding, status?.enabled])

  const run = async (work: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try {
      await work()
    } catch (e) {
      const code = e instanceof Bip353Failure ? e.code : 'failed'
      if (code === 'proof_expired') setProof(undefined)
      setError(errorText(code, t))
    } finally {
      setBusy(false)
    }
  }
  const canAuto = !!boarding && !!status && !status.enabled && !status.onchain_off
  const autoReady =
    canAuto && !busy && !editing && !native && (offerSaved || autoPublish) && (!!status?.bolt12 || !lightning)
  useEffect(() => {
    if (!offerSaved && !autoPublish) autoTried.current = false
    if (!autoReady || autoTried.current || !boarding) return
    autoTried.current = true
    void run(async () => {
      try {
        setStatus(await (await boarding()).publish())
      } catch (e) {
        // Another record holds the name. Nobody pressed anything, and the button explains it.
        if (!(e instanceof Bip353Failure && e.code === 'dns_busy')) throw e
      }
    })
  })

  if (!status) return null

  const close = () => {
    setEditing(false)
    setProof(undefined)
    setSignature('')
    setConfirmOff(false)
    setError('')
  }
  const request = () => {
    const problem = checkReceiveDescriptor(text)
    if (problem) {
      // Never leave a pasted secret on screen.
      if (problem === 'private_key') setText('')
      return setError(errorText(problem, t))
    }
    void run(async () => setProof(await requestBip353Proof(alias, text.trim(), sign)))
  }
  const activate = () =>
    run(async () => {
      if (!proof) return
      setStatus(await activateBip353(alias, proof, signature.trim(), sign))
      close()
    })
  const turnOff = () => {
    if (!confirmOff) return setConfirmOff(true)
    setConfirmOff(false)
    void run(async () => setStatus(await disableBip353(alias, sign)))
  }
  const closeOffer = () => {
    setOfferText(undefined)
    setReview(undefined)
    setConfirmOff(false)
    setError('')
  }
  const reviewOffer = () =>
    run(async () => {
      const terms = checkOffer(offerText ?? '')
      setReview({ terms, uri: previewUri(status.current_address, terms.offer) })
    })
  const saveOffer = (offer: string | null) =>
    run(async () => {
      setStatus(await setBip353Offer(alias, offer, sign))
      setOfferSaved(offer !== null)
      closeOffer()
    })
  const copy = async (what: string, value: string) => {
    if (!(await copyToClipboard(value))) return
    setCopied(what)
    setTimeout(() => mounted.current && setCopied(''), 1500)
  }
  const copyLabel = (what: string, label: string) => (copied === what ? t('bip353.copied') : label)
  const name = '₿' + alias

  return (
    <section
      aria-label={t('bip353.title')}
      data-testid='bip353-panel'
      className='dw-ap-card flex w-full min-w-0 flex-col gap-3.5 p-3.5 text-xs leading-snug'
    >
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <div className='flex min-w-0 items-center gap-2.5'>
          <span
            aria-hidden
            className='inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-[var(--dw-rule)] bg-[var(--dw-tint)] text-[var(--dw-muted)]'
          >
            <Globe size={15} strokeWidth={1.75} aria-hidden />
          </span>
          <h3 className='m-0 font-heading text-sm font-semibold tracking-[-0.02em] text-foreground'>
            {t('bip353.title')}
          </h3>
        </div>
        {status.dns.uri ? (
          <p
            role='status'
            data-testid='bip353-dns'
            data-status={status.dns.status}
            className={`m-0 inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[10px] font-medium tracking-[0.04em] ${dnsToneClass(status)}`}
          >
            <span aria-hidden className='size-1.5 shrink-0 rounded-full bg-current' />
            <span className='wrap-anywhere'>{dnsText(status, t)}</span>
          </p>
        ) : null}
      </div>

      {local ? (
        <p className='dw-ap-callout dw-ap-callout--info m-0 text-[11px] leading-relaxed text-[var(--dw-muted)]'>
          {t('bip353.local')}
        </p>
      ) : null}

      {status.dns.uri ? (
        <div className='flex flex-col gap-2.5'>
          <dl className='dw-ap-well m-0 flex flex-col gap-2.5 p-2.5'>
            <div className='flex flex-col gap-1'>
              <dt className='dw-ap-eyebrow'>{t('bip353.uri')}</dt>
              <dd className='m-0'>
                <code data-testid='bip353-uri' className='block text-[11px] leading-relaxed wrap-anywhere select-all'>
                  {status.dns.uri}
                </code>
              </dd>
            </div>
            <div className='flex flex-col gap-1 border-t border-[var(--dw-rule)] pt-2'>
              <dt className='dw-ap-eyebrow'>{t('bip353.record')}</dt>
              <dd className='m-0'>
                <code className='block text-[11px] leading-relaxed wrap-anywhere select-all'>{status.dns.name}</code>
              </dd>
            </div>
          </dl>
          <Button
            secondary
            label={copyLabel('name', t('bip353.identity', { name }))}
            onClick={() => void copy('name', name)}
          />
        </div>
      ) : (
        <p className='m-0 leading-relaxed wrap-anywhere text-[var(--dw-muted)]'>{t('bip353.intro', { alias: name })}</p>
      )}
      {/* Phoenix stops at a record without an offer. */}
      {status.bolt12 || review ? null : (
        <p className='dw-ap-callout dw-ap-callout--warning m-0 py-2 text-[11px] leading-relaxed text-[var(--dw-muted)]'>
          {t('bip353.phoenix')}
        </p>
      )}

      <div className='flex flex-col gap-2.5 rounded-xl border border-[var(--dw-rule)] bg-[var(--dw-plate-bg)] p-3'>
        <div className='flex items-center gap-2'>
          <span
            aria-hidden
            className='inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-[var(--dw-rule)] bg-[var(--dw-tint)] text-[var(--dw-muted)]'
          >
            <Bitcoin size={14} strokeWidth={1.75} aria-hidden />
          </span>
          <h4 className='m-0 font-heading text-[13px] font-semibold tracking-[-0.01em] text-foreground'>
            {t('bip353.onchain')}
          </h4>
        </div>

        {status.enabled && !editing ? (
          <>
            <p className='dw-ap-callout dw-ap-callout--success m-0 py-2 text-[11px] leading-relaxed'>
              {t('bip353.onchainVerified')}
            </p>
            <div className='flex flex-col gap-1'>
              <span className='dw-ap-eyebrow'>{t('bip353.current')}</span>
              <code
                data-testid='bip353-address'
                className='dw-ap-well block px-2.5 py-2 text-[11px] leading-relaxed wrap-anywhere select-all'
              >
                {status.current_address}
              </code>
            </div>
            <p className='m-0 text-[11px] leading-relaxed text-[var(--dw-muted)]'>
              {status.fixed ? t('bip353.fixed') : t('bip353.reuse')}
            </p>
            <Button
              secondary
              label={t('bip353.change')}
              disabled={busy}
              onClick={() => {
                setConfirmOff(false)
                setEditing(true)
              }}
            />
            <Button
              secondary
              label={busy ? t('bip353.working') : confirmOff ? t('bip353.offConfirm') : t('bip353.off')}
              disabled={busy}
              onClick={turnOff}
              testId='bip353-off'
            />
          </>
        ) : null}

        {!status.enabled && !editing && boarding ? (
          native ? (
            <>
              <p className='m-0 text-[11px] leading-relaxed text-[var(--dw-muted)]'>{t('bip353.fixed')}</p>
              <code
                data-testid='bip353-native-address'
                className='dw-ap-well block px-2.5 py-2 text-[11px] leading-relaxed wrap-anywhere select-all'
              >
                {native.address}
              </code>
              <details className='dw-ap-disclosure'>
                <summary className='dw-ap-disclosure__summary'>
                  <span className='text-xs'>{t('bip353.descriptor')}</span>
                  <span className='dw-ap-disclosure__chevron' aria-hidden='true'>
                    <ChevronDown size={16} strokeWidth={1.75} aria-hidden />
                  </span>
                </summary>
                <div className='px-3 pt-1 pb-3'>
                  <code className='dw-ap-well block px-2.5 py-2 text-[11px] leading-relaxed wrap-anywhere select-all'>
                    {native.descriptor}
                  </code>
                </div>
              </details>
              <Button
                className='dw-ap-btn-shine'
                label={t('bip353.activate')}
                disabled={busy}
                testId='bip353-native-confirm'
                onClick={() =>
                  void run(async () => {
                    setStatus(await native.publish())
                    setNative(undefined)
                  })
                }
              />
              <Button secondary label={t('bip353.cancel')} disabled={busy} onClick={() => setNative(undefined)} />
            </>
          ) : (
            <Button
              className='dw-ap-btn-shine'
              label={t('bip353.native')}
              disabled={busy}
              testId='bip353-native'
              onClick={() => void run(async () => setNative(await boarding()))}
            />
          )
        ) : null}

        {!status.enabled && !editing && !native ? (
          <Button
            secondary
            label={t('bip353.start')}
            disabled={busy}
            onClick={() => {
              setConfirmOff(false)
              setEditing(true)
            }}
            testId='bip353-start'
          />
        ) : null}

        {editing && !proof ? (
          <>
            <ol className='dw-ap-steps' aria-hidden='true'>
              <li className='dw-ap-step dw-ap-step--active'>
                <span className='dw-ap-step__num'>01</span>
              </li>
              <li className='dw-ap-step__line' />
              <li className='dw-ap-step'>
                <span className='dw-ap-step__num'>02</span>
              </li>
            </ol>
            <p className='m-0 leading-relaxed text-[var(--dw-muted)]'>{t('bip353.share')}</p>
            <label htmlFor={id + 'descriptor'} className='dw-ap-eyebrow'>
              {t('bip353.descriptor')}
            </label>
            <textarea
              id={id + 'descriptor'}
              data-testid='bip353-descriptor'
              rows={4}
              autoComplete='off'
              autoCapitalize='off'
              spellCheck={false}
              value={text}
              disabled={busy}
              onChange={(e) => setText(e.target.value)}
              className={field}
            />
            <p className='m-0 text-[11px] leading-relaxed text-[var(--dw-muted)]'>{t('bip353.descriptorHint')}</p>
            <Button
              className='dw-ap-btn-shine'
              label={busy ? t('bip353.working') : t('bip353.cont')}
              disabled={busy || !text.trim()}
              onClick={request}
              testId='bip353-continue'
            />
          </>
        ) : null}

        {editing && proof ? (
          <>
            <ol className='dw-ap-steps' aria-hidden='true'>
              <li className='dw-ap-step dw-ap-step--done'>
                <span className='dw-ap-step__num'>
                  <Check size={12} strokeWidth={2.5} aria-hidden />
                </span>
              </li>
              <li className='dw-ap-step__line' />
              <li className='dw-ap-step dw-ap-step--active'>
                <span className='dw-ap-step__num'>02</span>
              </li>
            </ol>
            <h4 className='m-0 font-heading text-[13px] font-semibold text-foreground'>{t('bip353.signTitle')}</h4>
            <p className='m-0 leading-relaxed whitespace-pre-line text-[var(--dw-muted)]'>
              {t('bip353.signSteps', { index: proof.index })}
            </p>
            <div className='flex flex-col gap-1'>
              <span className='dw-ap-eyebrow'>{t('bip353.addressLabel')}</span>
              <code
                data-testid='bip353-proof-address'
                className='dw-ap-well block px-2.5 py-2 text-[11px] leading-relaxed wrap-anywhere select-all'
              >
                {proof.address}
              </code>
            </div>
            <Button
              secondary
              label={copyLabel('address', t('bip353.copyAddress'))}
              onClick={() => void copy('address', proof.address)}
            />
            <div className='flex flex-col gap-1'>
              <span className='dw-ap-eyebrow'>{t('bip353.messageLabel')}</span>
              <code
                data-testid='bip353-message'
                className='dw-ap-well block px-2.5 py-2 text-[11px] leading-relaxed wrap-anywhere select-all'
              >
                {proof.message}
              </code>
            </div>
            <Button
              secondary
              label={copyLabel('message', t('bip353.copyMessage'))}
              onClick={() => void copy('message', proof.message)}
            />
            <label htmlFor={id + 'signature'} className='dw-ap-eyebrow'>
              {t('bip353.signature')}
            </label>
            <textarea
              id={id + 'signature'}
              data-testid='bip353-signature'
              rows={3}
              autoComplete='off'
              spellCheck={false}
              value={signature}
              disabled={busy}
              onChange={(e) => setSignature(e.target.value)}
              className={field}
            />
            <Button
              className='dw-ap-btn-shine'
              label={busy ? t('bip353.working') : t('bip353.activate')}
              disabled={busy || !signature.trim()}
              onClick={() => void activate()}
              testId='bip353-activate'
            />
          </>
        ) : null}

        {editing ? <Button secondary label={t('bip353.cancel')} disabled={busy} onClick={close} /> : null}
      </div>

      <div className='flex flex-col gap-2.5 rounded-xl border border-[var(--dw-rule)] bg-[var(--dw-plate-bg)] p-3'>
        <div className='flex items-center gap-2'>
          <span
            aria-hidden
            className='inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-[var(--dw-rule)] bg-[var(--dw-tint)] text-[var(--dw-muted)]'
          >
            <Zap size={14} strokeWidth={1.75} aria-hidden />
          </span>
          <h4 className='m-0 font-heading text-[13px] font-semibold tracking-[-0.01em] text-foreground'>
            {t('bip353.offer')}
          </h4>
        </div>

        {offerText === undefined ? (
          <>
            {status.bolt12 ? (
              <>
                <p className='dw-ap-callout dw-ap-callout--warning m-0 py-2 text-[11px] leading-relaxed text-[var(--dw-muted)]'>
                  {t('bip353.offerUnproven')}
                </p>
                <code
                  data-testid='bip353-offer'
                  className='dw-ap-well block px-2.5 py-2 text-[11px] leading-relaxed wrap-anywhere select-all'
                >
                  {status.bolt12}
                </code>
                {status.bolt12_expires_at ? (
                  <p className='m-0 font-mono text-[11px] text-[var(--dw-muted)]'>
                    {t('bip353.offerExpires', { date: new Date(status.bolt12_expires_at).toLocaleString() })}
                  </p>
                ) : null}
              </>
            ) : (
              <p className='m-0 leading-relaxed text-[var(--dw-muted)]'>{t('bip353.offerIntro')}</p>
            )}
            <Button
              secondary
              label={status.bolt12 ? t('bip353.offerChange') : t('bip353.offerAdd')}
              disabled={busy}
              onClick={() => {
                setConfirmOff(false)
                setOfferText('')
              }}
              testId='bip353-offer-add'
            />
            {status.bolt12 ? (
              <Button
                secondary
                label={busy ? t('bip353.working') : t('bip353.offerRemove')}
                disabled={busy}
                onClick={() => void saveOffer(null)}
                testId='bip353-offer-remove'
              />
            ) : null}
          </>
        ) : (
          <>
            <label htmlFor={id + 'offer'} className='dw-ap-eyebrow'>
              {t('bip353.offerLabel')}
            </label>
            <textarea
              id={id + 'offer'}
              data-testid='bip353-offer-text'
              rows={4}
              autoComplete='off'
              autoCapitalize='off'
              spellCheck={false}
              value={offerText}
              disabled={busy}
              onChange={(e) => {
                setOfferText(e.target.value)
                setReview(undefined)
              }}
              className={field}
            />
            <p className='m-0 text-[11px] leading-relaxed text-[var(--dw-muted)]'>{t('bip353.offerHint')}</p>
            {review ? (
              <>
                <dl
                  className='m-0 flex flex-col gap-2.5 rounded-[0.875rem] border border-[var(--dw-rule)] border-l-2 border-l-[var(--dw-signal)] bg-[var(--dw-surface)] p-3'
                  data-testid='bip353-offer-review'
                >
                  <div className='flex flex-col gap-1'>
                    <dt className='dw-ap-eyebrow'>{t('bip353.offerSays')}</dt>
                    <dd className='m-0 wrap-anywhere text-[var(--dw-text)]'>
                      {review.terms.description ?? t('bip353.offerNoText')}
                    </dd>
                    {review.terms.expiresAt ? (
                      <dd className='m-0 font-mono text-[11px] text-[var(--dw-muted)]'>
                        {t('bip353.offerExpires', { date: new Date(review.terms.expiresAt).toLocaleString() })}
                      </dd>
                    ) : null}
                  </div>
                  <div className='flex flex-col gap-1 border-t border-[var(--dw-rule)] pt-2'>
                    <dt className='dw-ap-eyebrow'>{t('bip353.preview')}</dt>
                    <dd className='m-0'>
                      <code
                        data-testid='bip353-preview'
                        className='dw-ap-well block px-2.5 py-2 text-[11px] leading-relaxed wrap-anywhere select-all'
                      >
                        {review.uri}
                      </code>
                    </dd>
                  </div>
                </dl>
                <p className='dw-ap-callout dw-ap-callout--warning m-0 py-2 text-[11px] leading-relaxed text-[var(--dw-muted)]'>
                  {t('bip353.offerUnproven')}
                </p>
                {canAuto ? (
                  <p className='dw-ap-callout dw-ap-callout--info m-0 py-2 text-[11px] leading-relaxed text-[var(--dw-muted)]'>
                    {t('bip353.auto')}
                  </p>
                ) : null}
                <Button
                  className='dw-ap-btn-shine'
                  label={busy ? t('bip353.working') : t('bip353.offerSave')}
                  disabled={busy}
                  onClick={() => void saveOffer(review.terms.offer)}
                  testId='bip353-offer-save'
                />
              </>
            ) : (
              <Button
                className='dw-ap-btn-shine'
                label={t('bip353.offerReview')}
                disabled={busy || !offerText.trim()}
                onClick={() => void reviewOffer()}
                testId='bip353-offer-review-button'
              />
            )}
            <Button secondary label={t('bip353.cancel')} disabled={busy} onClick={closeOffer} />
          </>
        )}
      </div>

      {error ? (
        <p
          role='alert'
          data-testid='bip353-error'
          className='dw-ap-callout dw-ap-callout--danger m-0 flex items-start gap-2'
        >
          <AlertCircle size={15} strokeWidth={1.85} aria-hidden className='mt-0.5 shrink-0' />
          <span className='min-w-0'>{error}</span>
        </p>
      ) : null}
    </section>
  )
}
