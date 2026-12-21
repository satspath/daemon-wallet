import { forwardRef, type ReactNode } from 'react'
import {
  ArrowDownLeft,
  ArrowLeftRight,
  ArrowUpRight,
  ChevronRight,
  Eye,
  EyeOff,
  Moon,
  Plus,
  ScanLine,
  Sun,
} from 'lucide-react'
import type { AddressEntry } from './ContactDirectory'
import BalanceArt from './BalanceArt'
import './friendly.css'

export function ThemeButton({ dark, label, onClick }: { dark: boolean; label: string; onClick: () => void }) {
  const Icon = dark ? Sun : Moon
  return (
    <button type='button' className='dw-theme-button' aria-label={label} title={label} onClick={onClick}>
      <Icon size={21} strokeWidth={1.85} aria-hidden />
    </button>
  )
}

interface BalanceProps {
  title: string
  amount: string
  unit?: string
  secondary?: string
  visible: boolean
  toggleLabel: string
  toggle: () => void
  sync?: string
  collapse?: number
}
export const BalanceCard = forwardRef<HTMLDivElement, BalanceProps>(function BalanceCard(
  { title, amount, unit, secondary, visible, toggleLabel, toggle, sync, collapse = 0 },
  ref,
) {
  const compact = visible && amount.length + (unit?.length ?? 0) > 14
  const size = visible && amount.length > 7 ? Math.min(13, (compact ? 111 : 87) / amount.length) : undefined
  return (
    <section aria-label={title} className={`dw-sun-card${compact ? ' dw-sun-card--compact' : ''}`}>
      <BalanceArt />
      <div className='dw-sun-label'>
        {title}
        <button type='button' onClick={toggle} aria-label={toggleLabel} title={toggleLabel} aria-pressed={visible}>
          {visible ? <Eye size={18} aria-hidden /> : <EyeOff size={18} aria-hidden />}
        </button>
      </div>
      <div ref={ref} className='dw-sun-figures' style={{ opacity: 1 - collapse }}>
        <div className='dw-sun-total' style={size ? { fontSize: `clamp(16px, ${size}cqw, 42px)` } : undefined}>
          <span data-testid='main-balance' aria-busy={!amount}>
            {!amount ? '—' : visible ? amount : '••••••'}
          </span>
          {unit && visible ? <small>{unit}</small> : null}
        </div>
        {secondary ? (
          <div className='dw-sun-secondary' data-testid='secondary-balance'>
            {visible ? secondary : '•••••'}
          </div>
        ) : null}
      </div>
      {sync ? (
        <span role='status' className='dw-sun-sync'>
          {sync}
        </span>
      ) : null}
    </section>
  )
})

const actions = { send: ArrowUpRight, receive: ArrowDownLeft, scan: ScanLine, swap: ArrowLeftRight }
export type ActionKey = keyof typeof actions
export function WalletActions({
  items,
  label,
}: {
  items: Record<ActionKey, { label: string; onClick: () => void; disabled?: boolean }>
  label: string
}) {
  return (
    <div className='dw-taps' role='toolbar' aria-label={label}>
      {(Object.keys(actions) as ActionKey[]).map((key) => {
        const Icon = actions[key]
        return (
          <button
            type='button'
            key={key}
            data-testid={'home-action-' + key}
            disabled={items[key].disabled}
            onClick={items[key].onClick}
          >
            <span>
              <Icon size={25} strokeWidth={2.15} aria-hidden />
            </span>
            {items[key].label}
          </button>
        )
      })}
    </div>
  )
}

export function QuickPeople({
  people,
  heading,
  all,
  more,
  onPick,
  onAll,
  onMore,
  portrait,
  disabled,
}: {
  people: AddressEntry[]
  heading: string
  all: string
  more: string
  onPick: (address: string) => void
  onAll: () => void
  onMore: () => void
  portrait?: (person: AddressEntry) => ReactNode
  disabled?: boolean
}) {
  const entries = [...people].sort((a, b) => Number(!!b.favorite) - Number(!!a.favorite)).slice(0, 4)
  if (!entries.length) return null
  return (
    <section className='dw-quick'>
      <div className='dw-section-top'>
        <h2>{heading}</h2>
        <button type='button' onClick={onAll}>
          {all}
          <ChevronRight aria-hidden size={16} />
        </button>
      </div>
      <div className='dw-people'>
        {entries.map((person) => {
          const name = person.name?.trim() || person.address
          const initials = name
            .split(/\s+/)
            .slice(0, 2)
            .map((part) => part[0])
            .join('')
            .toUpperCase()
          const ambiguous = entries.some(
            (other) => other !== person && other.name?.split(' ')[0] === name.split(' ')[0],
          )
          return (
            <button
              key={person.address}
              type='button'
              disabled={disabled}
              aria-label={name + ' · ' + person.address}
              title={person.address}
              onClick={() => onPick(person.address)}
            >
              <span className='dw-face'>{portrait?.(person) ?? initials}</span>
              <span>{ambiguous ? name : name.split(' ')[0]}</span>
            </button>
          )
        })}
        <button type='button' disabled={disabled} onClick={onMore}>
          <span className='dw-face dw-face-add'>
            <Plus aria-hidden size={23} />
          </span>
          <span>{more}</span>
        </button>
      </div>
    </section>
  )
}
