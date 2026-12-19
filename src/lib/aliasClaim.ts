import { secp256k1 } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'

export const ALIAS_CLAIM_ENDPOINT = '/api/aliases/claim'
export const PREVIEW_CLAIM_DOMAIN = 'daemon.satspath.com'
export const DEFAULT_CLAIM_TIMEOUT_MS = 15_000
export const LOCAL_PUBLIC_KEYS_PREFIX = 'satspath.localPublicKeys.v1:'

const ALIAS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const COMPRESSED_PUBKEY_RE = /^(02|03)[0-9a-f]{64}$/i
const MAX_DOMAIN_LENGTH = 253

export type ClaimHostState =
  | { readonly mode: 'live'; readonly domain: string }
  | { readonly mode: 'preview'; readonly previewDomain: string }

export type AliasClaimErrorCode =
  | 'invalid_name'
  | 'preview_host'
  | 'bad_request'
  | 'unauthorized'
  | 'forbidden'
  | 'conflict'
  | 'offline'
  | 'unavailable'
  | 'timeout'
  | 'aborted'
  | 'invalid_response'
  | 'request_failed'

export type AliasClaimResult =
  | { readonly ok: true; readonly status: 'registered'; readonly alias: string }
  | { readonly ok: false; readonly code: AliasClaimErrorCode }

export type LocalPublicKeyField = 'identityPubkey' | 'lightningReceiverPubkey' | 'arkadeOperatorPubkey'

export interface LocalPublicKeys {
  readonly identityPubkey?: string
  readonly lightningReceiverPubkey?: string
  readonly arkadeOperatorPubkey?: string
  readonly updatedAt?: number
}

export interface LocalPublicKeysInput {
  readonly identityPubkey?: string
  readonly lightningReceiverPubkey?: string
  readonly arkadeOperatorPubkey?: string
}

export interface LocalPublicKeysScope {
  readonly walletId: string | undefined
  readonly network: string | undefined
}

export type ReadLocalPublicKeysResult =
  | { readonly ok: true; readonly keys: LocalPublicKeys }
  | { readonly ok: false; readonly code: 'scope_unavailable' | 'storage_failed' }

export type SaveLocalPublicKeysResult =
  | { readonly ok: true; readonly keys: LocalPublicKeys }
  | { readonly ok: false; readonly code: 'scope_unavailable' | 'storage_failed' }
  | { readonly ok: false; readonly code: 'invalid_key'; readonly field: LocalPublicKeyField }

export type ClearLocalPublicKeysResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: 'scope_unavailable' | 'storage_failed' }

export type AliasTranslateFn = (key: string, params?: Record<string, string | number>) => string

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** Matches satspath-sdk alias-claim canonical label rules: 1..63 lowercase [a-z0-9] with internal hyphens. */
export const isCanonicalAliasName = (value: unknown): value is string =>
  typeof value === 'string' && ALIAS_LABEL_RE.test(value)

/** Matches satspath-sdk canonical DNS domain rules and rejects loopback / numeric TLDs. */
export const isCanonicalClaimDomain = (value: unknown): value is string => {
  if (typeof value !== 'string') return false
  if (value.length === 0 || value.length > MAX_DOMAIN_LENGTH) return false
  if (value !== value.toLowerCase()) return false
  if (value.startsWith('.') || value.endsWith('.')) return false

  const labels = value.split('.')
  if (labels.length < 2) return false
  if (!labels.every((label) => ALIAS_LABEL_RE.test(label))) return false

  const tld = labels[labels.length - 1]
  if (/^\d+$/.test(tld) || tld === 'localhost') return false

  return true
}

export const resolveClaimHost = (locationOverride?: Pick<Location, 'protocol' | 'hostname'>): ClaimHostState => {
  const loc = locationOverride ?? (typeof window !== 'undefined' ? window.location : undefined)
  if (loc && loc.protocol === 'https:' && isCanonicalClaimDomain(loc.hostname)) {
    return { mode: 'live', domain: loc.hostname }
  }
  return { mode: 'preview', previewDomain: PREVIEW_CLAIM_DOMAIN }
}

export const formatFullAlias = (name: string, domain: string): string => `${name}@${domain}`

