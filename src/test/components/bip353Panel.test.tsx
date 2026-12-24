import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { testWallet } from '../../../server/aliases/fixtures/bip322-sign.mjs'
import { proofMessage } from '../../../server/aliases/bip353-message.mjs'
import { testOffer } from '../../../server/aliases/fixtures/offer.mjs'
import { descriptorHash, parseDescriptor } from '../../../server/aliases/descriptor.mjs'
import Bip353Panel from '../../components/Bip353Panel'
import { AliasControlFailure } from '../../lib/aliasControl'
import { Bip353Failure } from '../../lib/bip353'
import { translations } from '@/lib/i18n'

const tr = translations.en.bip353
afterEach(() => {
  vi.unstubAllGlobals()
})
const ALIAS = 'truja@satspath.com'
const wallet = testWallet()
const OFF = {
  alias: ALIAS,
  enabled: false,
  verification_status: 'none',
  current_address: null,
  bolt12: null,
  bolt12_expires_at: null,
  dns: { name: 'n', status: 'off', uri: null, error: null, ttl: 60, verified_at: null },
}
const on = (status = 'published') => ({
  ...OFF,
  enabled: true,
  current_address: wallet.address(0),
  dns: { ...OFF.dns, status, uri: 'bitcoin:' + wallet.address(0) },
})
const proof = (over = {}) => {
  const fields = {
    alias: ALIAS,
    hash: descriptorHash(parseDescriptor(wallet.descriptor)),
    index: 0,
    address: wallet.address(0) as string,
    nonce: 'nonce',
    expiresAt: 1_900_000_000_000,
    ...over,
  }
  return {
    challenge: fields.nonce,
    index: fields.index,
    address: fields.address,
    script: 'wpkh',
    message: proofMessage(fields),
    expires_at: fields.expiresAt,
  }
}

