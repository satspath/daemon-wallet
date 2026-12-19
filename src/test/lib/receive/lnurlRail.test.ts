import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SingleKey } from '@arkade-os/sdk'
import { LnurlError } from '@arkade-os/lnurl-client'
import {
  ARKADE_PUBLIC_LNURL_SERVER,
  configuredLnurlServer,
  hasCustomLnurlEnvServer,
  isArkadeLnurlOptedIn,
  isArkadePublicLnurlAvailable,
  lnurlReceiver,
  lnurlClaimErrorMessage,
  onboardingChoices,
  resolveLnurlServer,
  setArkadeLnurlOptIn,
} from '../../../lib/receive/lnurlRail'
import { ARKADE_LNURL_OPT_IN_STORAGE_KEY } from '../../../lib/storageKeys'
import { translate } from '../../../lib/i18n'
import { Language } from '../../../lib/types'

const BASE_URL = 'https://lnurl.test'
const DOMAIN = 'lnurl.test'
// A real, decodable Arkade address: registerArkadeIdentity validates it locally via ArkAddress.decode.
const ARK =
  'ark1qqpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrdcvtpk'
// Real deterministic signer: the facade signs twice to prove determinism before deriving a session token.
const identity = SingleKey.fromHex('01'.repeat(32))

const jsonResponse = (status: number, body: unknown): Response =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response

const fetchMock = vi.fn<typeof fetch>()

const bodyOf = (call: unknown[]): Record<string, unknown> => JSON.parse((call[1] as RequestInit).body as string)
const callTo = (suffix: string) => fetchMock.mock.calls.find(([url]) => (url as string).endsWith(suffix))!

beforeEach(() => {
  localStorage.clear()
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  vi.stubEnv('VITE_LNURL_SERVER', BASE_URL)
  vi.stubEnv('VITE_LNURL_DOMAIN', '')
})

afterEach(() => {
  localStorage.clear()
  vi.unstubAllEnvs()
})

describe('configuredLnurlServer', () => {
  it('is undefined when no server is configured', () => {
    vi.stubEnv('VITE_LNURL_SERVER', '')
    expect(configuredLnurlServer()).toBeUndefined()
  })

  it('trims the server and derives the domain from its hostname', () => {
    vi.stubEnv('VITE_LNURL_SERVER', `  ${BASE_URL}  `)
    expect(configuredLnurlServer()).toEqual({ baseUrl: BASE_URL, domain: DOMAIN })
  })

  it('drops trailing slashes, so paths built on the server have one separator', () => {
    vi.stubEnv('VITE_LNURL_SERVER', `${BASE_URL}//`)
    expect(configuredLnurlServer()).toEqual({ baseUrl: BASE_URL, domain: DOMAIN })
  })

  it('is undefined when the Docker image left the placeholders unsubstituted', () => {
    vi.stubEnv('VITE_LNURL_SERVER', '__VITE_LNURL_SERVER__')
    vi.stubEnv('VITE_LNURL_DOMAIN', '__VITE_LNURL_DOMAIN__')
    expect(configuredLnurlServer()).toBeUndefined()
  })

  it('derives the domain when only the domain placeholder is left', () => {
    vi.stubEnv('VITE_LNURL_DOMAIN', '__VITE_LNURL_DOMAIN__')
    expect(configuredLnurlServer()).toEqual({ baseUrl: BASE_URL, domain: DOMAIN })
  })
})

