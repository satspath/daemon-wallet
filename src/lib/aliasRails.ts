import type { ServiceWorkerWallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import {
  validateCompressedPubkey,
  hostedAliasDomain,
  isExactTesterAuthOrigin,
  isPilotAddress,
  type AliasTranslateFn,
} from './aliasClaim'
import { prove } from './aliasTransfer'
import { externalAddress } from './externalLightning'

const ENDPOINT = '/api/aliases/rails'
const DOMAIN_TAG_V1 = 'SatsPath/daemon.satspath.com/mainnet/rails/v1'
const DOMAIN_TAG_V2 = 'SatsPath/daemon.satspath.com/mainnet/rails/v2'
// Leave 60s of headroom under the server's 5-minute limit for client clock skew.
export const ALIAS_RAILS_TTL_MS = 4 * 60_000
const PRE_POST_TIMEOUT_MS = 45_000
const POST_TIMEOUT_MS = 30_000
const SHA256_HEX_RE = /^[0-9a-f]{64}$/

export type AliasRails = { readonly ark: boolean; readonly lightning: boolean; readonly onchain: boolean }
export const publicKeyFields = ['identityPubkey', 'lightningReceiverPubkey', 'arkadeOperatorPubkey'] as const
export type AliasPublicKeys = Partial<Record<(typeof publicKeyFields)[number], string>>
export function validKeys(value: unknown): value is AliasPublicKeys {
  return (
    isObj(value) &&
    Object.entries(value).every(([name, key]) => {
      const parsed = validateCompressedPubkey(key)
      return publicKeyFields.some((field) => field === name) && parsed.ok && parsed.value === key
    })
  )
}
export function keyValues(keys?: AliasPublicKeys) {
  return JSON.stringify(publicKeyFields.map((field) => keys?.[field] ?? null))
}
export type AliasRailsState = {
  readonly publicKeys?: AliasPublicKeys
  readonly alias: string
  readonly digest: string
  readonly revision: number
  readonly rails: AliasRails
  readonly pending: boolean
  readonly lightningAddress?: string
  readonly hasBolt12?: true
}
export type AliasRailsErrorCode =
  | 'not_eligible'
  | 'invalid_alias'
  | 'invalid_rails'
  | 'invalid_lightning'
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
export const isCanonicalExternalAddress = (value: unknown): value is string => {
  if (typeof value !== 'string') return false
  const canonical = externalAddress(value)
  return canonical !== undefined && canonical === value
}
export const isValidBlinkAddress = (value: unknown): value is string =>
  isCanonicalExternalAddress(value) && value.endsWith('@blink.sv')
export const isAliasRailsCommitConfirmed = (
  state: AliasRailsState,
  expected: {
    readonly revision: number
    readonly rails: AliasRails
    readonly publicKeys?: AliasPublicKeys
    readonly lightningAddress?: string | null
    readonly priorLightningAddress?: string
    readonly priorHasBolt12?: true
    readonly priorLightningDisabled?: true
  },
): boolean => {
  if (expected.publicKeys && keyValues(expected.publicKeys) !== keyValues(state.publicKeys)) return false
  if (state.pending || state.revision !== expected.revision || !isRailsEqual(state.rails, expected.rails)) return false
  if (state.hasBolt12 === true && state.lightningAddress !== undefined) return false
  if (!expected.rails.lightning) {
    return (
      expected.lightningAddress === undefined &&
      state.lightningAddress === undefined &&
      (state.hasBolt12 === true) === (expected.priorHasBolt12 === true)
    )
  }
  if (expected.lightningAddress !== undefined) {
    return (
      expected.priorHasBolt12 !== true &&
      state.hasBolt12 !== true &&
      (state.lightningAddress ?? null) === expected.lightningAddress
    )
  }
  if ((state.hasBolt12 === true) !== (expected.priorHasBolt12 === true)) return false
  if (expected.priorHasBolt12 === true) return state.lightningAddress === undefined
  if (expected.priorLightningAddress !== undefined) return state.lightningAddress === expected.priorLightningAddress
  if (expected.priorLightningDisabled === true) return true
  return state.lightningAddress === undefined
}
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
  publicKeys?: AliasPublicKeys
  lightningAddress?: string | null
}): Promise<Uint8Array> {
  const data =
    p.publicKeys !== undefined
      ? JSON.stringify([
          'SatsPath/daemon.satspath.com/mainnet/rails/v3',
          p.alias,
          p.arkAddress,
          p.revision,
          p.rails.ark,
          p.rails.lightning,
          p.rails.onchain,
          p.lightningAddress !== undefined,
          p.lightningAddress ?? null,
          ...publicKeyFields.map((field) => p.publicKeys?.[field] ?? null),
          p.expires,
        ])
      : p.lightningAddress === undefined
        ? JSON.stringify([
            DOMAIN_TAG_V1,
            p.alias,
            p.arkAddress,
            p.revision,
            p.rails.ark,
            p.rails.lightning,
            p.rails.onchain,
            p.expires,
          ])
        : JSON.stringify([
            DOMAIN_TAG_V2,
            p.alias,
            p.arkAddress,
            p.revision,
            p.rails.ark,
            p.rails.lightning,
            p.rails.onchain,
            p.lightningAddress,
            p.expires,
          ])
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data)))
}

