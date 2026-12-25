// Limit forwarding to the public records needed for hosted BIP353 names.
// Reconstruct the OPT record so clients cannot forward extra data or EDNS options.
export function question(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  if (bytes.length > 256 || view.getUint16(4) !== 1 || view.getUint32(6) !== 0) throw Error()
  const labels = []
  let i = 12
  while (bytes[i]) {
    const n = bytes[i++]
    if (n > 63) throw Error()
    const label = String.fromCharCode(...bytes.slice(i, i + n))
    if (!/^[a-z0-9_-]+$/.test(label)) throw Error()
    labels.push(label)
    i += n
  }
  const name = labels.join('.')
  const type = view.getUint16(i + 1)
  if (view.getUint16(i + 3) !== 1) throw Error()
  const txt =
    type === 16 &&
    /^[a-z0-9-]+\.user\._bitcoin-payment\.(?:(?:(?:ark|btc)\.)?(?:daemon\.)?|daemon\.ark\.)satspath\.com$/.test(name)
  if (
    !txt &&
    (![43, 48].includes(type) ||
      ![
        '',
        'com',
        'satspath.com',
        'ark.satspath.com',
        'daemon.ark.satspath.com',
        'daemon.satspath.com',
        'user._bitcoin-payment.satspath.com',
        'user._bitcoin-payment.btc.satspath.com',
        'user._bitcoin-payment.daemon.satspath.com',
        'user._bitcoin-payment.btc.daemon.satspath.com',
        'user._bitcoin-payment.ark.satspath.com',
        'user._bitcoin-payment.daemon.ark.satspath.com',
        'user._bitcoin-payment.ark.daemon.satspath.com',
      ].includes(name))
  )
    throw Error()
  return new Uint8Array([
    bytes[0],
    bytes[1],
    1,
    32,
    0,
    1,
    0,
    0,
    0,
    0,
    0,
    1,
    ...bytes.slice(12, i + 5),
    0,
    0,
    41,
    4,
    208,
    0,
    0,
    128,
    0,
    0,
    0,
  ])
}
export async function relayDns(req) {
  if (
    req.method !== 'POST' ||
    req.headers.get('origin') !== 'https://daemon.satspath.com' ||
    req.headers.get('content-type') !== 'application/dns-message' ||
    !(Number(req.headers.get('content-length')) <= 256 && req.headers.has('content-length'))
  )
    return new Response(null, { status: 400 })
  let body
  try {
    body = question(new Uint8Array(await req.arrayBuffer()))
  } catch {
    return new Response(null, { status: 400 })
  }
  const type = 'application/dns-message'
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 4000)
  try {
    const upstream = await fetch(
      req.headers.get('x-dns-provider') === 'google'
        ? 'https://dns.google/dns-query'
        : 'https://cloudflare-dns.com/dns-query',
      {
        method: 'POST',
        headers: { accept: type, 'content-type': type },
        body,
        redirect: 'manual',
        signal: controller.signal,
      },
    )
    if (upstream.ok && upstream.headers.get('content-type') === type)
      return new Response(upstream.body, { headers: { 'content-type': type, 'cache-control': 'no-store' } })
  } catch {
    return new Response(null, { status: 504 })
  } finally {
    clearTimeout(timer)
  }
  return new Response(null, { status: 502 })
}
