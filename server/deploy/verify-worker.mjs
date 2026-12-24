import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { verifyRelease } from './verify-release.mjs'

export { verifyWorker } from './release-checks.mjs'

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      await verifyRelease('worker', process.argv[2])
      console.log('Verified Cloudflare Worker revision and alias routes')
      break
    } catch {
      if (attempt === 6) throw new Error('Worker revision or alias route check failed')
      await delay(5000)
    }
  }
}