const HTTP_ERRORS: Record<number, AliasRailsErrorCode> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'unauthorized',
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
      typeof p.pending !== 'boolean' ||
      (p.publicKeys !== undefined && !validKeys(p.publicKeys)) ||
      p.bolt12 !== undefined ||
      (p.hasBolt12 !== undefined && p.hasBolt12 !== true) ||
      (p.lightningAddress !== undefined &&
        (!p.rails.lightning || p.hasBolt12 === true || !isCanonicalExternalAddress(p.lightningAddress)))
    ) {
      return { ok: false, code: 'invalid_response' }
    }
    return {
      ok: true,
      state: {
        alias,
        digest: p.digest,
        revision: p.revision,
        rails: pickRails(p.rails),
        pending: p.pending,
        ...(p.publicKeys ? { publicKeys: p.publicKeys } : {}),
        ...(p.lightningAddress !== undefined ? { lightningAddress: p.lightningAddress } : {}),
        ...(p.hasBolt12 === true ? { hasBolt12: true as const } : {}),
      },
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
    readonly publicKeys?: AliasPublicKeys
    readonly lightningAddress?: string | null
    readonly wallet: ServiceWorkerWallet
    readonly arkAddress: string
    readonly unilateralExitDelay: bigint
    readonly network: string | undefined
    readonly isScopeValid: () => boolean
    readonly signal?: AbortSignal
    readonly onPhaseChange?: (phase: 'signing' | 'posting') => void
  },
  deps?: AliasRailsDeps,
): Promise<
  | { readonly ok: true; readonly alias: string; readonly revision: number }
  | { readonly ok: false; readonly code: AliasRailsErrorCode }
