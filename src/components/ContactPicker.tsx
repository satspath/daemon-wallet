import { useState } from 'react'
import { ChevronDown, Users } from 'lucide-react'
import { contactDisplayName, readContacts } from '../lib/contacts'
import Button from './Button'
import SheetModal from './SheetModal'
import { useTranslation } from '../providers/language'
import '../screens/sections.css'

export default function ContactPicker({
  disabled,
  onSelect,
}: {
  disabled: boolean
  onSelect: (address: string) => void
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const contacts = readContacts()
  if (!contacts.length) return null
  return (
    <>
      <button
        type='button'
        className='sp-contact-trigger contact-picker-trigger'
        onClick={() => setOpen(true)}
        disabled={disabled}
      >
        <Users size={15} strokeWidth={1.75} aria-hidden='true' />
        <span>{t('contacts.title')}</span>
        <ChevronDown size={14} strokeWidth={1.75} aria-hidden='true' />
      </button>
      <SheetModal isOpen={open} onClose={() => setOpen(false)}>
        <div className='sp-sheet'>
          <div className='sp-sheet-header'>
            <p className='sp-eyebrow'>{t('contacts.title')}</p>
            <h2 className='sp-sheet-title'>{t('contacts.sendTo')}</h2>
          </div>
          <div className='contact-picker-list sp-ledger-group'>
            {contacts.map((contact) => {
              const display = contactDisplayName(contact) || contact.address
              return (
                <button
                  key={contact.address}
                  type='button'
                  className='contact-picker-item flex w-full cursor-pointer items-center gap-3 border-t border-[var(--sp-rule)] px-3.5 py-3 text-left transition-colors first:border-t-0 hover:bg-[var(--sp-hover)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--brand-focus)]'
                  onClick={() => {
                    onSelect(contact.address)
                    setOpen(false)
                  }}
                >
                  <span
                    className='flex size-9 shrink-0 items-center justify-center rounded-[10px] border border-[var(--sp-rule-strong)] bg-background font-mono text-xs font-medium uppercase text-foreground'
                    aria-hidden='true'
                  >
                    {display.trim().charAt(0).toUpperCase() || '?'}
                  </span>
                  <span className='flex min-w-0 flex-1 flex-col gap-0.5'>
                    <strong className='truncate font-sans text-sm font-medium text-foreground'>{display}</strong>
                    <span className='truncate font-mono text-xs text-[var(--sp-muted)]'>{contact.address}</span>
                    {contact.name ? (
                      <span className='font-mono text-[11px] uppercase tracking-[0.05em] text-[var(--sp-muted)]'>
                        {t('contacts.sentTimes', { count: contact.sendCount })}
                      </span>
                    ) : null}
                  </span>
                </button>
              )
            })}
          </div>
          <Button label={t('common.cancel')} secondary onClick={() => setOpen(false)} />
        </div>
      </SheetModal>
    </>
  )
}
