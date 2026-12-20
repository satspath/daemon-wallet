import { createHash } from 'node:crypto'
import type { ServiceWorkerWallet } from '@arkade-os/sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ALIAS_RAILS_TTL_MS,
  aliasRailsMessage,
  fetchAliasRails,
  saveAliasRails,
  type AliasRailsState,
} from '../../lib/aliasRails'
import { prove } from '../../lib/aliasTransfer'
import { pilotArkAddress as ARK_ADDR } from '../fixtures/satspath'

vi.mock('../../lib/aliasTransfer', () => ({
  prove: vi.fn(),
}))

const PILOT_LOCATION = {
  protocol: 'https:',
  hostname: 'daemon.satspath.com',
  origin: 'https://daemon.satspath.com',
  port: '',
}

const ALIAS_DAEMON = 'alice@daemon.satspath.com'
const ALIAS_FOUNDER = 'alice@satspath.com'
const DIGEST = createHash('sha256').update(ARK_ADDR).digest('hex')
const DELAY = BigInt(2048)
const FAKE_PROOF = {
  type: 'default',
  params: { pubKey: 'aa'.repeat(32) },
  signature: 'bb'.repeat(64),
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

const makeWallet = (address = ARK_ADDR) =>
  ({
    getAddress: vi.fn(async () => address),
  }) as unknown as ServiceWorkerWallet

const baseState = (overrides?: Partial<AliasRailsState>): AliasRailsState => ({
  alias: ALIAS_DAEMON,
  digest: DIGEST,
  revision: 3,
  rails: { ark: true, lightning: true, onchain: true },
  pending: false,
  ...overrides,
})

describe('aliasRails', () => {
  beforeEach(() => {
    localStorage.clear()
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
    vi.mocked(prove).mockResolvedValue(FAKE_PROOF)
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('builds the exact SHA-256 signing message for rails v1', async () => {
    const expires = 1_700_000_300_000
    const rails = { ark: false, lightning: false, onchain: true }
    const actual = await aliasRailsMessage({
      alias: ALIAS_DAEMON,
      arkAddress: ARK_ADDR,
      revision: 4,
      rails,
      expires,
    })
    const expected = createHash('sha256')
      .update(
        JSON.stringify([
          'SatsPath/daemon.satspath.com/mainnet/rails/v1',
          ALIAS_DAEMON,
          ARK_ADDR,
          4,
          false,
          false,
          true,
          expires,
        ]),
      )
      .digest()
    expect(Buffer.from(actual).equals(expected)).toBe(true)
  })

  it('reads rails state with only alias query param and never sends addresses or touches localStorage', async () => {
    const state = baseState({ alias: ALIAS_FOUNDER, pending: true })
    const fetchImpl = vi.fn<typeof fetch>(async () => json(state, 200))
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')

    const result = await fetchAliasRails(ALIAS_FOUNDER, { network: 'bitcoin' }, { location: PILOT_LOCATION, fetchImpl })

    expect(result).toEqual({ ok: true, state })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0]
    expect(url).toBe('/api/aliases/rails?alias=alice%40satspath.com')
    expect(String(url)).not.toContain(ARK_ADDR)
    expect(init).toMatchObject({
      method: 'GET',
      mode: 'same-origin',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
    })
    expect(setItemSpy).not.toHaveBeenCalled()
  })

  it('rejects ineligible origins, networks, and domains without making requests', async () => {
    const fetchImpl = vi.fn<typeof fetch>()

    expect(
      await fetchAliasRails(
        ALIAS_DAEMON,
        { network: 'bitcoin' },
        {
          location: { protocol: 'http:', hostname: '127.0.0.1', origin: 'http://127.0.0.1:18983', port: '18983' },
          fetchImpl,
        },
      ),
    ).toEqual({ ok: false, code: 'not_eligible' })

    expect(
      await fetchAliasRails(ALIAS_DAEMON, { network: 'regtest' }, { location: PILOT_LOCATION, fetchImpl }),
    ).toEqual({ ok: false, code: 'not_eligible' })

    expect(
      await fetchAliasRails('alice@example.com', { network: 'bitcoin' }, { location: PILOT_LOCATION, fetchImpl }),
    ).toEqual({ ok: false, code: 'invalid_alias' })

    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('validates GET response schema strictly and maps HTTP errors cleanly', async () => {
    const badPayloads = [
      { ...baseState(), alias: 'bob@daemon.satspath.com' },
      { ...baseState(), digest: DIGEST.toUpperCase() },
      { ...baseState(), digest: 'short' },
      { ...baseState(), revision: -1 },
      { ...baseState(), revision: 1.5 },
      { ...baseState(), rails: { ark: true, lightning: 'true', onchain: true } },
      { ...baseState(), pending: 'false' },
    ]

    for (const payload of badPayloads) {
      const fetchImpl = vi.fn<typeof fetch>(async () => json(payload, 200))
      expect(
        await fetchAliasRails(ALIAS_DAEMON, { network: 'bitcoin' }, { location: PILOT_LOCATION, fetchImpl }),
      ).toEqual({ ok: false, code: 'invalid_response' })
    }

    const cases: [number, string][] = [
      [400, 'bad_request'],
      [401, 'unauthorized'],
      [403, 'not_eligible'],
      [404, 'not_eligible'],
      [409, 'conflict'],
      [429, 'rate_limited'],
      [503, 'unavailable'],
    ]
    for (const [status, code] of cases) {
      const fetchImpl = vi.fn<typeof fetch>(async () => json({ error: 'secret' }, status))
      expect(
        await fetchAliasRails(ALIAS_DAEMON, { network: 'bitcoin' }, { location: PILOT_LOCATION, fetchImpl }),
      ).toEqual({ ok: false, code })
    }
  })

  it('signs with prove and submits POST 202 for leaving only on-chain and reactivating Arkade later', async () => {
    const now = 1_700_000_000_000
    const expires = now + ALIAS_RAILS_TTL_MS
    const wallet = makeWallet()
    const onchainOnly = { ark: false, lightning: false, onchain: true }
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ status: 'accepted', alias: ALIAS_DAEMON, revision: 4 }, 202))
      .mockResolvedValueOnce(json({ status: 'accepted', alias: ALIAS_DAEMON, revision: 5 }, 202))

    const first = await saveAliasRails(
      {
        alias: ALIAS_DAEMON,
        state: baseState({ revision: 3 }),
        rails: onchainOnly,
        wallet,
        arkAddress: ARK_ADDR,
        unilateralExitDelay: DELAY,
        network: 'bitcoin',
        isScopeValid: () => true,
      },
      { location: PILOT_LOCATION, fetchImpl, now: () => now },
    )

    expect(first).toEqual({ ok: true, alias: ALIAS_DAEMON, revision: 4 })
    const expectedFirstMsg = await aliasRailsMessage({
      alias: ALIAS_DAEMON,
      arkAddress: ARK_ADDR,
      revision: 3,
      rails: onchainOnly,
      expires,
    })
    expect(prove).toHaveBeenCalledWith(wallet, ARK_ADDR, DELAY, expectedFirstMsg)
    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      '/api/aliases/rails',
      expect.objectContaining({
        method: 'POST',
        mode: 'same-origin',
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({
      alias: ALIAS_DAEMON,
      revision: 3,
      rails: onchainOnly,
      expires,
      owner: FAKE_PROOF,
    })

    // Reactivate Arkade at revision 4.
    const arkReactivated = { ark: true, lightning: false, onchain: true }
    const second = await saveAliasRails(
      {
        alias: ALIAS_DAEMON,
        state: baseState({ revision: 4, rails: onchainOnly }),
        rails: arkReactivated,
        wallet,
        arkAddress: ARK_ADDR,
        unilateralExitDelay: DELAY,
        network: 'bitcoin',
        isScopeValid: () => true,
      },
      { location: PILOT_LOCATION, fetchImpl, now: () => now + 10_000 },
    )
    expect(second).toEqual({ ok: true, alias: ALIAS_DAEMON, revision: 5 })
    const expectedSecondMsg = await aliasRailsMessage({
      alias: ALIAS_DAEMON,
      arkAddress: ARK_ADDR,
      revision: 4,
      rails: arkReactivated,
      expires: now + 10_000 + ALIAS_RAILS_TTL_MS,
    })
    expect(prove).toHaveBeenNthCalledWith(2, wallet, ARK_ADDR, DELAY, expectedSecondMsg)
  })

  it('keeps expires within the server 5-minute limit when the client clock is 30s ahead', async () => {
    const serverNow = 1_700_000_000_000
    const clientNow = serverNow + 30_000
    const serverMaxExpires = serverNow + 5 * 60_000
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      json({ status: 'accepted', alias: ALIAS_DAEMON, revision: 4 }, 202),
    )

    const result = await saveAliasRails(
      {
        alias: ALIAS_DAEMON,
        state: baseState({ revision: 3 }),
        rails: { ark: false, lightning: true, onchain: true },
        wallet: makeWallet(),
        arkAddress: ARK_ADDR,
        unilateralExitDelay: DELAY,
        network: 'bitcoin',
        isScopeValid: () => true,
      },
      { location: PILOT_LOCATION, fetchImpl, now: () => clientNow },
    )

    expect(result).toEqual({ ok: true, alias: ALIAS_DAEMON, revision: 4 })
    expect(ALIAS_RAILS_TTL_MS).toBe(4 * 60_000)
    const body = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))
    expect(body.expires).toBe(clientNow + ALIAS_RAILS_TTL_MS)
    expect(body.expires).toBeLessThanOrEqual(serverMaxExpires)
  })

  it('refuses to sign when all rails are disabled, digest mismatches, or wallet changes', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    const wallet = makeWallet()

    expect(
      await saveAliasRails(
        {
          alias: ALIAS_DAEMON,
          state: baseState(),
          rails: { ark: false, lightning: false, onchain: false },
          wallet,
          arkAddress: ARK_ADDR,
          unilateralExitDelay: DELAY,
          network: 'bitcoin',
          isScopeValid: () => true,
        },
        { location: PILOT_LOCATION, fetchImpl },
      ),
    ).toEqual({ ok: false, code: 'invalid_rails' })

    expect(
      await saveAliasRails(
        {
          alias: ALIAS_DAEMON,
          state: baseState({ digest: '0'.repeat(64) }),
          rails: { ark: false, lightning: true, onchain: true },
          wallet,
          arkAddress: ARK_ADDR,
          unilateralExitDelay: DELAY,
          network: 'bitcoin',
          isScopeValid: () => true,
        },
        { location: PILOT_LOCATION, fetchImpl },
      ),
    ).toEqual({ ok: false, code: 'digest_mismatch' })

    expect(
      await saveAliasRails(
        {
          alias: ALIAS_DAEMON,
          state: baseState(),
          rails: { ark: false, lightning: true, onchain: true },
          wallet: makeWallet('ark1different'),
          arkAddress: ARK_ADDR,
          unilateralExitDelay: DELAY,
          network: 'bitcoin',
          isScopeValid: () => true,
        },
        { location: PILOT_LOCATION, fetchImpl },
      ),
    ).toEqual({ ok: false, code: 'wallet_mismatch' })

    expect(prove).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('aborts submission if signal aborts or scope becomes invalid during final getAddress before POST', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    const controller = new AbortController()
    let calls = 0
    const abortWallet = {
      getAddress: vi.fn(async () => {
        calls += 1
        if (calls === 2) controller.abort()
        return ARK_ADDR
      }),
    } as unknown as ServiceWorkerWallet

    const aborted = await saveAliasRails(
      {
        alias: ALIAS_DAEMON,
        state: baseState(),
        rails: { ark: false, lightning: true, onchain: true },
        wallet: abortWallet,
        arkAddress: ARK_ADDR,
        unilateralExitDelay: DELAY,
        network: 'bitcoin',
        isScopeValid: () => true,
        signal: controller.signal,
      },
      { location: PILOT_LOCATION, fetchImpl },
    )
    expect(aborted).toEqual({ ok: false, code: 'aborted' })

    let valid = true
    let scopeCalls = 0
    const scopeWallet = {
      getAddress: vi.fn(async () => {
        scopeCalls += 1
        if (scopeCalls === 2) valid = false
        return ARK_ADDR
      }),
    } as unknown as ServiceWorkerWallet

    const mismatch = await saveAliasRails(
      {
        alias: ALIAS_DAEMON,
        state: baseState(),
        rails: { ark: false, lightning: true, onchain: true },
        wallet: scopeWallet,
        arkAddress: ARK_ADDR,
        unilateralExitDelay: DELAY,
        network: 'bitcoin',
        isScopeValid: () => valid,
      },
      { location: PILOT_LOCATION, fetchImpl },
    )
    expect(mismatch).toEqual({ ok: false, code: 'wallet_mismatch' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('aborts submission if scope becomes invalid during async signing', async () => {
    let valid = true
    const fetchImpl = vi.fn<typeof fetch>()
    vi.mocked(prove).mockImplementationOnce(async () => {
      valid = false
      return FAKE_PROOF
    })

    const result = await saveAliasRails(
      {
        alias: ALIAS_DAEMON,
        state: baseState(),
        rails: { ark: false, lightning: true, onchain: true },
        wallet: makeWallet(),
        arkAddress: ARK_ADDR,
        unilateralExitDelay: DELAY,
        network: 'bitcoin',
        isScopeValid: () => valid,
      },
      { location: PILOT_LOCATION, fetchImpl },
    )

    expect(result).toEqual({ ok: false, code: 'wallet_mismatch' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('rejects non-202 or mismatched POST acceptance payloads', async () => {
    const wallet = makeWallet()
    const badResponses = [
      json({ status: 'accepted', alias: ALIAS_DAEMON, revision: 4 }, 200),
      json({ status: 'pending', alias: ALIAS_DAEMON, revision: 4 }, 202),
      json({ status: 'accepted', alias: 'other@daemon.satspath.com', revision: 4 }, 202),
      json({ status: 'accepted', alias: ALIAS_DAEMON, revision: 3 }, 202),
    ]

    for (const response of badResponses) {
      const fetchImpl = vi.fn<typeof fetch>(async () => response)
      const result = await saveAliasRails(
        {
          alias: ALIAS_DAEMON,
          state: baseState({ revision: 3 }),
          rails: { ark: false, lightning: true, onchain: true },
          wallet,
          arkAddress: ARK_ADDR,
          unilateralExitDelay: DELAY,
          network: 'bitcoin',
          isScopeValid: () => true,
        },
        { location: PILOT_LOCATION, fetchImpl },
      )
      expect(result).toEqual({ ok: false, code: 'invalid_response' })
    }
  })
})
