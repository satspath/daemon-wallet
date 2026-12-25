import { createHash } from 'node:crypto'
import type { ServiceWorkerWallet } from '@arkade-os/sdk'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AliasRails from '../../components/AliasRails'
import { prove } from '../../lib/aliasTransfer'
import { OperatorContext } from '../../providers/operator'
import { pilotArkAddress as ARK_ADDR, pilotBitcoinAddress } from '../fixtures/satspath'
import { mockOperatorContextValue } from '../screens/mocks'

vi.mock('../../lib/aliasTransfer', () => ({
  prove: vi.fn(),
}))

if (!window.PointerEvent) {
  Object.defineProperty(window, 'PointerEvent', { writable: true, configurable: true, value: MouseEvent })
}

const ALIAS_A = 'alice@daemon.satspath.com'
const ALIAS_B = 'alice@satspath.com'
const DIGEST = createHash('sha256').update(ARK_ADDR).digest('hex')
const FAKE_PROOF = {
  type: 'default',
  params: { pubKey: 'aa'.repeat(32) },
  signature: 'bb'.repeat(64),
}

const originalLocation = window.location

const setLocation = (protocol: string, hostname: string, port = '') => {
  const origin = `${protocol}//${hostname}${port ? `:${port}` : ''}`
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...originalLocation, protocol, hostname, port, origin },
  })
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

const renderRails = (override?: Partial<React.ComponentProps<typeof AliasRails>>) =>
  render(
    <OperatorContext.Provider
      value={{
        ...mockOperatorContextValue,
        operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'bitcoin' },
      }}
    >
      <AliasRails
        candidates={[ALIAS_A, ALIAS_B]}
        wallet={makeWallet()}
        arkAddress={ARK_ADDR}
        network='bitcoin'
        hasNetworkMismatch={false}
        isScopeValid={() => true}
        scopeKey='wallet1:bitcoin:ok'
        {...override}
      />
    </OperatorContext.Provider>,
  )

