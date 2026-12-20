import type { ServiceWorkerWallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { hostedAliasDomain, isExactTesterAuthOrigin, isPilotAddress, type AliasTranslateFn } from './aliasClaim'
import { prove } from './aliasTransfer'

const ENDPOINT = '/api/aliases/rails'
const DOMAIN_TAG = 'SatsPath/daemon.satspath.com/mainnet/rails/v1'
// Leave 60s of headroom under the server's 5-minute limit for client clock skew.
export const ALIAS_RAILS_TTL_MS = 4 * 60_000
const SHA256_HEX_RE = /^[0-9a-f]{64}$/

export type AliasRails = { readonly ark: boolean; readonly lightning: boolean; readonly onchain: boolean }
export type AliasRailsState = {
  readonly alias: string
  readonly digest: string
  readonly revision: number
  readonly rails: AliasRails
  readonly pending: boolean
}
export type AliasRailsErrorCode =
  | 'not_eligible'
  | 'invalid_alias'
  | 'invalid_rails'
  | 'digest_mismatch'
  | 'wallet_mismatch'
  | 'bad_request'
  | 'unauthorized'
  | 'conflict'
  | 'rate_limited'
  | 'unavailable'
  | 'invalid_response'
  | 'offline'
  | 'aborted'
  | 'request_failed'

type LocationLike = Pick<Location, 'protocol' | 'hostname'> & { readonly port?: string; readonly origin?: string }
export type AliasRailsDeps = {
  readonly location?: LocationLike
  readonly fetchImpl?: typeof fetch
  readonly now?: () => number
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const isJson = (r: Response) => {
  const h = r.headers?.get('content-type')
  return h == null || h.split(';')[0].trim().toLowerCase() === 'application/json'
}
const isAbort = (err: unknown) => typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError'
const isValidRev = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const isValidRails = (v: unknown): v is AliasRails =>
  isObj(v) && typeof v.ark === 'boolean' && typeof v.lightning === 'boolean' && typeof v.onchain === 'boolean'
const pickRails = (r: AliasRails): AliasRails => ({ ark: r.ark, lightning: r.lightning, onchain: r.onchain })

export const hasActiveRail = (r: AliasRails): boolean => r.ark || r.lightning || r.onchain
export const isRailsEqual = (a: AliasRails, b: AliasRails): boolean =>
  a.ark === b.ark && a.lightning === b.lightning && a.onchain === b.onchain
export const isEligibleRailsContext = (network: string | undefined, loc?: LocationLike): boolean =>
  isExactTesterAuthOrigin(loc) && network === 'bitcoin'

export const filterEligibleRailsAliases = (
  aliases: readonly string[],
  network: string | undefined,
  loc?: LocationLike,
): string[] => {
  if (!isEligibleRailsContext(network, loc)) return []
  return [...new Set(aliases.filter((a) => typeof a === 'string' && hostedAliasDomain(a) !== undefined))]
}

export async function sha256Hex(value: string): Promise<string> {
  return hex.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))))
}

export async function aliasRailsMessage(p: {
  alias: string
  arkAddress: string
  revision: number
  rails: AliasRails
  expires: number
}): Promise<Uint8Array> {
  const data = JSON.stringify([
    DOMAIN_TAG,
    p.alias,
    p.arkAddress,
    p.revision,
    p.rails.ark,
    p.rails.lightning,
    p.rails.onchain,
    p.expires,
  ])
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data)))
}

const HTTP_ERRORS: Record<number, AliasRailsErrorCode> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'not_eligible',
  404: 'not_eligible',
  405: 'unavailable',
  409: 'conflict',
  429: 'rate_limited',
  502: 'unavailable',
  503: 'unavailable',
  504: 'unavailable',
}

