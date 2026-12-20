import { base64urlnopad } from '@scure/base'
import { fetchWithDnsRelay } from './aliasDnsTransport'
import wasmUrl from '@satspath-wasm-bg?url'

/** Exact same-origin static worker path matched by nginx.conf and public/_headers. */
export const SATSPATH_COMPILER_WORKER_URL = '/satspath-compiler.js'
export const SATSPATH_WASM_PROTOCOL = 'satspath-wasm-compiler-v1'

const FETCH_TIMEOUT_MS = 15_000
const COMPILE_TIMEOUT_MS = 10_000
const MAX_ATTEMPTS = 2
const RETRY_DELAY_MS = 150
const MIN_WASM_BYTES = 8
const MAX_WASM_BYTES = 8 * 1024 * 1024
const WASM_MAGIC_AND_VERSION = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]

const COMPILED_KEYS = ['protocol', 'type', 'requestId', 'module']
const ERROR_KEYS = ['protocol', 'type', 'requestId', 'code']

export type SatsPathWasmErrorCode =
  | 'invalid_sdk'
  | 'invalid_wasm_url'
  | 'fetch_failed'
  | 'fetch_timeout'
  | 'invalid_wasm_bytes'
  | 'worker_unavailable'
  | 'worker_error'
  | 'worker_message_error'
  | 'invalid_worker_message'
  | 'compile_timeout'
  | 'compile_failed'

const NON_RETRYABLE_CODES = new Set<SatsPathWasmErrorCode>([
  'invalid_sdk',
  'invalid_wasm_url',
  'invalid_wasm_bytes',
  'worker_unavailable',
])

export class SatsPathWasmError extends Error {
  readonly code: SatsPathWasmErrorCode

  constructor(code: SatsPathWasmErrorCode, message: string) {
    super(message)
    this.name = 'SatsPathWasmError'
    this.code = code
  }
}

type SatsPathSignedProfileSdk = typeof import('@satspath/wasm/signed-profile')

const initCache = new WeakMap<object, Promise<void>>()
let requestCounter = 0

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

const hasExactKeys = (obj: Record<string, unknown>, expected: string[]): boolean => {
  const keys = Object.keys(obj)
  if (keys.length !== expected.length) return false
  for (let i = 0; i < expected.length; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(obj, expected[i])) return false
  }
  return true
}

const hasValidWasmHeader = (buffer: ArrayBuffer): boolean => {
  if (!(buffer instanceof ArrayBuffer)) return false
  if (buffer.byteLength < MIN_WASM_BYTES || buffer.byteLength > MAX_WASM_BYTES) return false
  const header = new Uint8Array(buffer, 0, WASM_MAGIC_AND_VERSION.length)
  for (let i = 0; i < WASM_MAGIC_AND_VERSION.length; i += 1) {
    if (header[i] !== WASM_MAGIC_AND_VERSION[i]) return false
  }
  return true
}

const nextRequestId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  requestCounter += 1
  return `satspath-${Date.now()}-${requestCounter}`
}

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

const resolveTrustedWasmUrl = (rawUrl: string): { url: string; origin: string } => {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    throw new SatsPathWasmError('invalid_wasm_url', 'Bundled SatsPath WASM URL is invalid')
  }
  // Never allow inline data:/blob:/javascript:/file: or protocol-relative URLs.
  if (/^(?:data|blob|javascript|file):/i.test(rawUrl) || rawUrl.startsWith('//')) {
    throw new SatsPathWasmError('invalid_wasm_url', 'Bundled SatsPath WASM URL must be same-origin HTTP(S)')
  }

  const origin = typeof window !== 'undefined' && window.location ? window.location.origin : ''
  if (!origin || origin === 'null') {
    throw new SatsPathWasmError('invalid_wasm_url', 'Window origin is unavailable for SatsPath WASM loading')
  }

  let parsed: URL
  try {
    parsed = new URL(rawUrl, origin)
  } catch {
    throw new SatsPathWasmError('invalid_wasm_url', 'Bundled SatsPath WASM URL could not be parsed')
  }

  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.origin !== origin) {
    throw new SatsPathWasmError('invalid_wasm_url', 'Bundled SatsPath WASM URL must be same-origin HTTP(S)')
  }
  if (!parsed.pathname.endsWith('.wasm')) {
    throw new SatsPathWasmError('invalid_wasm_url', 'Bundled SatsPath WASM URL must point to a .wasm asset')
  }

  return { url: parsed.toString(), origin }
}

