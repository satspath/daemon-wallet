import { useAuthority, replaceHosted } from './authoritative.mjs'
// Cloudflare DNS batch commits both TXT edits together. Propagation may still lag.
export async function replaceDns(env, old, next, { listRecords, request, isExact }, send = fetch) {
  if (useAuthority(env)) return replaceHosted(env, old, next)
  const url = 'https://api.cloudflare.com/client/v4/zones/' + env.DNS_ZONE_ID + '/dns_records'
  const changes = []
  for (const btc of [false, true]) {
    const name = old.name + '.user._bitcoin-payment.' + (btc ? 'btc.' : '') + old.domain
    const rows = await listRecords(url, name, env.DNS_TOKEN, send)
    if (rows.length !== 1 || !/^[0-9a-f]{32}$/.test(rows[0].id)) throw Error('ambiguous DNS')
    const value = (r) => (btc ? 'bitcoin:' + r.onchainAddress : 'bitcoin:?ark=' + r.arkAddress)
    const matches = (r) => isExact(rows[0], value(r), JSON.stringify(value(r)))
    if (matches(next)) continue
    if (!matches(old)) throw Error('unrelated DNS')
    changes.push({ id: rows[0].id, name, type: 'TXT', content: JSON.stringify(value(next)), ttl: 300 })
  }
  if (!changes.length) return
  const { res, data } = await request(
    url + '/batch',
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ patches: changes }) },
    env.DNS_TOKEN,
    send,
  )
  if (!res.ok || data?.success !== true || data.result?.patches?.length !== changes.length)
    throw Error('batch incomplete')
}
