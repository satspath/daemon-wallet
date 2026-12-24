// Dev-server only: serves the SatsPath alias service v2 (server/aliases/v2.mjs) from memory so the
// Create Alias flow, passkey control and route edits can be exercised on localhost.
// Nothing is published to DNS, Nostr or the real registry. Data is lost when the dev server stops.
// Lightning destinations are real: they are checked against the provider's production endpoint, and
// /.well-known/lnurlp/<name> answers for the aliases registered here.
//
// The founders domain (satspath.com) needs a code; locally it is SATSPATH_MOCK_FOUNDERS_CODE or "founders".

import type { Connect, Plugin } from 'vite'
// Plain ESM module shared with the Cloudflare Worker.
import { createAliasService, memoryStore } from '../server/aliases/v2.mjs'
import { createLightningResolver, lnurlpName } from '../server/aliases/lightning.mjs'
import { pinnedFetch } from '../server/aliases/pinned-fetch.mjs'

const ALIAS_HOSTS = ['daemon.satspath.com', 'satspath.com']

export default function aliasMock(): Plugin {
  return {
    name: 'satspath-alias-mock',
    apply: 'serve',
    configureServer(server) {
      const port = server.config.server.port ?? 3002
      const origins = [`http://localhost:${port}`, `https://localhost:${port}`]
      const service = createAliasService({
        store: memoryStore(),
        origins,
        rpId: 'localhost',
        foundersCode: process.env.SATSPATH_MOCK_FOUNDERS_CODE || 'founders',
        lightning: createLightningResolver({
          enabled: () => process.env.LIGHTNING_DELEGATION !== 'off',
          // pinnedFetch checks the address it connects to.
          checkHost: async () => {},
          fetchImpl: pinnedFetch as unknown as typeof fetch,
        }),
      })
      const middleware: Connect.NextHandleFunction = async (req, res, next) => {
        const path = req.url ?? ''
        const payee = lnurlpName(path.split('?')[0])
        if (!payee && !path.startsWith('/api/aliases/v2/')) return next()
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(chunk as Buffer)
        const headers = new Headers()
        for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v)
        const init = {
          method: req.method,
          headers,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks),
        }
        // The host names the alias domain in production. Localhost stands in for both unless `?domain=` names one.
        const parsedUrl = new URL(path, `http://localhost:${port}`)
        const requestedDomain = payee ? parsedUrl.searchParams.get('domain') : null
        const hosts = payee
          ? requestedDomain && ALIAS_HOSTS.includes(requestedDomain)
            ? [requestedDomain]
            : ALIAS_HOSTS
          : [`localhost:${port}`]
        let response: Response | null = null
        for (const host of hosts)
          response ??= await service.handle(new Request(`http://${host}${parsedUrl.pathname}${parsedUrl.search}`, init))
        if (!response) return next()
        res.statusCode = response.status
        response.headers.forEach((value, key) => res.setHeader(key, value))
        res.end(Buffer.from(await response.arrayBuffer()))
      }
      server.middlewares.use(middleware)
    },
  }
}
