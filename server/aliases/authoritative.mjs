import { isBlinkAddress } from './blink.mjs'

// A private RPC binding. Never let a request select the DNS provider or service URL.
export function useAuthority(env) {
  if (env.DNS_PUBLISHER === undefined || env.DNS_PUBLISHER === 'cloudflare') return false
  if (env.DNS_PUBLISHER !== 'authoritative' || !env.DNS_AUTHORITY?.publish) throw Error('unavailable')
  return true
}

const HOSTED_DOMAINS = new Set(['daemon.satspath.com', 'satspath.com'])
const LEGACY_SPECIAL_NAMES = new Set(['chello', 'mutinynet-ark', 'signet-onchain'])
const ALIAS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const PROFILE_HASH = /^[0-9a-f]{64}$/
const PROFILE_PREFIX = 'bitcoin:?sp-profile-hash='

const railEnabled = (row, btc) => (row?.rails ? Boolean(row.rails[btc ? 'onchain' : 'ark']) : true)

// Native or canonical @blink.sv hosted Lightning aliases on managed domains may commit a signed profile hash.
export function isHostedLightningEligible(row) {
  if (!row || typeof row !== 'object') return false
  const { name, domain } = row
  if (!HOSTED_DOMAINS.has(domain)) return false
  if (typeof name !== 'string' || !ALIAS_LABEL.test(name) || LEGACY_SPECIAL_NAMES.has(name)) return false
  if (domain === 'daemon.satspath.com' && row.publicRegistration !== true) return false
  if (row.live !== true || row.btcPinned !== true || typeof row.lnurl !== 'string' || !row.lnurl) return false
  if (row.bolt12 !== undefined) return false
  if (row.lightningAddress !== undefined && !isBlinkAddress(row.lightningAddress)) return false
  return row.rails?.ark === false && row.rails?.lightning === true
}

export function profileCommitment(hash) {
  if (typeof hash !== 'string' || !PROFILE_HASH.test(hash)) throw Error('conflict')
  return PROFILE_PREFIX + hash
}

export function hostedProfileHash(row, btc) {
  if (btc || row?.lnProfile === undefined) return null
  if (typeof row.lnProfile !== 'object' || row.lnProfile === null || Array.isArray(row.lnProfile))
    throw Error('conflict')
  const { hash, signed } = row.lnProfile
  if (typeof hash !== 'string' || !PROFILE_HASH.test(hash)) throw Error('conflict')
  if (signed !== undefined && typeof signed !== 'string') throw Error('conflict')
  if (!isHostedLightningEligible(row)) return null
  return hash
}

// Deterministic non-payable TXT marker bound to the destination digest.
export async function disabledMarker(rail, address) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(address))
  const digest = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('')
  return `satspath-rail-disabled=v1;rail=${rail};sha256=${digest}`
}

// Only rows pinned by the private registration path use this format.
// Keep the separate BTC record for existing readers. Never encode LNURL as lno.
export function unifiedUri(row) {
  if (!row?.unifiedDns || !row.bolt12 || !railEnabled(row, false) || !railEnabled(row, true) ||
      (row.rails && !row.rails.lightning)) return undefined
  const uri = `bitcoin:${row.onchainAddress}?lno=${row.bolt12}&ark=${row.arkAddress}`
  if (!row.lnurl || row.lightningAddress || uri.length > 1400 ||
      !/^bitcoin:bc1p[a-z0-9]{58}\?lno=lno1[a-z0-9]+&ark=ark1[a-z0-9]{110}$/.test(uri))
    throw Error('conflict')
  return uri
}