async function readJson(
  response: Response,
  expectedStatus: number,
  signal?: AbortSignal,
): Promise<{ ok: true; payload: Record<string, unknown> } | { ok: false; code: AliasRailsErrorCode }> {
  if (signal?.aborted) return { ok: false, code: 'aborted' }
  if (response.redirected) return { ok: false, code: 'request_failed' }
  if (!response.ok) return { ok: false, code: HTTP_ERRORS[response.status] ?? 'request_failed' }
  if (response.status !== expectedStatus || !isJson(response)) return { ok: false, code: 'invalid_response' }
  try {
    const payload: unknown = await response.json()
    if (signal?.aborted) return { ok: false, code: 'aborted' }
    return isObj(payload) ? { ok: true, payload } : { ok: false, code: 'invalid_response' }
  } catch {
    return { ok: false, code: signal?.aborted ? 'aborted' : 'invalid_response' }
  }
}

const mapCatch = (err: unknown, signal?: AbortSignal): { ok: false; code: AliasRailsErrorCode } => {
  if (signal?.aborted || isAbort(err)) return { ok: false, code: 'aborted' }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return { ok: false, code: 'offline' }
  return { ok: false, code: err instanceof TypeError ? 'unavailable' : 'request_failed' }
}

const getLoc = (deps?: AliasRailsDeps) =>
  deps?.location ?? (typeof window !== 'undefined' ? window.location : undefined)
const getFetch = (deps?: AliasRailsDeps) => deps?.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined)

export async function fetchAliasRails(
  alias: string,
  options: { readonly network: string | undefined; readonly signal?: AbortSignal },
  deps?: AliasRailsDeps,
): Promise<
  { readonly ok: true; readonly state: AliasRailsState } | { readonly ok: false; readonly code: AliasRailsErrorCode }
> {
  if (!isEligibleRailsContext(options.network, getLoc(deps))) return { ok: false, code: 'not_eligible' }
  if (typeof alias !== 'string' || !hostedAliasDomain(alias)) return { ok: false, code: 'invalid_alias' }
  if (options.signal?.aborted) return { ok: false, code: 'aborted' }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return { ok: false, code: 'offline' }
  const requestFn = getFetch(deps)
  if (!requestFn) return { ok: false, code: 'unavailable' }

  try {
    const res = await requestFn(`${ENDPOINT}?alias=${encodeURIComponent(alias)}`, {
      method: 'GET',
      mode: 'same-origin',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: options.signal,
    })
    const parsed = await readJson(res, 200, options.signal)
    if (!parsed.ok) return parsed
    const p = parsed.payload
    if (
      p.alias !== alias ||
      typeof p.digest !== 'string' ||
      !SHA256_HEX_RE.test(p.digest) ||
      !isValidRev(p.revision) ||
      !isValidRails(p.rails) ||
      typeof p.pending !== 'boolean'
    ) {
      return { ok: false, code: 'invalid_response' }
    }
    return {
      ok: true,
      state: { alias, digest: p.digest, revision: p.revision, rails: pickRails(p.rails), pending: p.pending },
    }
  } catch (err) {
    return mapCatch(err, options.signal)
  }
}

export async function saveAliasRails(
  options: {
    readonly alias: string
    readonly state: AliasRailsState
    readonly rails: AliasRails
    readonly wallet: ServiceWorkerWallet
    readonly arkAddress: string
    readonly unilateralExitDelay: bigint
    readonly network: string | undefined
    readonly isScopeValid: () => boolean
    readonly signal?: AbortSignal
  },
  deps?: AliasRailsDeps,
): Promise<
  | { readonly ok: true; readonly alias: string; readonly revision: number }
  | { readonly ok: false; readonly code: AliasRailsErrorCode }
