// Checks Lightning Address delegation against production endpoints. Never pays anything.
//
//   node scripts/check-lightning-delegation.mjs <destination> [alias] [--invoice]
//
// Resolves the destination through the real resolver and connection checks. With an alias, compares
// what its public endpoint serves. With --invoice, requests one minimum-amount invoice from the
// provider and checks network, amount, expiry and the commitment to the metadata (BOLT11 `h`).
import { createHash } from 'node:crypto'
import bolt11 from 'light-bolt11-decoder'
import { createLightningResolver } from '../server/aliases/lightning.mjs'
import { pinnedFetch } from '../server/aliases/pinned-fetch.mjs'

const args = process.argv.slice(2)
const wantInvoice = args.includes('--invoice')
const [destination, alias] = args.filter((a) => !a.startsWith('--'))
if (!destination) throw new Error('Usage: check-lightning-delegation.mjs <destination> [alias] [--invoice]')

let failed = false
const report = (ok, text) => {
  failed ||= !ok
  console.log(ok ? 'PASS' : 'FAIL', text)
}

const resolver = createLightningResolver({
  enabled: () => true,
  checkHost: async () => {}, // pinnedFetch checks the address it connects to
  fetchImpl: pinnedFetch,
})
const expected = await resolver.resolveAddress(destination)
report(
  true,
  `${destination} answers: ${expected.minSendable}–${expected.maxSendable} msat, callback ${expected.callback}`,
)

let served = expected
if (alias) {
  const [name, domain] = alias.split('@')
  const response = await fetch(`https://${domain}/.well-known/lnurlp/${name}`, {
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  })
  report(response.status === 200, `${alias} returns HTTP 200 (got ${response.status})`)
  if (response.status === 200) {
    served = await response.json()
    report(served.tag === 'payRequest', `${alias} returns a payRequest`)
    report(
      Number.isSafeInteger(served.minSendable) &&
        Number.isSafeInteger(served.maxSendable) &&
        served.minSendable >= 1 &&
        served.maxSendable >= served.minSendable,
      `${alias} limits are valid millisatoshi integers (${served.minSendable}–${served.maxSendable} msat)`,
    )
    report(typeof served.metadata === 'string', `${alias} metadata is a serialized JSON string`)
    for (const key of ['callback', 'metadata', 'minSendable', 'maxSendable', 'tag'])
      report(served[key] === expected[key], `${alias} ${key} is identical to the provider's`)
    const missing = Object.keys(expected).filter((k) => JSON.stringify(served[k]) !== JSON.stringify(expected[k]))
    report(
      !missing.length,
      `${alias} keeps every extension${missing.length ? '; differs in ' + missing.join(', ') : ''}`,
    )
    report(/no-store/.test(response.headers.get('cache-control') ?? ''), 'response is not cached')
    report(response.headers.get('access-control-allow-origin') === '*', 'browser wallets may read it')
  }
}

if (wantInvoice && !failed) {
  const url = new URL(served.callback)
  url.searchParams.set('amount', String(served.minSendable))
  const invoiceResponse = await pinnedFetch(url.href, { signal: AbortSignal.timeout(15_000) })
  report(invoiceResponse.ok, `invoice callback returns HTTP 2xx (got ${invoiceResponse.status})`)
  if (invoiceResponse.ok) {
    const { pr } = await invoiceResponse.json()
    const { sections, expiry = 3600 } = bolt11.decode(pr)
    const value = (name) => sections.find((s) => s.name === name)?.value
    const left = value('timestamp') + expiry - Date.now() / 1000
    report(value('coin_network')?.bech32 === 'bc', 'invoice is for Bitcoin mainnet')
    report(Number(value('amount')) === served.minSendable, `invoice amount is ${served.minSendable} msat`)
    report(left > 0, `invoice expires in ${Math.round(left)} s`)
    report(
      value('description_hash') === createHash('sha256').update(served.metadata, 'utf8').digest('hex'),
      'invoice description hash commits to the metadata served',
    )
  }
}
process.exitCode = failed ? 1 : 0