describe('lnurlReceiver', () => {
  it('is undefined when unconfigured', () => {
    vi.stubEnv('VITE_LNURL_SERVER', '')
    expect(lnurlReceiver({ identity, arkadeAddress: ARK })).toBeUndefined()
  })

  it('passes capabilities() through to the domain endpoint', async () => {
    const capabilities = {
      domain: DOMAIN,
      allocationModes: ['self', 'random'],
      usernameRules: { minLen: 3, maxLen: 20, pattern: '.*' },
      requireApiKey: false,
    }
    fetchMock.mockResolvedValue(jsonResponse(200, capabilities))

    const result = await lnurlReceiver({ identity, arkadeAddress: ARK })!.capabilities()

    expect(result).toEqual(capabilities)
    expect(fetchMock).toHaveBeenCalledWith(`${BASE_URL}/lnurl/domain?domain=${DOMAIN}`, undefined)
  })

  describe('claim', () => {
    const registered = (over: Partial<Record<string, unknown>> = {}) => ({
      lightningAddress: 'alice@lnurl.test',
      lnurl: 'LNURL1EXAMPLE',
      username: 'alice',
      handle: 'alice',
      domain: DOMAIN,
      status: 'active',
      nameless: false,
      sessionLnurl: null,
      ...over,
    })

    beforeEach(() => {
      fetchMock.mockImplementation(async (url, init) => {
        const target = url as string
        if (target.endsWith('/lnurl/address') && init?.method === 'POST') return jsonResponse(200, registered())
        if (target.endsWith('/arkade') && init?.method === 'POST') return jsonResponse(200, {})
        throw new Error(`unexpected fetch ${init?.method ?? 'GET'} ${target}`)
      })
    })

    it('claims a chosen username, then binds the identity to it', async () => {
      const receiver = await lnurlReceiver({ identity, arkadeAddress: ARK })!.claim({ username: 'alice' })

      expect(bodyOf(callTo('/lnurl/address'))).toEqual({ token: expect.any(String), username: 'alice', domain: DOMAIN })
      const bind = bodyOf(callTo('/arkade'))
      expect(bind).toEqual({
        arkadeAddress: ARK,
        claimPublicKey: expect.stringMatching(/^0[23][0-9a-f]{64}$/),
        domain: DOMAIN,
      })
      expect(callTo('/arkade')[0]).toBe(`${BASE_URL}/lnurl/address/alice/arkade`)
      expect(receiver.lightningAddress).toBe('alice@lnurl.test')
    })

    it('claims a server-picked username when none is requested', async () => {
      fetchMock.mockImplementation(async (url, init) => {
        const target = url as string
        if (target.endsWith('/lnurl/address') && init?.method === 'POST') {
          return jsonResponse(
            200,
            registered({ username: 'brave-otter', handle: 'brave-otter', lightningAddress: 'brave-otter@lnurl.test' }),
          )
        }
        if (target.endsWith('/arkade') && init?.method === 'POST') return jsonResponse(200, {})
        throw new Error(`unexpected fetch ${init?.method ?? 'GET'} ${target}`)
      })

      const receiver = await lnurlReceiver({ identity, arkadeAddress: ARK })!.claim()

      expect(bodyOf(callTo('/lnurl/address'))).toEqual({ token: expect.any(String), domain: DOMAIN })
      const bind = bodyOf(callTo('/arkade'))
      expect(bind).toEqual({
        arkadeAddress: ARK,
        claimPublicKey: expect.stringMatching(/^0[23][0-9a-f]{64}$/),
        domain: DOMAIN,
      })
      expect(callTo('/arkade')[0]).toBe(`${BASE_URL}/lnurl/address/brave-otter/arkade`)
      expect(receiver.lightningAddress).toBe('brave-otter@lnurl.test')
    })

    it('carries a claim code alongside the requested username', async () => {
      const receiver = await lnurlReceiver({ identity, arkadeAddress: ARK })!.claim({
        username: 'alice',
        claimCode: 'secret-code',
      })

      expect(bodyOf(callTo('/lnurl/address'))).toEqual({
        token: expect.any(String),
        username: 'alice',
        claimCode: 'secret-code',
        domain: DOMAIN,
      })
      expect(bodyOf(callTo('/arkade'))).toEqual({
        arkadeAddress: ARK,
        claimPublicKey: expect.stringMatching(/^0[23][0-9a-f]{64}$/),
        domain: DOMAIN,
      })
      expect(callTo('/arkade')[0]).toBe(`${BASE_URL}/lnurl/address/alice/arkade`)
      expect(receiver.lightningAddress).toBe('alice@lnurl.test')
    })

    it('claims a nameless receiver and still binds the identity', async () => {
      fetchMock.mockImplementation(async (url, init) => {
        const target = url as string
        if (target.endsWith('/lnurl/address') && init?.method === 'POST') {
          return jsonResponse(
            200,
            registered({
              lightningAddress: null,
              username: null,
              handle: 'sess123',
              nameless: true,
              sessionLnurl: 'LNURL1SESSION',
            }),
          )
        }
        return jsonResponse(200, {})
      })

      const receiver = await lnurlReceiver({ identity, arkadeAddress: ARK })!.claim({ nameless: true })

      expect(bodyOf(callTo('/lnurl/address'))).toEqual({ token: expect.any(String), domain: DOMAIN, nameless: true })
      expect(callTo('/arkade')[0]).toBe(`${BASE_URL}/lnurl/address/sess123/arkade`)
      expect(receiver.handle).toBe('sess123')
      expect(receiver.lightningAddress).toBeUndefined()
    })

    // Review Focus 3: an identity that already upgraded to a name gets that
    // named row back from a nameless claim, not a fresh session — the server
    // still flags it (sessionLnurl set), so the facade accepts rather than
    // treating it as ignoring `nameless`.
    it('yields the named receiver when a nameless claim finds an already-upgraded identity', async () => {
      fetchMock.mockImplementation(async (url, init) => {
        const target = url as string
        if (target.endsWith('/lnurl/address') && init?.method === 'POST') {
          return jsonResponse(200, registered({ sessionLnurl: 'LNURL1SESSIONALICE' }))
        }
        return jsonResponse(200, {})
      })

      const receiver = await lnurlReceiver({ identity, arkadeAddress: ARK })!.claim({ nameless: true })

      expect(receiver.lightningAddress).toBe('alice@lnurl.test')
    })
  })

  it("owned() returns this domain's active row, not another domain's", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, [
        {
          username: 'bob',
          domain: 'other.test',
          status: 'active',
          lightningAddress: 'bob@other.test',
          lnurl: 'X',
          handle: 'bob',
          nameless: false,
          sessionLnurl: null,
          createdAt: 1,
        },
        {
          username: 'alice',
          domain: DOMAIN,
          status: 'active',
          lightningAddress: 'alice@lnurl.test',
          lnurl: 'Y',
          handle: 'alice',
          nameless: false,
          sessionLnurl: null,
          createdAt: 2,
        },
      ]),
    )

    const receiver = await lnurlReceiver({ identity, arkadeAddress: ARK })!.owned()

    expect(receiver?.handle).toBe('alice')
    expect(receiver?.lightningAddress).toBe('alice@lnurl.test')
  })
})

