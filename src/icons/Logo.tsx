import BrandMark from '../components/BrandMark'

export default function LogoIcon({ small }: { small?: boolean }) {
  const size = small ? 32 : 44
  const hitSize = small ? 44 : size

  return (
    <div
      style={{
        alignItems: 'center',
        display: 'flex',
        height: hitSize,
        justifyContent: 'center',
        width: hitSize,
      }}
    >
      <BrandMark size={size} variant='auto' alt='Daemon Wallet' />
    </div>
  )
}

export function LogoIconAnimated() {
  return (
    <span style={{ display: 'inline-flex', animation: 'var(--animation-pulse)' }}>
      <BrandMark size={16} variant='light' />
    </span>
  )
}
