import { ReactNode } from 'react'
import FlexRow from './FlexRow'
import FlexCol from './FlexCol'
import { cn } from '@/lib/utils'

interface InputContainerProps {
  children: ReactNode
  inputId?: string
  error?: string
  label?: string
  right?: JSX.Element
  bottomLeft?: string
  bottomRight?: string
}

export default function InputContainer({
  children,
  inputId,
  error,
  label,
  right,
  bottomLeft,
  bottomRight,
}: InputContainerProps) {
  return (
    <FlexCol className={cn('input-container', Boolean(error) && 'input-container--error')}>
      <FlexCol gap='0.5rem'>
        {label || right ? (
          <FlexRow between>
            {inputId ? (
              <label className='sp-field-label' htmlFor={inputId}>
                {label}
              </label>
            ) : (
              <p className='sp-field-label'>{label}</p>
            )}
            <div>{right}</div>
          </FlexRow>
        ) : null}
        <div className='input-shell'>
          <FlexRow between>{children}</FlexRow>
        </div>
        {bottomLeft || bottomRight ? (
          <FlexRow between>
            <p className='sp-field-meta'>{bottomLeft}</p>
            <p className='sp-field-meta'>{bottomRight}</p>
          </FlexRow>
        ) : null}
      </FlexCol>
      {Boolean(error) ? (
        <p id={inputId ? `${inputId}-error` : undefined} className='sp-field-error' role='alert'>
          {error}
        </p>
      ) : null}
    </FlexCol>
  )
}
