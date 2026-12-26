import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockState = vi.hoisted(() => ({
  wasmUrl: '/assets/satspath_wasm_bg-abc123.wasm',
}))

vi.mock('@satspath-wasm-bg?url', () => ({
  get default() {
    return mockState.wasmUrl
  },
}))

const VALID_WASM_BYTES = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
const WORKER_SCRIPT = readFileSync(resolve(process.cwd(), 'public/satspath-compiler.js'), 'utf8')
const PROTOCOL = 'satspath-wasm-compiler-v1'

const makeWasmBuffer = (): ArrayBuffer => VALID_WASM_BYTES.slice().buffer

const makeWasmResponse = (bytes: ArrayBuffer = makeWasmBuffer(), init?: ResponseInit): Response =>
  new Response(bytes, {
    status: 200,
    headers: { 'content-type': 'application/wasm' },
    ...init,
  })

type Listener = (event: unknown) => void

class FakeWorker {
  static instances: FakeWorker[] = []
  static handler: (worker: FakeWorker, message: unknown, transfer?: Transferable[]) => void = () => {}

  readonly url: string | URL
  readonly options?: WorkerOptions
  terminated = false
  postedMessages: { message: unknown; transfer?: Transferable[] }[] = []
  onmessage: Listener | null = null
  onerror: Listener | null = null
  onmessageerror: Listener | null = null
  private readonly listeners = new Map<string, Set<Listener>>()

  constructor(url: string | URL, options?: WorkerOptions) {
    this.url = url
    this.options = options
    FakeWorker.instances.push(this)
  }

  addEventListener(type: string, listener: Listener): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener)
  }

  postMessage(message: unknown, transfer?: Transferable[]): void {
    this.postedMessages.push({ message, transfer })
    FakeWorker.handler(this, message, transfer)
  }

  terminate(): void {
    this.terminated = true
  }

  emit(type: string, event: unknown): void {
    const handler =
      type === 'message'
        ? this.onmessage
        : type === 'error'
          ? this.onerror
          : type === 'messageerror'
            ? this.onmessageerror
            : null
    handler?.(event)
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event)
    }
  }
}

const emitCompiled = (worker: FakeWorker, message: unknown): void => {
  const { requestId, bytes } = message as { requestId: string; bytes: ArrayBuffer }
  // Compile synchronously so advancing fake timers cannot outrun the worker reply.
  const module = new WebAssembly.Module(bytes)
  worker.emit('message', {
    origin: '',
    data: { protocol: PROTOCOL, type: 'compiled', requestId, module },
  })
}

const makeSdk = () =>
  ({
    default: vi.fn(async () => ({})),
  }) as unknown as typeof import('@satspath/wasm/signed-profile') & { default: ReturnType<typeof vi.fn> }

const loadLoader = async () => import('../../lib/satspathWasm')

const loadWorkerHarness = () => {
  const listeners = new Map<string, Set<Listener>>()
  const posted: unknown[] = []
  let closed = false

  const fakeSelf = {
    location: { origin: window.location.origin },
    addEventListener: (type: string, listener: Listener) => {
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(listener)
    },
    postMessage: (message: unknown) => {
      posted.push(message)
    },
    close: () => {
      closed = true
    },
  }

  // Evaluate the static worker script directly in the test realm so ArrayBuffer
  // and WebAssembly.Module instances match the worker's realm checks.
  // eslint-disable-next-line no-new-func
  new Function('self', 'WebAssembly', WORKER_SCRIPT)(fakeSelf, WebAssembly)

  return {
    posted,
    isClosed: () => closed,
    dispatch: (type: string, event: unknown) => {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener(event)
      }
    },
  }
}

