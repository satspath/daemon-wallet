import { cn } from '@/lib/utils'

interface SegmentedControlProps {
  options: string[]
  selected: string
  onChange: (value: string) => void
  getLabel?: (value: string) => string
}

export default function SegmentedControl({ options, selected, onChange, getLabel }: SegmentedControlProps) {
  return (
    <div role='tablist' className='sp-segmented'>
      {options.map((opt) => {
        const isSelected = selected === opt
        return (
          <button
            key={opt}
            type='button'
            role='tab'
            className={cn('sp-segmented__tab', isSelected && 'sp-segmented__tab--active')}
            aria-selected={isSelected}
            onClick={() => onChange(opt)}
          >
            <span className='sp-segmented__label'>{getLabel ? getLabel(opt) : opt}</span>
          </button>
        )
      })}
    </div>
  )
}
