import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ALIAS_CLAIM_ENDPOINT,
  clearLocalPublicKeys,
  getLocalPublicKeysStorageKey,
  isCanonicalAliasName,
  isCanonicalClaimDomain,
  PREVIEW_CLAIM_DOMAIN,
  readLocalPublicKeys,
  readTesterCodeFile,
  resolveClaimHost,
  saveLocalPublicKeys,
  submitAliasClaim,
  submitAliasClaimWithDeps,
  validateCompressedPubkey,
} from '../../lib/aliasClaim'
import { operatorPin, pilotArkAddress, pilotBitcoinAddress, pilotLnurl } from '../fixtures/satspath'
import lightning from '../fixtures/sdk-signed-lightning.json'

const IDENTITY_PUBKEY = lightning.signed.profile.identity_pubkey
const RECEIVER_PUBKEY = lightning.receiver
const OPERATOR_PUBKEY = operatorPin

const LIVE_LOCATION = { protocol: 'https:', hostname: 'wallet.example.com' }

const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })

describe('aliasClaim validation', () => {
  it('accepts canonical lowercase alias labels and rejects ambiguous inputs', () => {
    expect(isCanonicalAliasName('a')).toBe(true)
    expect(isCanonicalAliasName('alice')).toBe(true)
    expect(isCanonicalAliasName('alice-123')).toBe(true)
    expect(isCanonicalAliasName('0'.repeat(63))).toBe(true)

    for (const invalid of [
      '',
      'a'.repeat(64),
      'Alice',
      ' alice',
      'alice ',
      '-alice',
      'alice-',
      'alice.bob',
      'alice_bob',
      'alice+bob',
      'alice@example.com',
      'alice bob',
      'álice',
      123,
      null,
      undefined,
    ]) {
      expect(isCanonicalAliasName(invalid)).toBe(false)
    }
  })

  it('validates canonical DNS domains and resolves live vs preview hosts', () => {
    expect(isCanonicalClaimDomain('example.com')).toBe(true)
    expect(isCanonicalClaimDomain('daemon.satspath.com')).toBe(true)
    expect(isCanonicalClaimDomain('sub-1.wallet.example.org')).toBe(true)

    for (const invalid of [
      '',
      'localhost',
      'app.localhost',
      '127.0.0.1',
      '192.168.1.10',
      '[::1]',
      '::1',
      'EXAMPLE.COM',
      '.example.com',
      'example.com.',
      'example.123',
      'bad_host.com',
      `${'a'.repeat(250)}.com`,
    ]) {
      expect(isCanonicalClaimDomain(invalid)).toBe(false)
    }

    expect(resolveClaimHost(LIVE_LOCATION)).toEqual({ mode: 'live', domain: 'wallet.example.com' })
    expect(resolveClaimHost({ protocol: 'http:', hostname: 'wallet.example.com' })).toEqual({
      mode: 'preview',
      previewDomain: PREVIEW_CLAIM_DOMAIN,
    })
    expect(resolveClaimHost({ protocol: 'https:', hostname: 'localhost' })).toEqual({
      mode: 'preview',
      previewDomain: PREVIEW_CLAIM_DOMAIN,
    })
    expect(resolveClaimHost({ protocol: 'https:', hostname: '127.0.0.1' })).toEqual({
      mode: 'preview',
      previewDomain: PREVIEW_CLAIM_DOMAIN,
    })
  })
})

const originalLocation = window.location