describe('initSatsPathWasm', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    mockState.wasmUrl = '/assets/satspath_wasm_bg-abc123.wasm'
    FakeWorker.instances = []
    FakeWorker.handler = () => {}
    vi.stubGlobal('Worker', FakeWorker as unknown as typeof Worker)
    vi.stubGlobal('fetch', vi.fn())
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('compiles bundled WASM in the isolated worker, instantiates on window, and caches per SDK', async () => {
    const fetchMock = vi.mocked(fetch).mockResolvedValue(makeWasmResponse())
    FakeWorker.handler = emitCompiled

    const { initSatsPathWasm, SATSPATH_COMPILER_WORKER_URL } = await loadLoader()
    const sdk = makeSdk()

    const first = initSatsPathWasm(sdk)
    const second = initSatsPathWasm(sdk)
    await Promise.all([first, second])

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(
      `${window.location.origin}/assets/satspath_wasm_bg-abc123.wasm`,
      expect.objectContaining({
        credentials: 'same-origin',
        redirect: 'error',
      }),
    )
    expect(FakeWorker.instances).toHaveLength(1)
    expect(FakeWorker.instances[0].url).toBe(SATSPATH_COMPILER_WORKER_URL)
    expect(FakeWorker.instances[0].terminated).toBe(true)
    expect(FakeWorker.instances[0].postedMessages[0].transfer).toHaveLength(1)

    expect(sdk.default).toHaveBeenCalledTimes(1)
    const arg = sdk.default.mock.calls[0][0] as { module_or_path: unknown }
    expect(arg.module_or_path).toBeInstanceOf(WebAssembly.Module)
  })

  it('retries once after a transient worker failure and succeeds on the second attempt', async () => {
    const fetchMock = vi.mocked(fetch).mockImplementation(async () => makeWasmResponse())
    let callCount = 0
    FakeWorker.handler = (worker, message) => {
      callCount += 1
      if (callCount === 1) {
        worker.emit('error', new Event('error'))
        return
      }
      emitCompiled(worker, message)
    }

    const { initSatsPathWasm } = await loadLoader()
    const sdk = makeSdk()
    const promise = initSatsPathWasm(sdk)
    await Promise.all([promise, vi.runAllTimersAsync()])

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(FakeWorker.instances).toHaveLength(2)
    expect(FakeWorker.instances[0].terminated).toBe(true)
    expect(FakeWorker.instances[1].terminated).toBe(true)
    expect(sdk.default).toHaveBeenCalledTimes(1)
  })

  it('clears the cache after repeated failures so a later call can retry', async () => {
    vi.mocked(fetch).mockImplementation(async () => makeWasmResponse())
    let attempts = 0
    FakeWorker.handler = (worker, message) => {
      attempts += 1
      if (attempts <= 2) {
        const req = message as { requestId: string }
        worker.emit('message', {
          origin: '',
          data: { protocol: PROTOCOL, type: 'error', requestId: req.requestId, code: 'compile_failed' },
        })
        return
      }
      emitCompiled(worker, message)
    }

    const { initSatsPathWasm } = await loadLoader()
    const sdk = makeSdk()

    const failing = initSatsPathWasm(sdk)
    const failureExpectation = expect(failing).rejects.toMatchObject({ code: 'compile_failed' })
    await vi.runAllTimersAsync()
    await failureExpectation

    expect(FakeWorker.instances).toHaveLength(2)
    expect(FakeWorker.instances.every((w) => w.terminated)).toBe(true)

    await initSatsPathWasm(sdk)
    expect(FakeWorker.instances).toHaveLength(3)
    expect(sdk.default).toHaveBeenCalledTimes(1)
  })

  it('times out and terminates a hung compiler worker', async () => {
    vi.mocked(fetch).mockImplementation(async () => makeWasmResponse())

    const { initSatsPathWasm } = await loadLoader()
    const sdk = makeSdk()
    const promise = initSatsPathWasm(sdk)
    const expectation = expect(promise).rejects.toMatchObject({ code: 'compile_timeout' })

    await vi.runAllTimersAsync()
    await expectation

    expect(FakeWorker.instances).toHaveLength(2)
    expect(FakeWorker.instances.every((w) => w.terminated)).toBe(true)
    expect(sdk.default).not.toHaveBeenCalled()
  })

  it('rejects untrusted WASM URLs without fetching or starting a worker', async () => {
    const fetchMock = vi.mocked(fetch)
    const badUrls = [
      'data:application/wasm;base64,AGFzbQEAAAA=',
      'blob:https://example.com/1234',
      'https://evil.example/satspath_wasm_bg.wasm',
      '//evil.example/satspath_wasm_bg.wasm',
      '/assets/not-a-wasm.js',
    ]

    for (const badUrl of badUrls) {
      vi.resetModules()
      mockState.wasmUrl = badUrl
      const { initSatsPathWasm } = await loadLoader()
      await expect(initSatsPathWasm(makeSdk())).rejects.toMatchObject({ code: 'invalid_wasm_url' })
    }

    expect(fetchMock).not.toHaveBeenCalled()
    expect(FakeWorker.instances).toHaveLength(0)
  })

  it('rejects non-wasm content type and invalid binary header bytes without starting a worker', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    )
    const { initSatsPathWasm } = await loadLoader()
    await expect(initSatsPathWasm(makeSdk())).rejects.toMatchObject({ code: 'invalid_wasm_bytes' })

    vi.mocked(fetch).mockResolvedValueOnce(
      makeWasmResponse(new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]).buffer),
    )
    await expect(initSatsPathWasm(makeSdk())).rejects.toMatchObject({ code: 'invalid_wasm_bytes' })

    expect(FakeWorker.instances).toHaveLength(0)
  })

  it('rejects invalid worker responses including mismatched ids, extra fields, and non-module payloads', async () => {
    vi.mocked(fetch).mockImplementation(async () => makeWasmResponse())
    FakeWorker.handler = (worker, message) => {
      const req = message as { requestId: string }
      const attempt = FakeWorker.instances.length
      if (attempt === 1) {
        worker.emit('message', {
          origin: '',
          data: { protocol: PROTOCOL, type: 'compiled', requestId: 'wrong-id', module: {} },
        })
        return
      }
      worker.emit('message', {
        origin: '',
        data: { protocol: PROTOCOL, type: 'compiled', requestId: req.requestId, module: {}, extra: true },
      })
    }

    const { initSatsPathWasm } = await loadLoader()
    const sdk = makeSdk()
    const promise = initSatsPathWasm(sdk)
    const expectation = expect(promise).rejects.toMatchObject({ code: 'invalid_worker_message' })
    await vi.runAllTimersAsync()
    await expectation

    expect(FakeWorker.instances.every((w) => w.terminated)).toBe(true)
    expect(sdk.default).not.toHaveBeenCalled()
  })

  it('rejects invalid SDK objects before fetching', async () => {
    const fetchMock = vi.mocked(fetch)
    const { initSatsPathWasm } = await loadLoader()
    await expect(initSatsPathWasm({} as typeof import('@satspath/wasm/signed-profile'))).rejects.toMatchObject({
      code: 'invalid_sdk',
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('public/satspath-compiler.js', () => {
  it('compiles a valid WASM ArrayBuffer once and closes itself', async () => {
    const harness = loadWorkerHarness()
    harness.dispatch('message', {
      origin: '',
      data: { protocol: PROTOCOL, type: 'compile', requestId: 'req-1', bytes: makeWasmBuffer() },
    })

    await vi.waitFor(() => {
      expect(harness.posted).toHaveLength(1)
    })

    const reply = harness.posted[0] as { protocol: string; type: string; requestId: string; module: unknown }
    expect(reply.protocol).toBe(PROTOCOL)
    expect(reply.type).toBe('compiled')
    expect(reply.requestId).toBe('req-1')
    expect(reply.module).toBeInstanceOf(WebAssembly.Module)
    expect(harness.isClosed()).toBe(true)

    // Subsequent messages after completion are ignored.
    harness.dispatch('message', {
      origin: '',
      data: { protocol: PROTOCOL, type: 'compile', requestId: 'req-2', bytes: makeWasmBuffer() },
    })
    expect(harness.posted).toHaveLength(1)
  })

  it('rejects malformed messages and invalid bytes without compiling', () => {
    const harness = loadWorkerHarness()

    harness.dispatch('message', { origin: '', data: 'not-an-object' })
    harness.dispatch('message', {
      origin: '',
      data: { protocol: PROTOCOL, type: 'compile', requestId: 'req-bad-extra', bytes: makeWasmBuffer(), extra: 1 },
    })
    harness.dispatch('message', {
      origin: '',
      data: { protocol: 'wrong-protocol', type: 'compile', requestId: 'req-bad-proto', bytes: makeWasmBuffer() },
    })
    harness.dispatch('message', {
      origin: '',
      data: { protocol: PROTOCOL, type: 'compile', requestId: 'req-bad-type', bytes: 'https://evil.example/a.wasm' },
    })
    harness.dispatch('message', {
      origin: '',
      data: {
        protocol: PROTOCOL,
        type: 'compile',
        requestId: 'req-bad-magic',
        bytes: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer,
      },
    })

    expect(harness.posted).toEqual([
      { protocol: PROTOCOL, type: 'error', requestId: null, code: 'invalid_message' },
      { protocol: PROTOCOL, type: 'error', requestId: 'req-bad-extra', code: 'invalid_message' },
      { protocol: PROTOCOL, type: 'error', requestId: 'req-bad-proto', code: 'invalid_message' },
      { protocol: PROTOCOL, type: 'error', requestId: 'req-bad-type', code: 'invalid_bytes' },
      { protocol: PROTOCOL, type: 'error', requestId: 'req-bad-magic', code: 'invalid_bytes' },
    ])
    expect(harness.isClosed()).toBe(false)
  })
})

describe('isolatedVerification verifiedProfileBytes', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    mockState.wasmUrl = '/assets/satspath_wasm_bg-abc123.wasm'
    FakeWorker.instances = []
    FakeWorker.handler = () => {}
    vi.stubGlobal('Worker', FakeWorker as unknown as typeof Worker)
    vi.stubGlobal('fetch', vi.fn())
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('returns canonical bytes from the worker without fetching operator info', async () => {
    const expected = new Uint8Array([1, 2, 3, 4])
    const fetchMock = vi.mocked(fetch).mockResolvedValueOnce(makeWasmResponse())
    FakeWorker.handler = (worker, message) => {
      const req = message as { operation: string; input: string }
      expect(req.operation).toBe('verifiedProfileBytes')
      expect(req.input).toBe('{"profile":{},"signature":"ab"}')
      worker.emit('message', { origin: '', data: { type: 'result', value: expected } })
    }

    const { isolatedVerification } = await loadLoader()
    const result = await isolatedVerification('verifiedProfileBytes', '{"profile":{},"signature":"ab"}')
    expect(result).toEqual(expected)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(FakeWorker.instances[0].terminated).toBe(true)
  })

  it('denies all packet forwarding for verifiedProfileBytes', async () => {
    const fetchMock = vi.mocked(fetch).mockResolvedValueOnce(makeWasmResponse())
    FakeWorker.handler = (worker) => {
      worker.emit('message', {
        origin: '',
        data: { type: 'packet', id: 1, operator: false, google: true, packet: new Uint8Array([1, 2]) },
      })
    }

    const { isolatedVerification } = await loadLoader()
    await expect(isolatedVerification('verifiedProfileBytes', '{}')).rejects.toMatchObject({ code: 'worker_error' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(FakeWorker.instances[0].terminated).toBe(true)
  })

  it('propagates worker failure for verifiedProfileBytes', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(makeWasmResponse())
    FakeWorker.handler = (worker) => {
      worker.emit('message', { origin: '', data: { type: 'failure', code: 'worker_error' } })
    }

    const { isolatedVerification } = await loadLoader()
    await expect(isolatedVerification('verifiedProfileBytes', '{}')).rejects.toThrow('Verification failed')
    expect(FakeWorker.instances[0].terminated).toBe(true)
  })
})

describe('src/satspathVerifier.worker.ts', () => {
  afterEach(() => {
    vi.resetModules()
    vi.unstubAllGlobals()
    vi.doUnmock('@satspath/wasm/signed-profile')
    vi.doUnmock('@satspath/wasm/wallet')
  })

  it('resolves the consolidated and legacy Ark names only on hosted domains', async () => {
    const bytes = makeWasmBuffer()
    const digest = await crypto.subtle.digest('SHA-256', bytes)
    vi.stubGlobal(
      '__VERIFIER_SHA256__',
      Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join(''),
    )
    const post = vi.fn()
    const lookup = vi.fn().mockResolvedValue('record')
    vi.stubGlobal('postMessage', post)
    vi.doMock('@satspath/wasm/signed-profile', () => ({
      initSync: vi.fn(),
      Bip353Resolver: class {
        resolve_alias_async = lookup
        free = vi.fn()
      },
    }))
    vi.doMock('@satspath/wasm/wallet', () => ({ createWalletAdapter: vi.fn() }))
    const allowed = [
      'daemon.ark.satspath.com',
      'ark.daemon.satspath.com',
      'ark.satspath.com',
      'daemon.satspath.com',
      'satspath.com',
    ]
    for (const domain of [
      ...allowed,
      'daemon.ark.satspath.com.example',
      'daemon.ark.daemon.satspath.com',
      'example.com',
    ]) {
      vi.resetModules()
      lookup.mockClear()
      const input = 'alice@' + domain
      await import('../../satspathVerifier.worker')
      await (self as unknown as { onmessage: (ev: { data: unknown }) => Promise<void> }).onmessage({
        data: { bytes: bytes.slice(0), operation: 'alias', input },
      })
      if (allowed.includes(domain)) {
        expect(lookup).toHaveBeenCalledWith(input)
        expect(post).toHaveBeenLastCalledWith({ type: 'result', value: 'record' })
      } else {
        expect(lookup).not.toHaveBeenCalled()
        expect(post).toHaveBeenLastCalledWith({ type: 'failure', code: 'worker_error' })
      }
    }
  })

  it('returns canonical_profile_json only after verify_signed_profile returns true', async () => {
    const initSync = vi.fn()
    const verifySignedProfile = vi.fn()
    const canonicalProfileJson = vi.fn()
    const posted: unknown[] = []
    const wasmBytes = makeWasmBuffer()
    const digest = await crypto.subtle.digest('SHA-256', wasmBytes)
    const digestHex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')

    vi.stubGlobal('__VERIFIER_SHA256__', digestHex)
    vi.stubGlobal('postMessage', (msg: unknown) => {
      posted.push(msg)
    })
    vi.doMock('@satspath/wasm/signed-profile', () => ({
      initSync,
      Bip353Resolver: class {},
      verify_signed_profile: verifySignedProfile,
      canonical_profile_json: canonicalProfileJson,
    }))
    vi.doMock('@satspath/wasm/wallet', () => ({
      createWalletAdapter: vi.fn(),
    }))

    const runWorker = async (input: string) => {
      vi.resetModules()
      posted.length = 0
      await import('../../satspathVerifier.worker')
      await (self as unknown as { onmessage: (ev: { data: unknown }) => Promise<void> }).onmessage({
        data: { bytes: wasmBytes.slice(0), operation: 'verifiedProfileBytes', input },
      })
      return [...posted]
    }

    // Valid signature returns canonical bytes.
    const expectedBytes = new Uint8Array([123, 125])
    verifySignedProfile.mockReturnValueOnce(true)
    canonicalProfileJson.mockReturnValueOnce(expectedBytes)
    const okMessages = await runWorker('{"profile":{"a":1},"signature":"00"}')
    expect(verifySignedProfile).toHaveBeenCalledWith('{"profile":{"a":1},"signature":"00"}')
    expect(canonicalProfileJson).toHaveBeenCalledWith('{"a":1}')
    expect(okMessages).toEqual([{ type: 'result', value: expectedBytes }])

    // False verification fails before calling canonical_profile_json.
    canonicalProfileJson.mockClear()
    verifySignedProfile.mockReturnValueOnce(false)
    const failMessages = await runWorker('{"profile":{"a":1},"signature":"00"}')
    expect(canonicalProfileJson).not.toHaveBeenCalled()
    expect(failMessages).toEqual([{ type: 'failure', code: 'worker_error' }])

    // Missing profile key fails even if verify_signed_profile returns true.
    canonicalProfileJson.mockClear()
    verifySignedProfile.mockReturnValueOnce(true)
    const missingProfileMessages = await runWorker('{"signature":"00"}')
    expect(canonicalProfileJson).not.toHaveBeenCalled()
    expect(missingProfileMessages).toEqual([{ type: 'failure', code: 'worker_error' }])
  })
})
