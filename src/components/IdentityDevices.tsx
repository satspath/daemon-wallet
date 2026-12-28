import { useState, useRef, useEffect } from 'react'
import { Fingerprint, Plus, ArrowRightLeft, ChevronRight, ShieldCheck, Trash2 } from 'lucide-react'
import { identityDevices, type IdentityDevice, type DeviceChange, type WalletAccess } from '../lib/walletAliasPasskey'
import { useTranslation } from '../providers/language'
import { AliasControlFailure } from '../lib/aliasControl'
import { controlErrorText } from '../screens/Alias/messages'

const action =
  'flex w-full items-center justify-center gap-2 min-h-11 rounded-full border border-[var(--dw-rule-strong)] px-3 text-sm font-medium disabled:opacity-50'
const primary = action + ' bg-[var(--dw-text)] text-[var(--dw-contrast)]'
export default function IdentityDevices({
  access,
  aliases,
  transfer,
}: {
  access: WalletAccess
  aliases: string[]
  transfer: () => void
}) {
  const { t } = useTranslation()
  const [alias, setAlias] = useState('')
  const [devices, setDevices] = useState<IdentityDevice[]>([])
  const [adding, setAdding] = useState(false)
  const [label, setLabel] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [pending, setPending] = useState<{ device: IdentityDevice; op: 'edit' | 'remove' }>()
  const duplicate = devices.some((d) => d.label === label.trim())
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  async function run(target: string, change: DeviceChange) {
    if (busy) return
    setBusy(true)
    setError('')
    setPending(undefined)
    try {
      const next = await identityDevices(target, change, { ...access, valid: () => mounted.current && access.valid() })
      setDevices(next)
      setAlias(target)
      setAdding(false)
      setLabel('')
    } catch (e) {
      setError(controlErrorText(e instanceof AliasControlFailure ? e.code : 'failed', t))
    } finally {
      setBusy(false)
    }
  }
  const change = (d: IdentityDevice, op: 'edit' | 'view' | 'detach' | 'remove') =>
    void run(alias, { id: d.id, version: d.version, op })
  return (
    <section className='flex flex-col gap-3 rounded-2xl border border-[var(--dw-rule)] bg-[var(--dw-surface)] p-4 text-sm text-[var(--dw-text)]'>
      <button
        type='button'
        aria-expanded={!!alias}
        disabled={busy}
        onClick={() => {
          if (alias) {
            setAlias('')
            setPending(undefined)
            setAdding(false)
            setLabel('')
            setError('')
          } else void run(aliases[0], { op: 'list' })
        }}
        className='flex min-h-11 items-center gap-3 text-left'
      >
        <Fingerprint size={25} />
        <span className='flex-1 font-semibold'>{t('alias.devices')}</span>
        <ChevronRight size={16} className={alias ? 'rotate-90' : ''} />
      </button>
      <p className='text-xs leading-relaxed text-[var(--dw-muted)]'>{t('alias.deviceIntro')}</p>
      {alias ? (
        <fieldset disabled={busy} className='flex min-w-0 flex-col gap-3'>
          <label className='dw-ap-eyebrow' htmlFor='device-alias'>
            {t('alias.forAlias')}
          </label>
          <select
            className='w-full rounded-xl border border-[var(--dw-rule-strong)] bg-[var(--dw-surface)] p-3 font-mono text-xs'
            id='device-alias'
            value={alias}
            onChange={(e) => void run(e.target.value, { op: 'list' })}
          >
            {aliases.map((a) => (
              <option key={a}>{a}</option>
            ))}
          </select>
          {devices.map((d) => (
            <div key={d.id} className='flex flex-col gap-2 border-t border-[var(--dw-rule)] pt-3'>
              <div className='flex items-center gap-2'>
                <ShieldCheck size={17} />
                <strong className='min-w-0 flex-1 break-all'>{d.label}</strong>
                <span className='rounded-full bg-[var(--dw-tint)] px-2 py-1 text-xs'>
                  {d.mode === 'edit'
                    ? t('alias.modeedit')
                    : d.mode === 'view'
                      ? t('alias.modeview')
                      : t('alias.modeoff')}
                </span>
                <button
                  aria-label={t('alias.removeDevice') + ' ' + d.label}
                  className='grid size-11 place-items-center'
                  type='button'
                  onClick={() => setPending({ device: d, op: 'remove' })}
                >
                  <Trash2 size={16} />
                </button>
              </div>
              {pending?.device.id === d.id ? (
                <>
                  <p className='text-xs leading-relaxed text-[var(--dw-action-text)]'>
                    {t(pending.op === 'edit' ? 'alias.grantWarning' : 'alias.deviceWarning')}
                  </p>
                  <button type='button' className={primary} onClick={() => change(d, pending.op)}>
                    {t(pending.op === 'edit' ? 'alias.grant' : 'alias.removeDevice')}
                  </button>
                  <button type='button' className={action} onClick={() => setPending(undefined)}>
                    {t('common.cancel')}
                  </button>
                </>
              ) : d.mode === 'off' ? (
                <button className={action} type='button' onClick={() => change(d, 'view')}>
                  {t('alias.allowView')}
                </button>
              ) : (
                <div className='flex flex-wrap items-center gap-2'>
                  <button
                    type='button'
                    className={action}
                    onClick={() => (d.mode === 'edit' ? change(d, 'view') : setPending({ device: d, op: 'edit' }))}
                  >
                    {t(d.mode === 'edit' ? 'alias.revoke' : 'alias.grant')}
                  </button>
                  <button
                    type='button'
                    className='min-h-10 w-full text-xs underline underline-offset-4'
                    onClick={() => change(d, 'detach')}
                  >
                    {t('alias.detach')}
                  </button>
                </div>
              )}
            </div>
          ))}
          {adding ? (
            <div className='flex flex-col gap-3 rounded-xl bg-[var(--dw-tint)] p-3'>
              <label htmlFor='device-label' className='font-semibold'>
                {t('alias.deviceName')}
              </label>
              <input
                id='device-label'
                maxLength={32}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder={t('alias.exampleDevice')}
                className='rounded-lg border border-[var(--dw-rule)] bg-[var(--dw-surface)] p-3'
              />
              {duplicate ? (
                <p role='alert'>{t('ownAlias.device_label')}</p>
              ) : (
                <p className='text-xs leading-relaxed'>{t('alias.qrHelp')}</p>
              )}
              <button
                type='button'
                className={primary}
                disabled={!label.trim() || duplicate}
                onClick={() => void run(alias, { op: 'add', label: label.trim() })}
              >
                {t('alias.accessAdd')}
              </button>
              <button type='button' onClick={() => setAdding(false)}>
                {t('common.cancel')}
              </button>
            </div>
          ) : devices.length < 8 ? (
            <button
              type='button'
              className={primary}
              onClick={() => {
                setAdding(true)
                setPending(undefined)
              }}
            >
              <Plus size={16} />
              {t('alias.accessAdd')}
            </button>
          ) : (
            <p role='status'>{t('ownAlias.device_limit')}</p>
          )}
        </fieldset>
      ) : null}
      {busy ? <p role='status'>{t('ownAlias.checking')}</p> : null}
      {error ? <p role='alert'>{error}</p> : null}
      <button type='button' disabled={busy} className={action} onClick={transfer}>
        <ArrowRightLeft size={15} />
        {t('linkWallet.title')}
      </button>
    </section>
  )
}
