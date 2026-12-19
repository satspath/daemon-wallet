import { useId } from 'react'
import { Switch } from '@/components/ui/switch'
import { hapticLight } from '../lib/haptics'

interface ToggleProps {
  checked: boolean
  onClick: () => void
  subtext?: string
  text: string
  testId?: string
  disabled?: boolean
  describedBy?: string
}

export default function Toggle({ checked, onClick, text, subtext, testId, disabled, describedBy }: ToggleProps) {
  const labelId = useId()
  const subtextId = useId()
  const ariaDescribedBy = [subtext ? subtextId : '', describedBy ?? ''].filter(Boolean).join(' ') || undefined

  const handleChange = () => {
    if (disabled) return
    hapticLight()
    onClick()
  }

  return (
    <div className='settings-row-group settings-toggle-card'>
      <div className='settings-toggle-card__main'>
        <span>
          <span id={labelId} className='settings-row__label'>
            {text}
          </span>
          {subtext ? (
            <span id={subtextId} className='settings-toggle-card__subtext'>
              {subtext}
            </span>
          ) : null}
        </span>
        <Switch
          checked={checked}
          disabled={disabled}
          onCheckedChange={handleChange}
          aria-labelledby={labelId}
          aria-describedby={ariaDescribedBy}
          data-testid={testId}
          data-checked={checked ? 'true' : 'false'}
          size='lg'
        />
      </div>
    </div>
  )
}
