import BrandMark from './BrandMark'

export default function SmallLogo({ size = 28 }: { size?: number }) {
  return <BrandMark size={size} variant='auto' />
}