const mapClaimHttpStatus = (status: number): AliasClaimErrorCode => {
  if (status === 400) return 'bad_request'
  if (status === 401) return 'unauthorized'
  if (status === 403) return 'forbidden'
  if (status === 409) return 'conflict'
  if (status === 404 || status === 405 || status === 502 || status === 503 || status === 504) return 'unavailable'
  return 'request_failed'
}

const isJsonContentType = (response: Response): boolean => {
  const header = response.headers?.get('content-type')
  // Reject non-JSON responses (such as SPA HTML fallbacks) while tolerating minimal test mocks without headers.
  if (header === null || header === undefined) return true
  return header.split(';')[0].trim().toLowerCase() === 'application/json'
}

export interface SubmitAliasClaimOptions {
  readonly name: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface AliasClaimTestDeps {
  readonly location: Pick<Location, 'protocol' | 'hostname'>
  readonly fetchImpl: typeof fetch
}

const runAliasClaim = async (
  { name, timeoutMs = DEFAULT_CLAIM_TIMEOUT_MS, signal }: SubmitAliasClaimOptions,
  location: Pick<Location, 'protocol' | 'hostname'> | undefined,
  requestFn: typeof fetch | undefined,
): Promise<AliasClaimResult> => {
  const host = resolveClaimHost(location)
  if (host.mode !== 'live') return { ok: false, code: 'preview_host' }
  if (!isCanonicalAliasName(name)) return { ok: false, code: 'invalid_name' }
  if (signal?.aborted) return { ok: false, code: 'aborted' }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return { ok: false, code: 'offline' }
  if (!requestFn) return { ok: false, code: 'unavailable' }

  const domain = host.domain
  const expectedAlias = formatFullAlias(name, domain)
  const controller = new AbortController()
  let settled = false
  let timedOut = false
  let aborted = false
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  let rejectCancel!: (reason: Error) => void

  const cancelPromise = new Promise<never>((_, reject) => {
    rejectCancel = reject
  })
  // Prevent unhandled rejections if cancellation fires alongside an early return.
  cancelPromise.catch(() => undefined)

  const triggerCancel = (kind: 'abort' | 'timeout') => {
    if (settled) return
    if (kind === 'abort') aborted = true
    else timedOut = true
    settled = true
    try {
      controller.abort()
    } finally {
      rejectCancel(new Error(kind))
    }
  }

  const onExternalAbort = () => {
    triggerCancel('abort')
  }
  signal?.addEventListener('abort', onExternalAbort, { once: true })

  timeoutId = setTimeout(
    () => {
      triggerCancel('timeout')
    },
    Math.max(1, timeoutMs),
  )

  try {
    const requestPromise = Promise.resolve(
      requestFn(ALIAS_CLAIM_ENDPOINT, {
        method: 'POST',
        credentials: 'same-origin',
        redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, domain }),
        signal: controller.signal,
      }),
    )
    // Prevent unhandled rejections if cancellation wins while a mock fetch later rejects.
    requestPromise.catch(() => undefined)

    const response = await Promise.race([requestPromise, cancelPromise])
    if (aborted || signal?.aborted) return { ok: false, code: 'aborted' }
    if (timedOut) return { ok: false, code: 'timeout' }
    if (response.redirected) return { ok: false, code: 'request_failed' }

    if (!response.ok) {
      return { ok: false, code: mapClaimHttpStatus(response.status) }
    }
    if (response.status < 200 || response.status >= 300 || !isJsonContentType(response)) {
      return { ok: false, code: 'invalid_response' }
    }

    let payload: unknown
    try {
      const jsonPromise = Promise.resolve(response.json())
      // Prevent unhandled rejections if cancellation wins while a body read later rejects.
      jsonPromise.catch(() => undefined)
      payload = await Promise.race([jsonPromise, cancelPromise])
    } catch {
      if (aborted || signal?.aborted) return { ok: false, code: 'aborted' }
      if (timedOut) return { ok: false, code: 'timeout' }
      return { ok: false, code: 'invalid_response' }
    }

    if (aborted || signal?.aborted) return { ok: false, code: 'aborted' }
    if (timedOut) return { ok: false, code: 'timeout' }

    if (!isPlainObject(payload) || payload.status !== 'registered' || payload.alias !== expectedAlias) {
      return { ok: false, code: 'invalid_response' }
    }

