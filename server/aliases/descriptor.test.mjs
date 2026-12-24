import assert from 'node:assert/strict'
import test from 'node:test'
import { canonicalDescriptor, descriptorChecksum, descriptorHash, parseDescriptor } from './descriptor.mjs'

// Test keys from BIP-84, BIP-86 and BIP-380. Public, never funded by this project.
const ZPUB =
  'zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs'
const BIP86 =
  'xpub6BgBgsespWvERF3LHQu6CnqdvfEvtMcQjYrcRzx53QJjSxarj2afYWcLteoGVky7D3UKDP9QyrLprQ3VCECoY49yfdDEHGCtMMj92pReUsQ'
const BIP380 =
  'xpub6ERApfZwUNrhLCkDtcHTcxd75RbzS1ed54G1LkBUHQVHQKqhMkhgbmJbZRkrgZw4koxb5JaHWkY4ALHY2grBGRjaDMzQLcgJvLJuZZvRcEL'
const code = (text) => {
  try {
    parseDescriptor(text)
  } catch (e) {
    return e.code
  }
}

test('derives the official BIP-84 and BIP-86 addresses', () => {
  const segwit = parseDescriptor(ZPUB)
  assert.equal(segwit.derive(0), 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu')
  assert.equal(segwit.derive(1), 'bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g')
  const taproot = parseDescriptor(`tr([73c5da0a/86h/0h/0h]${BIP86}/<0;1>/*)`)
  assert.equal(taproot.derive(0), 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr')
  assert.equal(taproot.derive(1), 'bc1p4qhjn9zdvkux4e44uhx8tc55attvtyu358kutcqkudyccelu0was9fqzwh')
  assert.equal(taproot.receive, true)
  assert.equal(parseDescriptor(`tr(${BIP86}/1/*)`).receive, false)
  assert.match(parseDescriptor(`sh(wpkh(${BIP86}/0/*))`).derive(0), /^3/)
  assert.match(parseDescriptor(`pkh(${BIP86}/0/*)`).derive(0), /^1/)
})

test('follows the BIP-380 checksum vectors', () => {
  assert.equal(descriptorChecksum('raw(deadbeef)'), '89f8spxm')
  const body = `wpkh(${BIP380}/0/*)`
  const sum = descriptorChecksum(body)
  assert.equal(code(`${body}#${sum}`), undefined)
  for (const bad of ['', sum + 'x', sum.slice(1), sum.slice(0, 7) + (sum[7] === 'q' ? 'p' : 'q'), '#' + sum.slice(1)])
    assert.equal(code(`${body}#${bad}`), 'checksum', bad)
  assert.equal(code(`wpkh(${BIP380}/1/*)#${sum}`), 'checksum')
  assert.throws(() => descriptorChecksum('raw(Ü)'))
})

test('equivalent spellings share one canonical form and hash', () => {
  const a = parseDescriptor(`wpkh([DEADBEEF/84'/0'/0']${BIP380}/<0;1>/*)`)
  const b = parseDescriptor(`wpkh([deadbeef/84h/0h/0h]${BIP380}/0/*)`)
  assert.equal(canonicalDescriptor(a), canonicalDescriptor(b))
  assert.equal(descriptorHash(a), descriptorHash(b))
  assert.notEqual(descriptorHash(a), descriptorHash(parseDescriptor(`tr(${BIP380}/0/*)`)))
  assert.equal(parseDescriptor(canonicalDescriptor(a)).derive(5), a.derive(5))
})

test('rejects secrets, other networks and anything it cannot derive', () => {
  const xprv =
    'xprvA1RpRA33e1JQ7ifknakTFpgNXPmW2YvmhqLQYMmrj4xJXXWYpDPS3xz7iAxn8L39njGVyuoseXzU6rcxFLJ8HFsTjSyQbLYnMpCqE2VbFWc'
  for (const secret of [
    xprv,
    `wpkh(${xprv}/0/*)`,
    `wpkh([deadbeef/84h/0h/0h]${xprv}/0/*)`,
    'wpkh(L4rK1yDtCWekvXuE6oXD9jCYfFNV2cWRpVuPLBcCU2z8TrisoyY1)',
    '5KYZdUEo39z3FPrtuX2QbbwGnNP5zTd7yyr2SC1j299sBCnWjss',
    'abandon '.repeat(11) + 'about',
  ])
    assert.equal(code(secret), 'private_key')
  assert.equal(code(`wpkh([deadbeef/84h/1h/0h]${BIP380}/0/*)`), 'unsupported_network')
  assert.equal(code(BIP380), 'descriptor_needed')
  assert.equal(code(''), 'empty')
  for (const bad of [
    `wsh(multi(1,${BIP380}/0/*))`,
    `wsh(pk(${BIP380}/0/*))`,
    `tr(${BIP380}/0/*,pk(${BIP380}/1/*))`,
    `sh(${BIP380}/0/*)`,
    `sh(wpkh(${BIP380}/0/*)`,
    `wpkh(${BIP380}/0/*h)`,
    `wpkh(${BIP380}/0h/*)`,
    `wpkh(${BIP380}/2147483648/*)`,
    `wpkh([deadbef/0h]${BIP380}/0/*)`,
    `wpkh([deadbeef/0h/]${BIP380}/0/*)`,
    `wpkh([aaaaaaaa][aaaaaaaa]${BIP380}/0/*)`,
    `tr(${ZPUB}/0/*)`,
    `wpkh(${BIP380.slice(0, -1)}M/0/*)`,
    'wpkh(04a34b99f22c790c4e36b2b3c2c35a36db06226e41c692fc82b8b56ac1c540c5bd5b8dec5235a0fa8722476c7709c02559e3aa73aa03918ba2d492eea75abea235)',
    'addr(bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu)',
  ])
    assert.equal(code(bad), 'invalid_descriptor', bad)
})
