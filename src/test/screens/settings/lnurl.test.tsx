import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { act, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { SingleKey } from '@arkade-os/sdk'
import Lnurl, { TOKEN_EXPLAINER } from '../../../screens/Settings/Lnurl'
import { BackupContext } from '../../../providers/backup'
import { ConfigContext } from '../../../providers/config'
import { LanguageContext, translate } from '../../../providers/language'
import { OperatorContext } from '../../../providers/operator'
import { WalletContext } from '../../../providers/wallet'
import { mockConfigContextValue, mockOperatorContextValue, mockWalletContextValue } from '../mocks'
import { Language, type Config } from '../../../lib/types'
import { ARKADE_PUBLIC_LNURL_SERVER, setArkadeLnurlOptIn } from '../../../lib/receive/lnurlRail'
import { ARKADE_LNURL_OPT_IN_STORAGE_KEY } from '../../../lib/storageKeys'
import {
  DECODABLE_ARK,
  LNURL_BASE,
  LNURL_DESTINATIONS,
  WALLET_BOARDING_ADDRESS,
  fakeLnurlServer,
  namedAddress,
  namelessAddress,
} from '../../lib/receive/fakeLnurlServer'

configure({ asyncUtilTimeout: 3_000 })

if (!window.PointerEvent) {
  Object.defineProperty(window, 'PointerEvent', { writable: true, configurable: true, value: MouseEvent })
}

vi.mock('../../../components/SheetModal', () => ({
  default: ({ isOpen, children }: { isOpen: boolean; children?: React.ReactNode }) =>
    isOpen ? <div data-testid='sheet-modal'>{children}</div> : null,
}))

const svcWallet = {
  identity: SingleKey.fromHex('03'.repeat(32)),
  getAddress: async () => DECODABLE_ARK,
  getBoardingAddress: async () => WALLET_BOARDING_ADDRESS,
}
const backupAndUpdateConfig = vi.fn<(config: Config) => void>()

const renderPage = (
  opts: Parameters<typeof fakeLnurlServer>[0],
  config: Partial<Config> = {},
  initialWallet = svcWallet,
  walletOverrides: Partial<React.ContextType<typeof WalletContext>> = {},
) => {
  const server = fakeLnurlServer(opts)
  vi.stubGlobal('fetch', server.fetch)
  const tree = (wallet: typeof svcWallet, overrides = walletOverrides) => (
    <BackupContext.Provider value={{ backupAndUpdateConfig } as never}>
      <ConfigContext.Provider
        value={{ ...mockConfigContextValue, config: { ...mockConfigContextValue.config, ...config } } as never}
      >
        <WalletContext.Provider value={{ ...mockWalletContextValue, ...overrides, svcWallet: wallet } as never}>
          <Lnurl />
        </WalletContext.Provider>
      </ConfigContext.Provider>
    </BackupContext.Provider>
  )
  const rendered = render(tree(initialWallet))
  return {
    ...rendered,
    calls: server.calls,
    rerenderWallet: (wallet: typeof svcWallet, overrides = walletOverrides) =>
      rendered.rerender(tree(wallet, overrides)),
  }
}

beforeEach(() => {
  localStorage.clear()
  backupAndUpdateConfig.mockClear()
  vi.stubEnv('VITE_LNURL_SERVER', LNURL_BASE)
  vi.stubEnv('VITE_LNURL_DOMAIN', '')
})

afterEach(() => {
  localStorage.clear()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('Lightning address settings', () => {
  it('waits for a replacement wallet destination instead of rebinding its receiver to the previous wallet', async () => {
    const page = renderPage({ modes: ['self'], addresses: [namedAddress('alice')] })
    await screen.findByText('alice@lnurl.test')
    const writesBefore = page.calls('POST', '/lnurl/address/alice/arkade').length
    let release!: (address: string) => void
    const nextWallet = {
      identity: SingleKey.fromHex('04'.repeat(32)),
      getAddress: vi.fn(() => new Promise<string>((resolve) => (release = resolve))),
      getBoardingAddress: async () => 'bc1newwallet',
    }
    const signing = vi.spyOn(nextWallet.identity, 'signMessage')
    onTestFinished(() => signing.mockRestore())

    page.rerenderWallet(nextWallet)
    await act(async () => {})

    expect(nextWallet.getAddress).toHaveBeenCalledOnce()
    expect(signing).not.toHaveBeenCalled()
    expect(page.calls('POST', '/lnurl/address/alice/arkade')).toHaveLength(writesBefore)
    await act(async () => release(LNURL_DESTINATIONS.arkade))
    await waitFor(() => expect(page.calls('POST', '/lnurl/address/alice/arkade')).toHaveLength(writesBefore + 1))

    const [, init] = page.calls('POST', '/lnurl/address/alice/arkade').at(-1)!
    expect(JSON.parse(init!.body as string)).toMatchObject({
      arkadeAddress: LNURL_DESTINATIONS.arkade,
      boardingAddress: 'bc1newwallet',
    })
  })

  it('ignores an old wallet address read that completes after the replacement wallet is ready', async () => {
    let releaseOld!: (address: string) => void
    const previousWallet = {
      ...svcWallet,
      getAddress: () => new Promise<string>((resolve) => (releaseOld = resolve)),
    }
    const page = renderPage({ modes: ['self'], addresses: [namedAddress('alice')] }, {}, previousWallet)
    const nextWallet = {
      identity: SingleKey.fromHex('04'.repeat(32)),
      getAddress: async () => LNURL_DESTINATIONS.arkade,
      getBoardingAddress: async () => 'bc1newwallet',
    }
    const signing = vi.spyOn(nextWallet.identity, 'signMessage')
    onTestFinished(() => signing.mockRestore())
    page.rerenderWallet(nextWallet)
    await screen.findByText('alice@lnurl.test')
    expect(page.calls('POST', '/lnurl/address/alice/arkade')).toHaveLength(1)
    const signedBefore = signing.mock.calls.length

    await act(async () => releaseOld(DECODABLE_ARK))

    expect(signing).toHaveBeenCalledTimes(signedBefore)
    expect(page.calls('POST', '/lnurl/address/alice/arkade')).toHaveLength(1)
    const [, init] = page.calls('POST', '/lnurl/address/alice/arkade')[0]
    expect(JSON.parse(init!.body as string)).toMatchObject({
      arkadeAddress: LNURL_DESTINATIONS.arkade,
      boardingAddress: 'bc1newwallet',
    })
  })

  it('waits for Executor settlement and ignores the earlier address read', async () => {
    let settle!: (result: { status: 'success' }) => void
    const settlement = new Promise<{ status: 'success' }>((resolve) => {
      settle = resolve
    })
    const executorSettled = vi.fn(() => settlement)
    const wallet = {
      ...svcWallet,
      getAddress: vi.fn().mockResolvedValueOnce('ark1stale').mockResolvedValueOnce(LNURL_DESTINATIONS.arkade),
      getBoardingAddress: vi.fn().mockResolvedValueOnce('bc1stale').mockResolvedValueOnce('bc1newwallet'),
    }
    const page = renderPage({ modes: ['self'], addresses: [namedAddress('alice')] }, {}, wallet, { executorSettled })

    expect(wallet.getAddress).not.toHaveBeenCalled()
    page.rerenderWallet(wallet, { executorSettled, executorSettledCount: 1 })
    expect(wallet.getAddress).not.toHaveBeenCalled()

    await act(async () => settle({ status: 'success' }))
    await waitFor(() => expect(page.calls('POST', '/lnurl/address/alice/arkade')).toHaveLength(1))

    const [, init] = page.calls('POST', '/lnurl/address/alice/arkade')[0]
    expect(JSON.parse(init!.body as string)).toMatchObject({
      arkadeAddress: LNURL_DESTINATIONS.arkade,
      boardingAddress: 'bc1newwallet',
    })
  })

  it('shows the address, its server, and what payers can send on each rail', async () => {
    renderPage({ modes: ['self'], addresses: [namedAddress('alice')] })

    expect(await screen.findByText('alice@lnurl.test')).toBeInTheDocument()
    expect(screen.getByText('lnurl.test')).toBeInTheDocument()
    expect(await screen.findByText('10,000 – 100,000,000 sats')).toBeInTheDocument()
    expect(screen.getAllByText('1 – 100,000,000 sats')).toHaveLength(2)
    expect(screen.queryByText('Primary address')).not.toBeInTheDocument()
  })

  it('uses the primary address the user chose, among several', async () => {
    renderPage({ modes: ['self'], addresses: [namedAddress('alice'), namedAddress('bob')] }, { lnurlPrimary: 'bob' })

    await waitFor(() => expect(screen.getByTestId('select-option-1')).toHaveClass('settings-select-row--selected'))
    expect(screen.getByTestId('select-option-0')).toHaveTextContent('alice@lnurl.test')
  })

  it('saves the address the user picks as primary', async () => {
    renderPage({ modes: ['self'], addresses: [namedAddress('alice'), namedAddress('bob')] })
    await waitFor(() => expect(screen.getByTestId('select-option-0')).toHaveClass('settings-select-row--selected'))

    fireEvent.click(screen.getByTestId('select-option-1'))

    expect(backupAndUpdateConfig).toHaveBeenCalledWith(expect.objectContaining({ lnurlPrimary: 'bob' }))
  })

  it('says why the lightning address could not be loaded, and offers no naming', async () => {
    renderPage({ modes: ['self'], capabilitiesFail: true })

    expect(await screen.findByText('domain lookup failed')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Claim name' })).not.toBeInTheDocument()
  })

  it('says why a nameless address cannot be named when the domain lookup fails', async () => {
    renderPage({ modes: ['self'], addresses: [namelessAddress()], capabilitiesFail: true })

    expect(await screen.findByText('domain lookup failed')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Claim name' })).not.toBeInTheDocument()
  })

  it("says why when the wallet's own addresses cannot load, rather than loading forever", async () => {
    const locked = {
      ...svcWallet,
      getAddress: async (): Promise<string> => {
        throw new Error('wallet is locked')
      },
    }
    renderPage({ modes: ['self'], addresses: [namedAddress('alice')] }, {}, locked)

    expect(await screen.findByText('wallet is locked')).toBeInTheDocument()
    expect(screen.queryByText('Loading...')).not.toBeInTheDocument()
  })

  it('lists the wallet LNURL beside every lightning address', async () => {
    renderPage({ modes: ['self'], addresses: [namedAddress('alice'), namelessAddress()] })

    expect((await screen.findAllByText('alice@lnurl.test')).length).toBeGreaterThan(0)
    expect(await screen.findByText('LNURL1SESS1')).toBeInTheDocument()
    expect(screen.queryByText('LNURL1ALICE')).not.toBeInTheDocument()
  })

  // These servers have no `self` mode, so a chosen name needs a code: the sheet asks for it first.
  const claimInSheet = async (username: string, claimCode: string) => {
    fireEvent.click(await screen.findByRole('button', { name: 'Claim name' }))
    const sheet = within(screen.getByTestId('sheet-modal'))
    const [codeField, nameField] = sheet.getAllByRole('textbox')
    expect(codeField).toHaveAttribute('placeholder', 'Claim code')
    expect(nameField).toHaveAttribute('placeholder', 'Choose a name (optional)')
    expect(sheet.queryByRole('link', { name: 'I have a claim code' })).not.toBeInTheDocument()
    fireEvent.change(codeField, { target: { value: claimCode } })
    if (username) fireEvent.change(nameField, { target: { value: username } })
    fireEvent.click(sheet.getByRole('button', { name: 'Claim name' }))
  }

  it('claims a reserved name with its code alone, leaving the name to the code', async () => {
    const server = renderPage({ modes: ['admin', 'random'] })

    await claimInSheet('', 'secret')

    expect(await screen.findByText('brave-otter@lnurl.test')).toBeInTheDocument()
    const [, init] = server.calls('POST', '/lnurl/address')[0]
    expect(JSON.parse(init!.body as string)).toMatchObject({ claimCode: 'secret' })
    expect(JSON.parse(init!.body as string)).not.toHaveProperty('username')
  })

  it('asks for a name when the code is one for any free name, then claims with it', async () => {
    renderPage({
      modes: ['admin'],
      reject: { code: 'username_required', error: 'this claim code needs a username' },
      rejectTimes: 1,
    })

    await claimInSheet('', 'free-code')

    const sheet = within(screen.getByTestId('sheet-modal'))
    expect(await sheet.findByText('This code is for a name you choose. Add one and claim again.')).toBeInTheDocument()
    fireEvent.change(sheet.getAllByRole('textbox')[1], { target: { value: 'chosen' } })
    fireEvent.click(sheet.getByRole('button', { name: 'Claim name' }))
    expect(await screen.findByText('chosen@lnurl.test')).toBeInTheDocument()
  })

  it('claims another address with a claim code when the wallet already has one', async () => {
    const server = renderPage({ modes: ['self'], addresses: [namedAddress('alice')] })
    expect(await screen.findByText('alice@lnurl.test')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('link', { name: 'I have a claim code' }))
    const sheet = within(screen.getByTestId('sheet-modal'))
    const [codeField, nameField] = sheet.getAllByRole('textbox')
    expect(codeField).toHaveAttribute('placeholder', 'Claim code')
    expect(nameField).toHaveAttribute('placeholder', 'Choose a name (optional)')
    fireEvent.change(codeField, { target: { value: 'secret' } })
    fireEvent.click(sheet.getByRole('button', { name: 'Claim name' }))

    await waitFor(() =>
      expect(backupAndUpdateConfig).toHaveBeenCalledWith(expect.objectContaining({ lnurlPrimary: 'brave-otter' })),
    )
    expect(screen.getAllByText('brave-otter@lnurl.test').length).toBeGreaterThan(0)
    expect(screen.getAllByText('alice@lnurl.test').length).toBeGreaterThan(0)
    expect(screen.queryByTestId('sheet-modal')).not.toBeInTheDocument()
    const [, init] = server.calls('POST', '/lnurl/address')[0]
    expect(JSON.parse(init!.body as string)).toMatchObject({ claimCode: 'secret' })
  })

  it('claims a reserved name with its claim code, from a sheet that closes once named', async () => {
    const server = renderPage({ modes: ['admin', 'random'] })
    expect(await screen.findByRole('button', { name: 'Pick one for me' })).toBeInTheDocument()
    expect(screen.queryByPlaceholderText('Choose a name')).not.toBeInTheDocument()

    await claimInSheet('vip', 'secret')

    expect(await screen.findByText('vip@lnurl.test')).toBeInTheDocument()
    expect(screen.queryByTestId('sheet-modal')).not.toBeInTheDocument()
    const [, init] = server.calls('POST', '/lnurl/address')[0]
    expect(JSON.parse(init!.body as string)).toMatchObject({ username: 'vip', claimCode: 'secret' })
  })

  it('names a nameless address with a claim code, in place', async () => {
    const server = renderPage({ modes: ['admin', 'session'], addresses: [namelessAddress()] })

    await claimInSheet('vip', 'secret')

    expect(await screen.findByText('vip@lnurl.test')).toBeInTheDocument()
    expect(server.calls('PATCH', '/lnurl/address/sess1')).toHaveLength(1)
    expect(server.calls('POST', '/lnurl/address')).toHaveLength(0)
  })

  it('hides the claim code again from the same link, and sends no hidden code', async () => {
    const server = renderPage({ modes: ['self', 'admin'] })
    fireEvent.click(await screen.findByRole('button', { name: 'Claim name' }))
    const sheet = within(screen.getByTestId('sheet-modal'))
    fireEvent.change(sheet.getByPlaceholderText('Choose a name'), { target: { value: 'vip' } })
    const link = sheet.getByRole('link', { name: 'I have a claim code' })

    fireEvent.click(link)
    fireEvent.change(sheet.getByPlaceholderText('Claim code'), { target: { value: 'secret' } })
    expect(link).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(link)
    expect(sheet.queryByPlaceholderText('Claim code')).not.toBeInTheDocument()
    expect(link).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(sheet.getByRole('button', { name: 'Claim name' }))

    expect(await screen.findByText('vip@lnurl.test')).toBeInTheDocument()
    const [, init] = server.calls('POST', '/lnurl/address')[0]
    expect(JSON.parse(init!.body as string)).not.toHaveProperty('claimCode')
  })

  it('keeps the sheet open with the reason when a claim is refused', async () => {
    renderPage({ modes: ['admin'], reject: { code: 'invalid_claim', error: 'bad code' } })

    await claimInSheet('vip', 'wrong')

    const sheet = within(screen.getByTestId('sheet-modal'))
    expect(await sheet.findByText('That claim code is not valid.')).toBeInTheDocument()
    expect(sheet.getByPlaceholderText('Claim code')).toHaveValue('wrong')
  })

  it('never offers a random name to a wallet that already holds one, though it may still choose one', async () => {
    renderPage({ modes: ['self', 'random', 'session'], addresses: [namedAddress('alice'), namelessAddress()] })

    expect(await screen.findByRole('button', { name: 'Claim name' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Pick one for me' })).not.toBeInTheDocument()
  })

  it('says so when what payers can send cannot be read', async () => {
    renderPage({ modes: ['self'], addresses: [namedAddress('alice')], payRequestFail: true })

    expect(await screen.findByText('alice@lnurl.test')).toBeInTheDocument()
    expect(await screen.findByText(/payRequest unavailable/)).toBeInTheDocument()
    expect(screen.queryByText(/ sats$/)).not.toBeInTheDocument()
  })

  it('leaves token options out of what payers can send on each rail', async () => {
    renderPage({ modes: ['self'], addresses: [namedAddress('alice')], tokens: true })

    expect(await screen.findByText('10,000 – 100,000,000 sats')).toBeInTheDocument()
    expect(screen.getAllByText(/ sats$/)).toHaveLength(3)
  })
})

describe('Lightning address settings, tokens', () => {
  const tokensServed = { modes: ['self'], addresses: [namedAddress('alice')], tokens: true }

  it('turns token consent on without changing another receive setting', async () => {
    renderPage(tokensServed)

    fireEvent.click(await screen.findByTestId('receive-via-tokens'))
    const sheet = screen.getByTestId('sheet-modal')
    expect(sheet).toHaveTextContent('send tokens to FixedFloat, a third party that holds the deposit')
    expect(backupAndUpdateConfig).not.toHaveBeenCalled()
    fireEvent.click(within(sheet).getByRole('button', { name: 'Turn on' }))

    expect(backupAndUpdateConfig).toHaveBeenCalledWith(expect.objectContaining({ receiveViaTokens: true }))
  })

  it('offers no token switch, nor an empty Receive section, when the server advertises no token option', async () => {
    renderPage({ modes: ['self'], addresses: [namedAddress('alice')] })

    await screen.findByText('10,000 – 100,000,000 sats')
    expect(screen.queryByText('Accept tokens')).not.toBeInTheDocument()
    expect(screen.queryByText('Receive', { selector: '.settings-section-label' })).not.toBeInTheDocument()
  })

  it('the explainer shows once and not again', async () => {
    const { unmount } = renderPage(tokensServed)
    expect(await screen.findByText(/payers can also send USDT/)).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('receive-via-tokens'))
    const sheet = screen.getByTestId('sheet-modal')
    expect(sheet).toHaveTextContent('send tokens to FixedFloat, a third party that holds the deposit')
    expect(backupAndUpdateConfig).not.toHaveBeenCalled()
    fireEvent.click(within(sheet).getByRole('button', { name: 'Turn on' }))

    const accepted = backupAndUpdateConfig.mock.calls[0][0]
    expect(accepted).toMatchObject({ receiveViaTokens: true, announcementsSeen: [TOKEN_EXPLAINER] })
    unmount()
    backupAndUpdateConfig.mockClear()

    renderPage(tokensServed, { ...accepted, receiveViaTokens: false })
    fireEvent.click(await screen.findByTestId('receive-via-tokens'))

    expect(screen.queryByTestId('sheet-modal')).not.toBeInTheDocument()
    expect(backupAndUpdateConfig).toHaveBeenCalledWith(expect.objectContaining({ receiveViaTokens: true }))
  })

  it('turns tokens off without the explainer', async () => {
    renderPage(tokensServed, { receiveViaTokens: true, announcementsSeen: [TOKEN_EXPLAINER] })

    fireEvent.click(await screen.findByTestId('receive-via-tokens'))

    expect(screen.queryByTestId('sheet-modal')).not.toBeInTheDocument()
    expect(backupAndUpdateConfig).toHaveBeenCalledWith(expect.objectContaining({ receiveViaTokens: false }))
  })
})

describe('Lightning address settings, Arkade public opt-in', () => {
  const PUBKEY_A = '02' + 'aa'.repeat(32)
  const PUBKEY_B = '03' + 'bb'.repeat(32)

  const fakeArkadeFetch = () => {
    const calls: { method: string; url: string }[] = []
    const json = (body: unknown, status = 200) =>
      ({ ok: status >= 200 && status < 300, status, statusText: String(status), json: async () => body }) as Response
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const method = init?.method ?? 'GET'
      calls.push({ method, url: String(input) })
      if (url.origin !== ARKADE_PUBLIC_LNURL_SERVER.baseUrl && url.hostname !== ARKADE_PUBLIC_LNURL_SERVER.domain) {
        throw new Error(`unexpected origin ${url.origin}`)
      }
      if (url.pathname === '/lnurl/domain') {
        return json({
          domain: 'arkade.money',
          allocationModes: ['self'],
          usernameRules: { minLen: 3, maxLen: 20, pattern: '^[a-z0-9-]+$' },
          requireApiKey: false,
        })
      }
      if (url.pathname === '/lnurl/address' && method === 'GET') {
        return json([
          {
            handle: 'alice',
            username: 'alice',
            lightningAddress: 'alice@arkade.money',
            lnurl: 'LNURL1ALICE',
            nameless: false,
            sessionLnurl: null,
            status: 'active',
            domain: 'arkade.money',
          },
        ])
      }
      if (url.pathname === '/lnurl/address/alice/arkade' && method === 'POST') return json({})
      if (url.pathname === '/.well-known/lnurlp/alice') {
        return json({
          tag: 'payRequest',
          callback: 'https://lnurl.arkade.sh/callback/alice',
          minSendable: 1_000,
          maxSendable: 100_000_000_000,
          metadata: '[]',
          paymentOptions: [{ id: 'lightning', type: 'lightning' }],
        })
      }
      return json({ error: `no route ${method} ${url.pathname}` }, 404)
    })
    return { fetchMock, calls }
  }

  const renderArkade = (
    opts: { network?: string; pubkey?: string; language?: Language; wallet?: typeof svcWallet } = {},
  ) => {
    const language = opts.language ?? Language.English
    const network = opts.network ?? 'bitcoin'
    const walletState = opts.pubkey ? { nextRollover: 0, pubkey: opts.pubkey } : { nextRollover: 0 }
    return render(
      <LanguageContext.Provider value={{ language, t: (key, params) => translate(language, key, params) }}>
        <BackupContext.Provider value={{ backupAndUpdateConfig } as never}>
          <OperatorContext.Provider
            value={
              {
                ...mockOperatorContextValue,
                operatorInfo: { ...mockOperatorContextValue.operatorInfo, network },
              } as never
            }
          >
            <ConfigContext.Provider value={mockConfigContextValue as never}>
              <WalletContext.Provider
                value={
                  {
                    ...mockWalletContextValue,
                    svcWallet: opts.wallet ?? svcWallet,
                    wallet: walletState,
                  } as never
                }
              >
                <Lnurl />
              </WalletContext.Provider>
            </ConfigContext.Provider>
          </OperatorContext.Provider>
        </BackupContext.Provider>
      </LanguageContext.Provider>,
    )
  }

  beforeEach(() => {
    localStorage.clear()
    vi.stubEnv('VITE_LNURL_SERVER', '')
    vi.stubEnv('VITE_LNURL_DOMAIN', '')
  })

  it('defaults OFF on Bitcoin mainnet, discloses data shared before the toggle, and makes zero calls', async () => {
    const { fetchMock } = fakeArkadeFetch()
    vi.stubGlobal('fetch', fetchMock)
    const getAddress = vi.spyOn(svcWallet, 'getAddress')
    const getBoardingAddress = vi.spyOn(svcWallet, 'getBoardingAddress')
    onTestFinished(() => {
      getAddress.mockRestore()
      getBoardingAddress.mockRestore()
    })

    renderArkade({ pubkey: PUBKEY_A })
    await act(async () => {})

    const toggle = screen.getByRole('switch', { name: 'Use @arkade.money' })
    const disclosure = screen.getByText(/Off by default\./)
    expect(toggle).not.toBeChecked()
    expect(toggle).toBeEnabled()
    expect(disclosure.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(toggle.getAttribute('aria-describedby')?.split(' ')).toContain(disclosure.id)
    expect(disclosure).toHaveTextContent('@arkade.money')
    expect(disclosure).toHaveTextContent('https://lnurl.arkade.sh')
    expect(disclosure).toHaveTextContent('receive addresses')
    expect(disclosure).toHaveTextContent('service authentication token')
    expect(disclosure).toHaveTextContent('seed stays on this device')
    expect(disclosure).toHaveTextContent('provider keeps existing records')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(getAddress).not.toHaveBeenCalled()
    expect(getBoardingAddress).not.toHaveBeenCalled()
    expect(screen.queryByText('Your lightning addresses')).not.toBeInTheDocument()
  })

  it.each([
    [Language.English, 'Use @arkade.money'],
    [Language.Spanish, 'Usar @arkade.money'],
    [Language.Portuguese, 'Usar @arkade.money'],
  ])('renders localized disclosure naming service and API host in %s', (language, label) => {
    const { fetchMock } = fakeArkadeFetch()
    vi.stubGlobal('fetch', fetchMock)

    renderArkade({ pubkey: PUBKEY_A, language })

    const toggle = screen.getByRole('switch', { name: label })
    const expected = translate(language, 'settings.arkadeLnurlDisclosure')
    const disclosure = screen.getByText(expected)
    expect(disclosure).toHaveTextContent('@arkade.money')
    expect(disclosure).toHaveTextContent('https://lnurl.arkade.sh')
    expect(toggle.getAttribute('aria-describedby')?.split(' ')).toContain(disclosure.id)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('persists opt-in, connects to Arkade on enable, and stops cleanly on opt-out without deleting provider records', async () => {
    const { fetchMock, calls } = fakeArkadeFetch()
    vi.stubGlobal('fetch', fetchMock)

    renderArkade({ pubkey: PUBKEY_A })
    const toggle = screen.getByRole('switch', { name: 'Use @arkade.money' })
    fireEvent.click(toggle)

    expect(toggle).toBeChecked()
    expect(await screen.findByText('alice@arkade.money')).toBeInTheDocument()
    expect(await screen.findByText('1 – 100,000,000 sats')).toBeInTheDocument()
    expect(screen.getByText('arkade.money')).toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(ARKADE_LNURL_OPT_IN_STORAGE_KEY)!)).toMatchObject({
      [PUBKEY_A]: {
        enabled: true,
        baseUrl: 'https://lnurl.arkade.sh',
        domain: 'arkade.money',
        network: 'bitcoin',
      },
    })

    const callsBeforeOptOut = calls.length
    fireEvent.click(toggle)

    expect(toggle).not.toBeChecked()
    expect(localStorage.getItem(ARKADE_LNURL_OPT_IN_STORAGE_KEY)).toBeNull()
    expect(screen.queryByText('alice@arkade.money')).not.toBeInTheDocument()
    expect(screen.queryByText('1 – 100,000,000 sats')).not.toBeInTheDocument()
    expect(screen.queryByText('Your lightning addresses')).not.toBeInTheDocument()
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false)
    await act(async () => {})
    expect(calls).toHaveLength(callsBeforeOptOut)
  })

  it('does not leak another wallet opt-in preference', async () => {
    const { fetchMock } = fakeArkadeFetch()
    vi.stubGlobal('fetch', fetchMock)
    setArkadeLnurlOptIn(PUBKEY_A, 'bitcoin', true)

    renderArkade({ pubkey: PUBKEY_B })
    await act(async () => {})

    expect(screen.getByRole('switch', { name: 'Use @arkade.money' })).not.toBeChecked()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('disables the opt-in toggle when wallet pubkey is missing', () => {
    const { fetchMock } = fakeArkadeFetch()
    vi.stubGlobal('fetch', fetchMock)

    renderArkade({ pubkey: undefined })

    const toggle = screen.getByRole('switch', { name: 'Use @arkade.money' })
    expect(toggle).toHaveAttribute('aria-disabled', 'true')
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    expect(toggle).not.toBeChecked()
    expect(localStorage.getItem(ARKADE_LNURL_OPT_IN_STORAGE_KEY)).toBeNull()
    expect(screen.queryByText(/Could not save/)).not.toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each(['testnet', 'unknown', ''])('shows unavailable and makes zero calls on %j', async (network) => {
    const { fetchMock } = fakeArkadeFetch()
    vi.stubGlobal('fetch', fetchMock)
    setArkadeLnurlOptIn(PUBKEY_A, 'bitcoin', true)

    renderArkade({ network, pubkey: PUBKEY_A })
    await act(async () => {})

    expect(screen.getByText(/only available on Bitcoin mainnet/)).toBeInTheDocument()
    expect(screen.queryByTestId('arkade-lnurl-opt-in')).not.toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('keeps the toggle OFF and shows an error when localStorage rejects saving', () => {
    const { fetchMock } = fakeArkadeFetch()
    vi.stubGlobal('fetch', fetchMock)
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage blocked')
    })
    onTestFinished(() => setItem.mockRestore())

    renderArkade({ pubkey: PUBKEY_A })
    const toggle = screen.getByRole('switch', { name: 'Use @arkade.money' })
    fireEvent.click(toggle)

    expect(toggle).not.toBeChecked()
    expect(screen.getByText(/Could not save your Lightning address preference/)).toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('hides the public opt-in section when a custom VITE_LNURL_SERVER is configured', async () => {
    vi.stubEnv('VITE_LNURL_SERVER', LNURL_BASE)
    renderPage({ modes: ['self'], addresses: [namedAddress('alice')] })

    expect(await screen.findByText('alice@lnurl.test')).toBeInTheDocument()
    expect(screen.queryByTestId('arkade-lnurl-opt-in')).not.toBeInTheDocument()
  })
})