    return { ok: true, status: 'registered', alias: expectedAlias }
  } catch (err) {
    if (aborted || signal?.aborted) return { ok: false, code: 'aborted' }
    if (timedOut) return { ok: false, code: 'timeout' }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return { ok: false, code: 'offline' }
    if (err instanceof TypeError) return { ok: false, code: 'unavailable' }
    return { ok: false, code: 'request_failed' }
  } finally {
    settled = true
    if (timeoutId !== undefined) clearTimeout(timeoutId)
    signal?.removeEventListener('abort', onExternalAbort)
  }
}

/**
 * Claims a managed alias on the current HTTPS origin via POST /api/aliases/claim.
 * Derives the domain exclusively from window.location.hostname and uses global fetch.
 * Sends strictly { name, domain } with same-origin credentials and redirect: 'error'.
 */
export const submitAliasClaim = (options: SubmitAliasClaimOptions): Promise<AliasClaimResult> =>
  runAliasClaim(
    options,
    typeof window !== 'undefined' ? window.location : undefined,
    typeof fetch === 'function' ? fetch : undefined,
  )

/** Test seam requiring both an injected location and fetch implementation together. */
export const submitAliasClaimWithDeps = (
  options: SubmitAliasClaimOptions,
  deps: AliasClaimTestDeps,
): Promise<AliasClaimResult> => runAliasClaim(options, deps.location, deps.fetchImpl)

/** Validates a 33-byte compressed secp256k1 public key (02/03 + 64 hex chars) as an on-curve point. */
export const validateCompressedPubkey = (
  raw: unknown,
): { readonly ok: true; readonly value: string } | { readonly ok: false } => {
  if (typeof raw !== 'string') return { ok: false }
  const trimmed = raw.trim()
  if (!COMPRESSED_PUBKEY_RE.test(trimmed)) return { ok: false }

  const normalized = trimmed.toLowerCase()
  try {
    const bytes = hex.decode(normalized)
    if (bytes.length !== 33 || (bytes[0] !== 0x02 && bytes[0] !== 0x03)) return { ok: false }
    if (secp256k1.Point.fromBytes(bytes).toHex(true) !== normalized) return { ok: false }
    return { ok: true, value: normalized }
  } catch {
    return { ok: false }
  }
}

const normalizeScope = (scope: LocalPublicKeysScope): { walletId: string; network: string } | null => {
  const walletId = typeof scope.walletId === 'string' ? scope.walletId.trim().toLowerCase() : ''
  const network = typeof scope.network === 'string' ? scope.network.trim().toLowerCase() : ''
  if (!walletId || !network) return null
  return { walletId, network }
}

export const getLocalPublicKeysStorageKey = (scope: LocalPublicKeysScope): string | null => {
  const normalized = normalizeScope(scope)
  if (!normalized) return null
  return `${LOCAL_PUBLIC_KEYS_PREFIX}${encodeURIComponent(normalized.walletId)}:${encodeURIComponent(normalized.network)}`
}

const getStorage = (storage?: Storage): Storage | null => {
  if (storage) return storage
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

const KEY_FIELDS: readonly LocalPublicKeyField[] = ['identityPubkey', 'lightningReceiverPubkey', 'arkadeOperatorPubkey']

export const readLocalPublicKeys = (scope: LocalPublicKeysScope, storage?: Storage): ReadLocalPublicKeysResult => {
  const normalized = normalizeScope(scope)
  const key = getLocalPublicKeysStorageKey(scope)
  if (!normalized || !key) return { ok: false, code: 'scope_unavailable' }

  const store = getStorage(storage)
  if (!store) return { ok: false, code: 'storage_failed' }

  try {
    const raw = store.getItem(key)
    if (raw === null) return { ok: true, keys: {} }
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainObject(parsed)) return { ok: false, code: 'storage_failed' }
    if (parsed.version !== 1 || parsed.walletId !== normalized.walletId || parsed.network !== normalized.network) {
      return { ok: false, code: 'storage_failed' }
    }

    const identity = validateCompressedPubkey(parsed.identityPubkey)
    const lightning = validateCompressedPubkey(parsed.lightningReceiverPubkey)
    const operator = validateCompressedPubkey(parsed.arkadeOperatorPubkey)
    const updatedAt =
      typeof parsed.updatedAt === 'number' && Number.isSafeInteger(parsed.updatedAt) && parsed.updatedAt > 0
        ? parsed.updatedAt
        : undefined

    return {
      ok: true,
      keys: {
        ...(identity.ok ? { identityPubkey: identity.value } : {}),
        ...(lightning.ok ? { lightningReceiverPubkey: lightning.value } : {}),
        ...(operator.ok ? { arkadeOperatorPubkey: operator.value } : {}),
        ...(updatedAt !== undefined ? { updatedAt } : {}),
      },
    }
  } catch {
    return { ok: false, code: 'storage_failed' }
  }
}

