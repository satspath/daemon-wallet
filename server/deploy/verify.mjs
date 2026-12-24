import { verifyRelease } from './verify-release.mjs'

const sha = process.argv[2]
await verifyRelease('wallet', sha)
console.log('Verified wallet, alias routes and mainnet bridge', sha)
