import { cn } from '../lib/utils'

interface BrandMarkProps {
  /** Pixel width/height of the square symbol container. */
  size?: number
  /**
   * - `auto`: switches between `SatsPath-04-Marfil.svg` (light/ivory) and `SatsPath-04-Carbon.svg` (dark)
   *   via `html.palette-dark` CSS immediately on first paint.
   * - `light`: always `SatsPath-04-Carbon.svg` (for dark surfaces).
   * - `dark`: always `SatsPath-04-Marfil.svg` (for ivory/light surfaces).
   * - `tinta`: always `SatsPath-04-Tinta.svg` (monochrome ink).
   */
  variant?: 'auto' | 'light' | 'dark' | 'tinta'
  className?: string
  alt?: string
}

export default function BrandMark({ size = 28, variant = 'auto', className, alt = '' }: BrandMarkProps) {
  const decorative = alt === ''
  const imgProps = {
    width: size,
    height: size,
    alt,
    draggable: false,
    'aria-hidden': decorative ? true : undefined,
    style: className ? undefined : { width: size, height: size },
  }

  if (variant === 'light') {
    return (
      <img src='/brand/SatsPath-04-Carbon.svg' className={cn('block shrink-0 select-none', className)} {...imgProps} />
    )
  }

  if (variant === 'dark') {
    return (
      <img src='/brand/SatsPath-04-Marfil.svg' className={cn('block shrink-0 select-none', className)} {...imgProps} />
    )
  }

  if (variant === 'tinta') {
    return (
      <img src='/brand/SatsPath-04-Tinta.svg' className={cn('block shrink-0 select-none', className)} {...imgProps} />
    )
  }

  return (
    <span
      className={cn('brand-mark-auto inline-flex shrink-0 items-center justify-center', className)}
      style={{ width: size, height: size }}
    >
      <img src='/brand/SatsPath-04-Marfil.svg' className='on-light shrink-0 select-none' {...imgProps} />
      <img src='/brand/SatsPath-04-Carbon.svg' className='on-dark shrink-0 select-none' {...imgProps} />
    </span>
  )
}
