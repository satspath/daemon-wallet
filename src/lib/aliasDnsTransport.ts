import { base64urlnopad } from '@scure/base'

const blockedUntil = new Map<string, number>()
// A manual retry skips the same potentially filtered network path for one lookup window.
export function retryHostedDnsViaRelay() {
  const until = Date.now() + 30_000
  for (const provider of ['google', 'cloudflare']) blockedUntil.set(provider, until)
}

// The SDK still verifies each DNSKEY, DS and TXT chain and requires provider agreement.
export async function fetchWithDnsRelay(scope: typeof globalThis, request: Request): Promise<Response> {
  const google = request.method === 'GET' && request.url.startsWith('https://dns.google/dns-query?dns=')
  const cf = request.method === 'POST' && request.url === 'https://cloudflare-dns.com/dns-query'
  if (location.origin !== 'https://daemon.satspath.com' || (!cf && !google)) return scope.fetch(request)
  const provider = google ? 'google' : 'cloudflare'
  const packet = google
    ? base64urlnopad.decode(new URL(request.url).searchParams.get('dns')!)
    : new Uint8Array(await request.clone().arrayBuffer())
  const labels: string[] = []
  let offset = 12
  while (packet[offset]) {
    const size = packet[offset++]
    if (size > 63 || offset + size >= packet.length) return scope.fetch(request)
    labels.push(String.fromCharCode(...packet.slice(offset, offset + size)))
    offset += size
  }
  const query = labels.join('.')
  if (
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
    ].includes(query) &&
    !/^[a-z0-9-]+\.user\._bitcoin-payment\.(?:(?:(?:ark|btc)\.)?(?:daemon\.)?|daemon\.ark\.)satspath\.com$/.test(query)
  )
    return scope.fetch(request)
  if (Date.now() >= (blockedUntil.get(provider) ?? 0)) {
    const controller = new AbortController()
    const stop = () => controller.abort()
    request.signal.addEventListener('abort', stop, { once: true })
    const timer = setTimeout(stop, 1600)
    try {
      const response = await scope.fetch(request, { signal: controller.signal })
      if (response.ok && response.headers.get('content-type') === 'application/dns-message') return response
      void response.body?.cancel().catch(() => {})
    } catch {
      /* Some mobile networks disallow direct DNS over HTTPS. */
    } finally {
      clearTimeout(timer)
      request.signal.removeEventListener('abort', stop)
    }
    if (!request.signal.aborted) blockedUntil.set(provider, Date.now() + 30000)
  }
  return scope.fetch('/api/aliases/dns', {
    method: 'POST',
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/dns-message', 'X-DNS-Provider': provider },
    body: new Uint8Array(packet).buffer,
    signal: request.signal,
  })
}