describe('submitAliasClaim', () => {
  beforeEach(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
  })

  it('requires exact Arkade publication and rejects name-only success in the authenticated pilot', async () => {
    const domain = 'daemon.satspath.com'
    const location = { protocol: 'https:', hostname: domain, origin: 'https://' + domain, port: '' }
    const testerCode = Array.from(crypto.getRandomValues(new Uint8Array(24)), (v) =>
      v.toString(16).padStart(2, '0'),
    ).join('')
    const claim = {
      name: 'alice',
      testerCode,
      arkAddress: pilotArkAddress,
      onchainAddress: pilotBitcoinAddress,
      lnurl: pilotLnurl,
    }
    const receipt = { status: 'registered', alias: 'alice@' + domain }
    for (const extra of [
      {},
      { arkAddress: pilotArkAddress, published: false },
      { arkAddress: 'different', published: true },
    ]) {
      const result = await submitAliasClaimWithDeps(claim, {
        location,
        fetchImpl: async () => jsonResponse({ ...receipt, ...extra }),
      })
      expect(result).toEqual({ ok: false, code: 'publication_incomplete' })
    }
    const fetchImpl = vi.fn<typeof fetch>()
    for (const override of [
      { lnurl: undefined },
      { onchainAddress: undefined },
      { testerCode: undefined, founderCode: crypto.randomUUID(), lnurl: undefined },
    ]) {
      expect(await submitAliasClaimWithDeps({ ...claim, ...override }, { location, fetchImpl })).toEqual({
        ok: false,
        code: 'bad_request',
      })
    }
    for (const arkAddress of ['t' + pilotArkAddress, undefined, '']) {
      expect((await submitAliasClaimWithDeps({ ...claim, arkAddress }, { location, fetchImpl })).ok).toBe(false)
    }
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('never sends a tester credential to another origin or a nonstandard port', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    const testerCode = Array.from(crypto.getRandomValues(new Uint8Array(24)), (v) =>
      v.toString(16).padStart(2, '0'),
    ).join('')
    const host = {
      protocol: 'https:',
      hostname: 'daemon.satspath.com',
      port: '',
      origin: 'https://daemon.satspath.com',
    }
    for (const location of [
      LIVE_LOCATION,
      { ...host, origin: '' },
      { ...host, port: '8443' },
      { ...host, protocol: 'http:' },
    ]) {
      const result = await submitAliasClaimWithDeps({ name: 'alice', testerCode }, { location, fetchImpl })
      expect(result.ok).toBe(false)
    }
    expect(fetchImpl).not.toHaveBeenCalled()
    const file = (value: string, name = 'daemon-wallet-tester') =>
      Object.assign(new File([value], name), { text: async () => value })
    for (const suffix of ['', '\n', '\r\n'])
      expect((await readTesterCodeFile(file(testerCode + suffix))) === testerCode).toBe(true)
    for (const bad of [file(''), file('x'.repeat(48)), file(testerCode, 'another-file'), file(testerCode + '000')]) {
      expect(await readTesterCodeFile(bad)).toBeNull()
    }
  })

  it('derives production host exclusively from window.location and ignores injected location properties', async () => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        ...originalLocation,
        protocol: 'https:',
        hostname: 'wallet.example.com',
        origin: 'https://wallet.example.com',
      },
    })
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ status: 'registered', alias: 'alice@wallet.example.com' }, 200))
    vi.stubGlobal('fetch', fetchMock)

    const result = await submitAliasClaim({
      name: 'alice',
      location: { protocol: 'http:', hostname: 'spoofed.invalid' },
    } as Parameters<typeof submitAliasClaim>[0])

    expect(result).toEqual({ ok: true, status: 'registered', alias: 'alice@wallet.example.com' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
      name: 'alice',
      domain: 'wallet.example.com',
    })
  })

  it('posts exact { name, domain } same-origin and succeeds only on exact registered JSON', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ status: 'registered', alias: 'alice@wallet.example.com' }, 200))

    const result = await submitAliasClaimWithDeps({ name: 'alice' }, { location: LIVE_LOCATION, fetchImpl: fetchMock })

    expect(result).toEqual({ ok: true, status: 'registered', alias: 'alice@wallet.example.com' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe(ALIAS_CLAIM_ENDPOINT)
    expect(init?.method).toBe('POST')
    expect(init?.credentials).toBe('same-origin')
    expect(init?.redirect).toBe('error')
    expect(init?.headers).toEqual({ 'content-type': 'application/json' })
    expect(JSON.parse(String(init?.body))).toEqual({ name: 'alice', domain: 'wallet.example.com' })
    expect(Object.keys(JSON.parse(String(init?.body)))).toEqual(['name', 'domain'])
  })

  it('blocks preview hosts and invalid names without issuing network requests', async () => {
    const fetchMock = vi.fn<typeof fetch>()

    expect(
      await submitAliasClaimWithDeps(
        { name: 'alice' },
        { location: { protocol: 'http:', hostname: 'localhost' }, fetchImpl: fetchMock },
      ),
    ).toEqual({ ok: false, code: 'preview_host' })

    expect(
      await submitAliasClaimWithDeps({ name: 'Alice!' }, { location: LIVE_LOCATION, fetchImpl: fetchMock }),
    ).toEqual({ ok: false, code: 'invalid_name' })

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects mismatched alias, wrong status, non-JSON, redirects, and malformed bodies', async () => {
    const cases = [
      jsonResponse({ status: 'registered', alias: 'other@wallet.example.com' }, 200),
      jsonResponse({ status: 'registered', alias: 'Alice@wallet.example.com' }, 200),
      jsonResponse({ status: 'pending', alias: 'alice@wallet.example.com' }, 200),
      jsonResponse(['registered'], 200),
      new Response('<html>ok</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
      new Response('{not json', { status: 200, headers: { 'content-type': 'application/json' } }),
    ]

    for (const response of cases) {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(response)
      const result = await submitAliasClaimWithDeps(
        { name: 'alice' },
        { location: LIVE_LOCATION, fetchImpl: fetchMock },
      )
      expect(result).toEqual({ ok: false, code: 'invalid_response' })
    }

    const redirected = jsonResponse({ status: 'registered', alias: 'alice@wallet.example.com' }, 200)
    Object.defineProperty(redirected, 'redirected', { value: true })
    const redirectFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(redirected)
    expect(
      await submitAliasClaimWithDeps({ name: 'alice' }, { location: LIVE_LOCATION, fetchImpl: redirectFetch }),
    ).toEqual({
      ok: false,
      code: 'request_failed',
    })
  })

  it('maps HTTP errors to neutral codes without reading raw response bodies', async () => {
    const expected: [number, string][] = [
      [400, 'bad_request'],
      [401, 'unauthorized'],
      [403, 'forbidden'],
      [429, 'rate_limited'],
      [409, 'conflict'],
      [404, 'unavailable'],
      [405, 'unavailable'],
      [502, 'unavailable'],
      [503, 'unavailable'],
      [504, 'unavailable'],
      [500, 'request_failed'],
    ]

    for (const [status, code] of expected) {
      const response = jsonResponse({ error: 'INTERNAL_SECRET_TRACE' }, status)
      const jsonSpy = vi.spyOn(response, 'json')
      const textSpy = vi.spyOn(response, 'text')
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(response)

      const result = await submitAliasClaimWithDeps(
        { name: 'alice' },
        { location: LIVE_LOCATION, fetchImpl: fetchMock },
      )
      expect(result).toEqual({ ok: false, code })
      expect(jsonSpy).not.toHaveBeenCalled()
      expect(textSpy).not.toHaveBeenCalled()
    }
  })

  it('handles offline state, network failures, timeouts, and caller aborts', async () => {
    const fetchMock = vi.fn<typeof fetch>()
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false })
    expect(
      await submitAliasClaimWithDeps({ name: 'alice' }, { location: LIVE_LOCATION, fetchImpl: fetchMock }),
    ).toEqual({
      ok: false,
      code: 'offline',
    })
    expect(fetchMock).not.toHaveBeenCalled()

    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    expect(
      await submitAliasClaimWithDeps({ name: 'alice' }, { location: LIVE_LOCATION, fetchImpl: fetchMock }),
    ).toEqual({
      ok: false,
      code: 'unavailable',
    })

    vi.useFakeTimers()
    const hangingFetch = vi.fn<typeof fetch>(() => new Promise<Response>(() => undefined))
    const timeoutPromise = submitAliasClaimWithDeps(
      { name: 'alice', timeoutMs: 500 },
      { location: LIVE_LOCATION, fetchImpl: hangingFetch },
    )
    await vi.advanceTimersByTimeAsync(500)
    expect(await timeoutPromise).toEqual({ ok: false, code: 'timeout' })

    const controller = new AbortController()
    const abortableFetch = vi.fn<typeof fetch>(() => new Promise<Response>(() => undefined))
    const abortedPromise = submitAliasClaimWithDeps(
      { name: 'alice', signal: controller.signal },
      { location: LIVE_LOCATION, fetchImpl: abortableFetch },
    )
    controller.abort()
    expect(await abortedPromise).toEqual({ ok: false, code: 'aborted' })
  })

  it('skips fetch when pre-aborted, cancels pending response body reads, and cleans up handlers', async () => {
    const preAborted = new AbortController()
    preAborted.abort()
    const fetchMock = vi.fn<typeof fetch>()
    expect(
      await submitAliasClaimWithDeps(
        { name: 'alice', signal: preAborted.signal },
        { location: LIVE_LOCATION, fetchImpl: fetchMock },
      ),
    ).toEqual({ ok: false, code: 'aborted' })
    expect(fetchMock).not.toHaveBeenCalled()

    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
    const controller = new AbortController()
    const removeListenerSpy = vi.spyOn(controller.signal, 'removeEventListener')
    let markJsonStarted!: () => void
    const jsonStarted = new Promise<void>((resolve) => {
      markJsonStarted = resolve
    })
    let rejectLateBody!: (reason: Error) => void
    const lateBodyPromise = new Promise<unknown>((_, reject) => {
      rejectLateBody = reject
    })
    const hangingBodyResponse = new Response(null, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
    const jsonSpy = vi.spyOn(hangingBodyResponse, 'json').mockImplementationOnce(() => {
      markJsonStarted()
      return lateBodyPromise
    })
    const bodyFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(hangingBodyResponse)

    const resultPromise = submitAliasClaimWithDeps(
      { name: 'alice', signal: controller.signal },
      { location: LIVE_LOCATION, fetchImpl: bodyFetch },
    )

    await jsonStarted
    controller.abort()
    expect(jsonSpy).toHaveBeenCalledTimes(1)
    expect(await resultPromise).toEqual({ ok: false, code: 'aborted' })
    expect(clearTimeoutSpy).toHaveBeenCalled()
    expect(removeListenerSpy).toHaveBeenCalledWith('abort', expect.any(Function))

    // Rejecting after abort must not trigger an unhandled rejection.
    rejectLateBody(new Error('late body failure'))
    await Promise.resolve()
  })
})