const fetchWasmBytes = async (trustedUrl: string, expectedOrigin: string): Promise<ArrayBuffer> => {
  const controller = typeof AbortController === 'function' ? new AbortController() : undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller?.abort()
      reject(new SatsPathWasmError('fetch_timeout', 'Timed out fetching SatsPath WASM module'))
    }, FETCH_TIMEOUT_MS)
  })

  const load = async (): Promise<ArrayBuffer> => {
    let response: Response
    try {
      response = await fetch(trustedUrl, {
        credentials: 'same-origin',
        cache: 'default',
        redirect: 'error',
        ...(controller ? { signal: controller.signal } : {}),
      })
    } catch {
      throw new SatsPathWasmError('fetch_failed', 'Failed to fetch SatsPath WASM module')
    }

    if (!response.ok || response.type === 'opaqueredirect') {
      throw new SatsPathWasmError('fetch_failed', 'SatsPath WASM asset returned an error response')
    }

    if (response.url) {
      let responseUrl: URL
      try {
        responseUrl = new URL(response.url, expectedOrigin)
      } catch {
        throw new SatsPathWasmError('invalid_wasm_url', 'SatsPath WASM response URL could not be verified')
      }
      if (
        (responseUrl.protocol !== 'https:' && responseUrl.protocol !== 'http:') ||
        responseUrl.origin !== expectedOrigin ||
        !responseUrl.pathname.endsWith('.wasm')
      ) {
        throw new SatsPathWasmError('invalid_wasm_url', 'SatsPath WASM response did not match the trusted asset')
      }
    }

    const contentType = response.headers?.get?.('content-type')
    if (contentType) {
      const mediaType = contentType.split(';', 1)[0].trim().toLowerCase()
      if (mediaType && mediaType !== 'application/wasm') {
        throw new SatsPathWasmError('invalid_wasm_bytes', 'SatsPath WASM response had an unexpected content type')
      }
    }

    const contentLength = response.headers?.get?.('content-length')
    if (contentLength) {
      const trimmed = contentLength.trim()
      if (/^\d+$/.test(trimmed) && Number(trimmed) > MAX_WASM_BYTES) {
        throw new SatsPathWasmError('invalid_wasm_bytes', 'SatsPath WASM response exceeded size limit')
      }
    }

    let bytes: ArrayBuffer
    try {
      bytes = await response.arrayBuffer()
    } catch {
      throw new SatsPathWasmError('fetch_failed', 'Failed to read SatsPath WASM bytes')
    }

    if (!hasValidWasmHeader(bytes)) {
      throw new SatsPathWasmError('invalid_wasm_bytes', 'SatsPath WASM bytes failed format validation')
    }

    return bytes
  }

  const loadPromise = load()
  // Prevent an unhandled rejection if timeout wins the race before abort settles.
  loadPromise.catch(() => {})

  try {
    return await Promise.race([loadPromise, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

const compileInIsolatedWorker = (bytes: ArrayBuffer, expectedOrigin: string): Promise<WebAssembly.Module> => {
  if (typeof Worker !== 'function') {
    return Promise.reject(new SatsPathWasmError('worker_unavailable', 'Web Workers are required to load SatsPath WASM'))
  }

  const requestId = nextRequestId()
  let worker: Worker
  try {
    worker = new Worker(SATSPATH_COMPILER_WORKER_URL, { name: 'satspath-wasm-compiler' })
  } catch {
    return Promise.reject(new SatsPathWasmError('worker_error', 'Failed to start SatsPath WASM compiler worker'))
  }

  return new Promise<WebAssembly.Module>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      worker.removeEventListener('message', onMessage)
      worker.removeEventListener('error', onError)
      worker.removeEventListener('messageerror', onMessageError)
      worker.terminate()
    }

    const settleReject = (error: SatsPathWasmError) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }

    const settleResolve = (module: WebAssembly.Module) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(module)
    }

    const onMessage = (event: MessageEvent<unknown>) => {
      if (settled) return
      if (event.origin && event.origin !== expectedOrigin) {
        settleReject(new SatsPathWasmError('invalid_worker_message', 'Rejected unexpected compiler worker origin'))
        return
      }

      const data = event.data
      if (!isPlainObject(data)) {
        settleReject(new SatsPathWasmError('invalid_worker_message', 'Rejected malformed compiler worker response'))
        return
      }

      if (data.protocol !== SATSPATH_WASM_PROTOCOL || data.requestId !== requestId) {
        settleReject(new SatsPathWasmError('invalid_worker_message', 'Rejected mismatched compiler worker response'))
        return
      }

      if (data.type === 'compiled') {
        if (!hasExactKeys(data, COMPILED_KEYS) || !(data.module instanceof WebAssembly.Module)) {
          settleReject(new SatsPathWasmError('invalid_worker_message', 'Compiler worker did not return a WASM module'))
          return
        }
        settleResolve(data.module)
        return
      }

      if (data.type === 'error' && hasExactKeys(data, ERROR_KEYS) && typeof data.code === 'string') {
        settleReject(new SatsPathWasmError('compile_failed', 'SatsPath WASM compilation failed in compiler worker'))
        return
      }

      settleReject(new SatsPathWasmError('invalid_worker_message', 'Rejected unexpected compiler worker message'))
    }

    const onError = () => {
      settleReject(new SatsPathWasmError('worker_error', 'SatsPath WASM compiler worker failed'))
    }

    const onMessageError = () => {
      settleReject(new SatsPathWasmError('worker_message_error', 'SatsPath WASM compiler worker message failed'))
    }

    worker.addEventListener('message', onMessage)
    worker.addEventListener('error', onError)
    worker.addEventListener('messageerror', onMessageError)

    timer = setTimeout(() => {
      settleReject(new SatsPathWasmError('compile_timeout', 'Timed out compiling SatsPath WASM module'))
    }, COMPILE_TIMEOUT_MS)

    try {
      worker.postMessage(
        {
          protocol: SATSPATH_WASM_PROTOCOL,
          type: 'compile',
          requestId,
          bytes,
        },
        [bytes],
      )
    } catch {
      settleReject(new SatsPathWasmError('worker_error', 'Failed to send WASM bytes to compiler worker'))
    }
  })
}