describe('Bitcoin on-chain at an alias', () => {
  let answers: Record<string, [number, unknown]>
  let sent: { path: string; body: any }[]
  const sign = vi.fn(async (_action: string, _payload: unknown) => ({ nonce: 'n', assertion: 'a' }))

  beforeEach(() => {
    sent = []
    sign.mockClear()
    answers = { status: [200, OFF], register: [200, proof()], activate: [200, on()], disable: [200, OFF] }
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const path = url.split('/bip353/')[1].split('?')[0]
      if (init.body) sent.push({ path, body: JSON.parse(init.body as string) })
      const [status, body] = answers[path]
      return Response.json(body, { status })
    })
  })

  const open = async (descriptor = wallet.descriptor) => {
    render(<Bip353Panel alias={ALIAS} sign={sign} />)
    fireEvent.click(await screen.findByTestId('bip353-start'))
    fireEvent.change(screen.getByTestId('bip353-descriptor'), { target: { value: descriptor } })
    fireEvent.click(screen.getByTestId('bip353-continue'))
  }

  it('explains what is shared, asks for a signature and shows the published address', async () => {
    await open()
    const message = await screen.findByTestId('bip353-message')
    expect(message).toHaveTextContent('alias=' + ALIAS)
    expect(sign.mock.calls[0]).toEqual(['bip353-register', { alias: ALIAS, descriptor: wallet.descriptor }])
    fireEvent.change(screen.getByTestId('bip353-signature'), {
      target: { value: wallet.sign(0, message.textContent) },
    })
    fireEvent.click(screen.getByTestId('bip353-activate'))
    expect(await screen.findByTestId('bip353-dns')).toHaveTextContent(tr.published)
    expect(sign.mock.calls[1]).toEqual([
      'bip353-activate',
      { alias: ALIAS, challenge: 'nonce', address: wallet.address(0) },
    ])
    expect(sent[1].body.signature).toMatch(/^smp/)
    expect(screen.getByTestId('bip353-address')).toHaveTextContent(wallet.address(0) as string)
  })

  it('never sends a pasted secret, and clears it', async () => {
    await open('abandon '.repeat(11) + 'about')
    expect(await screen.findByTestId('bip353-error')).toHaveTextContent(tr.errPrivateKey)
    expect(screen.getByTestId('bip353-descriptor')).toHaveValue('')
    expect(sent).toEqual([])
    expect(sign).not.toHaveBeenCalled()
  })

  it.each([
    ['another address', { address: testWallet('wpkh', 1).address(0) }],
    ['another alias in the message', { alias: 'chelo@satspath.com' }],
  ])('refuses %s from the service', async (_, over) => {
    answers.register = [200, proof(over)]
    await open()
    expect(await screen.findByTestId('bip353-error')).toHaveTextContent(tr.errMismatch)
    expect(screen.queryByTestId('bip353-signature')).toBeNull()
  })

  it('explains a name that is already in use, and a bad signature', async () => {
    answers.register = [409, { error: 'dns_busy' }]
    await open()
    expect(await screen.findByTestId('bip353-error')).toHaveTextContent(tr.errBusy)
    answers.register = [200, proof()]
    answers.activate = [422, { error: 'proof_invalid' }]
    fireEvent.click(screen.getByTestId('bip353-continue'))
    fireEvent.change(await screen.findByTestId('bip353-signature'), { target: { value: 'bad' } })
    fireEvent.click(screen.getByTestId('bip353-activate'))
    await waitFor(() => expect(screen.getByTestId('bip353-error')).toHaveTextContent(tr.errProof))
  })

  it.each([
    ['chain_unavailable', tr.errChain],
    ['unavailable', tr.errTimeout],
  ])('says what to do when the service answers %s', async (error, text) => {
    answers.register = [503, { error }]
    await open()
    expect(await screen.findByTestId('bip353-error')).toHaveTextContent(text)
  })

  it('says what to do when the service does not answer in time', async () => {
    sign.mockRejectedValueOnce(new AliasControlFailure('timeout'))
    await open()
    expect(await screen.findByTestId('bip353-error')).toHaveTextContent(tr.errTimeout)
  })

  it('does not claim success while DNS is unverified, and asks twice before turning off', async () => {
    answers.status = [200, on('unverified')]
    render(<Bip353Panel alias={ALIAS} sign={sign} />)
    expect(await screen.findByTestId('bip353-dns')).toHaveTextContent(tr.unverified)
    fireEvent.click(screen.getByTestId('bip353-off'))
    expect(sent).toEqual([])
    fireEvent.click(screen.getByTestId('bip353-off'))
    expect(await screen.findByTestId('bip353-start')).toBeInTheDocument()
    expect(sent.map((s) => s.path)).toEqual(['disable'])
  })

  it('reviews an offer with the exact link before publishing it, and can remove it', async () => {
    const offer = testOffer({ description: 'Truja node' })
    const uri = `bitcoin:${wallet.address(0)}?lno=${offer}`
    answers.status = [200, on()]
    answers.offer = [200, { ...on(), bolt12: offer, dns: { ...on().dns, uri } }]
    render(<Bip353Panel alias={ALIAS} sign={sign} />)
    expect(await screen.findByText(tr.phoenix)).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('bip353-offer-add'))
    fireEvent.change(screen.getByTestId('bip353-offer-text'), { target: { value: offer.toUpperCase() } })
    fireEvent.click(screen.getByTestId('bip353-offer-review-button'))
    expect(await screen.findByTestId('bip353-preview')).toHaveTextContent(uri)
    expect(screen.getByTestId('bip353-offer-review')).toHaveTextContent('Truja node')
    expect(screen.getByText(tr.offerUnproven)).toBeInTheDocument()
    expect(sent).toEqual([])
    fireEvent.click(screen.getByTestId('bip353-offer-save'))
    await waitFor(() => expect(screen.getByTestId('bip353-uri')).toHaveTextContent(uri))
    expect(sign.mock.calls).toEqual([['bip353-offer', { alias: ALIAS, offer }]])
    expect(screen.queryByText(tr.phoenix)).toBeNull()

    answers.offer = [200, on()]
    fireEvent.click(screen.getByTestId('bip353-offer-remove'))
    await waitFor(() => expect(screen.queryByTestId('bip353-offer')).toBeNull())
    expect(sign.mock.calls[1]).toEqual(['bip353-offer', { alias: ALIAS, offer: null }])
  })

  it.each([
    ['a Lightning Address', 'truja@satspath.com', tr.errOffer],
    ['an LNURL', 'lnurl1dp68gurn8ghj7um9wfmxjcm99e3k7mf0v9cxj0m385ekvcenxc6r2c35', tr.errOffer],
    ['a fixed amount', testOffer({ amount: 5000, description: 'x' }), tr.errOfferFixed],
    ['an expired offer', testOffer({ expiry: 1_700_000_000 }), tr.errOfferExpired],
    [
      'an offer expiring in under 24h',
      testOffer({ expiry: Math.floor((Date.now() + 12 * 3600_000) / 1000) }),
      tr.errOfferExpired,
    ],
    [
      'an offer too long to coexist with a taproot address',
      testOffer({ description: 'x'.repeat(1200) }),
      tr.errOfferLong,
    ],
  ])('refuses %s as an offer without sending it', async (_, text, message) => {
    render(<Bip353Panel alias={ALIAS} sign={sign} />)
    fireEvent.click(await screen.findByTestId('bip353-offer-add'))
    fireEvent.change(screen.getByTestId('bip353-offer-text'), { target: { value: text } })
    fireEvent.click(screen.getByTestId('bip353-offer-review-button'))
    expect(await screen.findByTestId('bip353-error')).toHaveTextContent(message)
    expect(sent).toEqual([])
  })

  it('stays hidden when the service does not offer it', async () => {
    answers.status = [503, { error: 'bip353_disabled' }]
    const { container } = render(<Bip353Panel alias={ALIAS} sign={sign} />)
    await new Promise((r) => setTimeout(r, 20))
    expect(container).toBeEmptyDOMElement()
  })
})

