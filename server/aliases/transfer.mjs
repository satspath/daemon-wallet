import { blinkPayment, isBlinkAddress } from './blink.mjs'
import { verifyOwner } from './ownership.mjs'

const domain = 'daemon.satspath.com'
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const response = (status, value = {}) =>
  Response.json(value, { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } })

export function activeRails(row) {
  const r = row?.rails
  return {
    ark: r ? r.ark === true : true,
    lightning: Boolean(row?.lnurl) && (r ? r.lightning === true : true),
    onchain: Boolean(row?.btcPinned) && (r ? r.onchain === true : true),
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseAlias(alias) {
  if (typeof alias !== 'string') return null
  const parts = alias.split('@')
  if (parts.length !== 2) return null
  const [name, host] = parts
  if (!['satspath.com', domain].includes(host) || !label.test(name) || name === 'chello' || alias !== name + '@' + host)
    return null
  return { name, host }
}

function isRailsEligible(row, name, host) {
  return Boolean(
    row?.live &&
      row.btcPinned &&
      (row.publicRegistration || row.domain === 'satspath.com') &&
      row.domain === host &&
      row.name === name &&
      row.arkAddress &&
      row.onchainAddress &&
      row.lnurl,
  )
}

function readRailsFlags(rails) {
  if (!isPlainObject(rails)) return null
  const keys = Object.keys(rails)
  if (
    keys.length !== 3 ||
    typeof rails.ark !== 'boolean' ||
    typeof rails.lightning !== 'boolean' ||
    typeof rails.onchain !== 'boolean'
  )
    return null
  if (!(rails.ark || rails.lightning || rails.onchain)) return null
  return { ark: rails.ark, lightning: rails.lightning, onchain: rails.onchain }
}

async function readJsonLimited(req, maxBytes) {
  if (!req.body) throw Error('missing_body')
  const reader = req.body.getReader()
  const buffer = new Uint8Array(maxBytes)
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (total + value.byteLength > maxBytes) {
      await reader.cancel()
      throw Error('too_large')
    }
    buffer.set(value, total)
    total += value.byteLength
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, total)))
}

async function sha256Hex(value) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('')
}

function validateStoredRoutes(prior, name, host, readRoutes, arkKey) {
  const row = readRoutes(
    {
      name,
      domain: host,
      arkAddress: prior.arkAddress,
      onchainAddress: prior.onchainAddress,
      lnurl: prior.lnurl,
      ...(prior.lightningAddress !== undefined ? { lightningAddress: prior.lightningAddress } : {}),
      ...(prior.bolt12 !== undefined ? { bolt12: prior.bolt12 } : {}),
    },
    host,
  )
  if (!row) return null
  arkKey(prior.arkAddress)
  return row
}

export async function railsMessage(alias, arkAddress, revision, rails, expires, lightningAddress) {
  const data = JSON.stringify(
    lightningAddress === undefined
      ? [
          'SatsPath/daemon.satspath.com/mainnet/rails/v1',
          alias,
          arkAddress,
          revision,
          rails.ark,
          rails.lightning,
          rails.onchain,
          expires,
        ]
      : [
          'SatsPath/daemon.satspath.com/mainnet/rails/v2',
          alias,
          arkAddress,
          revision,
          rails.ark,
          rails.lightning,
          rails.onchain,
          lightningAddress,
          expires,
        ],
  )
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data)))
}

