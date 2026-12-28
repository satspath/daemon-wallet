import { useEffect, useState, useRef } from 'react'
import Button from '../../components/Button'
import { useTranslation } from '../../providers/language'
import { type AliasSession, AliasControlFailure, signWithAliasPasskey } from '../../lib/aliasControl'
import {
  type AliasRailsState,
  fetchAliasRails,
  hasActiveRail,
  isRailsEqual,
  isValidBlinkAddress,
  translateAliasRailsError,
  postAliasRails,
  ALIAS_RAILS_TTL_MS,
} from '../../lib/aliasRails'
import { controlErrorText } from './messages'

export default function WalletPayments({ session }: { session: AliasSession }) {
  const { t } = useTranslation()
  const { alias } = session
  const [state, setState] = useState<AliasRailsState>()
  const [rails, setRails] = useState(session.walletRails!)
  const [receiver, setReceiver] = useState('keep')
  const [address, setAddress] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [submitted, setSubmitted] = useState(false)
  const active = useRef<AbortController | null>(null)
  async function load() {
    active.current?.abort()
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    setError('')
    const result = await fetchAliasRails(alias, { network: 'bitcoin', signal: controller.signal })
    if (controller.signal.aborted) return
    setBusy(false)
    if (!result.ok) {
      setError(translateAliasRailsError(result.code, t))
      return
    }
    setSubmitted(false)
    setState(result.state)
    setRails(result.state.rails)
    setReceiver('keep')
    setAddress('')
  }
  useEffect(() => {
    void load()
    return () => active.current?.abort()
  }, [alias])
  const destination =
    !rails.lightning || receiver === 'keep' ? undefined : receiver === 'original' ? null : address.trim().toLowerCase()
  const invalid = !hasActiveRail(rails)
    ? t('alias.railsMinimumHint')
    : typeof destination === 'string' && !isValidBlinkAddress(destination)
      ? t('alias.badBlink')
      : ''
  const changed =
    state &&
    (!isRailsEqual(state.rails, rails) ||
      (destination !== undefined && destination !== (state.lightningAddress ?? null)))
  async function save() {
    const signal = active.current?.signal
    if (!state || busy || !changed || invalid || !signal || signal.aborted || submitted || state.pending) return
    setBusy(true)
    setError('')
    try {
      const payload = {
        alias,
        revision: state.revision,
        rails,
        expires: Date.now() + ALIAS_RAILS_TTL_MS,
        ...(destination === undefined ? {} : { lightningAddress: destination }),
      }
      const passkey = await signWithAliasPasskey(session, 'wallet-rails', payload)
      if (signal.aborted) return
      const result = await postAliasRails({ ...payload, owner: { passkey } }, fetch, signal)
      if (!result.ok) setError(translateAliasRailsError(result.code, t))
      else setSubmitted(true)
    } catch (e) {
      setError(controlErrorText(e instanceof AliasControlFailure ? e.code : 'failed', t))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className='flex flex-col gap-3 text-sm'>
      {state && !submitted ? (
        <fieldset disabled={busy || state.pending} className='flex min-w-0 flex-col gap-2'>
          {(['ark', 'onchain', 'lightning'] as const).map((key) => (
            <label key={key} className='flex min-h-11 items-center justify-between border-b border-[var(--dw-rule)]'>
              {t(
                key === 'ark'
                  ? 'ownAlias.arkTitle'
                  : key === 'onchain'
                    ? 'ownAlias.onchainTitle'
                    : 'ownAlias.lightningTitle',
              )}
              <input
                type='checkbox'
                className='size-5 accent-[var(--dw-text)]'
                checked={rails[key]}
                onChange={() => setRails({ ...rails, [key]: !rails[key] })}
              />
            </label>
          ))}
          {rails.lightning ? (
            state.hasBolt12 ? (
              <p>{t('alias.railsLightningBolt12Locked')}</p>
            ) : (
              <>
                <select
                  aria-label={t('ownAlias.lightningTitle')}
                  className='w-full rounded-xl border border-[var(--dw-rule)] bg-[var(--dw-surface)] p-3'
                  value={receiver}
                  onChange={(e) => setReceiver(e.target.value)}
                >
                  <option value='keep'>
                    {state.rails.lightning
                      ? (state.lightningAddress ?? t('alias.originalReceiver'))
                      : t('alias.railsLightningKeepOption')}
                  </option>
                  {!state.rails.lightning || state.lightningAddress ? (
                    <option value='original'>{t('alias.originalReceiver')}</option>
                  ) : null}
                  <option value='blink'>Blink (@blink.sv)</option>
                </select>
                {receiver === 'blink' && (
                  <input
                    className='w-full rounded-xl border border-[var(--dw-rule)] bg-[var(--dw-surface)] p-3 font-mono'
                    type='email'
                    autoCapitalize='none'
                    autoComplete='off'
                    aria-label='Blink'
                    placeholder='…@blink.sv'
                    value={address}
                    onChange={(e) => setAddress(e.target.value)}
                  />
                )}
              </>
            )
          ) : null}
          {invalid ? <p role='alert'>{invalid}</p> : null}
          {state.pending ? (
            <p role='status'>{t('alias.railsPendingNotice')}</p>
          ) : (
            <Button
              disabled={busy || !!invalid || !changed}
              label={t('alias.signPayment')}
              onClick={() => void save()}
            />
          )}
        </fieldset>
      ) : null}
      {submitted ? <p role='status'>{t('alias.submitted')}</p> : null}
      {error ? <p role='alert'>{error}</p> : null}
      {!state && busy ? <p role='status'>{t('alias.railsLoading')}</p> : null}
      {error || submitted || state?.pending ? (
        <Button secondary disabled={busy} label={t('alias.reloadPayment')} onClick={() => void load()} />
      ) : null}
    </section>
  )
}
