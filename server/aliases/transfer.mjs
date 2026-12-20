import { verifyOwner } from './ownership.mjs'

const domain = 'daemon.satspath.com'
const response = (status, value = {}) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
export async function transferMessage(o, previous, revision) {
  const data = JSON.stringify([
    'SatsPath/daemon.satspath.com/mainnet/transfer/v1',
    previous ? 'release' : 'receive',
    o.alias,
    o.arkAddress,
    o.onchainAddress,
    o.lnurl,
    o.expires,
    previous ?? '',
    revision ?? 0,
    ...(o.bolt12 === undefined ? [] : ['bolt12', o.bolt12]),
    ...(o.lightningAddress === undefined ? [] : ['lightningAddress', o.lightningAddress]),
  ])
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data)))
}
export async function transfer(req, env, { slot, readRoutes, arkKey, checkProviderBinding }) {
  if (
    req.method !== 'POST' ||
    req.headers.get('origin') !== 'https://' + domain ||
    req.headers.get('content-type') !== 'application/json' ||
    !req.headers.has('content-length') ||
    Number(req.headers.get('content-length')) > 8192
  )
    return response(400)
  if (!(await env.TRANSFER_LIMIT.limit({ key: req.headers.get('CF-Connecting-IP') || 'unknown' })).success)
    return response(429)
  try {
    const { offer: o, owner, revision } = await req.json()
    const [name, host] = o.alias.split('@')
    if (
      !['satspath.com', domain].includes(host) ||
      o.alias !== name + '@' + host ||
      !o.lnurl ||
      !Number.isSafeInteger(o.expires) ||
      o.expires <= Date.now() ||
      o.expires > Date.now() + 900000
    )
      return response(400)
    const { arkAddress, onchainAddress, lnurl } = o
    const row = readRoutes(
      {
        name,
        domain: host,
        arkAddress,
        onchainAddress,
        lnurl,
        ...(o.lightningAddress !== undefined ? { lightningAddress: o.lightningAddress } : {}),
        ...(o.bolt12 !== undefined ? { bolt12: o.bolt12 } : {}),
      },
      host,
    )
    if (!row) return response(400)
    arkKey(arkAddress)
    const handle = slot(env, name, host)
    const prior = await handle.get()
    if (
      !prior?.live ||
      !prior.btcPinned ||
      !(prior.publicRegistration || prior.domain === 'satspath.com') ||
      prior.domain !== host ||
      prior.name !== name ||
      (prior.arkAddress === arkAddress &&
        (prior.onchainAddress !== onchainAddress ||
          prior.lnurl !== lnurl ||
          (prior.bolt12 === row.bolt12 && prior.lightningAddress === row.lightningAddress)))
    )
      return response(409)
    const message = await transferMessage(o)
    if (!verifyOwner(arkAddress, o.receiver, message) || !verifyOwner(onchainAddress, o.boarding, message))
      return response(403)
    const version = prior.revision ?? 0
    if (!owner) return response(200, { revision: version, previous: prior.arkAddress })
    if (
      revision !== version ||
      !verifyOwner(prior.arkAddress, owner, await transferMessage(o, prior.arkAddress, version))
    )
      return response(403)
    await checkProviderBinding(row)
    if (!(await handle.beginTransfer(row, version, o.expires))) return response(409)
    return response(202, { status: 'accepted', alias: o.alias })
  } catch {
    return response(400)
  }
}

// Serialize two-wallet approvals against the current revision, including A→B→A.
export async function beginTransfer(storage, next, revision, expires) {
  return storage.transaction(async (tx) => {
    const old = await tx.get('routes')
    if (
      !old?.live ||
      old.domain !== next.domain ||
      old.name !== next.name ||
      (old.revision ?? 0) !== revision ||
      (await tx.get('transfer')) ||
      (await tx.get('upgrade')) ||
      Date.now() >= expires
    )
      return false
    const updated = { ...old, ...next, revision: revision + 1 }
    if (!next.lightningAddress) delete updated.lightningAddress
    if (!next.bolt12) delete updated.bolt12
    await tx.put('transfer', updated)
    await tx.setAlarm(Date.now() + 1000)
    return true
  })
}
export async function finishTransfer(storage, replace, updateDirectory) {
  const next = await storage.get('transfer')
  if (!next) return
  const old = await storage.get('routes')
  if (!old?.live || next.revision !== (old.revision ?? 0) + 1) throw Error('revision')
  await replace(old, next)
  await updateDirectory(old, next)
  await storage.transaction(async (tx) => {
    if ((await tx.get('transfer'))?.revision !== next.revision) throw Error('transfer changed')
    await tx.put('routes', next)
    await tx.delete('transfer')
    await tx.setAlarm(Date.now() + 1000)
  })
}