export async function publishHosted(
  env,
  name,
  host,
  address,
  btc,
  checkOnly,
  mustExist,
  previous = null,
  enabled = true,
  previousEnabled = true,
  profileHash = null,
  previousProfileHash = null,
  split = false,
  unified = undefined,
  previousUnified = undefined,
) {
  if ((unified || previousUnified) && (btc || split)) throw Error('conflict')
  if (split && (btc || profileHash !== null || previousProfileHash !== null)) throw Error('conflict')
  const rail = btc ? 'btc' : 'ark'
  const fqdn = name + '.user._bitcoin-payment.' + (btc ? 'btc.' : split ? 'ark.' : '') + host
  const validProfileName =
    HOSTED_DOMAINS.has(host) && typeof name === 'string' && ALIAS_LABEL.test(name) && !LEGACY_SPECIAL_NAMES.has(name)
  if (profileHash !== null && (btc || enabled || !mustExist || !validProfileName)) throw Error('conflict')
  if (previousProfileHash !== null && (btc || previousEnabled || previous === null || !mustExist || !validProfileName))
    throw Error('conflict')
  const marker = enabled
    ? null
    : profileHash !== null
      ? profileCommitment(profileHash)
      : await disabledMarker(rail, address)
  if (previousProfileHash !== null) profileCommitment(previousProfileHash)
  const result = await env.DNS_AUTHORITY.publish({
    name,
    host,
    rail,
    address,
    checkOnly,
    mustExist,
    previous,
    ...(unified ? { unified } : {}),
    ...(previousUnified ? { previousUnified } : {}),
    ...(split ? { split: true } : {}),
    ...(enabled ? {} : { enabled: false }),
    ...(previousEnabled ? {} : { previousEnabled: false }),
    ...(profileHash !== null ? { profileHash } : {}),
    ...(previousProfileHash !== null ? { previousProfileHash } : {}),
  })
  if (result?.status === 'conflict') throw Error('conflict')
  const validReceipt = enabled
    ? result?.enabled !== false &&
      result?.address === address &&
      result?.marker === undefined &&
      result?.profileHash === undefined
    : result?.enabled === false &&
      result?.marker === marker &&
      (profileHash !== null
        ? result?.profileHash === undefined || result.profileHash === profileHash
        : result?.profileHash === undefined)
  if (
    result?.status !== 'ok' ||
    result.unified !== unified ||
    (split && result.standardChecked !== true) ||
    result.fqdn !== fqdn ||
    typeof result.exists !== 'boolean' ||
    (result.exists && !validReceipt) ||
    (!result.exists && (!checkOnly || mustExist))
  )
    throw Error('unavailable')
  return { name: fqdn, created: result.created === true, ...(result.exists ? { exists: true } : {}) }
}

export async function replaceHosted(env, old, next, split = false) {
  if (old.name !== next.name || old.domain !== next.domain) throw Error('conflict')
  const rails = [false, true]
  const hashes = new Map(
    rails.map((btc) => [btc, { next: hostedProfileHash(next, btc), prev: hostedProfileHash(old, btc) }]),
  )
  // Preflight both zones before the first write.
  for (const btc of rails) {
    const key = btc ? 'onchainAddress' : 'arkAddress'
    const { next: profileHash, prev: previousProfileHash } = hashes.get(btc)
    await publishHosted(
      env,
      old.name,
      old.domain,
      next[key],
      btc,
      true,
      true,
      old[key],
      railEnabled(next, btc),
      railEnabled(old, btc),
      profileHash,
      previousProfileHash,
      split && !btc,
      btc ? undefined : unifiedUri(next),
      btc ? undefined : unifiedUri(old),
    )
  }
  // Enable newly activated rails before disabling others so a partial failure never leaves zero methods.
  const ordered = [
    ...rails.filter((btc) => railEnabled(next, btc) && !railEnabled(old, btc)),
    ...rails.filter((btc) => !(railEnabled(next, btc) && !railEnabled(old, btc))),
  ]
  for (const btc of ordered) {
    const key = btc ? 'onchainAddress' : 'arkAddress'
    const { next: profileHash, prev: previousProfileHash } = hashes.get(btc)
    await publishHosted(
      env,
      old.name,
      old.domain,
      next[key],
      btc,
      false,
      true,
      old[key],
      railEnabled(next, btc),
      railEnabled(old, btc),
      profileHash,
      previousProfileHash,
      split && !btc,
      btc ? undefined : unifiedUri(next),
      btc ? undefined : unifiedUri(old),
    )
  }
}
