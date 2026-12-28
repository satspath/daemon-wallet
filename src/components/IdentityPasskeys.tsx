import { useContext, useEffect, useRef, useState } from 'react'
import { Fingerprint, Plus, LogIn, ChevronRight } from 'lucide-react'
import { NavigationContext, Pages } from '../providers/navigation'
import { useTranslation } from '../providers/language'
import { AliasControlFailure, signInWithAliasPasskey, walletAliasSession } from '../lib/aliasControl'
import { walletPasskey, type WalletAccess } from '../lib/walletAliasPasskey'
import { controlErrorText } from '../screens/Alias/messages'

const action =
  'inline-flex min-h-11 items-center justify-center gap-2 rounded-full border border-[var(--dw-rule-strong)] bg-[var(--dw-surface)] px-3 text-xs font-medium text-[var(--dw-text)] hover:bg-[var(--dw-surface-hover)] disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-[var(--brand-focus)]'
export default function IdentityPasskeys({ wallet, valid, ark, delay, alias }: WalletAccess & { alias?: string }) {
  const { t } = useTranslation()
  const { navigate } = useContext(NavigationContext)
  const [busy, setBusy] = useState(false)
  const [access, setAccess] = useState<Awaited<ReturnType<typeof walletPasskey>>>()
  const linked = access?.linked
  const [confirm, setConfirm] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const active = () => mounted.current && valid()
  const session = walletAliasSession(wallet)
  const perform = async (op: 'grant' | 'revoke' | 'link' | 'unlink' | 'status' | 'login') => {
    if (busy || !active()) return
    setBusy(true)
    setConfirm(false)
    setError('')
    setNotice('')
    try {
      if (op === 'login') {
        await signInWithAliasPasskey(window.location.hostname, wallet)
        if (active()) navigate(Pages.AliasHome)
      } else if (alias) {
        const state = await walletPasskey(alias, op, { wallet, ark, delay, valid: active }, access?.version)
        if (!active()) return
        setAccess(state)
        if (op === 'link' || op === 'unlink')
          setNotice(state.linked ? t('alias.accessAdded') : t('alias.accessRemoved'))
      }
    } catch (e) {
      if (active()) setError(controlErrorText(e instanceof AliasControlFailure ? e.code : 'failed', t))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }
  return (
    <div
      className={
        alias
          ? 'border-t border-[var(--dw-rule)] pt-1'
          : 'flex flex-col gap-2 rounded-xl border border-[var(--dw-rule)] bg-[var(--dw-tint)] p-3'
      }
    >
      {alias ? (
        <>
          <button
            type='button'
            className='flex min-h-11 w-full items-center gap-2 text-left text-sm font-medium text-[var(--dw-text)]'
            aria-expanded={linked !== undefined}
            disabled={busy}
            onClick={() => {
              setConfirm(false)
              setNotice('')
              if (linked === undefined) void perform('status')
              else setAccess(undefined)
            }}
          >
            <Fingerprint size={17} />
            {busy ? t('ownAlias.checking') : t('alias.accessManage')}
            <ChevronRight className={'ml-auto ' + (linked !== undefined ? 'rotate-90' : '')} size={15} />
          </button>
          {linked !== undefined ? (
            <div className='flex flex-col gap-2 pb-2'>
              <p className='text-xs leading-relaxed text-[var(--dw-muted)]'>
                {access?.canEdit ? t('alias.allowed') : t('alias.accessScope')}
              </p>
              {linked && access?.version && !confirm ? (
                <>
                  {!access.canEdit && <p className='text-xs leading-relaxed'>{t('alias.grantWarning')}</p>}
                  <button
                    type='button'
                    disabled={busy}
                    className={action}
                    onClick={() => void perform(access.canEdit ? 'revoke' : 'grant')}
                  >
                    {t(access.canEdit ? 'alias.revoke' : 'alias.grant')}
                  </button>
                  {access.canEdit ? (
                    <button type='button' className={action} disabled={busy} onClick={() => void perform('login')}>
                      {t('alias.accessLogin')}
                    </button>
                  ) : null}
                </>
              ) : null}
              <button
                type='button'
                disabled={busy}
                className={action}
                onClick={() => (linked && !confirm ? setConfirm(true) : void perform(linked ? 'unlink' : 'link'))}
              >
                {confirm ? t('alias.accessConfirm') : linked ? t('alias.accessRemove') : t('alias.accessAdd')}
              </button>
              {confirm ? (
                <button type='button' className={action} onClick={() => setConfirm(false)}>
                  {t('common.cancel')}
                </button>
              ) : null}
            </div>
          ) : null}
        </>
      ) : (
        <>
          <h3 className='flex items-center gap-2 text-sm font-semibold text-[var(--dw-text)]'>
            <Fingerprint size={17} />
            {t('alias.accessTitle')}
          </h3>
          <p className='text-xs leading-relaxed text-[var(--dw-muted)]'>{t('alias.accessHint')}</p>
          {session && !session.walletRails ? (
            <button
              type='button'
              className={action + ' break-all font-mono'}
              disabled={busy}
              onClick={() => navigate(Pages.AliasHome)}
            >
              {session.alias}
              <ChevronRight size={14} />
            </button>
          ) : null}
          <div className='grid grid-cols-2 gap-2'>
            <button type='button' className={action} disabled={busy} onClick={() => navigate(Pages.AliasCreate)}>
              <Plus size={15} />
              {t('ownAlias.createAlias')}
            </button>
            <button type='button' className={action} disabled={busy} onClick={() => void perform('login')}>
              <LogIn size={15} />
              {busy ? t('ownAlias.waitingPasskey') : t('alias.accessLogin')}
            </button>
          </div>
        </>
      )}
      {notice ? (
        <p role='status' className='text-xs text-[var(--dw-text)]'>
          {notice}
        </p>
      ) : null}
      {error ? (
        <p role='alert' className='own-alias-error text-xs'>
          {error}
        </p>
      ) : null}
    </div>
  )
}
