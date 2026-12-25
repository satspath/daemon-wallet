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
const offer =
  'lno1pgs9xct5wdgxzargyp5hxmmvv96x2epqv35hxcm0wejhy7fqw3jhxaqkyyp8n0nx0muaewav2ksx99wwsu9swq5mlndjmn3gm9vl9q2mzmup0xq'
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

  // New normal user: automatic split Ark inside consolidated ark.satspath.test (standard empty).
  const splitName = 'splituser'
  assert.ok(!(await publishHosted(env, splitName, host, ark, false, true, false, null, true, true, null, null, true)).exists)
  assert.ok((await publishHosted(env, splitName, host, ark, false, false, false, null, true, true, null, null, true)).created)
  assert.ok((await publishHosted(env, splitName, host, btc, true, false, false)).created)
  const splitBefore = { name: splitName, domain: host, arkAddress: ark, onchainAddress: btc, splitDns: true }
  const splitAfter = { ...splitBefore, arkAddress: after.arkAddress, onchainAddress: after.onchainAddress }
  await replaceDns(env, splitBefore, splitAfter, {})
  await replaceDns(env, splitBefore, splitAfter, {})

  // BOLT12 user: unified standard + transition ark. compat + btc.
  const unifiedName = 'boltuser'
  const unifiedBefore = {
    name: unifiedName,
    domain: host,
    arkAddress: ark,
    onchainAddress: btc,
    lnurl: 'fixture',
    bolt12: offer,
    unifiedDns: true,
  }
  const uriBefore = `bitcoin:${btc}?lno=${offer}&ark=${ark}`
  assert.ok(
    !(
      await publishHosted(
        env, unifiedName, host, ark, false, true, false, null, true, true, null, null, false, uriBefore,
      )
    ).exists,
  )
  assert.ok(
    !(await publishHosted(env, unifiedName, host, ark, false, true, false, null, true, true, null, null, true, undefined, undefined, true))
      .exists,
  )
  assert.ok(
    (
      await publishHosted(
        env, unifiedName, host, ark, false, false, false, null, true, true, null, null, false, uriBefore,
      )
    ).created,
  )
  assert.ok(
    (await publishHosted(env, unifiedName, host, ark, false, false, false, null, true, true, null, null, true, undefined, undefined, true))
      .created,
  )
  assert.ok((await publishHosted(env, unifiedName, host, btc, true, false, false)).created)
  const unifiedAfter = { ...unifiedBefore, arkAddress: after.arkAddress, onchainAddress: after.onchainAddress }
  await replaceDns(env, unifiedBefore, unifiedAfter, {})
  await replaceDns(env, unifiedBefore, unifiedAfter, {})
}
process.stdin.destroy()
