import { createHash } from 'node:crypto'
import type { ServiceWorkerWallet } from '@arkade-os/sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ALIAS_RAILS_TTL_MS,
  aliasRailsMessage,
  fetchAliasRails,
  isAliasRailsCommitConfirmed,
  isValidBlinkAddress,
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
      [403, 'unauthorized'],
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

  it('builds the exact SHA-256 signing message for rails v2 with external address and null', async () => {
    const expires = 1_700_000_300_000
    const rails = { ark: false, lightning: true, onchain: false }

    const withBlink = await aliasRailsMessage({
      alias: ALIAS_DAEMON,
      arkAddress: ARK_ADDR,
      revision: 4,
      rails,
      expires,
      lightningAddress: 'alice@blink.sv',
    })
    const expectedBlink = createHash('sha256')
      .update(
        JSON.stringify([
          'SatsPath/daemon.satspath.com/mainnet/rails/v2',
          ALIAS_DAEMON,
          ARK_ADDR,
          4,
          false,
          true,
          false,
          'alice@blink.sv',
          expires,
        ]),
      )
      .digest()
    expect(Buffer.from(withBlink).equals(expectedBlink)).toBe(true)

    const withNull = await aliasRailsMessage({
      alias: ALIAS_DAEMON,
      arkAddress: ARK_ADDR,
      revision: 4,
      rails,
      expires,
      lightningAddress: null,
    })
    const expectedNull = createHash('sha256')
      .update(
        JSON.stringify([
          'SatsPath/daemon.satspath.com/mainnet/rails/v2',
          ALIAS_DAEMON,
          ARK_ADDR,
          4,
          false,
          true,
          false,
          null,
          expires,
        ]),
      )
      .digest()
    expect(Buffer.from(withNull).equals(expectedNull)).toBe(true)
  })

  it('validates optional lightningAddress and hasBolt12 in GET strictly and rejects offer or disabled address', async () => {
    const validExternal = baseState({ lightningAddress: 'alice@getalby.com' })
    expect(
      await fetchAliasRails(
        ALIAS_DAEMON,
        { network: 'bitcoin' },
        { location: PILOT_LOCATION, fetchImpl: vi.fn<typeof fetch>(async () => json(validExternal, 200)) },
      ),
    ).toEqual({ ok: true, state: validExternal })

    const bolt12Digest = 'ab'.repeat(32)
    const disabled = { ark: true, lightning: false, onchain: true }
    for (const state of [
      baseState({ hasBolt12: true }), // Older servers omit the digest.
      baseState({ hasBolt12: true, bolt12Digest }),
      baseState({ hasBolt12: true, rails: disabled }),
    ]) {
      expect(
        await fetchAliasRails(
          ALIAS_DAEMON,
          { network: 'bitcoin' },
          { location: PILOT_LOCATION, fetchImpl: vi.fn<typeof fetch>(async () => json(state, 200)) },
        ),
      ).toEqual({ ok: true, state })
    }

    const invalidPayloads = [
      baseState({ rails: disabled, lightningAddress: 'alice@blink.sv' }),
      baseState({ rails: disabled, hasBolt12: true, bolt12Digest }),
      baseState({ bolt12Digest }),
      baseState({ hasBolt12: true, bolt12Digest: 'invalid' }),
      { ...baseState(), hasBolt12: true, bolt12Digest: null },
      { ...baseState(), lightningAddress: 'Alice@blink.sv' },
      { ...baseState(), lightningAddress: 'not-an-address' },
      { ...baseState(), hasBolt12: false },
      { ...baseState(), hasBolt12: true, lightningAddress: 'alice@blink.sv' },
      { ...baseState(), bolt12: 'lno1secret' },
    ]
    for (const payload of invalidPayloads) {
      expect(
        await fetchAliasRails(
          ALIAS_DAEMON,
          { network: 'bitcoin' },
          { location: PILOT_LOCATION, fetchImpl: vi.fn<typeof fetch>(async () => json(payload, 200)) },
        ),
      ).toEqual({ ok: false, code: 'invalid_response' })
    }
  })

  it('signs v2 POST for Blink address or null even when rails stay the same and validates strict Blink rules', async () => {
    const now = 1_700_000_000_000
    const expires = now + ALIAS_RAILS_TTL_MS
    const wallet = makeWallet()
    const phases: string[] = []
    const rails = { ark: true, lightning: true, onchain: true }
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ status: 'accepted', alias: ALIAS_DAEMON, revision: 4 }, 202))
      .mockResolvedValueOnce(json({ status: 'accepted', alias: ALIAS_DAEMON, revision: 5 }, 202))

    const toBlink = await saveAliasRails(
      {
        alias: ALIAS_DAEMON,
        state: baseState({ revision: 3, rails }),
        rails,
        lightningAddress: 'alice@blink.sv',
        wallet,
        arkAddress: ARK_ADDR,
        unilateralExitDelay: DELAY,
        network: 'bitcoin',
        isScopeValid: () => true,
        onPhaseChange: (p) => phases.push(p),
      },
      { location: PILOT_LOCATION, fetchImpl, now: () => now },
    )
    expect(toBlink).toEqual({ ok: true, alias: ALIAS_DAEMON, revision: 4 })
    expect(phases).toEqual(['signing', 'posting'])
    expect(prove).toHaveBeenNthCalledWith(
      1,
      wallet,
      ARK_ADDR,
      DELAY,
      await aliasRailsMessage({
        alias: ALIAS_DAEMON,
        arkAddress: ARK_ADDR,
        revision: 3,
        rails,
        expires,
        lightningAddress: 'alice@blink.sv',
      }),
    )
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({
      alias: ALIAS_DAEMON,
      revision: 3,
      rails,
      lightningAddress: 'alice@blink.sv',
      expires,
      owner: FAKE_PROOF,
    })

    const toNative = await saveAliasRails(
      {
        alias: ALIAS_DAEMON,
        state: baseState({ revision: 4, rails, lightningAddress: 'alice@blink.sv' }),
        rails,
        lightningAddress: null,
        wallet,
        arkAddress: ARK_ADDR,
        unilateralExitDelay: DELAY,
        network: 'bitcoin',
        isScopeValid: () => true,
      },
      { location: PILOT_LOCATION, fetchImpl, now: () => now },
    )
    expect(toNative).toEqual({ ok: true, alias: ALIAS_DAEMON, revision: 5 })
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toMatchObject({
      revision: 4,
      lightningAddress: null,
    })

    expect(isValidBlinkAddress('alice@blink.sv')).toBe(true)
    expect(isValidBlinkAddress('Alice@blink.sv')).toBe(false)
    expect(isValidBlinkAddress('alice@sub.blink.sv')).toBe(false)
    expect(isValidBlinkAddress('alice@blink.sv.evil.com')).toBe(false)
    expect(isValidBlinkAddress('alice@getalby.com')).toBe(false)

    vi.mocked(prove).mockClear()
    const rejectedCases = [
      { state: baseState(), rails, lightningAddress: 'alice@getalby.com' },
      { state: baseState(), rails, lightningAddress: 'Alice@blink.sv' },
      { state: baseState(), rails, lightningAddress: 'alice@sub.blink.sv' },
      { state: baseState(), rails: { ark: true, lightning: false, onchain: true }, lightningAddress: 'alice@blink.sv' },
      { state: baseState(), rails: { ark: true, lightning: false, onchain: true }, lightningAddress: null },
      { state: baseState({ hasBolt12: true }), rails, lightningAddress: 'alice@blink.sv' },
      { state: baseState({ hasBolt12: true }), rails, lightningAddress: null },
    ]
    for (const c of rejectedCases) {
      expect(
        await saveAliasRails(
          {
            alias: ALIAS_DAEMON,
            state: c.state,
            rails: c.rails,
            lightningAddress: c.lightningAddress,
            wallet,
            arkAddress: ARK_ADDR,
            unilateralExitDelay: DELAY,
            network: 'bitcoin',
            isScopeValid: () => true,
          },
          { location: PILOT_LOCATION, fetchImpl },
        ),
      ).toEqual({ ok: false, code: 'invalid_lightning' })
    }
    expect(prove).not.toHaveBeenCalled()
  })

  it('confirms committed state only on exact revision, flags, and destination', () => {
    const rails = { ark: false, lightning: true, onchain: false }
    const lnOff = { ark: true, lightning: false, onchain: true }

    // Explicit external address & native (v2)
    expect(
      isAliasRailsCommitConfirmed(
        baseState({ revision: 4, rails, lightningAddress: 'alice@blink.sv', pending: false }),
        { revision: 4, rails, lightningAddress: 'alice@blink.sv' },
      ),
    ).toBe(true)
    expect(
      isAliasRailsCommitConfirmed(baseState({ revision: 4, rails, pending: false }), {
        revision: 4,
        rails,
        lightningAddress: 'alice@blink.sv',
      }),
    ).toBe(false)
    expect(
      isAliasRailsCommitConfirmed(baseState({ revision: 4, rails, lightningAddress: 'bob@blink.sv', pending: false }), {
        revision: 4,
        rails,
        lightningAddress: 'alice@blink.sv',
      }),
    ).toBe(false)
    expect(
      isAliasRailsCommitConfirmed(baseState({ revision: 5, rails, pending: false }), {
        revision: 4,
        rails,
        lightningAddress: null,
      }),
    ).toBe(false)
    // Explicit null or address must never accept hasBolt12
    expect(
      isAliasRailsCommitConfirmed(baseState({ revision: 4, rails, hasBolt12: true, pending: false }), {
        revision: 4,
        rails,
        lightningAddress: null,
      }),
    ).toBe(false)
    expect(
      isAliasRailsCommitConfirmed(baseState({ revision: 4, rails, hasBolt12: true, pending: false }), {
        revision: 4,
        rails,
        lightningAddress: 'alice@blink.sv',
      }),
    ).toBe(false)
    expect(
      isAliasRailsCommitConfirmed(baseState({ revision: 4, rails, pending: false }), {
        revision: 4,
        rails,
        lightningAddress: null,
        priorHasBolt12: true,
      }),
    ).toBe(false)

    // Preserving external address, BOLT12, or native (v1)
    expect(
      isAliasRailsCommitConfirmed(
        baseState({ revision: 4, rails, lightningAddress: 'alice@blink.sv', pending: false }),
        { revision: 4, rails, priorLightningAddress: 'alice@blink.sv' },
      ),
    ).toBe(true)
    expect(
      isAliasRailsCommitConfirmed(baseState({ revision: 4, rails, pending: false }), {
        revision: 4,
        rails,
        priorLightningAddress: 'alice@blink.sv',
      }),
    ).toBe(false)
    expect(
      isAliasRailsCommitConfirmed(baseState({ revision: 4, rails, pending: false }), {
        revision: 4,
        rails,
        priorHasBolt12: true,
      }),
    ).toBe(false)
    expect(
      isAliasRailsCommitConfirmed(baseState({ revision: 4, rails, hasBolt12: true, pending: false }), {
        revision: 4,
        rails,
        priorHasBolt12: true,
      }),
    ).toBe(true)
    expect(
      isAliasRailsCommitConfirmed(baseState({ revision: 4, rails, hasBolt12: true, pending: false }), {
        revision: 4,
        rails,
      }),
    ).toBe(false)
    // Keeping native must reject redirection
    expect(
      isAliasRailsCommitConfirmed(baseState({ revision: 4, rails, pending: false }), {
        revision: 4,
        rails,
      }),
    ).toBe(true)
    expect(
      isAliasRailsCommitConfirmed(
        baseState({ revision: 4, rails, lightningAddress: 'alice@blink.sv', pending: false }),
        { revision: 4, rails },
      ),
    ).toBe(false)

    // Resuming LN from disabled allows unknown preserved address only when explicitly marked
    expect(
      isAliasRailsCommitConfirmed(
        baseState({ revision: 4, rails, lightningAddress: 'alice@blink.sv', pending: false }),
        { revision: 4, rails, priorLightningDisabled: true },
      ),
    ).toBe(true)
    expect(
      isAliasRailsCommitConfirmed(baseState({ revision: 4, rails, pending: false }), {
        revision: 4,
        rails,
        priorLightningDisabled: true,
      }),
    ).toBe(true)
    expect(
      isAliasRailsCommitConfirmed(baseState({ revision: 4, rails, hasBolt12: true, pending: false }), {
        revision: 4,
        rails,
        priorLightningDisabled: true,
      }),
    ).toBe(false)
    expect(
      isAliasRailsCommitConfirmed(baseState({ revision: 4, rails, hasBolt12: true, pending: false }), {
        revision: 4,
        rails,
        priorLightningDisabled: true,
        priorHasBolt12: true,
      }),
    ).toBe(true)
    expect(
      isAliasRailsCommitConfirmed(baseState({ revision: 4, rails, pending: false }), {
        revision: 4,
        rails,
        priorLightningDisabled: true,
        priorHasBolt12: true,
      }),
    ).toBe(false)

    // When LN is off, address must be absent and BOLT12 flag must match
    expect(
      isAliasRailsCommitConfirmed(baseState({ revision: 4, rails: lnOff, pending: false }), {
        revision: 4,
        rails: lnOff,
      }),
    ).toBe(true)
    expect(
      isAliasRailsCommitConfirmed(
        baseState({ revision: 4, rails: lnOff, lightningAddress: 'alice@blink.sv', pending: false }),
        { revision: 4, rails: lnOff },
      ),
    ).toBe(false)
    expect(
      isAliasRailsCommitConfirmed(baseState({ revision: 4, rails: lnOff, pending: false }), {
        revision: 4,
        rails: lnOff,
        lightningAddress: null,
      }),
    ).toBe(false)
    expect(
      isAliasRailsCommitConfirmed(baseState({ revision: 4, rails: lnOff, hasBolt12: true, pending: false }), {
        revision: 4,
        rails: lnOff,
        priorHasBolt12: true,
      }),
    ).toBe(true)
    expect(
      isAliasRailsCommitConfirmed(baseState({ revision: 4, rails: lnOff, pending: false }), {
        revision: 4,
        rails: lnOff,
        priorHasBolt12: true,
      }),
    ).toBe(false)
    expect(
      isAliasRailsCommitConfirmed(baseState({ revision: 4, rails: lnOff, hasBolt12: true, pending: false }), {
        revision: 4,
        rails: lnOff,
      }),
    ).toBe(false)

    // Invalid combined BOLT12 + external address state is never confirmed
    expect(
      isAliasRailsCommitConfirmed(
        baseState({ revision: 4, rails, hasBolt12: true, lightningAddress: 'alice@blink.sv', pending: false }),
        { revision: 4, rails, priorHasBolt12: true },
      ),
    ).toBe(false)
  })

  it('times out a hung initial getAddress, clears timers, and never signs or posts later', async () => {
    vi.useFakeTimers()
    try {
      const addrDeferred = Promise.withResolvers<string>()
      const getAddress = vi.fn(() => addrDeferred.promise)
      const wallet = { getAddress } as unknown as ServiceWorkerWallet
      const fetchImpl = vi.fn<typeof fetch>()
      const phases: string[] = []

      const promise = saveAliasRails(
        {
          alias: ALIAS_DAEMON,
          state: baseState({ revision: 3 }),
          rails: { ark: false, lightning: true, onchain: true },
          wallet,
          arkAddress: ARK_ADDR,
          unilateralExitDelay: DELAY,
          network: 'bitcoin',
          isScopeValid: () => true,
          onPhaseChange: (p) => phases.push(p),
        },
        { location: PILOT_LOCATION, fetchImpl },
      )

      await vi.waitFor(() => expect(getAddress).toHaveBeenCalledTimes(1))
      await vi.advanceTimersByTimeAsync(45_000)
      expect(await promise).toEqual({ ok: false, code: 'unavailable' })
      expect(vi.getTimerCount()).toBe(0)

      addrDeferred.resolve(ARK_ADDR)
      await Promise.resolve()
      await vi.runAllTimersAsync()

      expect(phases).toEqual([])
      expect(prove).not.toHaveBeenCalled()
      expect(getAddress).toHaveBeenCalledTimes(1)
      expect(fetchImpl).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('times out hung signing, ignores late resolution, and never posts', async () => {
    vi.useFakeTimers()
    try {
      const proveDeferred = Promise.withResolvers<typeof FAKE_PROOF>()
      vi.mocked(prove).mockImplementationOnce(() => proveDeferred.promise)
      const getAddress = vi.fn(async () => ARK_ADDR)
      const wallet = { getAddress } as unknown as ServiceWorkerWallet
      const fetchImpl = vi.fn<typeof fetch>()
      const phases: string[] = []

      const promise = saveAliasRails(
        {
          alias: ALIAS_DAEMON,
          state: baseState({ revision: 3 }),
          rails: { ark: false, lightning: true, onchain: true },
          wallet,
          arkAddress: ARK_ADDR,
          unilateralExitDelay: DELAY,
          network: 'bitcoin',
          isScopeValid: () => true,
          onPhaseChange: (p) => phases.push(p),
        },
        { location: PILOT_LOCATION, fetchImpl },
      )

      await vi.waitFor(() => expect(prove).toHaveBeenCalledTimes(1))
      await vi.advanceTimersByTimeAsync(45_000)
      expect(await promise).toEqual({ ok: false, code: 'unavailable' })
      expect(vi.getTimerCount()).toBe(0)

      proveDeferred.resolve(FAKE_PROOF)
      await Promise.resolve()
      await vi.runAllTimersAsync()

      expect(phases).toEqual(['signing'])
      expect(getAddress).toHaveBeenCalledTimes(1)
      expect(fetchImpl).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('times out a hung final getAddress before POST, ignores late resolution, and never posts', async () => {
    vi.useFakeTimers()
    try {
      const secondAddr = Promise.withResolvers<string>()
      const getAddress = vi
        .fn()
        .mockResolvedValueOnce(ARK_ADDR)
        .mockImplementationOnce(() => secondAddr.promise)
      const wallet = { getAddress } as unknown as ServiceWorkerWallet
      const fetchImpl = vi.fn<typeof fetch>()
      const phases: string[] = []

      const promise = saveAliasRails(
        {
          alias: ALIAS_DAEMON,
          state: baseState({ revision: 3 }),
          rails: { ark: false, lightning: true, onchain: true },
          wallet,
          arkAddress: ARK_ADDR,
          unilateralExitDelay: DELAY,
          network: 'bitcoin',
          isScopeValid: () => true,
          onPhaseChange: (p) => phases.push(p),
        },
        { location: PILOT_LOCATION, fetchImpl },
      )

      await vi.waitFor(() => expect(getAddress).toHaveBeenCalledTimes(2))
      await vi.advanceTimersByTimeAsync(45_000)
      expect(await promise).toEqual({ ok: false, code: 'unavailable' })
      expect(vi.getTimerCount()).toBe(0)

      secondAddr.resolve(ARK_ADDR)
      await Promise.resolve()
      await vi.runAllTimersAsync()

      expect(phases).toEqual(['signing'])
      expect(fetchImpl).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('aborts hung signing immediately, clears timers, and ignores late wallet resolution', async () => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      const proveDeferred = Promise.withResolvers<typeof FAKE_PROOF>()
      vi.mocked(prove).mockImplementationOnce(() => proveDeferred.promise)
      const getAddress = vi.fn(async () => ARK_ADDR)
      const wallet = { getAddress } as unknown as ServiceWorkerWallet
      const fetchImpl = vi.fn<typeof fetch>()
      const phases: string[] = []

      const promise = saveAliasRails(
        {
          alias: ALIAS_DAEMON,
          state: baseState({ revision: 3 }),
          rails: { ark: false, lightning: true, onchain: true },
          wallet,
          arkAddress: ARK_ADDR,
          unilateralExitDelay: DELAY,
          network: 'bitcoin',
          isScopeValid: () => true,
          signal: controller.signal,
          onPhaseChange: (p) => phases.push(p),
        },
        { location: PILOT_LOCATION, fetchImpl },
      )

      await vi.waitFor(() => expect(prove).toHaveBeenCalledTimes(1))
      controller.abort()
      expect(await promise).toEqual({ ok: false, code: 'aborted' })
      expect(vi.getTimerCount()).toBe(0)

      proveDeferred.resolve(FAKE_PROOF)
      await Promise.resolve()
      await vi.runAllTimersAsync()

      expect(phases).toEqual(['signing'])
      expect(getAddress).toHaveBeenCalledTimes(1)
      expect(fetchImpl).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the separate 30s POST timeout independent of pre-POST wait time', async () => {
    vi.useFakeTimers()
    try {
      const proveDeferred = Promise.withResolvers<typeof FAKE_PROOF>()
      vi.mocked(prove).mockImplementationOnce(() => proveDeferred.promise)
      const fetchStarted = Promise.withResolvers<void>()
      const fetchImpl = vi.fn<typeof fetch>((_input, init) => {
        fetchStarted.resolve()
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
          })
        })
      })

      const promise = saveAliasRails(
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
        { location: PILOT_LOCATION, fetchImpl },
      )

      await vi.waitFor(() => expect(prove).toHaveBeenCalledTimes(1))
      await vi.advanceTimersByTimeAsync(20_000)
      proveDeferred.resolve(FAKE_PROOF)
      await fetchStarted.promise

      // At 29s into POST (49s total), POST must still be pending because pre-POST timer was cleared.
      await vi.advanceTimersByTimeAsync(29_000)
      expect(vi.getTimerCount()).toBe(1)

      await vi.advanceTimersByTimeAsync(1_000)
      expect(await promise).toEqual({ ok: false, code: 'unavailable' })
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('times out a hung POST and returns unavailable instead of hanging forever', async () => {
    vi.useFakeTimers()
    try {
      const fetchStarted = Promise.withResolvers<void>()
      const fetchImpl = vi.fn<typeof fetch>((_input, init) => {
        fetchStarted.resolve()
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
          })
        })
      })

      const promise = saveAliasRails(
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
        { location: PILOT_LOCATION, fetchImpl },
      )

      await fetchStarted.promise
      await vi.advanceTimersByTimeAsync(30_000)
      expect(await promise).toEqual({ ok: false, code: 'unavailable' })
    } finally {
      vi.useRealTimers()
    }
  })
})
