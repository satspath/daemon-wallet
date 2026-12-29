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
import {
  Bip353Error,
  createBip353Service,
  createSealer,
  handleBip353,
  memoryAliasStore,
} from '../server/aliases/bip353.mjs'
import { memoryPublisher, recordName } from '../server/aliases/bip353-dns.mjs'
import { esploraChain } from '../server/aliases/bitcoin-chain.mjs'

const BIP353 = '/api/aliases/v2/bip353/'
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
      // Address history is read from mainnet. The DNS record and its DNSSEC answer are simulated.
      const publisher = memoryPublisher()
      const sealer = createSealer(Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64'))
      const onchain = new Map<string, ReturnType<typeof createBip353Service>>()
      const bip353For = (alias: string) => {
        const current =
          onchain.get(alias) ??
          createBip353Service({
            alias,
            store: memoryAliasStore(),
            publisher,
            sealer,
            chain: esploraChain(),
            verifyDns: async () => {
              const [row] = await publisher.getRecord(recordName(alias))
              return row ? { ok: true, uri: row.value, ttl: publisher.ttl } : { ok: false, code: 'missing' }
            },
          })
        onchain.set(alias, current)
        return current
      }
      const bip353 = (method: string | undefined, url: URL, text: string) =>
        handleBip353(
          {
            method,
            route: url.pathname.slice(BIP353.length),
            query: url.searchParams,
            body: text ? JSON.parse(text) : undefined,
          },
          {
            authorize: async (action: string, payload: { alias: string }, body: Record<string, unknown>) => {
              const { alias } = payload
              const answer = await service.authorize({
                alias,
                action,
                payload,
                nonce: body.nonce,
                assertion: body.assertion,
              })
              if (!answer.ok) throw new Bip353Error('forbidden')
              return (await answer.json()).owner
            },
            run: (alias: string, operation: string, args: unknown[]) =>
              (bip353For(alias) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[operation](
                ...args,
              ),
          },
        )
      const middleware: Connect.NextHandleFunction = async (req, res, next) => {
        const path = req.url ?? ''
        const payee = lnurlpName(path.split('?')[0])
        if (!payee && !path.startsWith('/api/aliases/v2/')) return next()
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(chunk as Buffer)
        if (path.startsWith(BIP353)) {
          const url = new URL(path, origins[0])
          const [status, body] = await bip353(req.method, url, Buffer.concat(chunks).toString('utf8'))
          res.statusCode = status as number
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify(body))
          return
        }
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
        if (payee && requestedDomain) parsedUrl.searchParams.delete('domain')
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