describe('AliasRails', () => {
  beforeEach(() => {
    localStorage.clear()
    setLocation('https:', 'daemon.satspath.com')
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
    vi.mocked(prove).mockResolvedValue(FAKE_PROOF)
  })

  afterEach(() => {
    vi.useRealTimers()
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.clearAllMocks()
  })

  it('renders nothing and never fetches on non-pilot origin, non-mainnet network, or empty candidates', () => {
    const fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchMock)

    setLocation('http:', 'localhost')
    const first = renderRails()
    expect(screen.queryByTestId('alias-rails-section')).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
    first.unmount()

    setLocation('https:', 'daemon.satspath.com')
    const second = renderRails({ network: 'regtest' })
    expect(screen.queryByTestId('alias-rails-section')).toBeNull()
    second.unmount()

    renderRails({ candidates: [] })
    expect(screen.queryByTestId('alias-rails-section')).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('offers the stable LNURL of the alias while Lightning is on, and checks its public endpoint on request', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) =>
      String(input).includes('/.well-known/lnurlp/')
        ? json({
            tag: 'payRequest',
            callback: 'https://lnurl.blink.sv/lnurlp/one/invoice',
            minSendable: 1000,
            maxSendable: 5000000,
            metadata: '[["text/plain","x"],["text/identifier","one@blink.sv"]]',
          })
        : json({
            alias: ALIAS_B,
            digest: DIGEST,
            revision: 1,
            rails: { ark: true, lightning: true, onchain: true },
            pending: false,
            lightningAddress: 'one@blink.sv',
          }),
    )
    vi.stubGlobal('fetch', fetchMock)
    renderRails({ candidates: [ALIAS_B] })

    expect(await screen.findByTestId('alias-rails-lnurl')).toHaveTextContent('Lightning Address QR')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('lightning-alias-check'))
    await waitFor(() => expect(screen.getByTestId('lightning-alias-status')).toHaveTextContent('one@blink.sv'))
    expect(fetchMock.mock.calls[1][0]).toBe('https://satspath.com/.well-known/lnurlp/alice')
  })

  it('renders compact labels, distinguishes unsaved edits, isolates aliases, locks after 202 until confirmed, and allows Ark reactivation', async () => {
    const onPublished = vi.fn()
    const stateMap = new Map([
      [
        ALIAS_A,
        {
          alias: ALIAS_A,
          digest: DIGEST,
          revision: 1,
          rails: { ark: true, lightning: true, onchain: true },
          pending: false,
        },
      ],
      [
        ALIAS_B,
        {
          alias: ALIAS_B,
          digest: DIGEST,
          revision: 7,
          rails: { ark: true, lightning: true, onchain: true },
          pending: false,
        },
      ],
    ])
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      if (!init || init.method === 'GET') {
        const alias = new URL(url, 'https://daemon.satspath.com').searchParams.get('alias') ?? ''
        return json(stateMap.get(alias), 200)
      }
      const body = JSON.parse(String(init.body))
      const current = stateMap.get(ALIAS_A)!
      stateMap.set(ALIAS_A, { ...current, pending: true })
      return json({ status: 'accepted', alias: body.alias, revision: body.revision + 1 }, 202)
    })
    vi.stubGlobal('fetch', fetchMock)

    renderRails({ onPublished })

    await waitFor(() => expect(screen.getByTestId('alias-rail-ark')).toHaveAttribute('aria-checked', 'true'))
    const section = screen.getByTestId('alias-rails-section')
    expect(section).toHaveTextContent('Payment rails')
    expect(section).toHaveTextContent('Lightning')
    expect(section).toHaveTextContent('Arkade')
    expect(section).toHaveTextContent('Bitcoin on-chain')
    expect(section).not.toHaveTextContent('Active')
    expect(section).not.toHaveTextContent('Inactive')
    expect(screen.getByTestId('alias-rails-save')).toBeDisabled()

    // Disable Lightning and Arkade on alias A, leaving only Bitcoin on-chain.
    fireEvent.click(screen.getByTestId('alias-rail-lightning'))
    fireEvent.click(screen.getByTestId('alias-rail-ark'))
    expect(section).toHaveTextContent('Unsaved changes.')

    // Last active rail cannot be disabled.
    expect(screen.getByTestId('alias-rail-onchain')).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('alias-rail-onchain')).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(screen.getByTestId('alias-rail-onchain'))
    expect(screen.getByTestId('alias-rail-onchain')).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('alias-rails-save')).toBeEnabled()

    // Save explicitly -> POST 202 -> re-read GET returning active state + pending: true.
    fireEvent.click(screen.getByTestId('alias-rails-save'))

    await waitFor(() => {
      expect(screen.getByTestId('alias-rails-pending')).toBeInTheDocument()
      expect(screen.getByTestId('alias-rail-ark')).toHaveAttribute('aria-checked', 'true')
      expect(screen.getByTestId('alias-rail-ark')).toHaveAttribute('aria-disabled', 'true')
    })
    expect(screen.getByTestId('alias-rails-save')).toBeDisabled()
    expect(onPublished).not.toHaveBeenCalled()

    // Switching to alias B is unaffected.
    fireEvent.change(screen.getByTestId('alias-rails-select'), { target: { value: ALIAS_B } })
    await waitFor(() => {
      expect(screen.queryByTestId('alias-rails-pending')).not.toBeInTheDocument()
      expect(screen.getByTestId('alias-rail-ark')).not.toHaveAttribute('aria-disabled', 'true')
    })

    // Switching back to alias A while revision 2 is still unconfirmed keeps it locked!
    stateMap.set(ALIAS_A, {
      alias: ALIAS_A,
      digest: DIGEST,
      revision: 1,
      rails: { ark: true, lightning: true, onchain: true },
      pending: false, // stale GET with old revision
    })
    fireEvent.change(screen.getByTestId('alias-rails-select'), { target: { value: ALIAS_A } })
    await waitFor(() => {
      expect(screen.getByTestId('alias-rails-pending')).toBeInTheDocument()
      expect(screen.getByTestId('alias-rail-ark')).toHaveAttribute('aria-checked', 'true')
      expect(screen.getByTestId('alias-rail-ark')).toHaveAttribute('aria-disabled', 'true')
    })
    expect(screen.getByTestId('alias-rails-save')).toBeDisabled()
    expect(onPublished).not.toHaveBeenCalled()

    // Once revision 2 is published, manual refresh confirms, clears pending notice, unlocks, and calls onPublished.
    stateMap.set(ALIAS_A, {
      alias: ALIAS_A,
      digest: DIGEST,
      revision: 2,
      rails: { ark: false, lightning: false, onchain: true },
      pending: false,
    })
    fireEvent.click(screen.getByTestId('alias-rails-refresh'))
    await waitFor(() => expect(screen.getByTestId('alias-rail-ark')).toHaveAttribute('aria-checked', 'false'))
    expect(screen.queryByTestId('alias-rails-pending')).not.toBeInTheDocument()
    expect(onPublished).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('alias-rail-onchain')).toHaveAttribute('aria-disabled', 'true')

    // Reactivate Arkade and save at revision 2.
    fireEvent.click(screen.getByTestId('alias-rail-ark'))
    expect(screen.getByTestId('alias-rail-onchain')).not.toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(screen.getByTestId('alias-rails-save'))

    await waitFor(() => {
      expect(prove).toHaveBeenCalledTimes(2)
      expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2)
    })
    const postCalls = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')
    expect(JSON.parse(String(postCalls[0][1]?.body))).toMatchObject({
      alias: ALIAS_A,
      revision: 1,
      rails: { ark: false, lightning: false, onchain: true },
    })
    expect(JSON.parse(String(postCalls[1][1]?.body))).toMatchObject({
      alias: ALIAS_A,
      revision: 2,
      rails: { ark: true, lightning: false, onchain: true },
    })
    expect(setItemSpy).not.toHaveBeenCalled()
    expect(JSON.stringify(fetchMock.mock.calls.filter(([, init]) => !init || init.method === 'GET'))).not.toContain(
      ARK_ADDR,
    )
  })

  it('keeps editor locked if post-202 GET fails and clears pending via bounded auto-refresh once confirmed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const onPublished = vi.fn()
    let getCount = 0
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      if (!init || init.method === 'GET') {
        getCount += 1
        if (getCount === 1) {
          return json({
            alias: ALIAS_A,
            digest: DIGEST,
            revision: 1,
            rails: { ark: true, lightning: true, onchain: true },
            pending: false,
          })
        }
        if (getCount === 2) {
          return json({ error: 'unavailable' }, 503)
        }
        return json({
          alias: ALIAS_A,
          digest: DIGEST,
          revision: 2,
          rails: { ark: false, lightning: true, onchain: true },
          pending: false,
        })
      }
      return json({ status: 'accepted', alias: ALIAS_A, revision: 2 }, 202)
    })
    vi.stubGlobal('fetch', fetchMock)

    renderRails({ candidates: [ALIAS_A], onPublished })
    await waitFor(() => {
      expect(screen.getByTestId('alias-rail-ark')).not.toHaveAttribute('aria-disabled', 'true')
    })

    fireEvent.click(screen.getByTestId('alias-rail-ark'))
    fireEvent.click(screen.getByTestId('alias-rails-save'))
    // Wait for POST 202 + the immediate re-read GET (503).
    await waitFor(() => {
      expect(screen.getByTestId('alias-rails-pending')).toBeInTheDocument()
      expect(screen.getByTestId('alias-rails-error')).toBeInTheDocument()
    })

    // GET failed after 202: MUST stay locked with pending + error notices.
    expect(screen.getByTestId('alias-rail-ark')).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByTestId('alias-rails-save')).toBeDisabled()

    // Bounded auto-refresh picks up revision 2, clears pending and error, and calls onPublished.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    await waitFor(() => {
      expect(screen.queryByTestId('alias-rails-pending')).not.toBeInTheDocument()
      expect(screen.queryByTestId('alias-rails-error')).not.toBeInTheDocument()
      expect(screen.getByTestId('alias-rail-ark')).toHaveAttribute('aria-checked', 'false')
      expect(screen.getByTestId('alias-rail-ark')).not.toHaveAttribute('aria-disabled', 'true')
      expect(onPublished).toHaveBeenCalledTimes(1)
    })
  })

  it('ignores stale GET responses when switching aliases quickly', async () => {
    const first = Promise.withResolvers<Response>()
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const alias = new URL(String(input), 'https://daemon.satspath.com').searchParams.get('alias')
      if (alias === ALIAS_A) return first.promise
      return json({
        alias: ALIAS_B,
        digest: DIGEST,
        revision: 9,
        rails: { ark: false, lightning: true, onchain: true },
        pending: false,
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    renderRails()
    fireEvent.change(screen.getByTestId('alias-rails-select'), { target: { value: ALIAS_B } })

    await waitFor(() => expect(screen.getByTestId('alias-rail-ark')).toHaveAttribute('aria-checked', 'false'))

    await act(async () => {
      first.resolve(
        json({
          alias: ALIAS_A,
          digest: DIGEST,
          revision: 1,
          rails: { ark: true, lightning: false, onchain: false },
          pending: false,
        }),
      )
      await first.promise
    })

    expect(screen.getByTestId('alias-rail-ark')).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByTestId('alias-rail-lightning')).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('alias-rail-onchain')).toHaveAttribute('aria-checked', 'true')
  })

  it('blocks saving when registry digest mismatches the active wallet address', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      json({
        alias: ALIAS_A,
        digest: 'f'.repeat(64),
        revision: 1,
        rails: { ark: true, lightning: true, onchain: true },
        pending: false,
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    renderRails({ candidates: [ALIAS_A] })
    await waitFor(() => expect(screen.getByTestId('alias-rails-error')).toBeInTheDocument())
    expect(screen.getByTestId('alias-rail-ark')).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByTestId('alias-rails-save')).toBeDisabled()
    expect(prove).not.toHaveBeenCalled()
  })

  it('re-reads fresh state on 409 conflict and preserves the conflict alert', async () => {
    let getCount = 0
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      if (!init || init.method === 'GET') {
        getCount += 1
        return json({
          alias: ALIAS_A,
          digest: DIGEST,
          revision: getCount,
          rails: { ark: true, lightning: true, onchain: true },
          pending: false,
        })
      }
      return json({ error: 'conflict' }, 409)
    })
    vi.stubGlobal('fetch', fetchMock)

    renderRails({ candidates: [ALIAS_A] })
    await waitFor(() => expect(screen.getByTestId('alias-rail-lightning')).not.toHaveAttribute('aria-disabled', 'true'))
    fireEvent.click(screen.getByTestId('alias-rail-lightning'))
    fireEvent.click(screen.getByTestId('alias-rails-save'))

    await waitFor(() => expect(screen.getByTestId('alias-rails-error')).toBeInTheDocument())
    await waitFor(() => expect(getCount).toBe(2))
  })

  it('defaults to KEEP unchanged, never auto-applies saved Blink address, and confirms v2 only on exact GET match', async () => {
    const onPublished = vi.fn()
    const onBusyChange = vi.fn()
    let getCount = 0
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      if (!init || init.method === 'GET') {
        getCount += 1
        if (getCount === 1) {
          return json({
            alias: ALIAS_A,
            digest: DIGEST,
            revision: 1,
            rails: { ark: false, lightning: true, onchain: false },
            pending: false,
          })
        }
        return json({
          alias: ALIAS_A,
          digest: DIGEST,
          revision: 2,
          rails: { ark: false, lightning: true, onchain: false },
          lightningAddress: 'alice@blink.sv',
          pending: false,
        })
      }
      return json({ status: 'accepted', alias: ALIAS_A, revision: 2 }, 202)
    })
    vi.stubGlobal('fetch', fetchMock)

    const view = renderRails({
      candidates: [ALIAS_A, ALIAS_B],
      savedLightningAddress: 'alice@blink.sv',
      onPublished,
      onBusyChange,
    })

    await waitFor(() => expect(screen.getByTestId('alias-rails-ln-keep')).toBeChecked())
    // Even with Lightning-only rails, saved Blink address is NOT auto-selected or enabled for save.
    expect(screen.getByTestId('alias-rails-ln-external')).not.toBeChecked()
    expect(screen.getByTestId('alias-rails-save')).toHaveTextContent('Publish alias changes')
    expect(screen.getByTestId('alias-rails-save')).toBeDisabled()
    expect(screen.queryByTestId('alias-rails-destination-review')).toBeNull()

    // Explicit selection shows full review with alias + destination + public redirect notice even when rails stay the same.
    fireEvent.click(screen.getByTestId('alias-rails-ln-external'))
    const review = screen.getByTestId('alias-rails-destination-review')
    expect(review).toHaveTextContent(ALIAS_A)
    expect(review).toHaveTextContent('alice@blink.sv')
    expect(review).toHaveTextContent('public and sends future Lightning payments')
    expect(screen.getByTestId('alias-rails-save')).toBeEnabled()

    fireEvent.click(screen.getByTestId('alias-rails-save'))
    await waitFor(() => expect(screen.getByTestId('alias-rails-confirmed')).toBeInTheDocument())
    const confirmed = screen.getByTestId('alias-rails-confirmed')
    expect(confirmed).toHaveTextContent(ALIAS_A)
    expect(confirmed).toHaveTextContent('alice@blink.sv')
    expect(confirmed).toHaveTextContent('Verify via Nostr')
    expect(onPublished).toHaveBeenCalledTimes(1)
    expect(onBusyChange).toHaveBeenCalledWith(true)
    expect(onBusyChange).toHaveBeenLastCalledWith(false)

    const postBody = JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')?.[1]?.body))
    expect(postBody).toMatchObject({
      alias: ALIAS_A,
      revision: 1,
      rails: { ark: false, lightning: true, onchain: false },
      lightningAddress: 'alice@blink.sv',
    })

    // Temporarily empty candidates during refresh must preserve selected alias and confirmed feedback.
    view.rerender(
      <OperatorContext.Provider
        value={{
          ...mockOperatorContextValue,
          operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'bitcoin' },
        }}
      >
        <AliasRails
          candidates={[]}
          wallet={makeWallet()}
          arkAddress={ARK_ADDR}
          network='bitcoin'
          hasNetworkMismatch={false}
          isScopeValid={() => true}
          scopeKey='wallet1:bitcoin:ok'
          savedLightningAddress='alice@blink.sv'
          onPublished={onPublished}
          onBusyChange={onBusyChange}
        />
      </OperatorContext.Provider>,
    )
    expect(screen.getByTestId('alias-rails-section')).toBeInTheDocument()
    expect(screen.getByTestId('alias-rails-select')).toHaveValue(ALIAS_A)
    expect(screen.getByTestId('alias-rails-confirmed')).toHaveTextContent(ALIAS_A)

    fetchMock.mockResolvedValueOnce(
      json({
        alias: ALIAS_A,
        digest: DIGEST,
        revision: 3,
        pending: false,
        rails: { ark: true, lightning: true, onchain: true },
      }),
    )
    fireEvent.click(screen.getByTestId('alias-rails-refresh'))
    await waitFor(() => expect(screen.queryByTestId('alias-rails-confirmed')).toBeNull())
  })

  it('does not show false success if post-202 GET returns mismatched destination', async () => {
    const onPublished = vi.fn()
    let getCount = 0
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      if (!init || init.method === 'GET') {
        getCount += 1
        return json({
          alias: ALIAS_A,
          digest: DIGEST,
          revision: getCount === 1 ? 1 : 2,
          rails: { ark: true, lightning: true, onchain: true },
          pending: false,
        })
      }
      return json({ status: 'accepted', alias: ALIAS_A, revision: 2 }, 202)
    })
    vi.stubGlobal('fetch', fetchMock)

    renderRails({
      candidates: [ALIAS_A],
      savedLightningAddress: 'alice@blink.sv',
      onPublished,
    })

    await waitFor(() => expect(screen.getByTestId('alias-rails-ln-external')).toBeEnabled())
    fireEvent.click(screen.getByTestId('alias-rails-ln-external'))
    fireEvent.click(screen.getByTestId('alias-rails-save'))

    await waitFor(() => expect(screen.getByTestId('alias-rails-error')).toBeInTheDocument())
    expect(screen.queryByTestId('alias-rails-confirmed')).toBeNull()
    expect(onPublished).not.toHaveBeenCalled()
  })

  it('restores native wallet, resets destination on LN disable or alias switch, rejects non-Blink, and locks BOLT12', async () => {
    const stateMap = new Map<string, Record<string, unknown>>([
      [
        ALIAS_A,
        {
          alias: ALIAS_A,
          digest: DIGEST,
          revision: 3,
          rails: { ark: true, lightning: true, onchain: true },
          lightningAddress: 'old@blink.sv',
          pending: false,
        },
      ],
      [
        ALIAS_B,
        {
          alias: ALIAS_B,
          digest: DIGEST,
          revision: 4,
          rails: { ark: true, lightning: true, onchain: true },
          hasBolt12: true,
          pending: false,
        },
      ],
    ])
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      if (!init || init.method === 'GET') {
        const alias = new URL(String(input), 'https://daemon.satspath.com').searchParams.get('alias') ?? ''
        return json(stateMap.get(alias), 200)
      }
      const body = JSON.parse(String(init.body))
      stateMap.set(ALIAS_A, {
        alias: ALIAS_A,
        digest: DIGEST,
        revision: body.revision + 1,
        rails: body.rails,
        pending: false,
      })
      return json({ status: 'accepted', alias: body.alias, revision: body.revision + 1 }, 202)
    })
    vi.stubGlobal('fetch', fetchMock)

    // Non-@blink.sv saved address cannot be selected.
    const view = renderRails({ candidates: [ALIAS_A, ALIAS_B], savedLightningAddress: 'alice@getalby.com' })
    await waitFor(() => expect(screen.getByTestId('alias-rails-current-receiver')).toHaveTextContent('old@blink.sv'))
    expect(screen.getByTestId('alias-rails-btc-alias')).toBeInTheDocument()
    expect(screen.getByTestId('alias-rails-btc-value')).toHaveTextContent('alice@btc.daemon.satspath.com')
    expect(screen.queryByTestId('alias-rails-ln-external')).toBeNull()
    expect(screen.getByTestId('alias-rails-blink-only-note')).toBeInTheDocument()

    // Select restore native, then disable Lightning -> resets back to keep so no accidental v2 change is posted.
    fireEvent.click(screen.getByTestId('alias-rails-ln-native'))
    expect(screen.getByTestId('alias-rails-destination-review')).toHaveTextContent(ALIAS_A)
    fireEvent.click(screen.getByTestId('alias-rail-lightning'))
    expect(screen.queryByTestId('alias-rails-destination-review')).toBeNull()
    expect(screen.getByTestId('alias-rails-lightning-disabled')).toBeInTheDocument()

    // Re-enable Lightning, select native, and switch to alias B (BOLT12) -> locked with no offer shown and @btc. helper hidden.
    fireEvent.click(screen.getByTestId('alias-rail-lightning'))
    fireEvent.click(screen.getByTestId('alias-rails-ln-native'))
    fireEvent.change(screen.getByTestId('alias-rails-select'), { target: { value: ALIAS_B } })
    await waitFor(() => expect(screen.getByTestId('alias-rails-bolt12-locked')).toBeInTheDocument())
    expect(screen.queryByTestId('alias-rails-btc-alias')).toBeNull()
    expect(screen.queryByTestId('alias-rails-ln-external')).toBeNull()
    expect(screen.queryByTestId('alias-rails-ln-native')).toBeNull()
    expect(screen.queryByTestId('alias-rails-destination-review')).toBeNull()

    // Switch back to alias A: selection reset to keep; explicitly restore native and confirm.
    fireEvent.change(screen.getByTestId('alias-rails-select'), { target: { value: ALIAS_A } })
    await waitFor(() => expect(screen.getByTestId('alias-rails-ln-keep')).toBeChecked())
    expect(screen.getByTestId('alias-rails-btc-alias')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('alias-rails-ln-native'))
    fireEvent.click(screen.getByTestId('alias-rails-save'))
    await waitFor(() => expect(screen.getByTestId('alias-rails-confirmed')).toHaveTextContent('this wallet'))

    const postBody = JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')?.[1]?.body))
    expect(postBody).toMatchObject({ alias: ALIAS_A, revision: 3, lightningAddress: null })
    view.unmount()
  })

  it('copies the @btc. alias and hides it when on-chain is disabled', async () => {
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    let onchain = true
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json({
          alias: ALIAS_A,
          digest: DIGEST,
          revision: 1,
          rails: { ark: true, lightning: true, onchain },
          pending: false,
        }),
      ),
    )
    const first = renderRails({ candidates: [ALIAS_A] })
    const copyBtn = await screen.findByTestId('alias-rails-btc-copy')
    fireEvent.click(copyBtn)
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('alice@btc.daemon.satspath.com'))
    expect(copyBtn).toHaveTextContent('Copied')
    first.unmount()

    onchain = false
    const second = renderRails({ candidates: [ALIAS_A] })
    await waitFor(() => expect(screen.getByTestId('alias-rail-onchain')).toBeInTheDocument())
    expect(screen.queryByTestId('alias-rails-btc-alias')).toBeNull()
    second.unmount()
  })

  it('releases busy guard on signing failure and unmount', async () => {
    const onBusyChange = vi.fn()
    vi.mocked(prove).mockRejectedValueOnce(new Error('User rejected'))
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () =>
        json({
          alias: ALIAS_A,
          digest: DIGEST,
          revision: 1,
          rails: { ark: true, lightning: true, onchain: true },
          pending: false,
        }),
      ),
    )

    const view = renderRails({ candidates: [ALIAS_A], onBusyChange })
    await waitFor(() => expect(screen.getByTestId('alias-rail-ark')).not.toHaveAttribute('aria-disabled', 'true'))
    fireEvent.click(screen.getByTestId('alias-rail-ark'))
    fireEvent.click(screen.getByTestId('alias-rails-save'))

    await waitFor(() => expect(screen.getByTestId('alias-rails-error')).toBeInTheDocument())
    expect(onBusyChange).toHaveBeenCalledWith(true)
    expect(onBusyChange).toHaveBeenLastCalledWith(false)
    view.unmount()
    expect(onBusyChange).toHaveBeenLastCalledWith(false)
  })

  it.each([
    ['Lightning is turned off', 'alias-rail-lightning', 1],
    ['Lightning stays on without an offer', 'alias-rail-ark', 0],
  ])('after saving, publishes the address of this wallet only when Phoenix allows it: %s', async (_, rail, times) => {
    vi.stubEnv('VITE_BIP353', 'true')
    let rails = { ark: true, lightning: true, onchain: true }
    let revision = 1
    const published: Record<string, unknown>[] = []
    const status = (address: string | null) => ({
      alias: ALIAS_A,
      enabled: address !== null,
      fixed: address !== null,
      verification_status: address ? 'verified' : 'none',
      current_address: address,
      bolt12: null,
      bolt12_expires_at: null,
      dns: { name: 'n', status: 'off', uri: null, error: null, ttl: 60, verified_at: null },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input)
        const body = init?.body ? JSON.parse(String(init.body)) : undefined
        if (url.endsWith('/challenge')) return json({ nonce: 'nonce' })
        if (url.includes('/bip353/boarding')) {
          published.push(body)
          return json(status(body.address))
        }
        if (url.includes('/bip353/')) return json(status(null))
        if (init?.method === 'POST') {
          rails = body.rails
          revision += 1
          return json({ status: 'accepted', alias: ALIAS_A, revision }, 202)
        }
        return json({ alias: ALIAS_A, digest: DIGEST, revision, rails, pending: false })
      }),
    )
    const wallet = {
      getAddress: async () => ARK_ADDR,
      getBoardingAddress: async () => pilotBitcoinAddress,
    } as unknown as ServiceWorkerWallet
    renderRails({ candidates: [ALIAS_A], wallet })
    expect(await screen.findByTestId('bip353-native')).toBeInTheDocument()
    expect(published).toEqual([])

    fireEvent.click(screen.getByTestId(rail))
    fireEvent.click(screen.getByTestId('alias-rails-save'))
    expect(await screen.findByTestId('alias-rails-confirmed')).toBeInTheDocument()
    if (times) expect(await screen.findByTestId('bip353-address')).toHaveTextContent(pilotBitcoinAddress)
    else await act(() => new Promise((r) => setTimeout(r, 50)))
    expect(published).toHaveLength(times)
    if (times) expect(published[0]).toMatchObject({ alias: ALIAS_A, address: pilotBitcoinAddress })
  })
})
