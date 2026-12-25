// Opt-in encoder for pre-authorized, reusable destinations. Never infer a
// BOLT12 offer from an LNURL or a one-time invoice.
import { bech32m } from '@scure/base'
import { dnsPaymentUri, MAX_DNS_URI, PaymentUriError } from './bip321.mjs'
import { readOffer } from './offer.mjs'

export function unifiedDnsUri({ onchain, bolt12, ark, ...rest }, now = Date.now()) {
  if (!onchain || !bolt12 || Object.keys(rest).length) throw new PaymentUriError('invalid_instructions')
  const base = dnsPaymentUri({ onchain, bolt12 }, now)
  if (!readOffer(bolt12, now).reusable) throw new PaymentUriError('offer_not_reusable')
  try {
    if (typeof ark !== 'string' || !/^ark1[a-z0-9]{110}$/.test(ark)) throw Error()
    const bytes = bech32m.fromWords(bech32m.decode(ark, 114).words)
    if (bytes.length !== 65 || bytes[0] !== 0) throw Error()
  } catch {
    throw new PaymentUriError('invalid_ark')
  }
  const uri = base + '&ark=' + ark
  if (uri.length > MAX_DNS_URI) throw new PaymentUriError('uri_too_long')
  return uri
}
