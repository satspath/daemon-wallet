import { ReactNode } from 'react'

interface ShadowProps {
  border?: boolean
  borderPurple?: boolean
  children: ReactNode
  darkPurple?: boolean
  fat?: boolean
  flex?: boolean
  inverted?: boolean
  lighter?: boolean
  onClick?: () => void
  purple?: boolean
  red?: boolean
  slim?: boolean
  squared?: boolean
  testId?: string
}

export default function Shadow({
  border,
  borderPurple,
  children,
  darkPurple,
  fat,
  flex,
  inverted,
  lighter,
  onClick,
  purple,
  red,
  slim,
  squared,
  testId,
}: ShadowProps) {
  const style: React.CSSProperties = {
    backgroundColor: darkPurple
      ? 'var(--brand-smoke)'
      : purple
        ? 'var(--brand-primary)'
        : red
          ? 'var(--brand-red)'
          : lighter
            ? 'var(--neutral-50)'
            : inverted
              ? 'var(--brand-red)'
              : 'var(--neutral-100)',
    border: border ? `1px solid var(--${borderPurple ? 'brand-primary' : 'neutral-100'})` : undefined,
    borderRadius: squared ? undefined : '0.5rem',
    color: darkPurple
      ? 'var(--brand-ivory)'
      : purple
        ? 'var(--brand-primary-fg)'
        : red || inverted
          ? 'var(--brand-ink)'
          : '',
    cursor: onClick ? 'pointer' : undefined,
    overflow: 'hidden',
    padding: slim ? '0.25rem' : fat ? '1rem' : '0.5rem',
    width: flex ? undefined : '100%',
  }

  return (
    <div data-testid={testId} onClick={onClick} style={style}>
      {children}
    </div>
  )
}