it('previews the fixed boarding address before signing and never requests an external descriptor', async () => {
  const address = testWallet('tr').address(0)!
  const publish = vi.fn(async () => ({
    ...OFF,
    enabled: true,
    fixed: true,
    current_address: address,
    dns: { ...OFF.dns, uri: 'bitcoin:' + address, status: 'published' as const },
    verification_status: 'verified' as const,
  }))
  const boarding = vi.fn(async () => ({ address, descriptor: 'addr(' + address + ')', publish }))
  vi.stubGlobal('fetch', async () => Response.json(OFF))
  render(<Bip353Panel alias={ALIAS} sign={vi.fn()} boarding={boarding} />)
  fireEvent.click(await screen.findByTestId('bip353-native'))
  expect(await screen.findByTestId('bip353-native-address')).toHaveTextContent(address)
  expect(screen.queryByTestId('bip353-descriptor')).toBeNull()
  expect(screen.getByText(tr.fixed)).toBeVisible()
  expect(publish).not.toHaveBeenCalled()
  fireEvent.click(screen.getByTestId('bip353-native-confirm'))
  expect(await screen.findByTestId('bip353-address')).toHaveTextContent(address)
  expect(publish).toHaveBeenCalledTimes(1)
  expect(screen.queryByText(tr.reuse)).toBeNull()
})

describe('publishing the address of this wallet on its own', () => {
  const address = testWallet('tr').address(0)!
  const offer = testOffer({ description: 'x' })
  const published = {
    ...OFF,
    enabled: true,
    fixed: true,
    current_address: address,
    dns: { ...OFF.dns, uri: 'bitcoin:' + address, status: 'published' as const },
    verification_status: 'verified' as const,
  }
  const setup = (status: object, props: object, publish = vi.fn(async () => published)) => {
    vi.stubGlobal('fetch', async (url: string) =>
      Response.json(url.includes('/offer') ? { ...OFF, bolt12: offer } : { ...OFF, ...status }),
    )
    const boarding = vi.fn(async () => ({ address, descriptor: 'addr(' + address + ')', publish }))
    const element = (extra = {}) => (
      <Bip353Panel alias={ALIAS} sign={vi.fn(async () => ({}))} boarding={boarding} {...props} {...extra} />
    )
    return { publish, boarding, element, ...render(element()) }
  }
  const settle = () => new Promise((r) => setTimeout(r, 30))

  it.each([
    ['an offer', { bolt12: offer }, {}],
    ['Lightning off', {}, { lightning: false }],
  ])('publishes once after saving the rails with %s', async (_, status, props) => {
    const { publish, rerender, element } = setup(status, { ...props, autoPublish: true })
    expect(await screen.findByTestId('bip353-address')).toHaveTextContent(address)
    rerender(element())
    await settle()
    expect(publish).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['Phoenix would stop paying', {}, { autoPublish: true }],
    ['the owner turned it off', { bolt12: offer, onchain_off: true }, { autoPublish: true }],
    ['nothing was saved', { bolt12: offer }, { lightning: false }],
    ['the on-chain rail is off', { bolt12: offer }, { autoPublish: true, boarding: undefined }],
  ])('does nothing when %s', async (_, status, props) => {
    const { boarding } = setup(status, props)
    expect(await screen.findByTestId('bip353-start')).toBeInTheDocument()
    await settle()
    expect(boarding).not.toHaveBeenCalled()
  })

  it('says so before an offer is saved, then publishes both', async () => {
    const { publish } = setup({}, {})
    fireEvent.click(await screen.findByTestId('bip353-offer-add'))
    fireEvent.change(screen.getByTestId('bip353-offer-text'), { target: { value: offer } })
    fireEvent.click(screen.getByTestId('bip353-offer-review-button'))
    expect(await screen.findByText(tr.auto)).toBeInTheDocument()
    expect(publish).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('bip353-offer-save'))
    expect(await screen.findByTestId('bip353-address')).toHaveTextContent(address)
    expect(publish).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['dns_busy', false],
    ['dns_unavailable', true],
  ])('tries once and keeps the button after %s', async (code, shown) => {
    const fail = vi.fn(async () => Promise.reject(new Bip353Failure(code)))
    const { rerender, element } = setup({ bolt12: offer }, { autoPublish: true }, fail)
    await waitFor(() => expect(fail).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByTestId('bip353-native')).toBeEnabled())
    rerender(element())
    await settle()
    expect(fail).toHaveBeenCalledTimes(1)
    expect(Boolean(screen.queryByTestId('bip353-error'))).toBe(shown)
  })
})