const compileBundledWasmWithRetry = async (trustedUrl: string, origin: string): Promise<WebAssembly.Module> => {
  let lastError: unknown
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      // Re-fetch on retry because the previous ArrayBuffer is transferred to the worker.
      const bytes = await fetchWasmBytes(trustedUrl, origin)
      return await compileInIsolatedWorker(bytes, origin)
    } catch (err) {
      lastError = err
      if (err instanceof SatsPathWasmError && NON_RETRYABLE_CODES.has(err.code)) {
        throw err
      }
      if (attempt < MAX_ATTEMPTS) {
        await wait(RETRY_DELAY_MS)
      }
    }
  }
  throw lastError
}

/**
 * Compiles the locally bundled `@satspath/wasm/signed-profile` binary inside the
 * dedicated `/satspath-compiler.js` Web Worker (the only origin path allowed
 * `'wasm-unsafe-eval'`), then instantiates the returned `WebAssembly.Module` on
 * the main window via `sdk.default({ module_or_path: module })`.
 *
 * Calls for the same SDK module object are deduplicated while in flight and
 * cached on success; failures clear the cache so callers can retry.
 */
export const initSatsPathWasm = async (sdk: SatsPathSignedProfileSdk): Promise<void> => {
  if (!sdk || typeof sdk !== 'object' || typeof sdk.default !== 'function') {
    throw new SatsPathWasmError('invalid_sdk', 'Invalid SatsPath SDK module')
  }

  const existing = initCache.get(sdk)
  if (existing) return existing

  const promise = (async () => {
    const { url, origin } = resolveTrustedWasmUrl(wasmUrl)
    const module = await compileBundledWasmWithRetry(url, origin)
    await sdk.default({ module_or_path: module })
  })().catch((err) => {
    initCache.delete(sdk)
    throw err
  })

  initCache.set(sdk, promise)
  return promise
}

