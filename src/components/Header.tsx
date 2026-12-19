import { useContext } from 'react'
import { ArrowLeft } from 'lucide-react'
import { NavigationContext } from '../providers/navigation'
import { hapticLight } from '../lib/haptics'
import { useTranslation } from '../providers/language'
import { cn } from '@/lib/utils'

interface HeaderProps {
  auxAriaLabel?: string
  auxFunc?: () => void
  auxText?: string
  auxIcon?: JSX.Element
  back?: (() => void) | boolean
  heading?: boolean
  text: string
}

export default function Header({ auxAriaLabel, auxFunc, auxText, back, text, auxIcon }: HeaderProps) {
  const { t } = useTranslation()
  const { goBack } = useContext(NavigationContext)

  const testId = 'header-title-' + text.toLowerCase().replace(/\s/g, '-')
  const hasAux = Boolean(auxText || auxIcon)

  const handleBack = back
    ? () => {
        hapticLight()
        if (typeof back === 'function') back()
        else goBack()
      }
    : undefined

  return (
    <div className='header'>
      <div className='sp-header__inner'>
        <div className='sp-header__left'>
          {handleBack ? (
            <button
              type='button'
              className='sp-header__back'
              onClick={handleBack}
              aria-label={t('common.back')}
              data-testid='header-back-btn'
            >
              <ArrowLeft size={19} strokeWidth={1.75} aria-hidden='true' />
            </button>
          ) : (
            '\u00A0'
          )}
        </div>
        <p className='title' data-testid={testId}>
          {text}
        </p>
        <div className='sp-header__right'>
          <button
            type='button'
            className={cn('sp-header__aux', !hasAux && 'sp-header__aux--empty')}
            onClick={auxFunc}
            aria-label={auxAriaLabel}
            aria-hidden={!hasAux ? true : undefined}
            tabIndex={!hasAux ? -1 : undefined}
            disabled={!hasAux && !auxFunc}
            data-testid='header-aux-btn'
          >
            {hasAux ? (
              auxText ? (
                <span className='sp-header__aux-label'>{auxText}</span>
              ) : (
                <span className='sp-header__aux-icon'>{auxIcon}</span>
              )
            ) : (
              '\u00A0'
            )}
          </button>
        </div>
      </div>
    </div>
  )
}