export async function handleRails(
  req,
  env,
  { slot, readRoutes, arkKey, checkProviderBinding, digestAddress = sha256Hex },
) {
  if (req.method === 'GET') {
    const origin = req.headers.get('origin')
    if (origin !== null && origin !== 'https://' + domain) return response(403)
    const url = new URL(req.url)
    const keys = [...url.searchParams.keys()]
    const aliases = url.searchParams.getAll('alias')
    if (keys.length !== 1 || aliases.length !== 1) return response(400)
    const alias = aliases[0]
    const parsed = parseAlias(alias)
    if (!parsed) return response(400)
    try {
      const handle = slot(env, parsed.name, parsed.host)
      const { row: prior, pending } = await handle.railsSnapshot()
      if (!isRailsEligible(prior, parsed.name, parsed.host)) return response(404)
      const validated = validateStoredRoutes(prior, parsed.name, parsed.host, readRoutes, arkKey)
      if (!validated) return response(503)
      const rails = activeRails(prior)
      return response(200, {
        alias,
        digest: await digestAddress(prior.arkAddress),
        revision: prior.revision ?? 0,
        rails,
        pending: Boolean(pending),
        ...(rails.lightning && typeof validated.lightningAddress === 'string' && validated.lightningAddress
          ? { lightningAddress: validated.lightningAddress }
          : {}),
        ...(validated.bolt12 ? { hasBolt12: true } : {}),
        ...(rails.lightning && validated.bolt12 ? { bolt12Digest: await sha256Hex(validated.bolt12) } : {}),
      })
    } catch {
      // Callers may use normal DNS discovery for unregistered aliases only.
      return response(503)
    }
  }
  if (req.method !== 'POST') return response(405)
  const contentLength = req.headers.get('content-length')
  if (
    req.headers.get('origin') !== 'https://' + domain ||
    req.headers.get('content-type') !== 'application/json' ||
    (contentLength !== null && (!/^\d+$/.test(contentLength) || Number(contentLength) > 8192))
  )
    return response(400)
  if (!(await env.TRANSFER_LIMIT.limit({ key: req.headers.get('CF-Connecting-IP') || 'unknown' })).success)
    return response(429)
  let body
  try {
    body = await readJsonLimited(req, 8192)
  } catch {
    return response(400)
  }
  if (!isPlainObject(body)) return response(400)
  const allowed = new Set(['alias', 'revision', 'rails', 'expires', 'owner', 'lightningAddress'])
  if (Object.keys(body).some((k) => !allowed.has(k))) return response(400)
  const { alias, revision, expires, owner } = body
  const hasLightningAddress = Object.hasOwn(body, 'lightningAddress')
  const lightningAddress = hasLightningAddress ? body.lightningAddress : undefined
  const parsed = parseAlias(alias)
  const rails = readRailsFlags(body.rails)
  const now = Date.now()
  if (
    !parsed ||
    !rails ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    !Number.isSafeInteger(expires) ||
    expires <= now ||
    expires > now + 300000 ||
    !isPlainObject(owner) ||
    (hasLightningAddress &&
      (!rails.lightning || (lightningAddress !== null && !isBlinkAddress(lightningAddress))))
  )
    return response(400)
  try {
    const handle = slot(env, parsed.name, parsed.host)
    const { row: prior, pending } = await handle.railsSnapshot()
    if (!isRailsEligible(prior, parsed.name, parsed.host)) return response(409)
    if (!validateStoredRoutes(prior, parsed.name, parsed.host, readRoutes, arkKey)) return response(409)
    const version = prior.revision ?? 0
    if (revision !== version) return response(409, { error: 'stale_revision', revision: version })
    if (
      !verifyOwner(
        prior.arkAddress,
        owner,
        await railsMessage(alias, prior.arkAddress, version, rails, expires, lightningAddress),
      )
    )
      return response(403)
    if (pending) return response(409)
    if (hasLightningAddress && prior.bolt12) return response(409)
    const next = { ...prior, rails }
    if (hasLightningAddress) {
      if (lightningAddress === null) delete next.lightningAddress
      else next.lightningAddress = lightningAddress
      const nextValidated = validateStoredRoutes(next, parsed.name, parsed.host, readRoutes, arkKey)
      if (!nextValidated) return response(400)
      if (
        lightningAddress === null
          ? nextValidated.lightningAddress !== undefined
          : nextValidated.lightningAddress !== lightningAddress
      )
        return response(400)
    }
    const destinationChanged =
      hasLightningAddress && (next.lightningAddress ?? null) !== (prior.lightningAddress ?? null)
    const checkBlink = rails.lightning && isBlinkAddress(next.lightningAddress)
    if ((rails.lightning && !activeRails(prior).lightning) || destinationChanged || checkBlink) {
      try {
        const payment = await checkProviderBinding(next)
        if (checkBlink && !blinkPayment(payment, next.lightningAddress))
          return response(503, { error: 'provider_unavailable' })
      } catch (err) {
        return err?.message === 'conflict'
          ? response(409, { error: 'conflict' })
          : response(503, { error: 'provider_unavailable' })
      }
    }
    if (!(await handle.beginTransfer(next, version, expires))) return response(409)
    return response(202, { status: 'accepted', alias, revision: version + 1 })
  } catch {
    return response(400)
  }
}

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
    const rails = next.rails ?? old.rails
    const updated = { ...old, ...next, revision: revision + 1 }
    if (rails !== undefined) updated.rails = rails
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
