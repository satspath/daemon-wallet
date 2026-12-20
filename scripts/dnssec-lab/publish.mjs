import { createInterface } from 'node:readline'
import assert from 'node:assert/strict'
import { publishHosted } from './authoritative.mjs'
import { replaceDns } from './replace.mjs'
const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]()
const env = {
  DNS_PUBLISHER: 'authoritative',
  DNS_AUTHORITY: {
    async publish(data) {
      console.log(JSON.stringify(data))
      return JSON.parse((await input.next()).value)
    },
  },
}
for (const host of ['satspath.com', 'daemon.satspath.com']) {
  const name = 'demo'
  const ark = 'ark1' + '0'.repeat(110),
    btc = 'bc1p' + '0'.repeat(58)
  assert.ok(!(await publishHosted(env, name, host, ark, false, true, false)).exists)
  assert.ok((await publishHosted(env, name, host, ark, false, false, false)).created)
  assert.ok((await publishHosted(env, name, host, btc, true, false, false)).created)
  assert.ok(!(await publishHosted(env, name, host, btc, true, false, true)).created)
  const before = { name, domain: host, arkAddress: ark, onchainAddress: btc }
  const after = { ...before, arkAddress: ark.replaceAll('0', '1'), onchainAddress: btc.replaceAll('0', '1') }
  await assert.rejects(publishHosted(env, name, host, after.arkAddress, false, false, false), /conflict/)
  await replaceDns(env, before, after, {})
  await replaceDns(env, before, after, {})
}
process.stdin.destroy()
