import {
  useAuthority,
  replaceHosted,
  disabledMarker,
  hostedProfileHash,
  profileCommitment,
  railFqdn,
} from './authoritative.mjs'

const railEnabled = (row, btc) => (row?.rails ? Boolean(row.rails[btc ? 'onchain' : 'ark']) : true)

async function railTxtValue(row, btc) {
  const address = btc ? row.onchainAddress : row.arkAddress
  if (railEnabled(row, btc)) return btc ? 'bitcoin:' + address : 'bitcoin:?ark=' + address
  const profileHash = hostedProfileHash(row, btc)
  if (profileHash !== null) return profileCommitment(profileHash)
  return disabledMarker(btc ? 'btc' : 'ark', address)
}

// Phoenix and other BIP-353 wallets stop at `<name>.user._bitcoin-payment.<domain>` when it
// carries no BOLT12 offer. The split layout keeps Ark data under `ark.`, like Bitcoin under
// `btc.`, so those wallets find nothing there and continue with LNURL.
// ARK_DNS_SPLIT is `on`, or a comma-separated list of aliases for a staged rollout.
export function splitArkDns(env, row) {
  const value = env.ARK_DNS_SPLIT
  if (typeof value !== 'string') return false
  return (
    value === 'on' ||
    value
      .split(',')
      .map((alias) => alias.trim())
      .includes(row.name + '@' + row.domain)
  )
}

// Cloudflare DNS batch commits every TXT edit together. Propagation may still lag.
// Calling it with the same row as old and next only moves the Ark record to the configured layout.
export async function replaceDns(env, old, next, { listRecords, request, isExact }, send = fetch) {
  const split = splitArkDns(env, next) || next.splitDns === true
  if (useAuthority(env)) {
    // Only explicitly inventoried names may already use a separate Ark zone.
    if (env.ARK_DNS_SPLIT === 'on') throw Error('unavailable')
    return replaceHosted(env, old, next, split)
  }
  if (old.unifiedDns || next.unifiedDns || old.splitDns || next.splitDns) throw Error('unavailable')
  if (old.name !== next.name || old.domain !== next.domain) throw Error('conflict')
  const url = 'https://api.cloudflare.com/client/v4/zones/' + env.DNS_ZONE_ID + '/dns_records'
  const deletes = []
  const patches = []
  const posts = []
  for (const btc of [false, true]) {
    const [oldValue, nextValue] = await Promise.all([railTxtValue(old, btc), railTxtValue(next, btc)])
    const list = (name) => listRecords(url, name, env.DNS_TOKEN, send)
    const name = railFqdn(old.name, old.domain, btc, split)
    let rows = await list(name)
    let from = name
    if (!btc) {
      const standard = railFqdn(old.name, old.domain, false, false)
      const candidates = [railFqdn(old.name, old.domain, false, !split)]
      if (old.domain === 'daemon.satspath.com') {
        const legacy = old.name + '.user._bitcoin-payment.ark.daemon.satspath.com'
        if (legacy !== name && !candidates.includes(legacy)) candidates.push(legacy)
      }
      for (const candidate of candidates) {
        // With the split layout the standard name may hold the owner's BIP-353 record. It is not Ark data.
        const found = (await list(candidate)).filter(
          (row) =>
            candidate !== standard ||
            !split ||
            !rows.length ||
            [oldValue, nextValue].some((value) => isExact(row, value, JSON.stringify(value))),
        )
        if (found.length) {
          if (rows.length) throw Error('ambiguous DNS')
          rows = found
          from = candidate
        }
      }
    }
    if (rows.length !== 1 || !/^[0-9a-f]{32}$/.test(rows[0].id)) throw Error('ambiguous DNS')
    const matches = (value) => isExact(rows[0], value, JSON.stringify(value))
    const current = matches(nextValue)
    if (!current && !matches(oldValue)) throw Error('unrelated DNS')
    const record = { name, type: 'TXT', content: JSON.stringify(nextValue), ttl: 300 }
    if (from !== name) {
      deletes.push({ id: rows[0].id })
      posts.push(record)
    } else if (!current) patches.push({ id: rows[0].id, ...record })
  }
  const batch = Object.fromEntries(Object.entries({ deletes, patches, posts }).filter(([, items]) => items.length))
  if (!Object.keys(batch).length) return
  const { res, data } = await request(
    url + '/batch',
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(batch) },
    env.DNS_TOKEN,
    send,
  )
  if (
    !res.ok ||
    data?.success !== true ||
    Object.entries(batch).some(([key, items]) => data.result?.[key]?.length !== items.length)
  )
    throw Error('batch incomplete')
}
