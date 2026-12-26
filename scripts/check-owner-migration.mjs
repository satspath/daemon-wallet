// Read-only. This discloses the published names to DNS resolvers and Nostr relays.
// A successful inventory is not an ownership proof or permission to migrate.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { chromium } from '@playwright/test'
import { createServer } from 'vite'

const inventory = async () => {
  const response = await fetch('https://daemon.satspath.com/api/aliases/published', {
    cache: 'no-store',
    signal: AbortSignal.timeout(20000),
  })
  assert.ok(response.ok)
  const { routes } = await response.json()
  assert.ok(Array.isArray(routes) && routes.length && new Set(routes.map((r) => r.alias)).size === routes.length)
  assert.ok(
    routes.every(
      ({ alias, digest }) => /^[a-z0-9-]+@(?:daemon\.)?satspath\.com$/.test(alias) && /^[0-9a-f]{64}$/.test(digest),
    ),
  )
  return routes.map(({ alias, digest }) => ({ alias, digest })).sort((a, b) => a.alias.localeCompare(b.alias))
}
const held = process.argv[2]
assert.ok(held, 'Usage: node scripts/check-owner-migration.mjs <held-alias>')
const snapshot = process.argv[3]
const inventoryBefore = await inventory()
assert.ok(
  inventoryBefore.some((r) => r.alias === held),
  'Held alias missing from directory',
)
// Snapshot generation skips the excluded alias before any individual lookup.
const rows = snapshot ? inventoryBefore.filter((r) => r.alias !== held) : inventoryBefore
if (snapshot) {
  assert.equal(held, 'trujasx@satspath.com')
  assert.equal(rows.length, 15)
}
const members = new Map()
const server = await createServer({
  mode: 'owner-preview',
  server: { port: 4418, strictPort: true, host: '127.0.0.1' },
  logLevel: 'error',
})
let browser
try {
  await server.listen()
  browser = await chromium.launch()
  const page = await browser.newPage()
  const local = 'http://127.0.0.1:4418/verify.html'
  await page.route(local, (r) => r.fulfill({ body: '<body></body>', contentType: 'text/html' }))
  await page.goto(local)
  const results = []
  for (let start = 0; start < rows.length; start += 2) {
    const probe = async (pairs) =>
      page.evaluate(async (pairs) => {
        const { checkOwnerDirectory, verifyRecipient } = await import('/src/lib/recipientTrust.ts')
        const { migrationSlot } = await import('/src/lib/ownerIdentity.ts')
        const { btcRecordAlias } = await import('/src/lib/satspath.ts')
        return Promise.all(
          pairs.map(async ({ alias, digest }) => {
            try {
              const { directory } = await checkOwnerDirectory(alias, AbortSignal.timeout(20000))
              if (!directory.bitcoin || !directory.ark) return 'missing'
              const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(directory.ark))
              const hex = Array.from(new Uint8Array(bytes), (v) => v.toString(16).padStart(2, '0')).join('')
              if (hex !== digest) return 'digest'
              try {
                await verifyRecipient(
                  {
                    alias,
                    displayAlias: alias,
                    network: 'bitcoin',
                    rail: 'onchain',
                    address: directory.bitcoin,
                    amountSats: 2000,
                    proofSource: 'dnssec',
                    proofSubject: btcRecordAlias(alias).replace('@', '.user._bitcoin-payment.'),
                    expiresAt: directory.expiresAt,
                    verifiedAt: Math.floor(Date.now() / 1000),
                    operatorUrl: 'https://arkade.computer',
                  },
                  'review',
                  () => true,
                  { identity: { compressedPublicKey: async () => new Uint8Array([2, ...new Uint8Array(32).fill(1)]) } },
                )
              } catch (e) {
                if (e.code !== 'ownerRequired') return 'review'
                return {
                  slot: migrationSlot(alias, directory.ark, directory.bitcoin),
                  directoryKey: directory.directoryKey,
                }
              }
              return 'unexpected-approval'
            } catch {
              return 'directory'
            }
          }),
        )
      }, pairs)
    const batch = rows.slice(start, start + 2)
    const checked = await probe(batch)
    for (const [index, status] of checked.entries()) {
      const retry = ['directory', 'review'].includes(status) ? (await probe([batch[index]]))[0] : status
      if (typeof retry === 'string') console.log('Check failed', start + index + 1, retry)
      else members.set(retry.slot, retry.directoryKey)
      results.push(typeof retry !== 'string')
    }
  }
  const unchanged = JSON.stringify(await inventory()) === JSON.stringify(inventoryBefore)
  const verified = results.filter(Boolean).length
  console.log({
    published: rows.length,
    verified,
    heldVerified: snapshot ? 'excluded' : results[rows.findIndex((r) => r.alias === held)],
    pendingOwnerConsent: rows.filter((r, i) => r.alias !== held && results[i]).length,
    unchanged,
  })
  assert.ok(unchanged && verified === rows.length && members.size === rows.length)
  if (snapshot) {
    const data = Object.fromEntries([...members.entries()].sort())
    writeFileSync(snapshot, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })
  }
} finally {
  await browser?.close()
  await server.close()
}
