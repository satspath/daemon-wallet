export default function SuccessIcon({ small }: { small?: boolean }) {
  const size = small ? 80 : 128
  return (
    <svg width={size} height={size} viewBox='0 0 128 128' fill='none' xmlns='http://www.w3.org/2000/svg'>
      <rect
        x='8'
        y='8'
        width='112'
        height='112'
        rx='28'
        fill='var(--brand-smoke, #17191C)'
        stroke='var(--brand-red, #FF273F)'
        strokeWidth='3'
      />
      <path
        d='M40 65.5L56.5 82L89 47'
        stroke='var(--brand-ivory, #EEEAE2)'
        strokeWidth='8'
        strokeLinecap='round'
        strokeLinejoin='round'
      />
    </svg>
  )
}
