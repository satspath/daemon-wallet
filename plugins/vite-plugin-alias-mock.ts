// Dev-server only: serves the SatsPath alias service v2 (server/aliases/v2.mjs) from memory so the
// Create Alias flow, passkey control and route edits can be exercised on localhost.
// Nothing is published to DNS, Nostr or the real registry. Data is lost when the dev server stops.
//
// The founders domain (satspath.com) needs a code; locally it is SATSPATH_MOCK_FOUNDERS_CODE or "founders".

import type { Connect, Plugin } from 'vite'
// Plain ESM module shared with the Cloudflare Worker.
import { createAliasService, memoryStore } from '../server/aliases/v2.mjs'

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
      })
      const middleware: Connect.NextHandleFunction = async (req, res, next) => {
        if (!req.url?.startsWith('/api/aliases/v2/')) return next()
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(chunk as Buffer)
        const headers = new Headers()
        for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v)
        const request = new Request(`http://localhost:${port}${req.url}`, {
          method: req.method,
          headers,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks),
        })
        const response: Response | null = await service.handle(request)
        if (!response) return next()
        res.statusCode = response.status
        response.headers.forEach((value, key) => res.setHeader(key, value))
        res.end(Buffer.from(await response.arrayBuffer()))
      }
      server.middlewares.use(middleware)
    },
  }
}
