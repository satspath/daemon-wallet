import Text from './Text'
import FlexCol from './FlexCol'
import { prettyLongText } from '../lib/format'
import { useState } from 'react'
import Focusable from './Focusable'
import { useCopyToClipboard } from '../hooks/useCopyToClipboard'
import { hapticSubtle } from '../lib/haptics'
import { useTranslation } from '../providers/language'
import ExternalLinkIcon from '../icons/ExternalLink'

export type TableLine = [
  title: string,
  value: string | undefined,
  icon?: JSX.Element,
  onClick?: () => void,
  extra?: JSX.Element,
  display?: 'full',
]
export type TableData = TableLine[]

export default function Table({ data, variant = 'default' }: { data: TableData; variant?: 'default' | 'receipt' }) {
  const isReceipt = variant === 'receipt'
  const [focused, setFocused] = useState(false)

  const copyToClipboard = useCopyToClipboard()
  const { t } = useTranslation()

  const copy = (value: string) => {
    hapticSubtle()
    copyToClipboard(value)
  }

  const focusOnFirstRow = () => {
    setFocused(true)
    if (data.length === 0) return
    const id = data[0][0]
    const first = document.getElementById(id) as HTMLElement
    if (first) first.focus()
  }

  const focusOnOuterShell = () => {
    setFocused(false)
    const outer = document.getElementById('outer') as HTMLElement
    if (outer) outer.focus()
  }

  const ariaLabel = (title?: string, value?: string) => {
    if (!title || !value) return t('table.keyboardNavIntro')
    return t('table.keyboardNavTitle', { title, value })
  }

  return (
    <Focusable id='outer' inactive={focused} onEnter={focusOnFirstRow} ariaLabel={ariaLabel()}>
      <FlexCol className={isReceipt ? 'table table--receipt' : 'table sp-table-default'} gap='0'>
        {data.map(([title, value, icon, onClick, extra, display]) =>
          value == '' || value === undefined || value === null ? null : (
            <Focusable
              id={title}
              key={title}
              inactive={!focused}
              onEnter={() => (onClick ? onClick() : copy(value))}
              onEscape={focusOnOuterShell}
              ariaLabel={ariaLabel(title, value)}
            >
              {isReceipt ? (
                <div className={display === 'full' ? 'table-row table-row--full' : 'table-row'}>
                  <div className='table-row__label'>
                    {icon ? <span className='table-row__icon'>{icon}</span> : null}
                    <span className='table-row__title'>{title}</span>
                  </div>
                  <div className='table-row__value-wrap'>
                    {extra}
                    {onClick ? (
                      <span onClick={onClick} className='table-row__external tappable' aria-hidden='true'>
                        <ExternalLinkIcon small />
                      </span>
                    ) : null}
                    <span className='table-row__value tappable' onClick={() => copy(value)} data-testid={title}>
                      {display === 'full' ? value : prettyLongText(value, onClick ? 8 : undefined)}
                    </span>
                  </div>
                </div>
              ) : (
                <div className='sp-table-default__row'>
                  <div className='sp-table-default__key'>
                    {icon}
                    <span>{title}</span>
                  </div>
                  <div className='sp-table-default__value'>
                    {extra}
                    {onClick ? (
                      <span className='tappable' onClick={onClick} style={{ color: 'var(--sp-muted)' }}>
                        <ExternalLinkIcon small />
                      </span>
                    ) : null}
                    <Text color='fg' copy={value} small bold testId={title}>
                      {display === 'full' ? value : prettyLongText(value, onClick ? 8 : undefined)}
                    </Text>
                  </div>
                </div>
              )}
            </Focusable>
          ),
        )}
      </FlexCol>
    </Focusable>
  )
}
