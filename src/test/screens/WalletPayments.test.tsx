import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import WalletPayments from '@/screens/Alias/WalletPayments'
import { signWithAliasPasskey } from '@/lib/aliasControl'
import { postAliasRails } from '@/lib/aliasRails'

vi.mock('@/lib/aliasControl', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/aliasControl')>()),
  signWithAliasPasskey: vi.fn(async () => ({ nonce: 'test' })),
}))
vi.mock('@/lib/aliasRails', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/aliasRails')>()),
  fetchAliasRails: vi.fn(async () => ({
    ok: true,
    state: { revision: 3, pending: false, rails: { ark: true, lightning: true, onchain: true } },
  })),
  postAliasRails: vi.fn(async () => ({ ok: true })),
}))
it('signs the exact Blink change and waits for publication', async () => {
  const session = {
    alias: 'sample@satspath.com',
    name: 'sample',
    domain: 'satspath.com',
    rpId: 'daemon.satspath.com',
    revision: 0,
    credentialId: crypto.randomUUID(),
    addressIndex: 0,
    routes: {},
    walletRails: { ark: true, lightning: true, onchain: true },
    paymentGrant: 'version',
  }
  render(<WalletPayments session={session} />)
  fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'blink' } })
  const button = screen.getByRole('button', { name: 'Sign changes with passkey' })
  expect(button).toBeDisabled()
  fireEvent.change(screen.getByLabelText('Blink'), { target: { value: 'sample@blink.sv' } })
  fireEvent.click(button)
  await waitFor(() => expect(postAliasRails).toHaveBeenCalledTimes(1))
  const payload = vi.mocked(signWithAliasPasskey).mock.calls[0][2]
  expect(signWithAliasPasskey).toHaveBeenCalledWith(session, 'wallet-rails', payload)
  expect(payload).toMatchObject({ alias: session.alias, revision: 3, lightningAddress: 'sample@blink.sv' })
  expect(vi.mocked(postAliasRails).mock.calls[0][0]).toEqual({
    ...(payload as object),
    owner: { passkey: { nonce: 'test' } },
  })
  expect(await screen.findByText(/Submitted/)).toBeVisible()
})
