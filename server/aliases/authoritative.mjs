// A private RPC binding. Never let a request select the DNS provider or service URL.
export function useAuthority(env) {
  if (env.DNS_PUBLISHER === undefined || env.DNS_PUBLISHER === 'cloudflare') return false
  if (env.DNS_PUBLISHER !== 'authoritative' || !env.DNS_AUTHORITY?.publish) throw Error('unavailable')
  return true
}

export async function publishHosted(env, name, host, address, btc, checkOnly, mustExist, previous = null) {
  const rail = btc ? 'btc' : 'ark'
  const fqdn = name + '.user._bitcoin-payment.' + (btc ? 'btc.' : '') + host
  const result = await env.DNS_AUTHORITY.publish({ name, host, rail, address, checkOnly, mustExist, previous })
  if (result?.status === 'conflict') throw Error('conflict')
  if (
    result?.status !== 'ok' ||
    result.fqdn !== fqdn ||
    typeof result.exists !== 'boolean' ||
    (result.exists && result.address !== address) ||
    (!result.exists && (!checkOnly || mustExist))
  )
    throw Error('unavailable')
  return { name: fqdn, created: result.created === true, ...(result.exists ? { exists: true } : {}) }
}

export async function replaceHosted(env, old, next) {
  if (old.name !== next.name || old.domain !== next.domain) throw Error('conflict')
  // Preflight both zones before the first write. A retry may find one side already updated.
  for (const checkOnly of [true, false]) {
    for (const btc of [false, true]) {
      const key = btc ? 'onchainAddress' : 'arkAddress'
      await publishHosted(env, old.name, old.domain, next[key], btc, checkOnly, true, old[key])
    }
  }
}
