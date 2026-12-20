import { useAuthority, replaceHosted, disabledMarker, hostedProfileHash, profileCommitment } from './authoritative.mjs'

const railEnabled = (row, btc) => (row?.rails ? Boolean(row.rails[btc ? 'onchain' : 'ark']) : true)

async function railTxtValue(row, btc) {
  const address = btc ? row.onchainAddress : row.arkAddress
  if (railEnabled(row, btc)) return btc ? 'bitcoin:' + address : 'bitcoin:?ark=' + address
  const profileHash = hostedProfileHash(row, btc)
  if (profileHash !== null) return profileCommitment(profileHash)
  return disabledMarker(btc ? 'btc' : 'ark', address)
}

// Cloudflare DNS batch commits both TXT edits together. Propagation may still lag.
export async function replaceDns(env, old, next, { listRecords, request, isExact }, send = fetch) {
  if (useAuthority(env)) return replaceHosted(env, old, next)
  if (old.name !== next.name || old.domain !== next.domain) throw Error('conflict')
  const url = 'https://api.cloudflare.com/client/v4/zones/' + env.DNS_ZONE_ID + '/dns_records'
  const changes = []
  for (const btc of [false, true]) {
    const [oldValue, nextValue] = await Promise.all([railTxtValue(old, btc), railTxtValue(next, btc)])
    const name = old.name + '.user._bitcoin-payment.' + (btc ? 'btc.' : '') + old.domain
    const rows = await listRecords(url, name, env.DNS_TOKEN, send)
    if (rows.length !== 1 || !/^[0-9a-f]{32}$/.test(rows[0].id)) throw Error('ambiguous DNS')
    const matches = (value) => isExact(rows[0], value, JSON.stringify(value))
    if (matches(nextValue)) continue
    if (!matches(oldValue)) throw Error('unrelated DNS')
    changes.push({ id: rows[0].id, name, type: 'TXT', content: JSON.stringify(nextValue), ttl: 300 })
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
