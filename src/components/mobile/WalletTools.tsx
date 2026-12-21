import { Search } from 'lucide-react'
import './wallet-tools.css'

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