describe('lnurlClaimErrorMessage', () => {
  const en = (key: string) => translate(Language.English, key)
  const es = (key: string) => translate(Language.Spanish, key)

  it('translates a known server code', () => {
    const taken = new LnurlError('username already taken', { code: 'taken' })
    expect(lnurlClaimErrorMessage(taken, en)).toBe('That name is already taken.')
    expect(lnurlClaimErrorMessage(taken, es)).toBe('Ese nombre ya está en uso.')
  })

  it('falls back to the error message for anything else', () => {
    expect(lnurlClaimErrorMessage(new Error('offline'), en)).toBe('offline')
    expect(lnurlClaimErrorMessage('?', es)).toBe('No se pudo obtener una dirección Lightning.')
  })
})

describe('onboardingChoices', () => {
  const caps = (allocationModes: string[], requireApiKey = false) => ({
    domain: DOMAIN,
    allocationModes,
    usernameRules: { minLen: 3, maxLen: 20, pattern: '.*' },
    requireApiKey,
  })

  it('offers exactly the advertised modes, in a fixed order', () => {
    expect(onboardingChoices(caps(['session', 'self', 'admin', 'random']))).toEqual([
      'self',
      'random',
      'admin',
      'session',
    ])
    expect(onboardingChoices(caps(['random']))).toEqual(['random'])
  })

  it('ignores modes it does not know', () => {
    expect(onboardingChoices(caps(['self', 'vip']))).toEqual(['self'])
  })

  it('offers nothing when the server wants an API key the wallet cannot send', () => {
    expect(onboardingChoices(caps(['self', 'random'], true))).toEqual([])
  })
})

