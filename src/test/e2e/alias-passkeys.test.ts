import { expect, test } from '@playwright/test'

for (const domain of ['daemon.satspath.com', 'satspath.com']) {
  test('passkey registration, login and signed update for ' + domain, async ({ page, request, baseURL }) => {
    test.skip(new URL(baseURL!).hostname !== 'localhost', 'local in-memory registry only')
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
    const name = 'qa' + crypto.randomUUID().replaceAll('-', '')
    const alias = name + '@' + domain
    const lookup = async () => (await request.get('/api/aliases/v2/alias/' + alias)).json()
    const founders = domain === 'satspath.com'
    await page.goto('/')
    await page.getByTestId(founders ? 'alias-open-founders' : 'create-alias').click()
    await page.getByTestId('alias-name').fill(name)
    if (founders) {
      await expect(page.getByTestId('alias-next')).toBeDisabled()
      await page.locator('input[type=password]').fill(process.env.SATSPATH_MOCK_FOUNDERS_CODE || 'founders')
    }
    await page.getByTestId('alias-next').click()
    await page.getByTestId('alias-onchain').fill('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu')
    await page.getByTestId('alias-next').click()
    await page.getByTestId('alias-claim').click()
    await page.locator('.own-alias-signout').click()
    expect(await lookup()).toMatchObject({ alias, revision: 1 })
    await page.getByText('I already have an alias').click()
    await page.getByText('Edit routes').click()
    const next = 'bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g'
    await page.getByTestId('alias-onchain').fill(next)
    await page.getByTestId('alias-review').click()
    expect((await lookup()).revision).toBe(1)
    await page.getByTestId('alias-publish').click()
    await expect(page.getByText('Routes published')).toBeVisible()
    expect(await lookup()).toMatchObject({ alias, revision: 2, routes: { onchain: { addresses: [next] } } })
  })
}