> {
  const {
    alias,
    state,
    rails,
    lightningAddress,
    wallet,
    arkAddress,
    unilateralExitDelay,
    network,
    isScopeValid,
    signal,
    onPhaseChange,
  } = options
  const publicKeys = options.publicKeys && { ...options.publicKeys }
  if (publicKeys !== undefined && !validKeys(publicKeys)) return { ok: false, code: 'bad_request' }
  if (!isEligibleRailsContext(network, getLoc(deps))) return { ok: false, code: 'not_eligible' }
  if (typeof alias !== 'string' || !hostedAliasDomain(alias)) return { ok: false, code: 'invalid_alias' }
  if (
    state.alias !== alias ||
    !SHA256_HEX_RE.test(state.digest) ||
    !isValidRev(state.revision) ||
    !isValidRails(state.rails) ||
    (state.hasBolt12 !== undefined && state.hasBolt12 !== true) ||
    (state.lightningAddress !== undefined &&
      (!state.rails.lightning || state.hasBolt12 === true || !isCanonicalExternalAddress(state.lightningAddress)))
  ) {
    return { ok: false, code: 'invalid_response' }
  }
  if (!isValidRails(rails) || !hasActiveRail(rails)) return { ok: false, code: 'invalid_rails' }
  if (lightningAddress !== undefined) {
    if (
      state.hasBolt12 === true ||
      !rails.lightning ||
      (lightningAddress !== null && !isValidBlinkAddress(lightningAddress))
    ) {
      return { ok: false, code: 'invalid_lightning' }
    }
  }
  if (!isPilotAddress(arkAddress) || typeof unilateralExitDelay !== 'bigint')
    return { ok: false, code: 'wallet_mismatch' }
  if (signal?.aborted) return { ok: false, code: 'aborted' }
  if (!isScopeValid()) return { ok: false, code: 'wallet_mismatch' }
  const requestFn = getFetch(deps)
  if (!requestFn) return { ok: false, code: 'unavailable' }

  const normalized = pickRails(rails)
  let expires: number
  let owner: Awaited<ReturnType<typeof prove>>

  // Race each wallet operation separately so a late signer can never resume the POST.
  let cancelSigning!: () => void
  const signingCancelled = new Promise<never>((_, reject) => {
    cancelSigning = () => reject(new Error('Signing cancelled'))
  })
  let signingTimedOut = false
  const signingDeadline = setTimeout(() => {
    signingTimedOut = true
    cancelSigning()
  }, PRE_POST_TIMEOUT_MS)
  signal?.addEventListener('abort', cancelSigning, { once: true })
  const beforePost = async <T>(operation: Promise<T>): Promise<T> => {
    const result = await Promise.race([operation, signingCancelled])
    if (signal?.aborted) throw new Error('Aborted')
    return result
  }

  try {
    const localDigest = await beforePost(sha256Hex(arkAddress))
    if (localDigest !== state.digest) return { ok: false, code: 'digest_mismatch' }

    const addrBefore = await beforePost(wallet.getAddress())
    if (!isScopeValid() || addrBefore !== arkAddress) return { ok: false, code: 'wallet_mismatch' }

    expires = (deps?.now ? deps.now() : Date.now()) + ALIAS_RAILS_TTL_MS
    const message = await beforePost(
      aliasRailsMessage({
        alias,
        arkAddress,
        revision: state.revision,
        rails: normalized,
        publicKeys,
        expires,
        ...(lightningAddress !== undefined ? { lightningAddress } : {}),
      }),
    )
    if (!isScopeValid()) return { ok: false, code: 'wallet_mismatch' }

    onPhaseChange?.('signing')
    if (signal?.aborted) return { ok: false, code: 'aborted' }
    if (!isScopeValid()) return { ok: false, code: 'wallet_mismatch' }

    owner = await beforePost(prove(wallet, arkAddress, unilateralExitDelay, message))
    if (!isScopeValid()) return { ok: false, code: 'wallet_mismatch' }

    // Re-check abort signal and wallet scope after the final async address read right before POST.
    const addrAfter = await beforePost(wallet.getAddress())
    if (!isScopeValid() || addrAfter !== arkAddress) return { ok: false, code: 'wallet_mismatch' }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return { ok: false, code: 'offline' }
  } catch (err) {
    if (signal?.aborted) return { ok: false, code: 'aborted' }
    if (signingTimedOut) return { ok: false, code: 'unavailable' }
    return mapCatch(err, signal)
  } finally {
    clearTimeout(signingDeadline)
    signal?.removeEventListener('abort', cancelSigning)
  }

  onPhaseChange?.('posting')
  if (!isScopeValid()) return { ok: false, code: 'wallet_mismatch' }
  const body =
    lightningAddress === undefined
      ? { alias, revision: state.revision, rails: normalized, expires, owner }
      : { alias, revision: state.revision, rails: normalized, lightningAddress, expires, owner }

  return postAliasRails({ ...body, publicKeys }, requestFn, signal)
}
export async function postAliasRails(
  body: {
    alias: string
    revision: number
    rails: AliasRails
    owner: unknown
    expires: number
    lightningAddress?: string | null
    publicKeys?: AliasPublicKeys
  },
  requestFn: typeof fetch,
  signal?: AbortSignal,
): ReturnType<typeof saveAliasRails> {
  const { alias } = body
  const postAbort = new AbortController()
  let timedOut = false
  const onCallerAbort = () => postAbort.abort()
  if (signal) {
    if (signal.aborted) return { ok: false, code: 'aborted' }
    signal.addEventListener('abort', onCallerAbort, { once: true })
  }
  const timeoutId = setTimeout(() => {
    timedOut = true
    postAbort.abort()
  }, POST_TIMEOUT_MS)

  try {
    const res = await requestFn(ENDPOINT, {
      method: 'POST',
      mode: 'same-origin',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: postAbort.signal,
    })
    const parsed = await readJson(res, 202, signal)
    if (!parsed.ok) return parsed
    const p = parsed.payload
    if (p.status !== 'accepted' || p.alias !== alias || p.revision !== body.revision + 1) {
      return { ok: false, code: 'invalid_response' }
    }
    return { ok: true, alias, revision: body.revision + 1 }
  } catch (err) {
    if (timedOut && !signal?.aborted) return { ok: false, code: 'unavailable' }
    return mapCatch(err, signal)
  } finally {
    clearTimeout(timeoutId)
    signal?.removeEventListener('abort', onCallerAbort)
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
    case 'invalid_lightning':
      return t('alias.railsErrorInvalidLightning')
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
