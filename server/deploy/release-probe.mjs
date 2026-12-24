import { Buffer } from 'node:buffer'
import { timingSafeEqual } from 'node:crypto'
import { verifyWorker, verifyWallet } from './release-checks.mjs'

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    const match = /^\/(worker|wallet)\/([a-f0-9]{40})$/.exec(url.pathname)
    const auth = Buffer.from(request.headers.get('authorization') || '')
    const expected = Buffer.from('Bearer ' + env.RELEASE_CHECK_TOKEN)
    if (
      !env.RELEASE_CHECK_TOKEN ||
      !match ||
      url.search ||
      request.method !== 'POST' ||
      auth.length !== expected.length ||
      !timingSafeEqual(auth, expected)
    ) {
      return new Response(null, { status: 404 })
    }
    // Never forward caller-supplied URLs, headers or bodies to the production service.
    const [, kind, sha] = match
    const check = kind === 'worker' ? verifyWorker : verifyWallet
    try {
      await check(sha, (target, options) => env.WALLET.fetch(target, options))
      return new Response(null, { status: 204, headers: { 'x-verified-revision': sha, 'cache-control': 'no-store' } })
    } catch {
      return new Response(null, { status: 503 })
    }
  },
}
