import { externalAddress, lightningAddressInput } from '../../lib/externalLightning'
import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { bech32 } from '@scure/base'
import LightningChoice from '../../components/LightningChoice'
import { mainnetOffer } from '../../lib/bolt12'
import { readLocalPublicKeys, saveLocalPublicKeys } from '../../lib/aliasClaim'

const offer = 'lno1zcssy7d7vel0nh9m4326qc54e6rskpczn07dktww9rv4nu5ptvt0s9uc'
const withFields = (prefix: number[]) => {
  const pubkey = Array.from(Buffer.from('0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798', 'hex'))
  return bech32.encode('lno', bech32.toWords(Uint8Array.from([...prefix, 22, 33, ...pubkey])), 1000).slice(0, -6)
}
it('rejects invalid, expired, non-mainnet and fixed-amount receiving offers', () => {
  expect(mainnetOffer(offer, true)).toBe(offer)
  expect(mainnetOffer('lightning:' + offer.toUpperCase())).toBe(offer)
  for (const invalid of [
    'lno1qqqq',
    offer.slice(0, -1),
    'Lno' + offer.slice(3),
    withFields([14, 1, 1]),
    withFields([2, 32, ...Array(32).fill(1)]),
  ])
    expect(mainnetOffer(invalid)).toBeUndefined()
  const fixed = withFields([8, 1, 10, 10, 1, 65])
  expect(mainnetOffer(fixed)).toBe(fixed)
  expect(mainnetOffer(fixed, true)).toBeUndefined()
})
it('saves the choice per wallet and clears it on selection of Lightning address', () => {
  const scope = { walletId: 'wallet-test', network: 'bitcoin' }
  expect(saveLocalPublicKeys(scope, { bolt12: offer }).ok).toBe(true)
  expect(readLocalPublicKeys(scope)).toMatchObject({ keys: { bolt12: offer } })
  expect(readLocalPublicKeys({ ...scope, walletId: 'other' })).toMatchObject({ keys: {} })
  expect(saveLocalPublicKeys(scope, {}).ok).toBe(true)
  expect(readLocalPublicKeys(scope)).toMatchObject({ keys: {} })
})
it('keeps external Lightning optional and lets the user return to their Lightning address', () => {
  const onChange = vi.fn()
  const { rerender } = render(<LightningChoice onChange={onChange} />)
  const summary = screen.getByTestId('optional-lightning')
  expect(summary.parentElement).not.toHaveAttribute('open')
  fireEvent.click(summary)
  fireEvent.click(screen.getByRole('button', { name: 'BOLT 12' }))
  expect(onChange).toHaveBeenCalledWith({ kind: 'bolt12', value: '' })
  rerender(<LightningChoice value={{ kind: 'bolt12', value: offer }} onChange={onChange} />)
  expect(screen.getByRole('textbox')).toHaveValue(offer)
  fireEvent.click(screen.getByRole('button', { name: /Lightning address/i }))
  expect(onChange).toHaveBeenLastCalledWith({ kind: 'address', value: '' })
  rerender(<LightningChoice value={{ kind: 'address', value: '' }} onChange={onChange} />)
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'alice@blink.sv' } })
  expect(onChange).toHaveBeenLastCalledWith({ kind: 'address', value: 'alice@blink.sv' })
  fireEvent.click(screen.getByTestId('lightning-default'))
  expect(onChange).toHaveBeenLastCalledWith(undefined)
})

it('stores exactly one canonical external Lightning destination', () => {
  const scope = { walletId: 'wallet-test', network: 'bitcoin' }
  const lightningAddress = 'alice@blink.sv'
  expect(saveLocalPublicKeys(scope, { lightningAddress: ' Alice@BLINK.SV ' })).toMatchObject({
    ok: true,
    keys: { lightningAddress },
  })
  expect(saveLocalPublicKeys(scope, { lightningAddress, bolt12: offer }).ok).toBe(false)
  expect(readLocalPublicKeys(scope)).toMatchObject({ keys: { lightningAddress } })
  for (const bad of [
    'x@localhost',
    'x@blink.sv/foo',
    'x@blink.sv@blink.sv',
    'x@satspath.com',
    'x@bad..net',
    'x@127.0.0.1',
    'x?@blink.sv',
    'x@blink.sv:123',
  ])
    expect(externalAddress(bad)).toBeUndefined()
  expect(saveLocalPublicKeys(scope, { bolt12: offer }).ok).toBe(true)
  const saved = readLocalPublicKeys(scope)
  expect(saved.ok && saved.keys.lightningAddress).toBeUndefined()
  saveLocalPublicKeys(scope, {})
})

it('accepts LUD-16 names independently of provider and rejects non-public syntax', () => {
  for (const address of ['user+planb@payments.newwallet.org', '_@pay.acme.io', 'ana@coinos.io', 'x@sub.wallet.com.sv'])
    expect(externalAddress(address)).toBe(address)
  expect(externalAddress('@pay.acme.io')).toBe('_@pay.acme.io')
  expect(externalAddress('ana@bücher.de')).toBe('ana@xn--bcher-kva.de')
  for (const bad of [
    'x@daemon.satspath.com',
    'x@a.local',
    'x@a.onion',
    'x@0x7f000001',
    'x@a.invalid',
    '..@wallet.com',
    'x@127.1',
    'x@-a.com',
    'x@a.com.',
    'x@a.internal',
    'x@a.com#x',
    'x@[::1]',
  ])
    expect(externalAddress(bad)).toBeUndefined()
})

it('only maps LNURLs with an equivalent public Lightning Address', () => {
  const encode = (url: string) => bech32.encode('lnurl', bech32.toWords(new TextEncoder().encode(url)), 2000)
  const path = '/.well-known/lnurlp/alice'
  const valid = 'https://pay.wallet.org' + path
  expect(lightningAddressInput('lightning:' + encode(valid))).toBe('alice@pay.wallet.org')
  for (const url of [
    valid + '?token=x',
    valid + '#x',
    'https://user@pay.wallet.org' + path,
    'https://localhost' + path,
    'http://pay.wallet.org' + path,
    'https://pay.wallet.org/withdraw/123',
  ]) {
    expect(lightningAddressInput(encode(url))).toBeUndefined()
  }
  expect(lightningAddressInput(encode(valid) + 'x')).toBeUndefined()
})
