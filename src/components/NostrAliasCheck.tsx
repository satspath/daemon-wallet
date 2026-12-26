import { useEffect, useRef, useState } from 'react'
import { AlertCircle, Check, CheckCircle2, ChevronDown, ShieldCheck } from 'lucide-react'
import { useTranslation } from '../providers/language'
import { canonicalizeSatspathAlias } from '../lib/satspathHistory'
import { verifyNostrAlias } from '../lib/nostrAlias'
import { checkAliasKeys } from '../lib/aliasKeyStatus'
import type { AliasPublicKeys } from '../lib/aliasRails'
import Button from './Button'
import './alias-ui.css'

/** A user-initiated directory lookup. The result never enters the send or key stores. */
export default function NostrAliasCheck({
  aliases = [],
  saved,
}: {
  aliases?: readonly string[]
  saved?: AliasPublicKeys
}) {
  const { t } = useTranslation()
  const messages = {
    keysAbsent: t('alias.keysAbsent'),
    keysMatched: t('alias.keysMatched'),
    keysDiffer: t('alias.keysDiffer'),
    keysMismatch: t('alias.keysMismatch'),
    keysNoCard: t('alias.keysNoCard'),
    keysPending: t('alias.keysPending'),
    keysUnknown: t('alias.keysUnknown'),
    keysUnchecked: t('alias.keysUnchecked'),
  }
  const [input, setInput] = useState('')
  const [author, setAuthor] = useState('')
  const [result, setResult] = useState<string>()
  const [keys, setKeys] = useState<Awaited<ReturnType<typeof checkAliasKeys>>>()
  const [busy, setBusy] = useState(false)
  const request = useRef<AbortController>()
  const alias = canonicalizeSatspathAlias(input)
  const validName = alias && /^[a-z0-9_-][a-z0-9_-]{0,62}@[a-z0-9.-]+$/.test(alias)
  const pin = author.trim().toLowerCase()
  const validPin = !pin || /^[a-f0-9]{64}$/.test(pin)
  useEffect(() => () => request.current?.abort(), [])
  const check = async () => {
    if (!alias || !validName || !validPin || busy) return
    request.current?.abort()
    const current = (request.current = new AbortController())
    const timeout = window.setTimeout(() => {
      if (current.signal.aborted) return
      current.abort()
      setResult('')
      setBusy(false)
    }, 18000)
    setBusy(true)
    setKeys(undefined)
    setResult(undefined)
    try {
      const verified = await verifyNostrAlias(alias, current.signal, pin)
      if (current.signal.aborted) return
      // A pinned lookup must not disclose the alias to the directory.
      const status = pin
        ? 'keysUnchecked'
        : await checkAliasKeys(alias, verified.pubkey, current.signal, saved).catch(() => 'keysUnknown' as const)
      if (!current.signal.aborted) {
        setKeys(status)
        setResult(verified.pubkey)
      }
    } catch {
      if (!current.signal.aborted) setResult('')
    } finally {
      window.clearTimeout(timeout)
      if (!current.signal.aborted) setBusy(false)
    }
  }
  return (
    <details className='dw-ap-disclosure text-xs'>
      <summary className='dw-ap-disclosure__summary'>
        <span className='dw-ap-disclosure__icon' aria-hidden='true'>
          <ShieldCheck size={15} strokeWidth={1.75} aria-hidden />
        </span>
        {t('alias.nostrCheck')}
        <span className='dw-ap-disclosure__chevron' aria-hidden='true'>
          <ChevronDown size={16} strokeWidth={1.75} aria-hidden />
        </span>
      </summary>
      <div className='flex flex-col gap-2.5 px-3.5 pt-1 pb-3.5'>
        <p className='m-0 text-xs leading-relaxed text-[var(--dw-muted)]'>{t('alias.nostrNotice')}</p>
        {aliases.length > 0 ? (
          <div className='flex flex-wrap gap-2'>
            {aliases.map((name) => {
              const selected = input === name
              return (
                <button
                  type='button'
                  key={name}
                  disabled={busy}
                  aria-pressed={selected}
                  className={
                    selected
                      ? 'inline-flex min-h-11 max-w-full cursor-pointer items-center gap-1.5 rounded-full border border-primary bg-primary px-3.5 font-mono text-xs break-all text-primary-foreground transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] disabled:cursor-not-allowed disabled:opacity-50'
                      : 'inline-flex min-h-11 max-w-full cursor-pointer items-center gap-1.5 rounded-full border border-[var(--dw-rule-strong)] bg-[var(--dw-surface)] px-3.5 font-mono text-xs break-all text-[var(--dw-text)] transition-colors hover:bg-[var(--dw-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] disabled:cursor-not-allowed disabled:opacity-50'
                  }
                  onClick={() => {
                    setInput(name)
                    setResult(undefined)
                  }}
                >
                  {selected ? <Check size={13} strokeWidth={2.5} aria-hidden className='dw-ap-pop shrink-0' /> : null}
                  <span>{name}</span>
                </button>
              )
            })}
          </div>
        ) : null}
        <label className='flex flex-col gap-1.5'>
          <span className='dw-ap-eyebrow'>{t('satspath.aliasLabel')}</span>
          <input
            className='min-h-11 w-full rounded-xl border border-[var(--dw-rule-strong)] bg-background px-3 font-mono text-xs text-[var(--dw-text)] transition-colors focus:border-[var(--dw-text)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] disabled:opacity-50'
            autoComplete='off'
            spellCheck={false}
            disabled={busy}
            maxLength={254}
            value={input}
            onChange={(e) => {
              setInput(e.target.value)
              setResult(undefined)
            }}
          />
        </label>
        <label className='flex flex-col gap-1.5'>
          <span className='dw-ap-eyebrow'>{t('alias.nostrPin')}</span>
          <input
            className='min-h-11 w-full rounded-xl border border-[var(--dw-rule-strong)] bg-background px-3 font-mono text-xs text-[var(--dw-text)] transition-colors focus:border-[var(--dw-text)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand-focus)] disabled:opacity-50'
            autoComplete='off'
            spellCheck={false}
            disabled={busy}
            maxLength={64}
            value={author}
            onChange={(e) => {
              setAuthor(e.target.value)
              setResult(undefined)
            }}
          />
        </label>
        <Button label={t('alias.nostrCheck')} onClick={check} disabled={busy || !validName || !validPin} />
        {result !== undefined ? (
          <p
            role='status'
            className={
              result
                ? 'dw-ap-callout dw-ap-callout--success dw-ap-enter m-0 flex items-start gap-2'
                : 'dw-ap-callout dw-ap-callout--danger dw-ap-enter m-0 flex items-start gap-2'
            }
          >
            {result ? (
              <CheckCircle2
                size={15}
                strokeWidth={1.85}
                aria-hidden
                className='mt-0.5 shrink-0 text-[var(--success)]'
              />
            ) : (
              <AlertCircle size={15} strokeWidth={1.85} aria-hidden className='mt-0.5 shrink-0' />
            )}
            <span className='min-w-0 flex-1 break-all select-all'>
              {result ? t('alias.nostrOk') + ' ' + result : t('alias.nostrFail')}
              {result && keys ? (
                <span
                  data-testid='alias-key-status'
                  className='mt-2 block border-t border-[var(--dw-rule)] pt-2 font-mono text-[11px] font-semibold text-[var(--dw-text)]'
                >
                  {alias} · {messages[keys]}
                </span>
              ) : null}
            </span>
          </p>
        ) : null}
      </div>
    </details>
  )
}
