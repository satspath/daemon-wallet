import assert from 'node:assert/strict'
import { verifyWorker, verifyWallet } from './release-checks.mjs'

const verifier = 'https://daemon-release-check.marck23x.workers.dev'

export async function verifyRelease(kind, sha, request = fetch, token = process.env.RELEASE_CHECK_TOKEN) {
  const challenge = new Error('Cloudflare browser challenge')
  const check = kind === 'worker' ? verifyWorker : verifyWallet
  try {
    await check(sha, async (url, options) => {
      const response = await request(url, options)
      if (response.status === 403 && response.headers.get('cf-mitigated') === 'challenge') {
        await response.body?.cancel()
        throw challenge
      }
      return response
    })
  } catch (error) {
    if (error !== challenge || !token) throw error
    console.log('Cloudflare challenged the public check. Checking the deployment via service binding.')
    const result = await request(verifier + '/' + kind + '/' + sha, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token },
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(30000),
    })
    assert.equal(result.status, 204)
    assert.equal(result.headers.get('x-verified-revision'), sha)
  }
}
