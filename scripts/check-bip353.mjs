// Checks a BIP-353 name on the public DNS. Read-only: nothing is published or paid.
//
//   node scripts/check-bip353.mjs truja@satspath.com
//   node scripts/check-bip353.mjs truja@satspath.com --descriptor < descriptor.txt
//
// The DNSSEC chain is validated here, from the root keys. The second form also says whether the
// published address belongs to that descriptor. The descriptor is read from stdin, so it does not
// stay in the shell history, and it is never sent anywhere.
import { DnsError, dnssecVerifier, recordName } from '../server/aliases/bip353-dns.mjs'
import { nodeSdk } from '../server/aliases/dnssec-sdk-node.mjs'
import { parsePaymentUri } from '../server/aliases/bip321.mjs'
import { readOffer } from '../server/aliases/offer.mjs'
import { parseDescriptor } from '../server/aliases/descriptor.mjs'

const [alias, option] = process.argv.slice(2)
if (!alias?.includes('@')) throw new Error('Usage: check-bip353.mjs <name@domain> [--descriptor < file]')
let failed = false
const report = (ok, text) => {
  failed ||= !ok
  console.log(ok ? 'PASS' : 'FAIL', text)
}

let own
if (option === '--descriptor') {
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  own = parseDescriptor(text)
  console.log(`Compare with your wallet (${own.script}, receive addresses):`)
  for (let i = 0; i < 5; i += 1) console.log(`  ${i}  ${own.derive(i)}`)
}

const name = recordName(alias)
const domain = alias.slice(alias.indexOf('@') + 1)
const query = async (host, type) => {
  const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}&do=1`
  const response = await fetch(url, {
    headers: { accept: 'application/dns-json' },
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new DnsError('dns_unavailable')
  return (await response.json()).Answer ?? []
}

const [answer, txt] = await Promise.all([dnssecVerifier(nodeSdk)(alias), query(name, 'TXT')])
report(answer.ok, `DNSSEC chain from the root to ${name}: ${answer.ok ? 'valid' : answer.code}`)
const records = txt.filter((r) => r.type === 16 && /^"?bitcoin:/i.test(r.data))
report(records.length === 1, `${records.length} bitcoin: record(s) at the name`)
for (const r of txt.filter((r) => r.type === 46)) {
  // "TXT alg labels ttl expiration inception keytag signer signature"
  const [, algorithm, , ttl, expires, , , signer] = r.data.split(' ')
  const left = (Number(expires) * 1000 - Date.now()) / 3_600_000
  report(left > 1, `RRSIG by ${signer} algorithm ${algorithm}, TTL ${ttl}, expires in ${left.toFixed(1)} h`)
}
// Informative: the validation above already covers these.
for (let zone = domain; zone.includes('.'); zone = zone.slice(zone.indexOf('.') + 1)) {
  const [keys, ds] = await Promise.all([query(zone, 'DNSKEY'), query(zone, 'DS')])
  const count = (list, type) => list.filter((r) => r.type === type).length
  console.log(`     ${zone}: ${count(keys, 48)} DNSKEY, ${count(ds, 43)} DS`)
}
if (answer.ok) {
  console.log('URI ', answer.uri)
  let found
  try {
    found = parsePaymentUri(answer.uri)
  } catch (error) {
    report(false, `the URI is not a valid mainnet instruction: ${error.code}`)
  }
  if (found) {
    const { onchain, bolt12, other } = found
    report(!!(onchain || bolt12), `on-chain ${onchain ? 'yes' : 'no'}, BOLT12 ${bolt12 ? 'yes' : 'no'}`)
    report(!found.bolt11 && !other.length, 'no invoice or unknown instruction in a lasting record')
    if (bolt12) {
      const { description, issuer, expiresAt, reusable } = readOffer(bolt12)
      report(reusable, 'the offer accepts any amount, many times')
      const until = expiresAt === null ? 'never' : new Date(expiresAt).toISOString()
      console.log(`     offer: ${description ?? 'no description'}, issuer ${issuer ?? 'not given'}, expires ${until}`)
      console.log('     Not checked: who owns the offer, or whether its node answers.')
    }
    if (own) {
      const index = Array.from({ length: own.ranged ? 1000 : 1 }, (_, i) => i).find((i) => own.derive(i) === onchain)
      report(
        index !== undefined,
        index === undefined ? 'NOT an address of this descriptor' : `receive address ${index}`,
      )
    }
  }
}
process.exitCode = failed ? 1 : 0
