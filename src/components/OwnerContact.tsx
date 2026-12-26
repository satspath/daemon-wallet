import { useEffect, useMemo, useRef, useState } from 'react'
import type { IWallet } from '@arkade-os/sdk'
import { ownerPaymentPreview, parseOwnerContact } from '../lib/ownerIdentity'
import { confirmOwnerContact } from '../lib/recipientTrust'
import { copyToClipboard } from '../lib/clipboard'
import { useTranslation } from '../providers/language'
import type { WalletContextProps } from '../providers/wallet'
import Button from './Button'
import QrCode from './QrCode'

type Issue = NonNullable<WalletContextProps['issueOwnerContact']>

function useContactAction(wallet: IWallet) {
  const pending = useRef<AbortController>()
  const [status, setStatus] = useState<'idle' | 'busy' | 'failed' | 'done'>('idle')
  useEffect(() => {
    setStatus('idle')
    return () => pending.current?.abort()
  }, [wallet])
  const run = async (action: (signal: AbortSignal) => Promise<void>) => {
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    setStatus('busy')
    const timer = setTimeout(() => {
      if (!controller.signal.aborted) setStatus('failed')
      controller.abort()
    }, 20000)
    try {
      await action(controller.signal)
      if (!controller.signal.aborted) setStatus('done')
    } catch {
      if (!controller.signal.aborted) setStatus('failed')
    } finally {
      clearTimeout(timer)
    }
  }
  return { status, run }
}

export function IssueOwnerContact({
  alias,
  wallet,
  issue,
  prepared,
}: {
  prepared: boolean
  alias: string
  wallet: IWallet
  issue: Issue
}) {
  const { t } = useTranslation()
  const { status, run } = useContactAction(wallet)
  const [contact, setContact] = useState<Awaited<ReturnType<Issue>> & { wallet: IWallet }>()
  const [copied, setCopied] = useState(false)
  return (
    <div className='flex flex-col gap-2 rounded-xl border border-[var(--sp-rule-strong)] p-3 text-sm'>
      <p>{prepared ? t('satspath.ownerReady') : t('satspath.ownerShare')}</p>
      {!ownerPaymentPreview() && <p className='text-xs text-muted-foreground'>{t('satspath.ownerReceiveOnly')}</p>}
      {status === 'done' && contact?.wallet === wallet && contact.proof.alias === alias ? (
        <>
          <div className='mx-auto w-full max-w-72'>
            <QrCode plain value={contact.text} />
          </div>
          <p className='font-mono select-all'>{contact.proof.fingerprint}</p>
          <Button
            secondary
            label={copied ? t('common.copied') : t('satspath.ownerCopy')}
            onClick={async () => setCopied(await copyToClipboard(contact.text))}
          />
        </>
      ) : (
        <Button
          secondary
          label={prepared ? t('satspath.ownerShow') : t('satspath.ownerCreate')}
          disabled={status === 'busy'}
          loading={status === 'busy'}
          onClick={() =>
            void run(async (signal) => {
              const next = await issue(alias, signal)
              if (!signal.aborted) setContact({ ...next, wallet })
            })
          }
        />
      )}
      {status === 'failed' && <p role='alert'>{t('satspath.ownerIssueFailed')}</p>}
    </div>
  )
}

export function ImportOwnerContact({ alias, wallet, initial }: { alias: string; wallet: IWallet; initial?: string }) {
  const { t } = useTranslation()
  const { status, run } = useContactAction(wallet)
  const [text, setText] = useState(initial ?? '')
  const [lastGroups, setLastGroups] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const proof = useMemo(() => parseOwnerContact(text), [text])
  useEffect(() => {
    setConfirmed(false)
    setLastGroups('')
  }, [wallet, text])
  return (
    <details open={initial ? true : undefined} className='rounded-xl border border-[var(--sp-rule-strong)] p-3 text-sm'>
      <summary className='cursor-pointer font-semibold'>
        {status === 'done' ? t('satspath.ownerSaved') : t('satspath.ownerVerify')}
      </summary>
      {status !== 'done' && (
        <div className='mt-2 flex flex-col gap-3'>
          <p>{t('satspath.ownerRequired')}</p>
          <textarea
            rows={2}
            className='w-full rounded-lg border border-[var(--sp-rule-strong)] p-2 font-mono text-xs'
            aria-label={t('satspath.ownerPaste')}
            placeholder={t('satspath.ownerPaste')}
            maxLength={512}
            autoComplete='off'
            autoCapitalize='none'
            spellCheck={false}
            value={text}
            disabled={status === 'busy'}
            onChange={(e) => {
              setText(e.target.value.trim())
              setConfirmed(false)
            }}
          />
          {proof && proof.alias === alias ? (
            <>
              <strong className='break-all'>{proof.alias}</strong>
              <p className='font-mono select-all'>{proof.fingerprint.slice(0, -10)} ···· ····</p>
              <label>
                {t('satspath.ownerLastGroups')}
                <input
                  aria-label={t('satspath.ownerLastGroups')}
                  className='input font-mono'
                  value={lastGroups}
                  disabled={status === 'busy'}
                  autoComplete='off'
                  autoCapitalize='none'
                  spellCheck={false}
                  maxLength={9}
                  onChange={(e) => {
                    setLastGroups(e.target.value)
                    setConfirmed(false)
                  }}
                />
              </label>
              <label className='flex items-start gap-2'>
                <input
                  className='mt-1 size-5 shrink-0'
                  type='checkbox'
                  checked={confirmed}
                  disabled={status === 'busy'}
                  onChange={(e) => setConfirmed(e.target.checked)}
                />
                {t('satspath.ownerCompare')}
              </label>
              <Button
                label={t('satspath.ownerConfirm')}
                disabled={!confirmed || !/^[a-f0-9]{4} ?[a-f0-9]{4}$/i.test(lastGroups) || status === 'busy'}
                loading={status === 'busy'}
                onClick={() => void run((signal) => confirmOwnerContact(wallet, alias, text, lastGroups, signal))}
              />
            </>
          ) : (
            text && <p role='alert'>{t('satspath.ownerInvalid')}</p>
          )}
          {status === 'failed' && <p role='alert'>{t('satspath.ownerMismatch')}</p>}
        </div>
      )}
    </details>
  )
}
