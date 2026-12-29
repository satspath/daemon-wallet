import { createHash } from 'node:crypto'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AliasPanel from '../../components/AliasPanel'
import { getLocalPublicKeysStorageKey, saveLocalPublicKeys } from '../../lib/aliasClaim'
import { prove } from '../../lib/aliasTransfer'
import { saveWalletToStorage } from '../../lib/storage'
import { FlowContext, type InitInfo } from '../../providers/flow'
import { OperatorContext } from '../../providers/operator'
import { WalletContext } from '../../providers/wallet'
import {
  operatorPin,
  pilotArkAddress as PILOT_ARK,
  pilotLnurl,
  pilotBitcoinAddress as PILOT_BTC,
} from '../fixtures/satspath'
import lightning from '../fixtures/sdk-signed-lightning.json'
import { mockFlowContextValue, mockOperatorContextValue, mockWalletContextValue, mockSvcWallet } from '../screens/mocks'

vi.mock('../../components/SheetModal', () => ({
  default: ({ isOpen, children, ariaLabel }: { isOpen: boolean; children?: React.ReactNode; ariaLabel?: string }) =>
    isOpen ? (
      <div role='dialog' aria-label={ariaLabel} data-testid='sheet-modal'>
        {children}
      </div>
    ) : null,
}))

vi.mock('../../lib/receive/lnurlRail', async (original) => ({
  ...(await original<typeof import('../../lib/receive/lnurlRail')>()),
  useLnurlRail: ({ enabled }: { enabled: boolean }) =>
    enabled ? { status: 'ready', receiver: { lnurl: pilotLnurl } } : { status: 'off' },
}))
const receiveNames = vi.hoisted(() =>
  vi.fn<() => { aliases: string[]; managementCandidates: string[]; arkDisabledAliases?: string[]; pending: boolean }>(),
)
vi.mock('../../hooks/useReceiveAliases', () => ({ useReceiveAliases: () => receiveNames() }))
vi.mock('../../lib/aliasTransfer', () => ({ prove: vi.fn() }))

if (!window.PointerEvent) {
  Object.defineProperty(window, 'PointerEvent', { writable: true, configurable: true, value: MouseEvent })
}
const IDENTITY_PUBKEY = lightning.signed.profile.identity_pubkey
const RECEIVER_PUBKEY = lightning.receiver
const OPERATOR_PUBKEY = operatorPin
const OTHER_WALLET_PUBKEY = RECEIVER_PUBKEY

const originalLocation = window.location
const originalClipboard = navigator.clipboard

const setLocation = (protocol: string, hostname: string) => {
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      ...originalLocation,
      protocol,
      hostname,
      port: '',
      origin: `${protocol}//${hostname}`,
    },
  })
}

const renderPanel = (options?: {
  walletPubkey?: string
  network?: string
  operatorNetwork?: string
  draft?: InitInfo['aliasDraft']
}) => {
  const walletPubkey = options?.walletPubkey ?? IDENTITY_PUBKEY
  const network = options?.network ?? 'bitcoin'
  const operatorNetwork = options?.operatorNetwork ?? network

  const pilotService = {
    ...mockSvcWallet,
    getAddress: async () => PILOT_ARK,
    getBoardingAddress: async () => PILOT_BTC,
  } as unknown as import('@arkade-os/sdk').ServiceWorkerWallet
  return render(
    <OperatorContext.Provider
      value={{
        ...mockOperatorContextValue,
        operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: operatorNetwork },
      }}
    >
      <WalletContext.Provider
        value={{
          ...mockWalletContextValue,
          svcWallet: pilotService,
          wallet: { ...mockWalletContextValue.wallet, pubkey: walletPubkey, network: network as '' },
        }}
      >
        {options?.draft ? (
          <FlowContext.Provider value={{ ...mockFlowContextValue, initInfo: { aliasDraft: options.draft } }}>
            <AliasPanel />
          </FlowContext.Provider>
        ) : (
          <AliasPanel />
        )}
      </WalletContext.Provider>
    </OperatorContext.Provider>,
  )
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

