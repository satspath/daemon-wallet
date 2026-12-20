// The VPS serves only the UI. API requests and alias credentials stay in the Worker.
const publicFile = /^\/(?:assets\/|fonts\/|brand\/)?[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(?:html|txt|json|js|mjs|css|woff2|wasm|png|svg|jpg|ico)$/
const origin = 'https://daemon-origin.satspath.com'
const headerNames = ['content-security-policy', 'x-frame-options', 'x-content-type-options', 'referrer-policy']

export async function walletAsset(request, env, fetchImpl = fetch) {
  const fallback = () => env.ASSETS.fetch(request)
  const { pathname } = new URL(request.url)
  if (
    !env.ORIGIN_KEY ||
    !['GET', 'HEAD'].includes(request.method) ||
    !publicFile.test(pathname) ||
    pathname.includes('..')
  ) return fallback()

  try {
    const path = pathname === '/index.html' ? '/' : pathname
    const options = {
      method: request.method,
      headers: { 'x-origin-key': env.ORIGIN_KEY },
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(10000),
    }
    let res = await fetchImpl(origin + '/_wallet' + path, options)
    if (res.status === 404 && path.startsWith('/assets/')) {
      await res.body?.cancel()
      res = await fetchImpl(origin + '/_previous' + path, options)
    }
    if (res.status !== 200) {
      await res.body?.cancel()
      return fallback()
    }
    // Keep the policy from the bundled _headers, including the isolated compiler exception.
    const policy = pathname === '/satspath-compiler.js' ? pathname : '/index.html'
    const template = await env.ASSETS.fetch(new Request(new URL(policy, request.url), { method: 'HEAD' }))
    if (!template.ok || !template.headers.has('content-security-policy')) {
      await res.body?.cancel()
      return fallback()
    }
    const headers = new Headers()
    for (const key of headerNames) {
      if (template.headers.has(key)) headers.set(key, template.headers.get(key))
    }
    headers.set('content-type', res.headers.get('content-type') || 'application/octet-stream')
    headers.set('cache-control', path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache, no-transform')
    return new Response(res.body, { headers })
  } catch {
    return fallback()
  }
}
