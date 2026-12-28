import { base64urlnopad } from '@scure/base'
import { canonicalJson, publicRoutes, type ExternalRoutes, type PublicRoutes } from './externalAlias'

/**
 * Alias control by passkey (SatsPath alias service v2). The passkey only authorizes changes to the
 * alias; it never derives or protects spending keys, and no wallet is created.
 */

export const ALIAS_API = '/api/aliases/v2'
export const ALIAS_SESSION_KEY = 'satspath.aliasSession.v1'
const CHALLENGE_TAG = 'satspath-alias-v2'
const REQUEST_TIMEOUT_MS = 20_000

export interface AliasRecord {
  alias: string
  routes: PublicRoutes
  revision: number
  updatedAt: number
}

/** Stored on this device. `routes` keeps the descriptor so more addresses can be derived; it is never sent. */
export interface AliasSession {
  /** Live status at wallet-backed sign-in. Payment access requires a separate wallet grant. */
  aliases?: { alias: string; paymentGrant?: string; walletRails: NonNullable<AliasSession['walletRails']> }[]
  paymentGrant?: string
  walletRails?: { ark: boolean; lightning: boolean; onchain: boolean }
  alias: string
  name: string
  domain: string
  credentialId: string
  rpId: string
  revision: number
  routes: ExternalRoutes
  /** Which published on-chain address the receive QR shows next. */
  addressIndex: number
}

export type AliasControlError =
  | 'unsupported'
  | 'preview_host'
  | 'cancelled'
  | 'device_label'
  | 'device_limit'
  | 'scope_limit'
  | 'device_duplicate'
  | 'taken'
  | 'founders_code'
  | 'not_found'
  | 'forbidden'
  | 'stale_revision'
  | 'invalid_routes'
  | 'expired_challenge'
  | 'offline'
  | 'timeout'
  | 'provider_not_allowed'
  | 'lightning_unavailable'
  | 'lightning_disabled'
  | 'rate_limited'
  | 'failed'

export class AliasControlFailure extends Error {
  constructor(
    readonly code: AliasControlError,
    /** The service's own code, for callers with their own messages. */
    readonly detail?: string,
  ) {
    super(code)
    this.name = 'AliasControlFailure'
  }
}

const SERVER_ERRORS: Record<string, AliasControlError> = {
  device_label: 'device_label',
  device_limit: 'device_limit',
  scope_limit: 'scope_limit',
  device_duplicate: 'device_duplicate',
  taken: 'taken',
  credential_in_use: 'taken',
  founders_code: 'founders_code',
  not_found: 'not_found',
  forbidden: 'forbidden',
  stale_revision: 'stale_revision',
  invalid_routes: 'invalid_routes',
  expired_challenge: 'expired_challenge',
  provider_not_allowed: 'provider_not_allowed',
  lightning_unavailable: 'lightning_unavailable',
  lightning_disabled: 'lightning_disabled',
  rate_limited: 'rate_limited',
}

// ---------------------------------------------------------------------------
// Host and capability

/** The hosted wallet talks to the real service; the dev server talks to the local mock. */
export const aliasServiceAvailable = (
  loc: Pick<Location, 'protocol' | 'hostname'> & { search?: string } = window.location,
): boolean => {
  if (import.meta.env.DEV && loc.hostname === 'localhost') return true
  if (loc.protocol !== 'https:' || loc.hostname !== 'daemon.satspath.com') return false
  // This switch only changes the UI. All authorization stays in the Worker.
  const mode = import.meta.env.VITE_ALIAS_V2
  return mode === 'true' || (mode === 'preview' && new URLSearchParams(loc.search).get('alias-preview') === '1')
}

// The preview build exposes an explicit entry in Settings without changing onboarding.
export const walletAliasAvailable = () =>
  aliasServiceAvailable() ||
  (import.meta.env.VITE_ALIAS_V2 === 'preview' && window.location.origin === 'https://daemon.satspath.com')

export const bip353Available = (loc: Pick<Location, 'protocol' | 'hostname'> = window.location): boolean =>
  aliasServiceAvailable(loc) ||
  (import.meta.env.VITE_BIP353 === 'true' && loc.protocol === 'https:' && loc.hostname === 'daemon.satspath.com')