describe('AliasPanel', () => {
  beforeEach(() => {
    receiveNames.mockReturnValue({ aliases: [], managementCandidates: [], pending: false })
    localStorage.clear()
    setLocation('https:', 'wallet.example.com')
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
  })

  afterEach(() => {
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: originalClipboard })
    vi.unstubAllGlobals()
  })

  it('shows verified public aliases in the SatsPath card while keeping keys private', () => {
    const aliases = [
      'alice@satspath.com',
      'bob@satspath.com',
      'eve@satspath.com',
      'alice@daemon.satspath.com',
      'bob@daemon.satspath.com',
    ]
    receiveNames.mockReturnValue({ aliases, managementCandidates: [], pending: false })
    renderPanel()
    expect(screen.getAllByTestId('alias-home-value').map((row) => row.textContent)).toEqual(aliases)
    expect(screen.getByTestId('alias-panel')).not.toHaveTextContent(IDENTITY_PUBKEY)
  })

  it('lists Ark-disabled aliases separately and opens payment rails for the selected alias', async () => {
    setLocation('https:', 'daemon.satspath.com')
    saveWalletToStorage({ pubkey: IDENTITY_PUBKEY, network: 'bitcoin', nextRollover: 0 })
    const active = 'active@daemon.satspath.com'
    const inactive = 'other@satspath.com'
    receiveNames.mockReturnValue({
      aliases: [active],
      managementCandidates: [active, inactive],
      arkDisabledAliases: [inactive],
      pending: false,
    })
    const request = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        alias: inactive,
        digest: createHash('sha256').update(PILOT_ARK).digest('hex'),
        revision: 3,
        rails: { ark: false, lightning: true, onchain: false },
        pending: false,
      }),
    )
    vi.stubGlobal('fetch', request)
    renderPanel()
    expect(screen.getByTestId('alias-home-value')).toHaveTextContent(active)
    expect(await screen.findByTestId('alias-ark-disabled')).toHaveTextContent('Ark disabled')
    fireEvent.click(screen.getByRole('button', { name: inactive + ' Manage' }))
    await waitFor(() => expect(screen.getByTestId('alias-rails-select')).toHaveValue(inactive))
    await waitFor(() => expect(screen.getByTestId('alias-rail-ark')).toHaveAttribute('aria-checked', 'false'))
    expect(screen.getByTestId('alias-rail-lightning')).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('alias-keys-scope')).toHaveTextContent(inactive)
    fireEvent.change(screen.getByTestId('alias-rails-select'), { target: { value: active } })
    expect(screen.getByTestId('alias-keys-scope')).toHaveTextContent(active)
    expect(request.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true)
  })

  it('passes unverified management candidates only to the rail manager in the Pub keys tab', async () => {
    setLocation('https:', 'daemon.satspath.com')
    saveWalletToStorage({ pubkey: IDENTITY_PUBKEY, network: 'bitcoin', nextRollover: 0 })
    receiveNames.mockReturnValue({
      aliases: [],
      managementCandidates: ['alice@daemon.satspath.com'],
      pending: true,
    })
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () =>
        jsonResponse({
          alias: 'alice@daemon.satspath.com',
          digest: '0'.repeat(64),
          revision: 1,
          rails: { ark: false, lightning: false, onchain: true },
          pending: false,
        }),
      ),
    )

    renderPanel()
    // Directory match must never render as a verified home alias.
    expect(screen.queryByTestId('alias-home-value')).toBeNull()
    expect(screen.queryByTestId('alias-ark-disabled')).toBeNull()

    fireEvent.click(screen.getByTestId('alias-open-keys'))
    await waitFor(() => expect(screen.getByTestId('alias-rails-select')).toHaveValue('alice@daemon.satspath.com'))
  })

  it('keeps home entry compact without exposing saved keys or host details', () => {
    saveLocalPublicKeys(
      { walletId: IDENTITY_PUBKEY, network: 'bitcoin' },
      { identityPubkey: IDENTITY_PUBKEY, lightningReceiverPubkey: RECEIVER_PUBKEY },
    )

    renderPanel()

    const panel = screen.getByTestId('alias-panel')
    expect(panel).toHaveTextContent('SatsPath')
    expect(screen.queryByTestId('alias-open-founders')).toBeNull()
    expect(screen.getByTestId('alias-open-claim')).toHaveTextContent('Claim alias')
    expect(screen.getByTestId('alias-open-keys')).toHaveTextContent('Public keys')
    expect(panel).not.toHaveTextContent(IDENTITY_PUBKEY)
    expect(panel).not.toHaveTextContent(RECEIVER_PUBKEY)
    expect(panel).not.toHaveTextContent('wallet.example.com')
    expect(screen.queryByTestId('sheet-modal')).not.toBeInTheDocument()
  })

  it('keeps the transfer shortcut in Public keys on the hosted wallet', async () => {
    setLocation('https:', 'daemon.satspath.com')
    saveWalletToStorage({ pubkey: IDENTITY_PUBKEY, network: 'bitcoin', nextRollover: 0 })
    renderPanel()
    fireEvent.click(screen.getByTestId('alias-open-keys'))
    const advanced = screen.getByTestId('alias-advanced')
    expect(advanced).not.toHaveAttribute('open')
    fireEvent.click(advanced.querySelector('summary')!)
    const link = (await screen.findAllByRole('button', { name: 'Transfer alias' })).find((el) =>
      screen.getByTestId('alias-keys-panel').contains(el),
    )!
    expect(screen.getByTestId('alias-keys-panel')).toContainElement(link)
    expect(screen.getByTestId('alias-panel')).not.toContainElement(link)
    fireEvent.click(link)
    expect(screen.queryByTestId('alias-keys-panel')).toBeNull()
    expect(await screen.findByRole('heading', { name: 'Transfer alias' })).toBeVisible()
  })

  it('supports opening either tab and keyboard switching between tabs', () => {
    renderPanel()

    fireEvent.click(screen.getByTestId('alias-open-keys'))
    expect(screen.getByTestId('alias-tab-keys')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('alias-keys-panel')).toBeInTheDocument()

    const tablist = screen.getByRole('tablist')
    fireEvent.keyDown(tablist, { key: 'ArrowLeft' })
    expect(screen.getByTestId('alias-tab-claim')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('alias-claim-panel')).toBeInTheDocument()

    fireEvent.keyDown(tablist, { key: 'End' })
    expect(screen.getByTestId('alias-tab-keys')).toHaveAttribute('aria-selected', 'true')

    fireEvent.keyDown(tablist, { key: 'Home' })
    expect(screen.getByTestId('alias-tab-claim')).toHaveAttribute('aria-selected', 'true')
  })

  it('shows chelo as the empty claim placeholder and describes the identity key vs on-chain addresses', () => {
    saveWalletToStorage({ pubkey: IDENTITY_PUBKEY, network: 'bitcoin', nextRollover: 0 })
    renderPanel()
    fireEvent.click(screen.getByTestId('alias-open-claim'))

    const aliasInput = screen.getByTestId('alias-claim-name-input')
    expect(aliasInput).toHaveAttribute('placeholder', 'chelo')
    expect(aliasInput).toHaveValue('')
    fireEvent.change(aliasInput, { target: { value: 'alice-' } })
    expect(aliasInput).toHaveAttribute('aria-invalid', 'true')
    expect(aliasInput).toHaveAccessibleDescription(/no leading or trailing hyphen/)
    fireEvent.change(aliasInput, { target: { value: 'alice' } })
    expect(aliasInput).toHaveAttribute('aria-invalid', 'false')
    expect(aliasInput).toHaveAccessibleDescription(/wallet\.example\.com/)

    fireEvent.click(screen.getByTestId('alias-tab-keys'))
    const identityInput = screen.getByTestId('alias-input-identityPubkey')
    const identityHelp = screen.getByTestId('alias-identity-key-help')
    expect(identityHelp).toHaveTextContent(
      'This key verifies your signed profile. To receive on-chain bitcoin, use a Bitcoin address.',
    )
    expect(identityInput.getAttribute('aria-describedby')).toBe('alias-key-identity-help alias-keys-format-hint')
    expect(screen.getByText(/Never enter private keys, nsec values, or recovery phrases\./)).toBeInTheDocument()

    fireEvent.change(identityInput, { target: { value: 'a'.repeat(64) } })
    fireEvent.click(screen.getByTestId('alias-save-keys'))
    expect(identityInput.getAttribute('aria-describedby')).toBe(
      'alias-key-error-identityPubkey alias-key-identity-help alias-keys-format-hint',
    )
  })

  it('shows @daemon.satspath.com preview and blocks submission on localhost', () => {
    setLocation('http:', 'localhost')
    const fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchMock)

    renderPanel()
    fireEvent.click(screen.getByTestId('alias-open-claim'))

    expect(screen.getByTestId('alias-claim-domain')).toHaveTextContent('daemon.satspath.com')
    expect(screen.getByTestId('alias-preview-notice')).toBeInTheDocument()

    fireEvent.change(screen.getByTestId('alias-claim-name-input'), { target: { value: 'alice' } })
    expect(screen.getByTestId('alias-claim-preview-value')).toHaveTextContent('alice@daemon.satspath.com')
    expect(screen.queryByTestId('alias-claim-confirm-card')).toBeNull()

    const confirmButton = screen.getByTestId('alias-confirm-claim')
    expect(confirmButton).toBeDisabled()
    fireEvent.click(confirmButton)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('previews before confirm, deduplicates rapid clicks, and registers only on exact 2xx response', async () => {
    let resolveFetch!: (response: Response) => void
    const fetchMock = vi.fn<typeof fetch>(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve
        }),
    )
    vi.stubGlobal('fetch', fetchMock)

    renderPanel()
    fireEvent.click(screen.getByTestId('alias-open-claim'))

    fireEvent.change(screen.getByTestId('alias-claim-name-input'), { target: { value: 'alice' } })
    fireEvent.click(screen.getByTestId('alias-review-claim'))

    expect(screen.getByTestId('alias-claim-preview-value')).toHaveTextContent('alice@wallet.example.com')
    expect(screen.getByTestId('alias-claim-confirm-card')).toHaveFocus()
    expect(fetchMock).not.toHaveBeenCalled()

    // Editing restores focus to the alias name input.
    fireEvent.click(screen.getByTestId('alias-edit-claim'))
    expect(screen.getByTestId('alias-claim-name-input')).toHaveFocus()

    fireEvent.click(screen.getByTestId('alias-review-claim'))
    expect(screen.getByTestId('alias-claim-confirm-card')).toHaveFocus()

    const confirmBtn = screen.getByTestId('alias-confirm-claim')
    fireEvent.click(confirmBtn)
    fireEvent.click(confirmBtn)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/aliases/claim')
    expect(init?.credentials).toBe('same-origin')
    expect(init?.redirect).toBe('error')
    expect(JSON.parse(String(init?.body))).toEqual({ name: 'alice', domain: 'wallet.example.com' })

    resolveFetch(jsonResponse({ status: 'registered', alias: 'alice@wallet.example.com' }, 200))

    await waitFor(() => {
      expect(screen.getByTestId('alias-claim-registered')).toHaveTextContent('alice@wallet.example.com')
    })
  })

  it('hides Founders if the operator and wallet networks disagree', () => {
    setLocation('https:', 'daemon.satspath.com')
    renderPanel({ network: 'bitcoin', operatorNetwork: 'signet' })
    expect(screen.queryByTestId('alias-open-founders')).toBeNull()
  })

  it('prefills a welcome draft without submitting a claim or storing a code', async () => {
    setLocation('https:', 'daemon.satspath.com')
    saveWalletToStorage({ pubkey: IDENTITY_PUBKEY, network: 'bitcoin', nextRollover: 0 })
    const fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchMock)
    renderPanel({ draft: { name: 'paper', founder: true } })
    expect(await screen.findByTestId('alias-claim-name-input')).toHaveValue('paper')
    expect(screen.getByTestId('alias-claim-domain')).toHaveTextContent(/^satspath\.com$/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('keeps the name when switching domains and opens manual settings without saving', () => {
    setLocation('https:', 'daemon.satspath.com')
    saveWalletToStorage({ pubkey: IDENTITY_PUBKEY, network: 'bitcoin', nextRollover: 0 })
    const fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchMock)
    renderPanel()
    fireEvent.click(screen.getByTestId('alias-open-claim'))
    const input = screen.getByTestId('alias-claim-name-input')
    fireEvent.change(input, { target: { value: 'alice' } })
    fireEvent.click(screen.getByTestId('alias-open-founders'))
    expect(input).toHaveValue('alice')
    expect(screen.getByTestId('alias-claim-domain')).toHaveTextContent(/^satspath\.com$/)
    fireEvent.click(screen.getByTestId('alias-use-public-domain'))
    expect(input).toHaveFocus()
    expect(input).toHaveValue('alice')
    expect(screen.getByTestId('alias-claim-domain')).toHaveTextContent('daemon.satspath.com')
    fireEvent.click(screen.getByTestId('alias-tab-keys'))
    fireEvent.click(screen.getByTestId('alias-manage-keys'))
    expect(screen.getByTestId('alias-advanced')).toHaveAttribute('open')
    expect(screen.getByTestId('alias-manual-keys')).toHaveAttribute('open')
    expect(screen.queryByTestId('alias-saved-keys')).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('offers founders only on the pilot and keeps their invitation out of the body and storage', async () => {
    setLocation('https:', 'daemon.satspath.com')
    saveWalletToStorage({ pubkey: IDENTITY_PUBKEY, network: 'bitcoin', nextRollover: 0 })
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{}', { status: 401 }))
      .mockResolvedValueOnce(
        jsonResponse({
          status: 'registered',
          alias: 'alice@satspath.com',
          arkAddress: PILOT_ARK,
          onchainAddress: PILOT_BTC,
          lnurl: pilotLnurl,
          published: true,
        }),
      )
    vi.stubGlobal('fetch', fetchMock)
    renderPanel()
    expect(screen.queryByTestId('alias-open-founders')).toBeNull()
    fireEvent.click(screen.getByTestId('alias-open-claim'))
    fireEvent.click(screen.getByRole('button', { name: 'SatsPath Founders Claim @satspath.com' }))
    expect(screen.getByRole('heading', { name: 'SatsPath Founders' })).toBeInTheDocument()
    expect(screen.getByTestId('alias-claim-domain')).toHaveTextContent(/^satspath\.com$/)
    expect(screen.getByTestId('alias-nostr-publication')).toHaveTextContent('Nostr')
    fireEvent.change(screen.getByTestId('alias-claim-name-input'), { target: { value: 'alice' } })
    expect(screen.getByTestId('alias-review-claim')).toBeDisabled()
    expect(screen.getByTestId('alias-lightning-required')).toHaveTextContent('Bitcoin and Lightning')
    expect(fetchMock).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Activate Lightning with Arkade', { selector: 'summary' }))
    fireEvent.click(screen.getByTestId('alias-enable-lightning'))
    await waitFor(() => expect(screen.getByTestId('alias-review-claim')).toBeEnabled())
    fireEvent.click(screen.getByTestId('alias-review-claim'))
    const password = await screen.findByLabelText('Founders access code')
    expect(password).toHaveAttribute('type', 'password')
    expect(screen.queryByTestId('alias-tester-file-input')).toBeNull()
    expect(screen.getByTestId('alias-claim-preview-value')).toHaveTextContent('alice@satspath.com')
    expect(fetchMock).not.toHaveBeenCalled()
    const submit = screen.getByTestId('alias-confirm-claim')
    fireEvent.change(password, { target: { value: crypto.randomUUID() } })
    fireEvent.click(submit)
    expect(await screen.findByRole('alert')).toHaveTextContent('Check your founders code')
    expect(password).toHaveValue('')
    const code = 'invite ' + crypto.randomUUID()
    fireEvent.change(password, { target: { value: code } })
    fireEvent.click(screen.getByTestId('alias-tab-keys'))
    expect(screen.queryByLabelText('Founders access code')).toBeNull()
    expect(JSON.stringify(localStorage)).not.toContain(code)
    fireEvent.keyDown(screen.getByTestId('alias-tab-keys'), { key: 'ArrowLeft' })
    expect(screen.getByLabelText('Founders access code')).toHaveValue(code)
    fireEvent.click(screen.getByTestId('alias-confirm-claim'))
    expect(await screen.findByTestId('alias-claim-registered')).toHaveTextContent('alice@satspath.com')
    const [path, init] = fetchMock.mock.calls[1]
    expect(path).toBe('/api/aliases/founders')
    expect(init?.redirect).toBe('error')
    expect(new Headers(init?.headers).get('authorization') === 'Basic ' + btoa('founder:' + code)).toBe(true)
    expect(JSON.parse(String(init?.body))).toEqual({
      name: 'alice',
      domain: 'satspath.com',
      arkAddress: PILOT_ARK,
      onchainAddress: PILOT_BTC,
      lnurl: pilotLnurl,
    })
    expect(JSON.stringify(localStorage)).not.toContain(code)
    fireEvent.click(screen.getByTestId('alias-close-sheet'))
    fireEvent.click(screen.getByTestId('alias-open-claim'))
    expect(screen.getByTestId('alias-claim-domain')).toHaveTextContent('daemon.satspath.com')
  })

  it('registers a public daemon alias with all reviewed routes and no access code', async () => {
    const domain = 'daemon.satspath.com'
    setLocation('https:', domain)
    saveWalletToStorage({ pubkey: IDENTITY_PUBKEY, network: 'bitcoin', nextRollover: 0 })
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        status: 'registered',
        alias: 'alice@' + domain,
        onchainAddress: PILOT_BTC,
        lnurl: pilotLnurl,
        arkAddress: PILOT_ARK,
        published: true,
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
    renderPanel()
    fireEvent.click(screen.getByTestId('alias-open-claim'))
    fireEvent.change(screen.getByTestId('alias-claim-name-input'), { target: { value: 'alice' } })
    expect(screen.getByTestId('alias-review-claim')).toBeDisabled()
    expect(screen.getByTestId('optional-lightning')).toBeInTheDocument()
    expect(screen.getByTestId('alias-lightning-required')).toHaveTextContent('Bitcoin and Lightning')
    expect(fetchMock).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Activate Lightning with Arkade', { selector: 'summary' }))
    fireEvent.click(screen.getByTestId('alias-enable-lightning'))
    await waitFor(() => expect(screen.getByTestId('alias-review-claim')).toBeEnabled())
    expect(screen.getByTestId('optional-lightning')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('alias-review-claim'))
    expect(screen.getByTestId('alias-review-claim')).toHaveTextContent('Checking destinations')
    const submit = await screen.findByTestId('alias-confirm-claim')
    expect(screen.getByTestId('alias-reviewed-address')).toHaveTextContent(PILOT_ARK)
    expect(screen.getByTestId('alias-reviewed-ln')).toHaveTextContent(pilotLnurl)
    expect(screen.getByTestId('alias-reviewed-btc')).toHaveTextContent(PILOT_BTC)
    fireEvent.click(submit)
    expect(screen.queryByLabelText('Tester access code')).toBeNull()
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(await screen.findByTestId('alias-claim-registered')).toHaveTextContent('alice@' + domain)
    expect(screen.getByTestId('alias-claim-btc-alias')).toBeInTheDocument()
    expect(screen.getByTestId('alias-claim-btc-value')).toHaveTextContent('alice@btc.' + domain)
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url).toBe('/api/aliases/register')
      expect(init?.redirect).toBe('error')
      expect(new Headers(init?.headers).has('authorization')).toBe(false)
      expect(JSON.parse(String(init?.body))).toEqual({
        name: 'alice',
        domain,
        onchainAddress: PILOT_BTC,
        lnurl: pilotLnurl,
        arkAddress: PILOT_ARK,
      })
    }
  })

  it('does not collect a tester credential on other sites even if a server sends a tester challenge', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response('{}', { status: 401, headers: { 'x-satspath-auth': 'tester' } })),
    )
    renderPanel()
    fireEvent.click(screen.getByTestId('alias-open-claim'))
    fireEvent.change(screen.getByTestId('alias-claim-name-input'), { target: { value: 'alice' } })
    fireEvent.click(screen.getByTestId('alias-review-claim'))
    fireEvent.click(screen.getByTestId('alias-confirm-claim'))
    expect(await screen.findByTestId('alias-claim-error')).toHaveTextContent('Sign in')
    expect(screen.queryByLabelText('Tester access code')).toBeNull()
  })

  it('shows safe localized errors for 409 conflict and mismatched 200 responses without raw leaks', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: 'RAW_DB_CONSTRAINT_XYZ' }, 409))
      .mockResolvedValueOnce(jsonResponse({ status: 'registered', alias: 'wrong@wallet.example.com' }, 200))
    vi.stubGlobal('fetch', fetchMock)

    renderPanel()
    fireEvent.click(screen.getByTestId('alias-open-claim'))
    fireEvent.change(screen.getByTestId('alias-claim-name-input'), { target: { value: 'alice' } })
    fireEvent.click(screen.getByTestId('alias-review-claim'))
    fireEvent.click(screen.getByTestId('alias-confirm-claim'))

    await waitFor(() => {
      expect(screen.getByTestId('alias-claim-error')).toHaveTextContent('That alias is already registered')
    })
    expect(screen.getByTestId('alias-claim-error')).not.toHaveTextContent('RAW_DB_CONSTRAINT_XYZ')
    expect(screen.queryByTestId('alias-claim-registered')).not.toBeInTheDocument()

    // Retry gets mismatched alias in 200 JSON and must not mark registered.
    fireEvent.click(screen.getByTestId('alias-confirm-claim'))
    await waitFor(() => {
      expect(screen.getByTestId('alias-claim-error')).toHaveTextContent('unexpected response')
    })
    expect(screen.queryByTestId('alias-claim-registered')).not.toBeInTheDocument()
  })

  it('guides users to Edit routes without saving addresses as verification keys', () => {
    setLocation('http:', 'localhost')
    saveWalletToStorage({ pubkey: IDENTITY_PUBKEY, network: 'bitcoin', nextRollover: 0 })
    renderPanel({ walletPubkey: IDENTITY_PUBKEY, network: 'bitcoin' })
    fireEvent.click(screen.getByTestId('alias-open-keys'))
    fireEvent.change(screen.getByTestId('alias-input-arkadeOperatorPubkey'), { target: { value: PILOT_ARK } })
    fireEvent.change(screen.getByTestId('alias-input-lightningReceiverPubkey'), {
      target: { value: 'alice@arkade.money' },
    })
    expect(screen.getByTestId('alias-error-arkadeOperatorPubkey')).toHaveTextContent('Edit routes')
    expect(screen.getByTestId('alias-error-lightningReceiverPubkey')).toHaveTextContent('Edit routes')
    fireEvent.click(screen.getByTestId('alias-save-keys'))
    expect(screen.queryByTestId('alias-saved-keys')).not.toBeInTheDocument()
    fireEvent.change(screen.getByTestId('alias-input-arkadeOperatorPubkey'), { target: { value: OPERATOR_PUBKEY } })
    expect(screen.queryByTestId('alias-error-arkadeOperatorPubkey')).not.toBeInTheDocument()
  })

  it('validates, saves, copies, removes, and isolates local public keys independently of claim', async () => {
    setLocation('http:', 'localhost')
    const fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchMock)
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })

    saveWalletToStorage({ pubkey: IDENTITY_PUBKEY, network: 'bitcoin', nextRollover: 0 })
    const view = renderPanel({ walletPubkey: IDENTITY_PUBKEY, network: 'bitcoin' })
    fireEvent.click(screen.getByTestId('alias-open-keys'))

    const localKeys = screen.getByRole('meter', { name: 'Local keys' })
    expect(screen.getByTestId('alias-manage-keys')).toHaveAccessibleName('Add')
    expect(localKeys).toHaveAttribute('aria-valuenow', '0')
    expect(localKeys).toHaveAttribute('aria-valuemax', '3')

    // Invalid key blocks save and reveals the closed manual settings.
    fireEvent.change(screen.getByTestId('alias-input-identityPubkey'), { target: { value: 'a'.repeat(64) } })
    fireEvent.click(screen.getByTestId('alias-save-keys'))
    expect(screen.getByTestId('alias-manual-keys')).toHaveAttribute('open')
    expect(screen.getByTestId('alias-error-identityPubkey')).toBeInTheDocument()
    expect(screen.queryByTestId('alias-saved-keys')).not.toBeInTheDocument()

    // Save valid keys locally.
    fireEvent.change(screen.getByTestId('alias-input-identityPubkey'), { target: { value: IDENTITY_PUBKEY } })
    fireEvent.change(screen.getByTestId('alias-input-lightningReceiverPubkey'), {
      target: { value: RECEIVER_PUBKEY },
    })
    fireEvent.change(screen.getByTestId('alias-input-arkadeOperatorPubkey'), { target: { value: OPERATOR_PUBKEY } })
    fireEvent.click(screen.getByTestId('alias-save-keys'))

    expect(fetchMock).not.toHaveBeenCalled()
    expect(screen.getByTestId('alias-manage-keys')).toHaveAccessibleName('Edit')
    expect(localKeys).toHaveAttribute('aria-valuenow', '3')
    expect(screen.getByTestId('alias-saved-keys')).toHaveTextContent('Saved on this device')
    expect(screen.getByTestId('alias-saved-identityPubkey')).toHaveTextContent(IDENTITY_PUBKEY)
    expect(screen.getByTestId('alias-saved-lightningReceiverPubkey')).toHaveTextContent(RECEIVER_PUBKEY)
    expect(screen.getByTestId('alias-saved-arkadeOperatorPubkey')).toHaveTextContent(OPERATOR_PUBKEY)

    const value = screen.getByTestId('alias-saved-identityPubkey')
    const details = value.closest('details')!
    expect(details).not.toHaveAttribute('open')
    expect(details.querySelector('summary')).toHaveTextContent(
      IDENTITY_PUBKEY.slice(0, 10) + '…' + IDENTITY_PUBKEY.slice(-8),
    )
    fireEvent.click(details.querySelector('summary')!)
    expect(details).toHaveAttribute('open')
    // Individual copy button copies the full valid key.
    fireEvent.click(screen.getByTestId('alias-copy-identityPubkey'))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(IDENTITY_PUBKEY)
    })

    // Remove one key and save explicitly.
    fireEvent.click(screen.getByTestId('alias-remove-lightningReceiverPubkey'))
    fireEvent.click(screen.getByTestId('alias-save-keys'))
    expect(localKeys).toHaveAttribute('aria-valuenow', '2')
    expect(screen.queryByTestId('alias-saved-lightningReceiverPubkey')).not.toBeInTheDocument()
    expect(screen.getByTestId('alias-saved-identityPubkey')).toHaveTextContent(IDENTITY_PUBKEY)

    // Switching wallet isolates saved keys.
    saveWalletToStorage({ pubkey: OTHER_WALLET_PUBKEY, network: 'bitcoin', nextRollover: 0 })
    view.rerender(
      <OperatorContext.Provider
        value={{
          ...mockOperatorContextValue,
          operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'bitcoin' },
        }}
      >
        <WalletContext.Provider
          value={{
            ...mockWalletContextValue,
            wallet: { ...mockWalletContextValue.wallet, pubkey: OTHER_WALLET_PUBKEY, network: 'bitcoin' },
          }}
        >
          <AliasPanel />
        </WalletContext.Provider>
      </OperatorContext.Provider>,
    )
    expect(screen.queryByTestId('alias-saved-keys')).not.toBeInTheDocument()
    expect(screen.getByTestId('alias-input-identityPubkey')).toHaveValue('')

    // Switch back and clear all saved keys for first wallet.
    saveWalletToStorage({ pubkey: IDENTITY_PUBKEY, network: 'bitcoin', nextRollover: 0 })
    view.rerender(
      <OperatorContext.Provider
        value={{
          ...mockOperatorContextValue,
          operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'bitcoin' },
        }}
      >
        <WalletContext.Provider
          value={{
            ...mockWalletContextValue,
            wallet: { ...mockWalletContextValue.wallet, pubkey: IDENTITY_PUBKEY, network: 'bitcoin' },
          }}
        >
          <AliasPanel />
        </WalletContext.Provider>
      </OperatorContext.Provider>,
    )
    expect(screen.getByTestId('alias-saved-identityPubkey')).toHaveTextContent(IDENTITY_PUBKEY)
    fireEvent.click(screen.getByTestId('alias-clear-keys'))
    expect(screen.queryByTestId('alias-saved-keys')).not.toBeInTheDocument()
    const storageKey = getLocalPublicKeysStorageKey({ walletId: IDENTITY_PUBKEY, network: 'bitcoin' })!
    expect(localStorage.getItem(storageKey)).toBeNull()
  })

  it('disables local key persistence when wallet scope is unavailable and surfaces storage failures', () => {
    const view = renderPanel({ walletPubkey: '', network: '' })
    fireEvent.click(screen.getByTestId('alias-open-keys'))

    expect(screen.getByTestId('alias-keys-scope-missing')).toBeInTheDocument()
    expect(screen.getByTestId('alias-save-keys')).toBeDisabled()

    saveWalletToStorage({ pubkey: IDENTITY_PUBKEY, network: 'bitcoin', nextRollover: 0 })
    view.rerender(
      <OperatorContext.Provider
        value={{
          ...mockOperatorContextValue,
          operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'bitcoin' },
        }}
      >
        <WalletContext.Provider
          value={{
            ...mockWalletContextValue,
            wallet: { ...mockWalletContextValue.wallet, pubkey: IDENTITY_PUBKEY, network: 'bitcoin' },
          }}
        >
          <AliasPanel />
        </WalletContext.Provider>
      </OperatorContext.Provider>,
    )

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })

    fireEvent.change(screen.getByTestId('alias-input-identityPubkey'), { target: { value: IDENTITY_PUBKEY } })
    fireEvent.click(screen.getByTestId('alias-save-keys'))
    expect(screen.getByTestId('alias-keys-storage-error')).toBeInTheDocument()
    expect(screen.queryByTestId('alias-saved-keys')).not.toBeInTheDocument()
  })

  it('prefers wallet.network, disables persistence on operator mismatch, and resets open claim on scope change', async () => {
    saveWalletToStorage({ pubkey: IDENTITY_PUBKEY, network: 'bitcoin', nextRollover: 0 })
    saveLocalPublicKeys({ walletId: IDENTITY_PUBKEY, network: 'bitcoin' }, { identityPubkey: IDENTITY_PUBKEY })
    saveLocalPublicKeys({ walletId: IDENTITY_PUBKEY, network: 'regtest' }, { identityPubkey: OPERATOR_PUBKEY })

    // Missing operator network must not lock out persisted wallet network.
    const view = renderPanel({ walletPubkey: IDENTITY_PUBKEY, network: 'bitcoin', operatorNetwork: '' })
    fireEvent.click(screen.getByTestId('alias-open-keys'))
    expect(screen.getByTestId('alias-keys-scope')).toHaveTextContent('bitcoin')
    expect(screen.getByTestId('alias-saved-identityPubkey')).toHaveTextContent(IDENTITY_PUBKEY)
    expect(screen.getByTestId('alias-save-keys')).not.toBeDisabled()

    // Disagreement between wallet.network and operatorInfo.network pauses persistence.
    view.rerender(
      <OperatorContext.Provider
        value={{
          ...mockOperatorContextValue,
          operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'regtest' },
        }}
      >
        <WalletContext.Provider
          value={{
            ...mockWalletContextValue,
            wallet: { ...mockWalletContextValue.wallet, pubkey: IDENTITY_PUBKEY, network: 'bitcoin' },
          }}
        >
          <AliasPanel />
        </WalletContext.Provider>
      </OperatorContext.Provider>,
    )
    expect(screen.getByTestId('alias-keys-scope')).toHaveTextContent('bitcoin')
    expect(screen.getByTestId('alias-keys-network-mismatch')).toBeInTheDocument()
    expect(screen.getByTestId('alias-save-keys')).toBeDisabled()
    expect(screen.queryByTestId('alias-saved-keys')).not.toBeInTheDocument()

    // Switch back to matching scope and verify claim cancellation on scope change while sheet stays open.
    view.rerender(
      <OperatorContext.Provider
        value={{
          ...mockOperatorContextValue,
          operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'bitcoin' },
        }}
      >
        <WalletContext.Provider
          value={{
            ...mockWalletContextValue,
            wallet: { ...mockWalletContextValue.wallet, pubkey: IDENTITY_PUBKEY, network: 'bitcoin' },
          }}
        >
          <AliasPanel />
        </WalletContext.Provider>
      </OperatorContext.Provider>,
    )

    let resolveFetch!: (response: Response) => void
    const fetchMock = vi.fn<typeof fetch>(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve
        }),
    )
    vi.stubGlobal('fetch', fetchMock)

    fireEvent.click(screen.getByTestId('alias-tab-claim'))
    fireEvent.change(screen.getByTestId('alias-claim-name-input'), { target: { value: 'alice' } })
    fireEvent.click(screen.getByTestId('alias-review-claim'))
    fireEvent.click(screen.getByTestId('alias-confirm-claim'))
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Change wallet while sheet stays open: cancels in-flight claim and clears inputs/confirmation.
    view.rerender(
      <OperatorContext.Provider
        value={{
          ...mockOperatorContextValue,
          operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'bitcoin' },
        }}
      >
        <WalletContext.Provider
          value={{
            ...mockWalletContextValue,
            wallet: { ...mockWalletContextValue.wallet, pubkey: OTHER_WALLET_PUBKEY, network: 'bitcoin' },
          }}
        >
          <AliasPanel />
        </WalletContext.Provider>
      </OperatorContext.Provider>,
    )

    resolveFetch(jsonResponse({ status: 'registered', alias: 'alice@wallet.example.com' }, 200))
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByTestId('alias-claim-registered')).not.toBeInTheDocument()
    expect(screen.getByTestId('alias-claim-name-input')).toHaveValue('')
  })

  it('clears cached and staged keys on cross-tab reset, blocks stale writes, and blocks saves after read errors', () => {
    saveWalletToStorage({ pubkey: IDENTITY_PUBKEY, network: 'bitcoin', nextRollover: 0 })
    saveLocalPublicKeys({ walletId: IDENTITY_PUBKEY, network: 'bitcoin' }, { identityPubkey: IDENTITY_PUBKEY })
    const storageKey = getLocalPublicKeysStorageKey({ walletId: IDENTITY_PUBKEY, network: 'bitcoin' })!

    renderPanel({ walletPubkey: IDENTITY_PUBKEY, network: 'bitcoin' })
    fireEvent.click(screen.getByTestId('alias-open-keys'))
    expect(screen.getByTestId('alias-saved-identityPubkey')).toHaveTextContent(IDENTITY_PUBKEY)

    // Stage an edit, then remove only this key entry in another tab: draft clears, fresh save stays allowed.
    fireEvent.change(screen.getByTestId('alias-input-lightningReceiverPubkey'), { target: { value: RECEIVER_PUBKEY } })
    localStorage.removeItem(storageKey)
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: storageKey, newValue: null }))
    })
    expect(screen.getByTestId('alias-input-identityPubkey')).toHaveValue('')
    expect(screen.getByTestId('alias-input-lightningReceiverPubkey')).toHaveValue('')
    expect(screen.getByTestId('alias-save-keys')).not.toBeDisabled()

    fireEvent.change(screen.getByTestId('alias-input-identityPubkey'), { target: { value: IDENTITY_PUBKEY } })
    fireEvent.click(screen.getByTestId('alias-save-keys'))
    expect(screen.getByTestId('alias-saved-identityPubkey')).toHaveTextContent(IDENTITY_PUBKEY)

    // Simulate full wallet reset in another tab: clears cached/staged fields and blocks stale writes.
    fireEvent.change(screen.getByTestId('alias-input-lightningReceiverPubkey'), { target: { value: RECEIVER_PUBKEY } })
    localStorage.clear()
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: null }))
    })
    expect(screen.getByTestId('alias-input-identityPubkey')).toHaveValue('')
    expect(screen.getByTestId('alias-input-lightningReceiverPubkey')).toHaveValue('')
    expect(screen.queryByTestId('alias-saved-keys')).not.toBeInTheDocument()
    expect(screen.getByTestId('alias-save-keys')).toBeDisabled()
    expect(localStorage.getItem(storageKey)).toBeNull()
  })

  it('blocks saving when reading existing keys fails until retry succeeds', () => {
    saveWalletToStorage({ pubkey: IDENTITY_PUBKEY, network: 'bitcoin', nextRollover: 0 })
    saveLocalPublicKeys({ walletId: IDENTITY_PUBKEY, network: 'bitcoin' }, { identityPubkey: IDENTITY_PUBKEY })

    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError')
    })

    renderPanel({ walletPubkey: IDENTITY_PUBKEY, network: 'bitcoin' })
    fireEvent.click(screen.getByTestId('alias-open-keys'))

    expect(screen.getByTestId('alias-keys-read-error')).toBeInTheDocument()
    expect(screen.getByTestId('alias-save-keys')).toBeDisabled()

    getItemSpy.mockRestore()
    fireEvent.click(screen.getByTestId('alias-retry-read-keys'))

    expect(screen.queryByTestId('alias-keys-read-error')).not.toBeInTheDocument()
    expect(screen.getByTestId('alias-saved-identityPubkey')).toHaveTextContent(IDENTITY_PUBKEY)
    expect(screen.getByTestId('alias-save-keys')).not.toBeDisabled()
  })

  it('fails closed after remount following a wallet reset and rejects malformed persisted wallet records', () => {
    const storageKey = getLocalPublicKeysStorageKey({ walletId: IDENTITY_PUBKEY, network: 'bitcoin' })!
    saveWalletToStorage({ pubkey: IDENTITY_PUBKEY, network: 'bitcoin', nextRollover: 0 })
    saveLocalPublicKeys({ walletId: IDENTITY_PUBKEY, network: 'bitcoin' }, { identityPubkey: IDENTITY_PUBKEY })

    const firstMount = renderPanel({ walletPubkey: IDENTITY_PUBKEY, network: 'bitcoin' })
    fireEvent.click(screen.getByTestId('alias-open-keys'))
    expect(screen.getByTestId('alias-saved-identityPubkey')).toHaveTextContent(IDENTITY_PUBKEY)

    // Simulate wallet reset in another tab, then navigate away and remount with stale in-memory context.
    localStorage.clear()
    firstMount.unmount()

    const remount = renderPanel({ walletPubkey: IDENTITY_PUBKEY, network: 'bitcoin' })
    fireEvent.click(screen.getByTestId('alias-open-keys'))
    expect(screen.queryByTestId('alias-saved-keys')).not.toBeInTheDocument()
    expect(screen.getByTestId('alias-keys-scope-missing')).toBeInTheDocument()
    expect(screen.getByTestId('alias-save-keys')).toBeDisabled()

    fireEvent.change(screen.getByTestId('alias-input-identityPubkey'), { target: { value: IDENTITY_PUBKEY } })
    fireEvent.click(screen.getByTestId('alias-save-keys'))
    expect(localStorage.getItem(storageKey)).toBeNull()
    remount.unmount()

    // Malformed persisted wallet metadata with non-string fields must fail closed without throwing.
    for (const raw of [
      JSON.stringify({ pubkey: 123, network: 'bitcoin', nextRollover: 0 }),
      JSON.stringify({ pubkey: IDENTITY_PUBKEY, network: 42, nextRollover: 0 }),
      JSON.stringify([]),
      '{invalid',
    ]) {
      localStorage.setItem('wallet', raw)
      const view = renderPanel({ walletPubkey: IDENTITY_PUBKEY, network: 'bitcoin' })
      fireEvent.click(screen.getByTestId('alias-open-keys'))
      expect(screen.getByTestId('alias-keys-scope-missing')).toBeInTheDocument()
      expect(screen.getByTestId('alias-save-keys')).toBeDisabled()
      fireEvent.change(screen.getByTestId('alias-input-identityPubkey'), { target: { value: IDENTITY_PUBKEY } })
      fireEvent.click(screen.getByTestId('alias-save-keys'))
      expect(localStorage.getItem(storageKey)).toBeNull()
      view.unmount()
    }
  })

  it('distinguishes local save from alias publish, does not auto-publish saved Blink address, and guides to rails', async () => {
    setLocation('https:', 'daemon.satspath.com')
    saveWalletToStorage({ pubkey: IDENTITY_PUBKEY, network: 'bitcoin', nextRollover: 0 })
    const digest = createHash('sha256').update(PILOT_ARK).digest('hex')
    receiveNames.mockReturnValue({
      aliases: [],
      managementCandidates: ['alice@daemon.satspath.com'],
      pending: false,
    })
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        alias: 'alice@daemon.satspath.com',
        digest,
        revision: 0,
        rails: { ark: true, lightning: true, onchain: true },
        pending: false,
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    renderPanel()
    fireEvent.click(screen.getByTestId('alias-open-keys'))

    await waitFor(() => expect(screen.getByTestId('alias-rail-ark')).not.toHaveAttribute('aria-disabled', 'true'))
    expect(screen.getByTestId('alias-rails-select')).toHaveValue('alice@daemon.satspath.com')
    expect(screen.getByTestId('alias-rails-save')).toHaveTextContent('Publish alias changes')
    expect(screen.getByTestId('alias-save-keys')).toHaveTextContent('Save on this device only')

    // Unsaved Blink address typed in local keys form must NOT appear as a proposal in AliasRails.
    fireEvent.click(screen.getByTestId('optional-lightning'))
    fireEvent.click(screen.getByTestId('lightning-address'))
    fireEvent.change(screen.getByLabelText('Lightning address'), { target: { value: 'alice@blink.sv' } })
    expect(screen.queryByTestId('alias-rails-ln-external')).toBeNull()

    const callsBeforeSave = fetchMock.mock.calls.length
    fireEvent.click(screen.getByTestId('alias-save-keys'))

    // Local save must NOT publish or issue any POST request.
    expect(fetchMock).toHaveBeenCalledTimes(callsBeforeSave)
    expect(screen.getByTestId('alias-keys-feedback')).toHaveTextContent('does not publish or change your public alias')
    expect(await screen.findByTestId('alias-rails-ln-external')).toBeInTheDocument()
    expect(screen.getByTestId('alias-rails-ln-keep')).toBeChecked()

    // Reachable guide button focuses the rails section.
    const goToRails = screen.getByTestId('alias-go-to-rails')
    fireEvent.click(goToRails)
    expect(screen.getByTestId('alias-rails-section')).toHaveFocus()
  })

  it('guards sheet close and tab switch while alias publication is signing/posting and releases on completion', async () => {
    setLocation('https:', 'daemon.satspath.com')
    saveWalletToStorage({ pubkey: IDENTITY_PUBKEY, network: 'bitcoin', nextRollover: 0 })
    const digest = createHash('sha256').update(PILOT_ARK).digest('hex')
    receiveNames.mockReturnValue({
      aliases: [],
      managementCandidates: ['alice@daemon.satspath.com'],
      pending: false,
    })

    const signDeferred = Promise.withResolvers<{
      type: string
      params: Record<string, string>
      signature: string
    }>()
    vi.mocked(prove).mockImplementationOnce(() => signDeferred.promise)

    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        alias: 'alice@daemon.satspath.com',
        digest,
        revision: 1,
        rails: { ark: true, lightning: true, onchain: true },
        pending: false,
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    renderPanel()
    fireEvent.click(screen.getByTestId('alias-open-keys'))
    await waitFor(() => expect(screen.getByTestId('alias-rail-ark')).not.toHaveAttribute('aria-disabled', 'true'))

    fireEvent.click(screen.getByTestId('alias-rail-ark'))
    fireEvent.click(screen.getByTestId('alias-rails-save'))
    await waitFor(() => expect(screen.getByTestId('alias-rails-signing')).toBeInTheDocument())

    // Attempt to close sheet and switch tabs while signing -> both blocked with visible alert.
    fireEvent.click(screen.getByTestId('alias-close-sheet'))
    expect(screen.getByTestId('sheet-modal')).toBeInTheDocument()
    expect(screen.getByTestId('alias-rails-busy-guard')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('alias-tab-claim'))
    expect(screen.getByTestId('alias-tab-keys')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('alias-rails-busy-guard')).toBeInTheDocument()

    // Reject signing -> guard releases cleanly so user can switch tabs and close.
    await act(async () => {
      signDeferred.reject(new Error('rejected'))
      await signDeferred.promise.catch(() => {})
    })
    await waitFor(() => expect(screen.queryByTestId('alias-rails-busy-guard')).toBeNull())

    fireEvent.click(screen.getByTestId('alias-tab-claim'))
    expect(screen.getByTestId('alias-tab-claim')).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(screen.getByTestId('alias-close-sheet'))
    expect(screen.queryByTestId('sheet-modal')).toBeNull()
  })
})
