import ForbidIcon from '../icons/Forbid'
import { InfoIconDark } from '../icons/Info'
import FlexRow from './FlexRow'
import Text from './Text'

interface WarningProps {
  green?: boolean
  small?: boolean
  red?: boolean
  text: string
}

export default function WarningBox({ green, red, small, text }: WarningProps) {
  const accent = red ? 'var(--danger)' : green ? 'var(--success)' : 'var(--warning)'
  const Icon = red ? ForbidIcon : InfoIconDark

  const style: React.CSSProperties = {
    color: 'var(--fg)',
    width: '100%',
    backgroundColor: `color-mix(in srgb, ${accent} 8%, var(--dw-plate-bg))`,
    borderRadius: 'var(--sp-radius-card)',
    border: `1px solid color-mix(in srgb, ${accent} 36%, transparent)`,
    padding: '0.75rem 1rem',
    margin: small ? '0 auto' : undefined,
    maxWidth: small ? '340px' : undefined,
  }

  return (
    <div style={style}>
      <FlexRow alignItems='flex-start' gap='1rem'>
        <div style={{ color: accent }}>
          <Icon />
        </div>
        <Text small wrap>
          {text}
        </Text>
      </FlexRow>
    </div>
  )
}
