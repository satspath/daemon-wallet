import { externalAddress, publicLightningHost, publicAnswer } from './bolt12.mjs'

// Public Internet Workers fetch only. Preflight both families and reject mixed
// answers. This does not pin the DNS result used later by the payer.
export async function checkPublic(host, request, fetchImpl) {
  if (!publicLightningHost(host)) throw Error('provider_host')
  const counts = await Promise.all(
    [1, 28].map(async (type) => {
      const dns = await request(
        'https://cloudflare-dns.com/dns-query?name=' + host + '&type=' + (type === 1 ? 'A' : 'AAAA'),
        'dns',
        fetchImpl,
      )
      if (
        dns.Status !== 0 ||
        dns.TC ||
        dns.Question?.length !== 1 ||
        dns.Question[0].name?.toLowerCase().replace(/\.$/, '') !== host ||
        dns.Question[0].type !== type
      )
        throw Error('provider_dns')
      let count = 0
      for (const record of dns.Answer ?? []) {
        if (record.type === 5) {
          if (!publicLightningHost(record.data.toLowerCase().replace(/\.$/, ''))) throw Error('provider_host')
        } else if (record.type === 1 || record.type === 28) {
          if (record.type !== type || !publicAnswer(record.data, type)) throw Error('provider_address')
          count++
        }
      }
      return count
    }),
  )
  if (!counts.some(Boolean)) throw Error('provider_dns')
}

// Return only the LNURL-pay fields. Keep metadata byte-for-byte for the
// invoice description hash. The payer contacts the provider callback directly.
export async function externalPayment(address, request, fetchImpl) {
  if (!address || externalAddress(address) !== address) throw Error('provider_address')
  const [user, host] = address.split('@')
  await checkPublic(host, request, fetchImpl)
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
    !publicLightningHost(url.hostname) ||
    url.searchParams.has('amount')
  )
    throw Error('provider_callback')
  if (url.hostname !== host) await checkPublic(url.hostname, request, fetchImpl)
  const fields = JSON.parse(metadata)
  if (
    !Array.isArray(fields) ||
    !fields.every((f) => Array.isArray(f) && f.length === 2 && f.every((v) => typeof v === 'string')) ||
    !fields.some(([k]) => k === 'text/plain') ||
    fields.some(([k, v]) => k === 'text/identifier' && externalAddress(v) !== address)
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
