/** Keep the domain intact when a long name wraps onto another line. */
export default function AliasAddress({
  name,
  domain,
  placeholder,
  domainTestId,
}: {
  name: string
  domain: string
  placeholder?: string
  domainTestId?: string
}) {
  return (
    <span className='dw-ap-address' aria-hidden={placeholder ? true : undefined}>
      <span className={name ? undefined : 'italic text-[var(--dw-muted)]'}>{name || placeholder}</span>
      <span className='dw-ap-address__domain'>
        @<span data-testid={domainTestId}>{domain}</span>
      </span>
    </span>
  )
}
