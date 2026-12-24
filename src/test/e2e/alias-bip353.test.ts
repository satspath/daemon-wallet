import { expect, test } from '@playwright/test'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { testWallet } from '../../../server/aliases/fixtures/bip322-sign.mjs'
import { testOffer } from '../../../server/aliases/fixtures/offer.mjs'

// Reads address history from public mainnet servers, so it is opt-in: LIVE_ONCHAIN=1.
// The wallet is random, DNS is simulated by the dev server and nothing is paid.
test.skip(!process.env.LIVE_ONCHAIN, 'needs network access to mainnet explorers')

test('proves control of a wallet, publishes its address and turns it off', async ({ page }) => {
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
  const wallet = testWallet('wpkh', 0, generateMnemonic(wordlist))
  const shot = async (name: string) => {
    if (process.env.SHOTS)
      await page.getByTestId('bip353-panel').screenshot({ path: `${process.env.SHOTS}/bip353-${name}.png` })
  }

  await page.goto('/')
  await page.getByText('Create alias').click()
  await page.getByTestId('alias-name').fill('e2e' + Date.now().toString(36))
  await page.getByTestId('alias-next').click()
  await page.getByTestId('alias-onchain').fill(wallet.address(5)!)
  await page.getByTestId('alias-next').click()
  await page.getByTestId('alias-claim').click()

  await page.getByTestId('bip353-start').click()
  await page.getByTestId('bip353-descriptor').fill(wallet.descriptor)
  await shot('descriptor')
  await page.getByTestId('bip353-continue').click()
  await expect(page.getByTestId('bip353-proof-address')).toHaveText(wallet.address(0)!, { timeout: 30_000 })
  await shot('sign')

  const message = (await page.getByTestId('bip353-message').textContent())!
  await page.getByTestId('bip353-signature').fill(wallet.sign(1, message))
  await page.getByTestId('bip353-activate').click()
  await expect(page.getByTestId('bip353-error')).toContainText('does not match')

  await page.getByTestId('bip353-signature').fill(wallet.sign(0, message))
  await page.getByTestId('bip353-activate').click()
  await expect(page.getByTestId('bip353-dns')).toHaveAttribute('data-status', 'published', { timeout: 30_000 })
  await expect(page.getByTestId('bip353-address')).toHaveText(wallet.address(0)!)
  const onchain = 'bitcoin:' + wallet.address(0)
  await expect(page.getByTestId('bip353-uri')).toHaveText(onchain)

  const offer = testOffer({ description: 'e2e' })
  await page.getByTestId('bip353-offer-add').click()
  await page.getByTestId('bip353-offer-text').fill(offer)
  await page.getByTestId('bip353-offer-review-button').click()
  await expect(page.getByTestId('bip353-preview')).toHaveText(`${onchain}?lno=${offer}`)
  await shot('offer')
  await page.getByTestId('bip353-offer-save').click()
  await expect(page.getByTestId('bip353-uri')).toHaveText(`${onchain}?lno=${offer}`)
  await expect(page.getByTestId('bip353-dns')).toHaveAttribute('data-status', 'published')
  await shot('published')

  await page.getByTestId('bip353-off').click()
  await page.getByTestId('bip353-off').click()
  await expect(page.getByTestId('bip353-start')).toBeVisible()
  await expect(page.getByTestId('bip353-uri')).toHaveText('bitcoin:?lno=' + offer)
  await page.getByTestId('bip353-offer-remove').click()
  await expect(page.getByTestId('bip353-uri')).toBeHidden()
})