// Concurrent aliases can share the download, but each worker needs its own
// transferable buffer. Never share DNS responses or cache a failed fetch.
const downloads = new Map<string, Promise<ArrayBuffer>>()
async function isolatedBytes(url: string, origin: string) {
  const pending = downloads.get(url) ?? fetchWasmBytes(url, origin).finally(() => downloads.delete(url))
  downloads.set(url, pending)
  return (await pending).slice(0)
}

// Display proofs never authorize payment. Only prepare invokes the wallet
// adapter, whose handoff must still pass the normal caller-side checks.
export async function isolatedVerification(
  operation: 'alias' | 'profile' | 'verifiedProfileBytes' | 'prepare',
  input: string,
): Promise<unknown> {
  const { url, origin } = resolveTrustedWasmUrl(wasmUrl)
  const bytes = await isolatedBytes(url, origin)
  const needsOperator = operation === 'prepare' && JSON.parse(input).rail === 'ark'
  const worker = new Worker(SATSPATH_COMPILER_WORKER_URL, { name: 'satspath-verifier-v1' })
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const options: RequestInit = {
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      signal: controller.signal,
      headers: { accept: 'application/dns-message' },
    }
    // Overlap the fixed, credential-free operator lookup with DNSSEC on a cold
    // connection. Only this worker may consume it, after requesting a pin check.
    const operatorInfo = needsOperator
      ? fetch('https://arkade.computer/v1/info', { ...options, headers: { accept: 'application/json' } })
          .then(async (response) => {
            if (
              !response.ok ||
              response.redirected ||
              response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json'
            )
              return null
            const body = await response.arrayBuffer()
            return body.byteLength <= 65535 ? body : null
          })
          .catch(() => null)
      : undefined
    return await new Promise((resolve, reject) => {
      const fail = () => reject(new SatsPathWasmError('worker_error', 'Verification unavailable'))
      timer = setTimeout(fail, 25000)
      worker.onerror = fail
      worker.onmessageerror = fail
      worker.onmessage = async ({ data }) => {
        if (data?.type === 'result') return resolve(data.value)
        if (data?.type === 'failure')
          return reject(Object.assign(new Error('Verification failed'), { code: data.code }))
        if (
          data?.type !== 'packet' ||
          operation === 'profile' ||
          operation === 'verifiedProfileBytes' ||
          !(data.packet instanceof Uint8Array) ||
          data.packet.length > 256 ||
          typeof data.google !== 'boolean'
        )
          return fail()
        let body: ArrayBuffer | null = null
        try {
          if (data.operator === true) {
            if (!operatorInfo) return fail()
            body = await operatorInfo
          } else {
            const request = data.google
              ? new Request('https://dns.google/dns-query?dns=' + base64urlnopad.encode(data.packet), options)
              : new Request('https://cloudflare-dns.com/dns-query', {
                  ...options,
                  method: 'POST',
                  body: data.packet,
                  headers: { accept: 'application/dns-message', 'content-type': 'application/dns-message' },
                })
            const response = await fetchWithDnsRelay(globalThis, request)
            if (response.ok && response.headers.get('content-type') === 'application/dns-message')
              body = await response.arrayBuffer()
          }
        } catch {
          /* The SDK rejects missing responses. */
        }
        if (!controller.signal.aborted) worker.postMessage({ type: 'answer', id: data.id, body })
      }
      worker.postMessage({ operation, input, bytes }, [bytes])
    })
  } finally {
    clearTimeout(timer)
    controller.abort()
    worker.terminate()
  }
}