describe('validateCompressedPubkey and scoped local storage', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('accepts valid compressed secp256k1 points and rejects invalid or secret inputs', () => {
    expect(validateCompressedPubkey(IDENTITY_PUBKEY)).toEqual({ ok: true, value: IDENTITY_PUBKEY })
    expect(validateCompressedPubkey(`  ${RECEIVER_PUBKEY.toUpperCase()}  `)).toEqual({
      ok: true,
      value: RECEIVER_PUBKEY,
    })
    expect(validateCompressedPubkey(OPERATOR_PUBKEY)).toEqual({ ok: true, value: OPERATOR_PUBKEY })

    for (const invalid of [
      '',
      'a'.repeat(64), // 32-byte hex (private key or x-only)
      'nsec1example',
      'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
      `0x${IDENTITY_PUBKEY}`,
      `04${'1'.repeat(128)}`, // uncompressed
      `02${'0'.repeat(64)}`, // x = 0 => y^2 = 7, non-residue mod p on secp256k1
      `02${'f'.repeat(64)}`, // x >= p
      `02${'g'.repeat(64)}`, // non-hex
      null,
      undefined,
    ]) {
      expect(validateCompressedPubkey(invalid)).toEqual({ ok: false })
    }
  })

  it('persists valid public keys scoped strictly by walletId and network', () => {
    const scopeA = { walletId: IDENTITY_PUBKEY, network: 'bitcoin' }
    const scopeB = { walletId: RECEIVER_PUBKEY, network: 'bitcoin' }
    const scopeRegtest = { walletId: IDENTITY_PUBKEY, network: 'regtest' }

    const saved = saveLocalPublicKeys(scopeA, {
      identityPubkey: IDENTITY_PUBKEY,
      lightningReceiverPubkey: RECEIVER_PUBKEY,
      arkadeOperatorPubkey: OPERATOR_PUBKEY,
    })
    expect(saved.ok).toBe(true)
    expect(readLocalPublicKeys(scopeA)).toEqual({
      ok: true,
      keys: expect.objectContaining({
        identityPubkey: IDENTITY_PUBKEY,
        lightningReceiverPubkey: RECEIVER_PUBKEY,
        arkadeOperatorPubkey: OPERATOR_PUBKEY,
      }),
    })
    expect(readLocalPublicKeys(scopeB)).toEqual({ ok: true, keys: {} })
    expect(readLocalPublicKeys(scopeRegtest)).toEqual({ ok: true, keys: {} })

    // Rejects invalid key without overwriting existing valid data.
    expect(saveLocalPublicKeys(scopeA, { identityPubkey: `02${'0'.repeat(64)}` })).toEqual({
      ok: false,
      code: 'invalid_key',
      field: 'identityPubkey',
    })
    const afterInvalid = readLocalPublicKeys(scopeA)
    expect(afterInvalid.ok).toBe(true)
    if (afterInvalid.ok) {
      expect(afterInvalid.keys.identityPubkey).toBe(IDENTITY_PUBKEY)
    }

    // Removing all keys deletes the storage record.
    expect(saveLocalPublicKeys(scopeA, { identityPubkey: '' })).toEqual({ ok: true, keys: {} })
    const storageKey = getLocalPublicKeysStorageKey(scopeA)
    expect(storageKey).not.toBeNull()
    expect(localStorage.getItem(storageKey!)).toBeNull()
  })

  it('rejects missing scope, drops invalid entries, and returns explicit storage read/write errors', () => {
    expect(readLocalPublicKeys({ walletId: '', network: 'bitcoin' })).toEqual({
      ok: false,
      code: 'scope_unavailable',
    })
    expect(saveLocalPublicKeys({ walletId: '', network: 'bitcoin' }, { identityPubkey: IDENTITY_PUBKEY })).toEqual({
      ok: false,
      code: 'scope_unavailable',
    })
    expect(
      saveLocalPublicKeys({ walletId: IDENTITY_PUBKEY, network: '' }, { identityPubkey: IDENTITY_PUBKEY }),
    ).toEqual({ ok: false, code: 'scope_unavailable' })

    const scope = { walletId: IDENTITY_PUBKEY, network: 'regtest' }
    const key = getLocalPublicKeysStorageKey(scope)!
    localStorage.setItem(
      key,
      JSON.stringify({
        version: 1,
        walletId: IDENTITY_PUBKEY.toLowerCase(),
        network: 'regtest',
        identityPubkey: `02${'0'.repeat(64)}`,
        lightningReceiverPubkey: RECEIVER_PUBKEY,
        updatedAt: 12345,
      }),
    )
    expect(readLocalPublicKeys(scope)).toEqual({
      ok: true,
      keys: {
        lightningReceiverPubkey: RECEIVER_PUBKEY,
        updatedAt: 12345,
      },
    })

    // Mismatched scope, wrong version, and corrupt JSON return storage_failed instead of looking empty.
    localStorage.setItem(
      key,
      JSON.stringify({
        version: 1,
        walletId: RECEIVER_PUBKEY.toLowerCase(),
        network: 'regtest',
        identityPubkey: IDENTITY_PUBKEY,
      }),
    )
    expect(readLocalPublicKeys(scope)).toEqual({ ok: false, code: 'storage_failed' })

    localStorage.setItem(key, JSON.stringify({ version: 2, walletId: IDENTITY_PUBKEY, network: 'regtest' }))
    expect(readLocalPublicKeys(scope)).toEqual({ ok: false, code: 'storage_failed' })

    localStorage.setItem(key, '{corrupt json')
    expect(readLocalPublicKeys(scope)).toEqual({ ok: false, code: 'storage_failed' })

    const failingStorage = {
      length: 0,
      clear: () => undefined,
      key: () => null,
      getItem: () => {
        throw new Error('SecurityError')
      },
      setItem: () => {
        throw new Error('QuotaExceededError')
      },
      removeItem: () => {
        throw new Error('SecurityError')
      },
    } satisfies Storage

    expect(readLocalPublicKeys(scope, failingStorage)).toEqual({
      ok: false,
      code: 'storage_failed',
    })
    expect(saveLocalPublicKeys(scope, { identityPubkey: IDENTITY_PUBKEY }, failingStorage)).toEqual({
      ok: false,
      code: 'storage_failed',
    })
    expect(clearLocalPublicKeys(scope, failingStorage)).toEqual({ ok: false, code: 'storage_failed' })
  })
})

