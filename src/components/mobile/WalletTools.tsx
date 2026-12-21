import {
  ArrowDownLeft,
  ArrowLeftRight,
  ArrowUpRight,
  History,
  Moon,
  ScanLine,
  Search,
  ShieldCheck,
  Sun,
  Users,
} from 'lucide-react'
import BrandMark from '../BrandMark'
import './wallet-tools.css'

const tools = {
  send: ArrowUpRight,
  receive: ArrowDownLeft,
  scan: ScanLine,
  activity: History,
  contacts: Users,
  swap: ArrowLeftRight,
  security: ShieldCheck,
}
export type Tool = keyof typeof tools

type ToolsProps = {
  active: Tool
  labels: Record<Tool, string>
  navLabel: string
  dark: boolean
  themeLabel: string
  hint: string
  onTheme: () => void
  onSelect: (tool: Tool) => void
  onHome?: () => void
  disabled?: Tool[]
}

export function WalletTools({
  active,
  labels,
  navLabel,
  dark,
  themeLabel,
  hint,
  onTheme,
  onSelect,
  onHome,
  disabled,
}: ToolsProps) {
  const brand = (
    <>
      <BrandMark size={37} variant='light' />
      <span>
        Daemon Wallet<small>SatsPath</small>
      </span>
    </>
  )
  const Theme = dark ? Sun : Moon
  return (
    <div className='dw-tools'>
      <div className='dw-toolbar'>
        {onHome ? (
          <button className='dw-wordmark' onClick={onHome} type='button'>
            {brand}
          </button>
        ) : (
          <div className='dw-wordmark'>{brand}</div>
        )}
        <button type='button' className='dw-theme' onClick={onTheme}>
          <Theme size={19} strokeWidth={1.6} />
          {themeLabel}
        </button>
      </div>
      <nav aria-label={navLabel}>
        {(Object.keys(tools) as Tool[]).map((key) => {
          const Icon = tools[key]
          return (
            <button
              type='button'
              key={key}
              disabled={disabled?.includes(key)}
              aria-current={active === key ? 'page' : undefined}
              onClick={() => onSelect(key)}
            >
              <Icon size={15} strokeWidth={1.55} aria-hidden />
              {labels[key]}
            </button>
          )
        })}
      </nav>
      <p>{hint}</p>
    </div>
  )
}

export function WalletSearch({
  label,
  value,
  onChange,
}: {
  label: string
  value: string
  onChange: (value: string) => void
}) {
  return (
    <label className='dw-search'>
      <Search size={19} strokeWidth={1.65} aria-hidden />
      <input
        type='search'
        autoComplete='off'
        spellCheck={false}
        placeholder={label}
        aria-label={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  )
}

export function Segments<T extends string>({
  label,
  options,
  value,
  onSelect,
}: {
  label: string
  options: readonly T[]
  value: T
  onSelect: (value: T) => void
}) {
  return (
    <div role='group' aria-label={label} className='dw-segments'>
      {options.map((option) => (
        <button type='button' key={option} aria-pressed={value === option} onClick={() => onSelect(option)}>
          {option}
        </button>
      ))}
    </div>
  )
}

export const searchable = (text: string) =>
  text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .trim()
