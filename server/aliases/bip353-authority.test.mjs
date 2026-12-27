import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { ownerPublisher } from './bip353-authority.mjs'
import { recordName } from './bip353-dns.mjs'

const alias = 'alice@satspath.com'
const fqdn = recordName(alias)
const hash = (value) => (value === null ? null : createHash('sha256').update(value).digest('hex'))
const original = 'bitcoin:bc1p' + 'a'.repeat(58) + '?lno=lno1' + 'b'.repeat(350)

function fixture() {
  const map = new Map()
  const storage = { get: (k) => map.get(k), put: (k, v) => map.set(k, v) }
  storage.transaction = (work) => work(storage)
  const server = {
    uri: original,
    writes: 0,
    async publish(data) {
      assert.equal(data.rail, 'owner')
      assert.equal(data.name + '@' + data.host, alias)
      if (!data.checkOnly) {
        assert.equal(data.previous, hash(this.uri))
        this.uri = data.uri
        this.writes++
        if (this.lost) throw Error('response lost')
      }
      return { status: 'ok', fqdn, uri: this.uri }
    },
  }
  return {
    server,
    fresh: () => ownerPublisher(alias, null, storage, server, true),
    open: () => ownerPublisher(alias, hash(original), storage, server),
  }
}

test('enrollment reads without changing a destination and preserves a lost rotation receipt', async () => {
  const { open, server } = fixture()
  const p = open()
  await assert.rejects(p.enroll({ alias, dns: { uri: null } }), /dns_busy/)
  await p.enroll({ alias, dns: { uri: original } })
  const [row] = await p.getRecord(fqdn)
  assert.equal(row.value, original)
  assert.equal(server.writes, 0)
  const next = 'bitcoin:?lno=lno1abc'
  server.lost = true
  await assert.rejects(p.updateRecord(row.id, fqdn, next), /lost/)
  server.lost = false
  assert.equal((await open().getRecord(fqdn))[0].value, next)
  await assert.rejects(open().deleteRecord(row.id), /dns_busy/)
  await open().deleteRecord(hash(next))
  assert.deepEqual(await open().getRecord(fqdn), [])
  await open().createRecord(fqdn, original)
  assert.equal(server.writes, 3)
})

test('foreign answers, missing RPC and cross-alias writes fail closed', async () => {
  const { open, server } = fixture()
  assert.throws(() => ownerPublisher(alias, hash(original), {}, null))
  assert.throws(() => open().createRecord('another.name', original))
  await open().enroll({ alias, dns: { uri: original } })
  server.uri = 'bitcoin:bc1foreign'
  await assert.rejects(open().getRecord(fqdn), /dns_busy/)
  server.uri = null
  await assert.rejects(open().createRecord(fqdn, original), /dns_busy/)
  assert.equal(server.writes, 0)
})

test('automatic enrollment requires signed absence and recovers a lost creation receipt', async () => {
  const { server, fresh } = fixture()
  const empty = { alias, dns: { uri: null } }
  await assert.rejects(fresh().enroll(empty), /dns_busy/)
  await assert.rejects(fresh().enroll({ alias, dns: { uri: original } }), /dns_busy/)
  assert.equal(server.writes, 0)
  server.uri = null
  await fresh().enroll(empty)
  server.lost = true
  await assert.rejects(fresh().createRecord(fqdn, original), /lost/)
  assert.equal((await fresh().getRecord(fqdn))[0].value, original)
  server.uri = 'bitcoin:foreign'
  await assert.rejects(fresh().getRecord(fqdn), /dns_busy/)
})
