export { mainnetOffer } from '../../src/lib/bolt12'
export { externalAddress, publicLightningHost } from '../../src/lib/externalLightning'
export { hostedInvoiceTerms } from '../../src/lib/hostedInvoice'

import ipaddr from 'ipaddr.js'

export function publicAnswer(data: string, type: number): boolean {
  if (typeof data !== 'string' || data.includes('%')) return false
  try {
    const ip = ipaddr.parse(data)
    if (ip.range() !== 'unicast') return false
    if (ip.kind() === 'ipv4') return type === 1
    // Global IPv6 unicast only. Excludes mapped, translated and local addresses.
    return type === 28 && (ip.toByteArray()[0] & 0xe0) === 0x20
  } catch {
    return false
  }
}