describe('Arkade public LNURL opt-in', () => {
  const WALLET_A = '02' + 'aa'.repeat(32)
  const WALLET_B = '03' + 'bb'.repeat(32)

  beforeEach(() => {
    localStorage.clear()
    vi.stubEnv('VITE_LNURL_SERVER', '')
    vi.stubEnv('VITE_LNURL_DOMAIN', '')
  })

  it('uses the confirmed Arkade production API and domain', () => {
    expect(ARKADE_PUBLIC_LNURL_SERVER).toEqual({
      baseUrl: 'https://lnurl.arkade.sh',
      domain: 'arkade.money',
    })
  })

  it('is available only on explicit Bitcoin mainnet with no custom env server', () => {
    expect(hasCustomLnurlEnvServer()).toBe(false)
    expect(isArkadePublicLnurlAvailable('bitcoin')).toBe(true)
    for (const network of ['testnet', 'mutinynet', 'signet', 'regtest', '', undefined, 'mainnet', 'unknown']) {
      expect(isArkadePublicLnurlAvailable(network)).toBe(false)
    }

    vi.stubEnv('VITE_LNURL_SERVER', '__VITE_LNURL_SERVER__')
    expect(hasCustomLnurlEnvServer()).toBe(false)
    expect(isArkadePublicLnurlAvailable('bitcoin')).toBe(true)

    vi.stubEnv('VITE_LNURL_SERVER', BASE_URL)
    expect(hasCustomLnurlEnvServer()).toBe(true)
    expect(isArkadePublicLnurlAvailable('bitcoin')).toBe(false)

    vi.stubEnv('VITE_LNURL_SERVER', 'not-a-valid-url')
    expect(hasCustomLnurlEnvServer()).toBe(true)
    expect(isArkadePublicLnurlAvailable('bitcoin')).toBe(false)
  })

  it('defaults OFF for absent, corrupt, or stale preferences', () => {
    expect(isArkadeLnurlOptedIn(WALLET_A, 'bitcoin')).toBe(false)
    expect(resolveLnurlServer({ network: 'bitcoin', walletPubkey: WALLET_A })).toBeUndefined()
    expect(lnurlReceiver({ identity, arkadeAddress: ARK, network: 'bitcoin', walletPubkey: WALLET_A })).toBeUndefined()

    const invalidValues = [
      'not-json',
      'true',
      '[]',
      JSON.stringify({ [WALLET_A]: true }),
      JSON.stringify({
        [WALLET_A]: { enabled: true, baseUrl: 'https://old.example', domain: 'arkade.money', network: 'bitcoin' },
      }),
      JSON.stringify({
        [WALLET_A]: { enabled: true, baseUrl: 'https://lnurl.arkade.sh', domain: 'old.example', network: 'bitcoin' },
      }),
      JSON.stringify({
        [WALLET_A]: { enabled: true, baseUrl: 'https://lnurl.arkade.sh', domain: 'arkade.money', network: 'testnet' },
      }),
    ]
    for (const raw of invalidValues) {
      localStorage.setItem(ARKADE_LNURL_OPT_IN_STORAGE_KEY, raw)
      expect(isArkadeLnurlOptedIn(WALLET_A, 'bitcoin')).toBe(false)
      expect(resolveLnurlServer({ network: 'bitcoin', walletPubkey: WALLET_A })).toBeUndefined()
    }
  })

  it('persists opt-in per wallet on Bitcoin mainnet without leaking across wallets or networks', () => {
    expect(setArkadeLnurlOptIn(WALLET_A, 'bitcoin', true)).toBe(true)
    expect(isArkadeLnurlOptedIn(WALLET_A, 'bitcoin')).toBe(true)
    expect(resolveLnurlServer({ network: 'bitcoin', walletPubkey: WALLET_A })).toEqual(ARKADE_PUBLIC_LNURL_SERVER)
    expect(lnurlReceiver({ identity, arkadeAddress: ARK, network: 'bitcoin', walletPubkey: WALLET_A })).toBeDefined()

    expect(isArkadeLnurlOptedIn(WALLET_B, 'bitcoin')).toBe(false)
    expect(resolveLnurlServer({ network: 'bitcoin', walletPubkey: WALLET_B })).toBeUndefined()
    expect(isArkadeLnurlOptedIn(undefined, 'bitcoin')).toBe(false)
    expect(isArkadeLnurlOptedIn('invalid-pubkey', 'bitcoin')).toBe(false)

    for (const network of ['testnet', 'mutinynet', 'signet', 'regtest', '', undefined, 'mainnet', 'unknown']) {
      expect(isArkadeLnurlOptedIn(WALLET_A, network)).toBe(false)
      expect(resolveLnurlServer({ network, walletPubkey: WALLET_A })).toBeUndefined()
      expect(lnurlReceiver({ identity, arkadeAddress: ARK, network, walletPubkey: WALLET_A })).toBeUndefined()
    }
  })

  it('opts out only the specified wallet and leaves other wallets untouched', () => {
    expect(setArkadeLnurlOptIn(WALLET_A, 'bitcoin', true)).toBe(true)
    expect(setArkadeLnurlOptIn(WALLET_B, 'bitcoin', true)).toBe(true)

    expect(setArkadeLnurlOptIn(WALLET_A, 'bitcoin', false)).toBe(true)

    expect(isArkadeLnurlOptedIn(WALLET_A, 'bitcoin')).toBe(false)
    expect(isArkadeLnurlOptedIn(WALLET_B, 'bitcoin')).toBe(true)
    expect(setArkadeLnurlOptIn(WALLET_B, 'bitcoin', false)).toBe(true)
    expect(localStorage.getItem(ARKADE_LNURL_OPT_IN_STORAGE_KEY)).toBeNull()
  })

  it('refuses enabling outside Bitcoin mainnet, with an invalid pubkey, or when storage throws', () => {
    expect(setArkadeLnurlOptIn(WALLET_A, 'testnet', true)).toBe(false)
    expect(setArkadeLnurlOptIn(WALLET_A, 'unknown', true)).toBe(false)
    expect(setArkadeLnurlOptIn('not-a-pubkey', 'bitcoin', true)).toBe(false)
    expect(localStorage.getItem(ARKADE_LNURL_OPT_IN_STORAGE_KEY)).toBeNull()

    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded')
    })
    try {
      expect(setArkadeLnurlOptIn(WALLET_A, 'bitcoin', true)).toBe(false)
      expect(isArkadeLnurlOptedIn(WALLET_A, 'bitcoin')).toBe(false)
    } finally {
      setItem.mockRestore()
    }
  })

  it('always prefers an explicit VITE_LNURL_SERVER and never falls back to the public provider', () => {
    expect(setArkadeLnurlOptIn(WALLET_A, 'bitcoin', true)).toBe(true)

    vi.stubEnv('VITE_LNURL_SERVER', BASE_URL)
    vi.stubEnv('VITE_LNURL_DOMAIN', 'custom.test')
    expect(resolveLnurlServer({ network: 'bitcoin', walletPubkey: WALLET_A })).toEqual({
      baseUrl: BASE_URL,
      domain: 'custom.test',
    })
    expect(setArkadeLnurlOptIn(WALLET_B, 'bitcoin', true)).toBe(false)

    vi.stubEnv('VITE_LNURL_SERVER', 'not-a-valid-url')
    expect(resolveLnurlServer({ network: 'bitcoin', walletPubkey: WALLET_A })).toBeUndefined()
  })

  it('rejects malformed or non-HTTP(S) VITE_LNURL_SERVER values even when VITE_LNURL_DOMAIN is set', () => {
    expect(setArkadeLnurlOptIn(WALLET_A, 'bitcoin', true)).toBe(true)

    vi.stubEnv('VITE_LNURL_DOMAIN', '')
    for (const [value, expected] of [
      ['http://localhost:8080', { baseUrl: 'http://localhost:8080', domain: 'localhost' }],
      ['http://127.0.0.1:7070/', { baseUrl: 'http://127.0.0.1:7070', domain: '127.0.0.1' }],
      ['https://api.example.com/subpath/', { baseUrl: 'https://api.example.com/subpath', domain: 'api.example.com' }],
    ] as const) {
      vi.stubEnv('VITE_LNURL_SERVER', value)
      expect(configuredLnurlServer()).toEqual(expected)
    }

    vi.stubEnv('VITE_LNURL_DOMAIN', 'custom.test')
    for (const invalidBase of [
      'not-a-valid-url',
      '/relative/path',
      'ftp://lnurl.test',
      'javascript:alert(1)',
      'https://lnurl.test/%2e%2e',
      'https://user:pass@lnurl.test',
      'https://lnurl.test?x=1',
      'https://lnurl.test#x',
      'https://lnurl.test\\@evil.com',
    ]) {
      vi.stubEnv('VITE_LNURL_SERVER', invalidBase)
      expect(configuredLnurlServer()).toBeUndefined()
      expect(resolveLnurlServer({ network: 'bitcoin', walletPubkey: WALLET_A })).toBeUndefined()
      expect(
        lnurlReceiver({ identity, arkadeAddress: ARK, network: 'bitcoin', walletPubkey: WALLET_A }),
      ).toBeUndefined()
    }

    vi.stubEnv('VITE_LNURL_SERVER', BASE_URL)
    for (const invalidDomain of ['evil.com/path', 'user@lnurl.test', 'lnurl.test%2f']) {
      vi.stubEnv('VITE_LNURL_DOMAIN', invalidDomain)
      expect(configuredLnurlServer()).toBeUndefined()
      expect(resolveLnurlServer({ network: 'bitcoin', walletPubkey: WALLET_A })).toBeUndefined()
    }
  })
})
