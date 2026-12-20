import { decodeOffer } from 'bolt12-utils'

// An alias needs a reusable, amountless offer. A valid offer does not prove
// control of the receiving node, so always review it as an external destination.
export function mainnetOffer(value: unknown, reusable = false): string | undefined {
  if (typeof value !== 'string' || value.length > 4096) return
  const raw = value.trim().replace(/^lightning:/i, '')
  if (raw !== raw.toLowerCase() && raw !== raw.toUpperCase()) return
  const text = raw.toLowerCase()
  if (!/^lno1[a-z0-9]+(?:\+\s*[a-z0-9]+)*$/.test(text)) return
  const canonical = text.replace(/\+\s*/g, '')
  try {
    const offer = decodeOffer(canonical)
    if (offer.chains && !offer.chains.some((chain) => chain.name === 'bitcoin')) return
    if (offer.absolute_expiry !== undefined && offer.absolute_expiry <= BigInt(Math.floor(Date.now() / 1000))) return
    if (
      reusable &&
      (offer.amount !== undefined ||
        offer.absolute_expiry !== undefined ||
        offer.quantity_max !== undefined ||
        offer.currency !== undefined)
    )
      return
    return canonical
  } catch {
    return
  }
}
