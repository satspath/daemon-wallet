import { expect, test } from '@playwright/test'
import { resolve } from 'node:path'
import { bech32 } from '@scure/base'
import { previewAliasTxt, readAliasTxtPreview } from './aliasTxtPreview'
import keys from '../fixtures/sdk-signed-lightning.json'

const edge = process.env.ALIAS_EDGE || '../daemon-wallet-worker/edge'
const address = 'alice@pay.newwallet.org'
const endpoint = 'https://pay.newwallet.org/.well-known/lnurlp/alice'
const encoded = bech32.encode('lnurl', bech32.toWords(new TextEncoder().encode(endpoint)), 200).toUpperCase()
const payment = {
  tag: 'payRequest',
  minSendable: 1000,
  maxSendable: 1000000,
  callback: 'https://pay.newwallet.org/cb',
  metadata: '[["text/plain","Receive"]]',
}

for (const founder of [false, true])
  for (const input of [address, encoded]) {
    test((founder ? 'founder' : 'public') + (input === address ? ' address' : ' LNURL'), async ({ page }) => {
      const { app, origin, lnurl, btc } = await import(resolve(edge, 'identity.fixture.mjs'))
      const { worker, env, pin, fakeFetch, objects } = app(btc(2))
      const alias = founder ? 'alice@satspath.com' : 'alice@daemon.satspath.com'
      const slot = founder ? alias : 'alice'
      env.TRANSFER_LIMIT = env.DAEMON_LIMIT = env.RECEIVER_LIMIT = { limit: async () => ({ success: true }) }
      const native = globalThis.fetch
      globalThis.fetch = async (input, init) => {
        const url = String(input)
        if (url.startsWith('https://cloudflare-dns.com/dns-query?')) {
          const params = new URL(url).searchParams
          const name = params.get('name'),
            type = params.get('type') === 'A' ? 1 : 28
          expect(name).toBe('pay.newwallet.org')
          return Response.json(
            { Status: 0, Question: [{ name, type }], Answer: type === 1 ? [{ type, data: '1.1.1.1' }] : [] },
            { headers: { 'content-type': 'application/dns-json' } },
          )
        }
        if (url === endpoint) return Response.json(payment)
        return fakeFetch(url, init)
      }
      try {
        await page.route('**/*', async (route) => {
          const req = route.request(),
            url = new URL(req.url())
          if (url.origin !== origin) return route.abort()
          if (url.pathname === '/')
            return route.fulfill({
              contentType: 'text/html',
              body: '<body><script type="module">import RefreshRuntime from "/@react-refresh"; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true; await import("/src/test/hosted/panel.tsx")</script></body>',
            })
          if (url.pathname === '/src/hooks/useReceiveAliases.ts' && !url.searchParams.has('original'))
            return route.fulfill({
              contentType: 'application/javascript',
              body:
                'export * from "/src/hooks/useReceiveAliases.ts?original"; export function useReceiveAliases(){return {aliases:[],pending:false,managementCandidates:["' +
                alias +
                '"]}}',
            })
          if (url.pathname === '/src/lib/nostrAlias.ts')
            return route.fulfill({
              contentType: 'application/javascript',
              body: 'export const verifyNostrAlias = async () => window.fixtureProfile',
            })
          if (url.pathname === '/api/aliases/rails') {
            const request = new Request(req.url(), {
              method: req.method(),
              headers: req.headers(),
              body: req.postData(),
            })
            if (req.method() === 'POST') {
              const tampered = await request.clone().json()
              tampered.publicKeys = {}
              const invalid = await worker.fetch(
                new Request(req.url(), { method: 'POST', headers: req.headers(), body: JSON.stringify(tampered) }),
                env,
              )
              expect(invalid.status).toBe(403)
            }
            const result = await worker.fetch(request, env)
            if (result.status === 202) await objects.get(slot).finish()
            return route.fulfill({ status: result.status, contentType: 'application/json', body: await result.text() })
          }
          if (req.method() === 'POST') {
            if (!['/api/aliases/register', '/api/aliases/founders'].includes(url.pathname)) return route.abort()
            const result = await worker.fetch(
              new Request(req.url(), { method: 'POST', headers: req.headers(), body: req.postData() }),
              env,
            )
            return route.fulfill({ status: result.status, contentType: 'application/json', body: await result.text() })
          }
          if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 404 })
          const response = await page.request.get('http://localhost:3002' + url.pathname + url.search)
          if (url.pathname.endsWith('/lnurlRail.ts')) {
            const body = (await response.text()).replace(
              'function useLnurlRail(',
              'function useLnurlRail(){return {status:"ready", receiver:{lnurl:"' + lnurl + '"}}} function unusedRail(',
            )
            return route.fulfill({ response, body })
          }
          return route.fulfill({ response })
        })
        const id = (s: string) => page.getByTestId(s)
        await page.goto(origin)
        await id('alias-open-claim').click()
        if (founder) await id('alias-open-founders').click()
        await id('alias-claim-name-input').fill('alice')
        await id('alias-lightning-required').locator('summary').click()
        await id('alias-enable-lightning').click()
        await id('optional-lightning').click()
        await id('lightning-address').click()
        await page.getByPlaceholder('usuario@blink.sv').fill(input)
        await id('alias-review-claim').click()
        await expect(id('alias-reviewed-external')).toContainText(address)
        if (founder) {
          const code = id('alias-tester-code-input')
          await code.fill(crypto.randomUUID())
          await id('alias-confirm-claim').click()
          await expect(page.getByRole('alert')).toContainText('Check your founders code')
          await expect(code).toHaveValue('')
          await code.fill(pin)
        }
        await id('alias-confirm-claim').click()
        await expect(id('alias-claim-registered')).toContainText(
          'alice@' + (founder ? 'satspath.com' : 'daemon.satspath.com'),
        )
        const host = founder ? 'https://satspath.com' : origin
        expect(await (await worker.fetch(new Request(host + '/.well-known/lnurlp/alice'), env)).json()).toEqual(payment)
        if (input === address) {
          const storage = objects.get(founder ? 'alice@satspath.com' : 'alice').storage
          const before = storage.get('routes')
          expect(before.lightningAddress).toBe(address)
          // Compare a candidate TXT to the actual registered routes without changing publication.
          const candidate = previewAliasTxt(before.onchainAddress, before.arkAddress)
          expect(candidate).toBeTruthy()
          if (!candidate) throw new Error('Missing combined TXT preview')
          expect(readAliasTxtPreview(candidate)).toEqual({
            onchainAddress: before.onchainAddress,
            arkAddress: before.arkAddress,
          })
          for (const extra of ['&ark=duplicate', '&amount=1', '&req-unknown=1', '#fragment', '\n']) {
            expect(readAliasTxtPreview(candidate + extra)).toBeNull()
          }
          await id('alias-tab-keys').click()
          const { publishDue } = await import(resolve(edge, 'nostr.mjs'))
          await publishDue(storage, async () => 'confirmed')
          const event = storage.get('publication').events[1]
          await page.evaluate((profile) => Object.assign(window, { fixtureProfile: profile }) && undefined, {
            content: event.content,
            pubkey: event.pubkey,
          })
          await expect(id('alias-input-lightningReceiverPubkey')).toBeHidden()
          await id('alias-rail-options').locator(':scope > summary').click()
          await id('alias-auto-keys').click()
          const detected = {
            identityPubkey: JSON.parse(event.content).profile.identity_pubkey,
            arkadeOperatorPubkey: '038202bebddeb1f7442803897a85eaf3ce9254d07df0172fc3725ab5f0d097779c',
          }
          await expect.poll(() => storage.get('routes').publicKeys).toEqual(detected)
          await expect(id('alias-auto-keys')).toHaveCount(0)
          await publishDue(storage, async () => 'confirmed')
          expect(JSON.parse(storage.get('publication').events[0].content).satspath_public_keys).toEqual(detected)
          await id('alias-advanced').locator(':scope > summary').click()
          await id('alias-manual-keys').locator('summary').click()
          const fields = ['identityPubkey', 'lightningReceiverPubkey', 'arkadeOperatorPubkey']
          const values = [
            keys.signed.profile.identity_pubkey,
            keys.receiver,
            '03301078808e4f7bc0dadfe29e34b1df8eaf0108ef06b1722274075ebc107a127a',
          ]
          let expected: Record<string, string> = detected
          for (const offset of [0, 1]) {
            for (const [i, field] of fields.entries()) await id('alias-input-' + field).fill(values[(i + offset) % 3])
            await id(offset ? 'alias-save-keys' : 'alias-review-keys').click()
            for (const [i, field] of fields.entries())
              await expect(id('alias-saved-' + field)).toContainText(values[(i + offset) % 3])
            expect(storage.get('routes').publicKeys).toEqual(expected)
            expected = Object.fromEntries(fields.map((field, i) => [field, values[(i + offset) % 3]]))
            if (!(await id('alias-publish-keys').isVisible()))
              await id('alias-rails-section').locator('details:has([data-testid=alias-publish-keys]) summary').click()
            await id('alias-publish-keys').check()
            await id('alias-rails-save').click()
            await expect.poll(() => storage.get('routes').publicKeys).toEqual(expected)
            await expect(id('alias-publish-keys')).toHaveCount(0)
            await publishDue(storage, async () => 'confirmed')
            expect(JSON.parse(storage.get('publication').events[0].content).satspath_public_keys).toEqual(expected)
            expect(storage.get('routes').lightningAddress).toBe(address)
          }
          await page.reload()
          await id('alias-open-keys').click()
          for (const [i, field] of fields.entries())
            await expect(id('alias-input-' + field)).toHaveValue(values[(i + 1) % 3])
          expect(storage.get('routes').publicKeys).toEqual(expected)
        }
      } finally {
        globalThis.fetch = native
        if (!page.isClosed()) await page.unrouteAll({ behavior: 'wait' })
      }
    })
  }
