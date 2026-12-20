import { externalAddress, lightningProviders } from './bolt12.mjs'

// Return only the LNURL-pay fields. Keep metadata byte-for-byte for the
// invoice description hash. The payer contacts the provider callback directly.
export async function externalPayment(address, request, fetchImpl) {
  if (!address || externalAddress(address) !== address) throw Error('provider_address')
  const [user, host] = address.split('@')
  const pay = await request('https://' + host + '/.well-known/lnurlp/' + user, 'external', fetchImpl)
  const { callback, metadata, minSendable, maxSendable, tag } = pay
  if (
    tag !== 'payRequest' ||
    pay.status === 'ERROR' ||
    Object.values(pay.payerData ?? {}).some((field) => field?.mandatory) ||
    typeof callback !== 'string' ||
    !Number.isSafeInteger(minSendable) ||
    !Number.isSafeInteger(maxSendable) ||
    minSendable < 1 ||
    maxSendable < minSendable ||
    typeof metadata !== 'string'
  )
    throw Error('provider_external')
  const url = new URL(callback)
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    url.hash ||
    !lightningProviders[host].includes(url.hostname) ||
    url.searchParams.has('amount')
  )
    throw Error('provider_callback')
  const fields = JSON.parse(metadata)
  if (
    !Array.isArray(fields) ||
    !fields.every((f) => Array.isArray(f) && f.length === 2 && f.every((v) => typeof v === 'string')) ||
    !fields.some(([k]) => k === 'text/plain') ||
    fields.some(([k, v]) => k === 'text/identifier' && v.toLowerCase() !== address)
  )
    throw Error('provider_metadata')
  const commentAllowed = pay.commentAllowed
  return {
    callback,
    metadata,
    minSendable,
    maxSendable,
    tag,
    ...(Number.isSafeInteger(commentAllowed) && commentAllowed > 0 ? { commentAllowed } : {}),
    ...(pay.allowsNostr === true && typeof pay.nostrPubkey === 'string' && /^[0-9a-f]{64}$/.test(pay.nostrPubkey)
      ? { allowsNostr: true, nostrPubkey: pay.nostrPubkey }
      : {}),
  }
}