it('rejects founders credentials outside the HTTPS pilot or when mixed with tester auth', async () => {
  const fetchImpl = vi.fn<typeof fetch>()
  const request = {
    name: 'alice',
    founderCode: crypto.randomUUID(),
    arkAddress: pilotArkAddress,
    onchainAddress: 'bc1pqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqfy7ys3',
  }
  const origin = 'https://daemon.satspath.com'
  const location = { origin, hostname: 'daemon.satspath.com', protocol: 'https:' }
  for (const host of [
    LIVE_LOCATION,
    { ...location, origin: origin + ':9090', port: '9090' },
    { ...location, hostname: 'satspath.com', origin: 'https://satspath.com' },
  ]) {
    expect((await submitAliasClaimWithDeps(request, { location: host, fetchImpl })).ok).toBe(false)
  }
  expect(
    (await submitAliasClaimWithDeps({ ...request, testerCode: crypto.randomUUID() }, { location, fetchImpl })).ok,
  ).toBe(false)
  expect(fetchImpl).not.toHaveBeenCalled()
})

it('isolates alias pins across domains and from the wallet defaults', () => {
  const wallet = { walletId: IDENTITY_PUBKEY, network: 'bitcoin' }
  const one = { ...wallet, alias: 'bob@satspath.com' }
  const two = { ...wallet, alias: 'bob@daemon.satspath.com' }
  expect(saveLocalPublicKeys(one, { identityPubkey: IDENTITY_PUBKEY }).ok).toBe(true)
  expect(readLocalPublicKeys(two)).toEqual({ ok: true, keys: {} })
  expect(readLocalPublicKeys(wallet)).toEqual({ ok: true, keys: {} })
  expect(saveLocalPublicKeys(two, { identityPubkey: RECEIVER_PUBKEY }).ok).toBe(true)
  expect(readLocalPublicKeys(one)).toMatchObject({ keys: { identityPubkey: IDENTITY_PUBKEY } })
  clearLocalPublicKeys(one)
  clearLocalPublicKeys(two)
})