export const passkeysSupported = (): boolean =>
  typeof window !== 'undefined' && !!window.PublicKeyCredential && !!navigator.credentials?.create

// ---------------------------------------------------------------------------
// Session

// Keep wallet sessions separate from standalone sessions and from other wallets.
const walletSessions = new WeakMap<object, AliasSession>()
let linkedSession: AliasSession | undefined
export const walletAliasSession = (wallet: object) => walletSessions.get(wallet)
export function storeSession(session: AliasSession, wallet?: object) {
  if (wallet) walletSessions.set(wallet, session)
  else if (session.walletRails) linkedSession = session
  else {
    linkedSession = undefined
    saveAliasSession(session)
  }
}
export function endSession(wallet?: object) {
  if (wallet) walletSessions.delete(wallet)
  else if (linkedSession) linkedSession = undefined
  else clearAliasSession()
}

export const readAliasSession = (storage: Storage | undefined = globalThis.localStorage): AliasSession | undefined => {
  try {
    if (linkedSession) return linkedSession
    const raw = storage?.getItem(ALIAS_SESSION_KEY)
    if (!raw) return
    const s = JSON.parse(raw) as AliasSession
    return typeof s?.alias === 'string' && typeof s.credentialId === 'string' ? s : undefined
  } catch {
    return
  }
}

export const saveAliasSession = (session: AliasSession, storage: Storage | undefined = globalThis.localStorage) =>
  storage?.setItem(ALIAS_SESSION_KEY, JSON.stringify(session))

export const clearAliasSession = (storage: Storage | undefined = globalThis.localStorage) =>
  storage?.removeItem(ALIAS_SESSION_KEY)

/** Rebuilds local routes from the published record when the descriptor is not on this device. */
export const routesFromRecord = (routes: PublicRoutes): ExternalRoutes => {
  const out: ExternalRoutes = {}
  const list = routes.onchain?.addresses ?? []
  if (list.length === 1) out.onchain = { kind: 'address', address: list[0] }
  // Without the descriptor the published list is all this device knows; keep it as received.
  else if (list.length > 1) out.onchain = { kind: 'descriptor', descriptor: '', script: 'wpkh', addresses: list }
  if (routes.lightning?.address) {
    const { address, fallback, enabled } = routes.lightning
    out.lightning = {
      kind: 'address',
      address,
      ...(fallback ? { fallback } : {}),
      ...(enabled === false ? { enabled } : {}),
    }
  } else if (routes.lightning?.lnurl) out.lightning = { kind: 'lnurl', lnurl: routes.lightning.lnurl, url: '' }
  if (routes.ark) out.ark = { address: routes.ark.address }
  return out
}

// ---------------------------------------------------------------------------
// Transport

const b64 = (bytes: ArrayBuffer | Uint8Array) =>
  base64urlnopad.encode(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))

const challengeFor = async (action: string, nonce: string, payload: unknown): Promise<Uint8Array> =>
  new Uint8Array(
    await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(`${CHALLENGE_TAG}\n${action}\n${nonce}\n${canonicalJson(payload)}`),
    ),
  )

async function request<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new AliasControlFailure('offline')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  let res: Response
  try {
    res = await fetch(ALIAS_API + path, {
      method: init?.method ?? 'GET',
      mode: 'same-origin',
      credentials: 'omit',
      redirect: 'error',
      headers: init?.body === undefined ? undefined : { 'content-type': 'application/json' },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
      signal: controller.signal,
    })
  } catch {
    throw new AliasControlFailure(controller.signal.aborted ? 'timeout' : 'failed')
  } finally {
    clearTimeout(timer)
  }
  let data: unknown
  try {
    data = await res.json()
  } catch {
    throw new AliasControlFailure('failed')
  }
  if (!res.ok) {
    const code = (data as { error?: string })?.error
    throw new AliasControlFailure((code && SERVER_ERRORS[code]) || 'failed', code)
  }
  return data as T
}

const nonce = async () => (await request<{ nonce: string }>('/challenge', { method: 'POST' })).nonce

