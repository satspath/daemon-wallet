import BrandMark from './BrandMark'

interface PixelLogoSvgProps {
  activeShape?: number
  size: number
}

export default function PixelLogoSvg({ size }: PixelLogoSvgProps) {
  return <BrandMark size={size} variant='auto' />
}
