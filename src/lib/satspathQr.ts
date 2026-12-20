import { canonicalizeSatspathAlias } from './satspathHistory'

// A plain address is ambiguous with LNURL. This QR carries only the alias,
// never a destination, fee, amount or instruction to request an invoice.
export const satspathQrPrefix = 'satspath:'
export function parseSatspathQr(input: string): string | null {
  const text = input.trim()
  if (!text.toLowerCase().startsWith(satspathQrPrefix)) return null
  const raw = text.slice(satspathQrPrefix.length)
  const alias = canonicalizeSatspathAlias(raw)
  return alias && alias === raw.toLowerCase() ? alias : null
}
