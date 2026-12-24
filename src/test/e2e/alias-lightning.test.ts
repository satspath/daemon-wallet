import { expect, test } from '@playwright/test'

// Runs against the provider's production endpoint, so it is opt-in:
//   LIVE_LIGHTNING=you@blink.sv LIVE_LIGHTNING_ALT=other@blink.sv pnpm exec playwright test alias-lightning
// No invoice is requested and nothing is paid.
const primary = process.env.LIVE_LIGHTNING
const alternative = process.env.LIVE_LIGHTNING_ALT

test.skip(!primary || !alternative, 'needs two real Lightning Addresses')

test('claims an alias, receives through it, changes the wallet and turns it off', async ({ page, request }) => {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })
  const name = 'e2e' + Date.now().toString(36)
  const lookup = async () => (await request.get('/.well-known/lnurlp/' + name)).json()
  const provider = async (address: string) => {
    const [user, host] = address.split('@')
    return (await request.get(`https://${host}/.well-known/lnurlp/${user}`)).json()
  }

  await page.goto('/')
  await page.getByText('Create alias').click()
  await page.getByTestId('alias-name').fill(name)
  await page.getByTestId('alias-next').click()

  // A provider that is not approved stops before the passkey is created.
  await page.getByTestId('alias-lightning').fill('someone@example.org')
  await page.getByTestId('alias-next').click()
  await expect(page.getByRole('alert')).toContainText('not supported yet')

  await page.getByTestId('alias-lightning').fill(primary!)
  await page.getByTestId('alias-next').click()
  await page.getByTestId('alias-claim').click()

  const qr = page.getByTestId('alias-qr')
  await expect(qr).toBeVisible()
  const stableQr = await qr.getAttribute('data-request')
  expect(await lookup()).toEqual(await provider(primary!))
  await page.getByTestId('lightning-alias-check').click()
  await expect(page.getByTestId('lightning-alias-status')).toContainText(primary!)
  if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '/home.png', fullPage: true })

  await page.getByText('Edit routes').click()
  await page.getByTestId('alias-lightning').fill(alternative!)
  await page.getByTestId('alias-lightning-fallback').fill(primary!)
  if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '/edit.png', fullPage: true })
  await page.getByTestId('alias-review').click()
  await expect(page.getByTestId('alias-change-next')).toContainText(alternative!)
  if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '/confirm.png', fullPage: true })
  expect(await lookup(), 'nothing changes before signing').toEqual(await provider(primary!))
  await page.getByTestId('alias-publish').click()
  await expect(page.getByText('Routes published')).toBeVisible()
  expect(await lookup()).toEqual(await provider(alternative!))
  expect(await qr.getAttribute('data-request')).toBe(stableQr)

  await page.getByText('Edit routes').click()
  await page.getByTestId('alias-lightning-enabled').click()
  await page.getByTestId('alias-review').click()
  await page.getByTestId('alias-publish').click()
  await expect(page.getByText('Routes published')).toBeVisible()
  expect((await lookup()).status).toBe('ERROR')
  await expect(qr).toHaveCount(0)
})