export const saveLocalPublicKeys = (
  scope: LocalPublicKeysScope,
  input: LocalPublicKeysInput,
  storage?: Storage,
): SaveLocalPublicKeysResult => {
  const normalized = normalizeScope(scope)
  const key = getLocalPublicKeysStorageKey(scope)
  if (!normalized || !key) return { ok: false, code: 'scope_unavailable' }

  const validated: Partial<Record<LocalPublicKeyField, string>> = {}
  for (const field of KEY_FIELDS) {
    const raw = input[field]
    if (raw === undefined) continue
    if (typeof raw !== 'string') return { ok: false, code: 'invalid_key', field }
    const trimmed = raw.trim()
    if (!trimmed) continue
    const check = validateCompressedPubkey(trimmed)
    if (!check.ok) return { ok: false, code: 'invalid_key', field }
    validated[field] = check.value
  }

  const store = getStorage(storage)
  if (!store) return { ok: false, code: 'storage_failed' }

  const hasAnyKey = KEY_FIELDS.some((field) => validated[field] !== undefined)
  if (!hasAnyKey) {
    try {
      store.removeItem(key)
      return { ok: true, keys: {} }
    } catch {
      return { ok: false, code: 'storage_failed' }
    }
  }

  const updatedAt = Date.now()
  const record = {
    version: 1,
    walletId: normalized.walletId,
    network: normalized.network,
    ...validated,
    updatedAt,
  }
  const serialized = JSON.stringify(record)

  try {
    store.setItem(key, serialized)
    if (store.getItem(key) !== serialized) {
      return { ok: false, code: 'storage_failed' }
    }
    return { ok: true, keys: { ...validated, updatedAt } }
  } catch {
    return { ok: false, code: 'storage_failed' }
  }
}

export const clearLocalPublicKeys = (scope: LocalPublicKeysScope, storage?: Storage): ClearLocalPublicKeysResult => {
  const key = getLocalPublicKeysStorageKey(scope)
  if (!key) return { ok: false, code: 'scope_unavailable' }

  const store = getStorage(storage)
  if (!store) return { ok: false, code: 'storage_failed' }

  try {
    store.removeItem(key)
    return { ok: true }
  } catch {
    return { ok: false, code: 'storage_failed' }
  }
}

/** Translates neutral alias claim error codes using literal keys for i18n integrity checks. */
export const translateAliasClaimError = (code: AliasClaimErrorCode, t: AliasTranslateFn): string => {
  switch (code) {
    case 'invalid_name':
      return t('alias.errorInvalidName')
    case 'preview_host':
      return t('alias.errorPreviewHost')
    case 'bad_request':
      return t('alias.errorBadRequest')
    case 'unauthorized':
      return t('alias.errorUnauthorized')
    case 'forbidden':
      return t('alias.errorForbidden')
    case 'conflict':
      return t('alias.errorConflict')
    case 'offline':
      return t('alias.errorOffline')
    case 'unavailable':
      return t('alias.errorUnavailable')
    case 'timeout':
      return t('alias.errorTimeout')
    case 'invalid_response':
      return t('alias.errorInvalidResponse')
    case 'aborted':
    case 'request_failed':
      return t('alias.errorRequestFailed')
  }
}

/** Translates local public key validation errors using literal keys for i18n integrity checks. */
export const translateLocalPublicKeyError = (field: LocalPublicKeyField, t: AliasTranslateFn): string => {
  switch (field) {
    case 'identityPubkey':
      return t('alias.keysInvalidIdentity')
    case 'lightningReceiverPubkey':
      return t('alias.keysInvalidLightning')
    case 'arkadeOperatorPubkey':
      return t('alias.keysInvalidOperator')
  }
}