const isCancel = (e: unknown) => e instanceof DOMException && (e.name === 'NotAllowedError' || e.name === 'AbortError')

async function assert(rpId: string, challenge: Uint8Array, credentialId?: string) {
  let cred: PublicKeyCredential | null
  try {
    cred = (await navigator.credentials.get({
      publicKey: {
        challenge: challenge as BufferSource,
        rpId,
        userVerification: 'required',
        timeout: 120_000,
        allowCredentials: credentialId
          ? [{ type: 'public-key', id: base64urlnopad.decode(credentialId) as BufferSource }]
          : undefined,
      },
    })) as PublicKeyCredential | null
  } catch (e) {
    throw new AliasControlFailure(isCancel(e) ? 'cancelled' : 'failed')
  }
  if (!cred) throw new AliasControlFailure('cancelled')
  const r = cred.response as AuthenticatorAssertionResponse
  return {
    credentialId: b64(cred.rawId),
    clientDataJSON: b64(r.clientDataJSON),
    authenticatorData: b64(r.authenticatorData),
    signature: b64(r.signature),
  }
}

// ---------------------------------------------------------------------------
// For the other alias services

export { challengeFor as aliasChallenge, nonce as aliasNonce, request as aliasRequest }

/** One-time passkey approval of exactly this action and payload. */
export async function signWithAliasPasskey(session: AliasSession, action: string, payload: unknown) {
  if (session.walletRails) {
    if (
      !session.paymentGrant ||
      !['wallet-rails', 'bip353-register', 'bip353-activate', 'bip353-disable', 'bip353-offer'].includes(action)
    )
      throw new AliasControlFailure('forbidden')
    action += ':' + session.paymentGrant
  }
  if (!walletAliasAvailable()) throw new AliasControlFailure('preview_host')
  const n = await nonce()
  return {
    nonce: n,
    assertion: await assert(session.rpId, await challengeFor(action, n, payload), session.credentialId),
  }
}

// ---------------------------------------------------------------------------
// Operations

export const checkAvailable = async (alias: string): Promise<boolean> =>
  (await request<{ available: boolean }>('/available?alias=' + encodeURIComponent(alias))).available

export const lookupAlias = (alias: string): Promise<AliasRecord> =>
  request<AliasRecord>('/alias/' + encodeURIComponent(alias))

/**
 * Asks the service to check destinations that are not published yet, before any passkey prompt.
 * An answer means the provider can receive for that address, not that it belongs to this person.
 */
export async function checkNewDestinations(next: ExternalRoutes, prev: ExternalRoutes = {}): Promise<void> {
  const addresses = (routes: ExternalRoutes) => {
    const ln = publicRoutes(routes).lightning
    return [ln?.address, ln?.fallback].filter((a): a is string => !!a)
  }
  if (next.lightning?.kind === 'lnurl') {
    if (prev.lightning?.kind === 'lnurl' && prev.lightning.lnurl === next.lightning.lnurl) return
    throw new AliasControlFailure('provider_not_allowed')
  }
  const known = addresses(prev)
  for (const address of addresses(next))
    if (!known.includes(address)) await request('/lightning?address=' + encodeURIComponent(address))
}

export async function createAliasCredential(alias: string, rpId: string, challenge: Uint8Array) {
  let cred: PublicKeyCredential | null
  try {
    cred = (await navigator.credentials.create({
      publicKey: {
        challenge: challenge as BufferSource,
        rp: { id: rpId, name: 'SatsPath' },
        user: { id: crypto.getRandomValues(new Uint8Array(16)), name: alias, displayName: alias },
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },
          { type: 'public-key', alg: -257 },
        ],
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        attestation: 'none',
        timeout: 120_000,
      },
    })) as PublicKeyCredential | null
  } catch (e) {
    throw new AliasControlFailure(isCancel(e) ? 'cancelled' : 'failed')
  }
  if (!cred) throw new AliasControlFailure('cancelled')
  const r = cred.response as AuthenticatorAttestationResponse
  const publicKey = r.getPublicKey?.()
  const alg = r.getPublicKeyAlgorithm?.()
  const authData = r.getAuthenticatorData?.()
  if (!publicKey || !authData || (alg !== -7 && alg !== -257)) throw new AliasControlFailure('unsupported')

  return {
    credential: { id: b64(cred.rawId), publicKey: b64(publicKey), alg },
    clientDataJSON: b64(r.clientDataJSON),
    authenticatorData: b64(authData),
  }
}

