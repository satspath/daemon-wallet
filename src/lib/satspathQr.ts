import { canonicalizeSatspathAlias } from './satspathHistory'
import { parseWholeSats } from './satspath'

export const satspathQrPrefix = 'satspath:'
export type SatspathQr = { alias: string; sats?: number }

export function qrSats(text: string): number | null {
  return /^[1-9][0-9]{0,15}$/.test(text) ? parseWholeSats(text) : null
}

// Both the preview and the unified code use the same validated request.
export function encodeSatspathQr(alias: string, amount = ''): string | undefined {
  if (canonicalizeSatspathAlias(alias) !== alias || (amount && !qrSats(amount))) return
  return satspathQrPrefix + alias + (amount ? '?sats=' + amount : '')
}

// No rail, invoice, destination, fees or other instructions may come from a QR.
export function parseSatspathQr(input: string): SatspathQr | null {
  const text = input.trim()
  if (!text.toLowerCase().startsWith(satspathQrPrefix)) return null
  const [raw, query, ...rest] = text.slice(satspathQrPrefix.length).split('?')
  const alias = canonicalizeSatspathAlias(raw)
  if (!alias || alias !== raw.toLowerCase() || rest.length) return null
  if (query === undefined) return { alias }
  const sats = query.startsWith('sats=') ? qrSats(query.slice(5)) : null
  return sats ? { alias, sats } : null
}
