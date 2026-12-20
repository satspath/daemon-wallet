import { useEffect, useRef, useState } from 'react'
import { useTranslation } from '../providers/language'
import { canonicalizeSatspathAlias } from '../lib/satspathHistory'
import { initSatsPathWasm, isolatedVerification } from '../lib/satspathWasm'
import Button from './Button'

/** A user-initiated directory lookup. The result never enters the send or key stores. */
export default function NostrAliasCheck({ aliases = [] }: { aliases?: readonly string[] }) {
  const { t } = useTranslation()
  const [input, setInput] = useState('')
  const [author, setAuthor] = useState('')
  const [result, setResult] = useState<string>()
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
    }, 12000)
    setBusy(true)
    setResult(undefined)
    try {
      const [sdk, { resolveNostrAlias }, { verifyEvent }, { nostrRelayUrls, sharedNostrPool }] = await Promise.all([
        import('@satspath/wasm/signed-profile'),
        import('@satspath/wasm/wallet'),
        import('nostr-tools/pure'),
        import('../lib/nostr'),
      ])
      const isolated = await initSatsPathWasm(sdk).then(
        () => false,
        (error) => {
          if (error instanceof WebAssembly.CompileError) return true
          throw error
        },
      )
      const verified = await resolveNostrAlias({
        alias,
        identityPin: pin || undefined,
        signal: current.signal,
        fetchImpl: fetch,
        verifyEvent,
        verifySignedProfile: isolated
          ? async (content) => (await isolatedVerification('profile', content)) === true
          : sdk.verify_signed_profile,
        readEvents: (filter) =>
          current.signal.aborted
            ? Promise.resolve([])
            : sharedNostrPool().querySync([...nostrRelayUrls], filter, { maxWait: 5000 }),
      })
      if (!current.signal.aborted) setResult(verified.pubkey)
    } catch {
      if (!current.signal.aborted) setResult('')
    } finally {
      window.clearTimeout(timeout)
      if (!current.signal.aborted) setBusy(false)
    }
  }
  return (
    <details className='rounded-xl border border-border px-3 py-2 text-xs'>
      <summary className='cursor-pointer font-semibold'>{t('alias.nostrCheck')}</summary>
      <div className='mt-3 flex flex-col gap-2'>
        <p className='text-muted-foreground'>{t('alias.nostrNotice')}</p>
        {aliases.map((name) => (
          <button
            type='button'
            key={name}
            disabled={busy}
            aria-pressed={input === name}
            className='min-h-11 rounded-lg border border-border p-2 font-mono break-all aria-pressed:bg-muted'
            onClick={() => {
              setInput(name)
              setResult(undefined)
            }}
          >
            {name}
          </button>
        ))}
        <label>
          {t('satspath.aliasLabel')}
          <input
            className='mt-1 w-full rounded-lg border border-border bg-background p-2'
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
        <label>
          {t('alias.nostrPin')}
          <input
            className='mt-1 w-full rounded-lg border border-border bg-background p-2 font-mono'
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
          <p role='status' className='break-all select-all'>
            {result ? t('alias.nostrOk') + ' ' + result : t('alias.nostrFail')}
          </p>
        ) : null}
      </div>
    </details>
  )
}