> {
  const { alias, state, rails, wallet, arkAddress, unilateralExitDelay, network, isScopeValid, signal } = options
  if (!isEligibleRailsContext(network, getLoc(deps))) return { ok: false, code: 'not_eligible' }
  if (typeof alias !== 'string' || !hostedAliasDomain(alias)) return { ok: false, code: 'invalid_alias' }
  if (
    state.alias !== alias ||
    !SHA256_HEX_RE.test(state.digest) ||
    !isValidRev(state.revision) ||
    !isValidRails(state.rails)
  ) {
    return { ok: false, code: 'invalid_response' }
  }
  if (!isValidRails(rails) || !hasActiveRail(rails)) return { ok: false, code: 'invalid_rails' }
  if (!isPilotAddress(arkAddress) || typeof unilateralExitDelay !== 'bigint')
    return { ok: false, code: 'wallet_mismatch' }
  if (signal?.aborted) return { ok: false, code: 'aborted' }
  if (!isScopeValid()) return { ok: false, code: 'wallet_mismatch' }
  const requestFn = getFetch(deps)
  if (!requestFn) return { ok: false, code: 'unavailable' }

  try {
    const localDigest = await sha256Hex(arkAddress)
    if (signal?.aborted) return { ok: false, code: 'aborted' }
    if (localDigest !== state.digest) return { ok: false, code: 'digest_mismatch' }

    const addrBefore = await wallet.getAddress()
    if (signal?.aborted) return { ok: false, code: 'aborted' }
    if (!isScopeValid() || addrBefore !== arkAddress) return { ok: false, code: 'wallet_mismatch' }

    const expires = (deps?.now ? deps.now() : Date.now()) + ALIAS_RAILS_TTL_MS
    const normalized = pickRails(rails)
    const message = await aliasRailsMessage({ alias, arkAddress, revision: state.revision, rails: normalized, expires })
    if (signal?.aborted) return { ok: false, code: 'aborted' }
    if (!isScopeValid()) return { ok: false, code: 'wallet_mismatch' }

    const owner = await prove(wallet, arkAddress, unilateralExitDelay, message)
    if (signal?.aborted) return { ok: false, code: 'aborted' }
    if (!isScopeValid()) return { ok: false, code: 'wallet_mismatch' }

    // Re-check abort signal and wallet scope after the final async address read right before POST.
    const addrAfter = await wallet.getAddress()
    if (signal?.aborted) return { ok: false, code: 'aborted' }
    if (!isScopeValid() || addrAfter !== arkAddress) return { ok: false, code: 'wallet_mismatch' }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return { ok: false, code: 'offline' }

    const res = await requestFn(ENDPOINT, {
      method: 'POST',
      mode: 'same-origin',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ alias, revision: state.revision, rails: normalized, expires, owner }),
      signal,
    })
    const parsed = await readJson(res, 202, signal)
    if (!parsed.ok) return parsed
    const p = parsed.payload
    if (p.status !== 'accepted' || p.alias !== alias || p.revision !== state.revision + 1) {
      return { ok: false, code: 'invalid_response' }
    }
    return { ok: true, alias, revision: state.revision + 1 }
  } catch (err) {
    return mapCatch(err, signal)
  }
}

export const translateAliasRailsError = (code: AliasRailsErrorCode, t: AliasTranslateFn): string => {
  switch (code) {
    case 'not_eligible':
      return t('alias.railsErrorNotEligible')
    case 'invalid_alias':
      return t('alias.railsErrorInvalidAlias')
    case 'invalid_rails':
      return t('alias.railsErrorInvalidRails')
    case 'digest_mismatch':
      return t('alias.railsErrorDigestMismatch')
    case 'wallet_mismatch':
      return t('alias.railsErrorWalletMismatch')
    case 'bad_request':
      return t('alias.railsErrorBadRequest')
    case 'unauthorized':
      return t('alias.railsErrorUnauthorized')
    case 'conflict':
      return t('alias.railsErrorConflict')
    case 'rate_limited':
      return t('alias.railsErrorRateLimited')
    case 'unavailable':
      return t('alias.railsErrorUnavailable')
    case 'invalid_response':
      return t('alias.railsErrorInvalidResponse')
    case 'offline':
      return t('alias.railsErrorOffline')
    case 'aborted':
    case 'request_failed':
      return t('alias.railsErrorRequestFailed')
  }
}
