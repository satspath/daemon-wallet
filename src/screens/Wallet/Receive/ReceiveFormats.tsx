import type { ButtonHTMLAttributes, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import { Check as CheckIcon, ChevronRight, SlidersHorizontal } from 'lucide-react'
import FlexCol from '../../../components/FlexCol'
import SheetModal from '../../../components/SheetModal'
import { TextSecondary } from '../../../components/Text'
import { useTranslation } from '../../../providers/language'
import '../../sections.css'

export interface FormatRow {
  id: string
  icon: ReactNode
  title: string
  subtitle?: string
  badge?: string
  compact?: boolean
}

export interface FormatAction extends FormatRow {
  onClick: () => void
}

const CARD = 'sp-format-card'

export default function ReceiveFormats(p: {
  open: boolean
  onClose: () => void
  formats: FormatRow[]
  active: string
  onPick: (id: string) => void
  actions?: FormatAction[]
  tokens?: FormatRow[]
  onPickToken?: (id: string) => void
  /** Replaces the formats heading and its hint, for the asset list. */
  title?: string
}) {
  const { t } = useTranslation()
  const title = p.title ?? t('receive.otherFormats')
  const tabStop = p.formats.some((f) => f.id === p.active) ? p.active : p.formats[0]?.id
  return (
    <SheetModal ariaLabel={title} isOpen={p.open} onClose={p.onClose}>
      <div className='hide-scrollbar sp-sheet'>
        <div className='sp-sheet-header'>
          <h2 className='sp-sheet-title'>{title}</h2>
          {p.title ? null : <p className='sp-sheet-subtitle'>{t('receive.otherFormatsHint')}</p>}
        </div>
        {/* Arrows move focus only, as in a menu: a pick closes the sheet. */}
        <div role='radiogroup' aria-label={title} onKeyDown={moveRadioFocus} className={CARD}>
          {p.formats.map((f) => (
            <Row
              key={f.id}
              row={f}
              role='radio'
              aria-checked={f.id === p.active}
              tabIndex={f.id === tabStop ? 0 : -1}
              onClick={() => p.onPick(f.id)}
              trailing={<Check on={f.id === p.active} />}
            />
          ))}
        </div>
        {p.actions?.length ? (
          <div className={CARD}>
            {p.actions.map((action) => (
              <Row
                key={action.id}
                row={action}
                data-testid={action.id}
                aria-haspopup='dialog'
                onClick={() => {
                  p.onClose()
                  action.onClick()
                }}
                trailing={<Chevron />}
              />
            ))}
          </div>
        ) : null}
        {p.tokens?.length ? (
          <FlexCol gap='0.625rem'>
            <FlexCol gap='0.1875rem'>
              <p className='sp-eyebrow'>{t('receive.methodStablecoins')}</p>
              <TextSecondary>{t('receive.stablecoinsSub')}</TextSecondary>
            </FlexCol>
            <div className={CARD} role='group' aria-label={t('receive.methodStablecoins')}>
              {p.tokens.map((r) => (
                <Row key={r.id} row={r} onClick={() => p.onPickToken?.(r.id)} trailing={<Chevron />} />
              ))}
            </div>
          </FlexCol>
        ) : null}
      </div>
    </SheetModal>
  )
}

export function FormatsCard({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation()
  const row = {
    id: 'formats',
    icon: <SlidersHorizontal size={17} strokeWidth={1.65} aria-hidden='true' />,
    title: t('receive.otherFormats'),
    subtitle: t('receive.otherFormatsSub'),
    compact: true,
  }
  return (
    <div className={`${CARD} max-w-85`}>
      <Row row={row} onClick={onClick} aria-haspopup='dialog' trailing={<Chevron />} />
    </div>
  )
}

function Row({
  row,
  trailing,
  ...button
}: { row: FormatRow; trailing: ReactNode } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type='button' {...button} className='sp-format-row'>
      <span className='sp-format-row__icon' aria-hidden='true'>
        {row.icon}
      </span>
      <span className='flex min-w-0 flex-1 flex-col gap-0.5'>
        <span className='flex flex-wrap items-center gap-2 font-sans text-sm font-medium tracking-[-0.01em] text-foreground'>
          {row.title}
          {row.badge ? <span className='sp-format-badge'>{row.badge}</span> : null}
        </span>
        {row.subtitle ? (
          <span className={`font-sans text-xs text-[var(--sp-muted)] ${row.compact ? 'truncate' : ''}`}>
            {row.subtitle}
          </span>
        ) : null}
      </span>
      {trailing}
    </button>
  )
}

const Check = ({ on }: { on: boolean }) => (
  <span className={`sp-radio-check${on ? ' sp-radio-check--on' : ''}`}>
    {on ? <CheckIcon size={12} strokeWidth={2.5} aria-hidden='true' /> : null}
  </span>
)

const Chevron = () => (
  <ChevronRight size={16} strokeWidth={1.75} className='shrink-0 text-[var(--sp-muted)]' aria-hidden='true' />
)

const STEPS: Record<string, number> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }

/** Arrow keys, Home and End move focus between a radiogroup's radios. */
export const moveRadioFocus = (e: ReactKeyboardEvent<HTMLElement>) => {
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')]
  const i = items.indexOf(e.target as HTMLElement)
  const step = STEPS[e.key]
  const next =
    i < 0
      ? -1
      : e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? items.length - 1
          : step
            ? (i + step + items.length) % items.length
            : -1
  if (next < 0) return
  e.preventDefault()
  items[next].focus()
}