/** Creates the control passkey bound to exactly these routes and registers the alias. */
export async function createAlias(opts: {
  name: string
  domain: string
  routes: ExternalRoutes
  foundersCode?: string
  wallet?: object
  isCurrent?: () => boolean
  rpId?: string
}): Promise<AliasSession> {
  if (!passkeysSupported()) throw new AliasControlFailure('unsupported')
  if (!walletAliasAvailable()) throw new AliasControlFailure('preview_host')
  const { name, domain, routes, foundersCode } = opts
  const rpId = opts.rpId ?? window.location.hostname
  const alias = `${name}@${domain}`
  const published = publicRoutes(routes)
  const n = await nonce()
  const challenge = await challengeFor('register', n, { name, domain, routes: published })

  if (opts.isCurrent && !opts.isCurrent()) throw new AliasControlFailure('cancelled')
  const attestation = await createAliasCredential(alias, rpId, challenge)
  if (opts.isCurrent && !opts.isCurrent()) throw new AliasControlFailure('cancelled')
  const record = await request<AliasRecord>('/register', {
    method: 'POST',
    body: {
      name,
      domain,
      routes: published,
      nonce: n,
      foundersCode: foundersCode || undefined,
      ...attestation,
    },
  })
  const session: AliasSession = {
    alias: record.alias,
    name,
    domain,
    credentialId: attestation.credential.id,
    rpId,
    revision: record.revision,
    routes,
    addressIndex: 0,
  }
  storeSession(session, opts.wallet)
  return session
}

/** Publishes new routes, signed by the alias passkey. */
export async function updateAliasRoutes(
  session: AliasSession,
  routes: ExternalRoutes,
  wallet?: object,
): Promise<AliasSession> {
  if (session.walletRails) throw new AliasControlFailure('forbidden')
  if (!walletAliasAvailable()) throw new AliasControlFailure('preview_host')
  const published = publicRoutes(routes)
  const n = await nonce()
  const payload = {
    alias: session.alias,
    routes: published,
    revision: session.revision,
    ...(session.routes.ark && !published.ark ? { removeArk: true } : {}),
  }
  const assertion = await assert(session.rpId, await challengeFor('update', n, payload), session.credentialId)
  const record = await request<AliasRecord>('/update', { method: 'POST', body: { ...payload, nonce: n, assertion } })
  const next: AliasSession = { ...session, revision: record.revision, routes, addressIndex: 0 }
  storeSession(next, wallet)
  return next
}

/** Signs in on a new device: the passkey identifies its alias. */
export async function signInWithAliasPasskey(
  rpId: string = window.location.hostname,
  wallet?: object,
): Promise<AliasSession> {
  if (!passkeysSupported()) throw new AliasControlFailure('unsupported')
  if (!walletAliasAvailable()) throw new AliasControlFailure('preview_host')
  const n = await nonce()
  const assertion = await assert(rpId, await challengeFor('login', n, {}))
  const record = await request<
    | AliasRecord
    | {
        aliases?: AliasSession['aliases']
        alias: string
        paymentGrant?: string
        walletRails: NonNullable<AliasSession['walletRails']>
      }
  >('/login', {
    method: 'POST',
    body: { nonce: n, assertion },
  })
  const at = record.alias.indexOf('@')
  const session: AliasSession = {
    alias: record.alias,
    name: record.alias.slice(0, at),
    domain: record.alias.slice(at + 1),
    credentialId: assertion.credentialId,
    rpId,
    ...('walletRails' in record
      ? {
          aliases: record.aliases,
          paymentGrant: record.paymentGrant,
          walletRails: record.walletRails,
          revision: 0,
          routes: {},
        }
      : { revision: record.revision, routes: routesFromRecord(record.routes) }),
    addressIndex: 0,
  }
  storeSession(session, wallet)
  return session
}
