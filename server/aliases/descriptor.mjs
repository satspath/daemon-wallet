// Public output descriptors for receiving on mainnet (BIP-380/381/382/386), single key only.
//
// Shared by the wallet and the alias service, so both derive exactly the same addresses. Curve,
// BIP-32 and address encoding come from the @noble and @scure libraries.
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { createBase58check } from '@scure/base'
import { HDKey } from '@scure/bip32'
import { NETWORK, p2pkh, p2sh, p2tr, p2wpkh } from '@scure/btc-signer'

const base58check = createBase58check(sha256)
const HARDENED = 0x80000000
const XPUB = 0x0488b21e
// SLIP-132 versions. ypub and zpub also say which script the wallet uses.
const VERSIONS = { xpub: XPUB, ypub: 0x049d7cb2, zpub: 0x04b24746 }
const IMPLIED_SCRIPT = { ypub: 'sh-wpkh', zpub: 'wpkh' }

const STEP = "\\d+['h]?"
const ORIGIN = `(?:\\[[0-9a-fA-F]{8}(?:/${STEP})*\\])?`
const KEY_RE = new RegExp(`^(${ORIGIN})([xyz]pub[1-9A-HJ-NP-Za-km-z]{100,112})((?:/(?:\\d+|<\\d+;\\d+>))*)(/\\*)?$`)
const SINGLE_KEY_RE = new RegExp(`^(${ORIGIN})(0[23][0-9a-fA-F]{64}|[0-9a-fA-F]{64})$`)
const PRIVATE_RE = /(?:^|[^a-zA-Z0-9])[xyztuvXYZTUV]prv|(?:^|[(\]])[5KL9c][1-9A-HJ-NP-Za-km-z]{50,51}(?:$|[)/#])/
const WORDS_RE = /^(?:[a-z]{3,8}\s+){11,23}[a-z]{3,8}$/i

export class DescriptorError extends Error {
  /** @param {'empty'|'private_key'|'unsupported_network'|'descriptor_needed'|'checksum'|'invalid_descriptor'} code */
  constructor(code) {
    super(code)
    this.name = 'DescriptorError'
    this.code = code
  }
}

const fail = (code) => {
  throw new DescriptorError(code)
}

// BIP-380 checksum, ported from the reference implementation.
const INPUT_CHARSET =
  '0123456789()[],\'/*abcdefgh@:$%{}IJKLMNOPQRSTUVWXYZ&+-.;<=>?!^_|~ijklmnopqrstuvwxyzABCDEFGH`#"\\ '
const CHECKSUM_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
const GENERATOR = [0xf5dee51989n, 0xa9fdca3312n, 0x1bab10e32dn, 0x3706b1677an, 0x644d626ffdn]

export function descriptorChecksum(body) {
  const symbols = []
  let groups = []
  for (const char of body) {
    const value = INPUT_CHARSET.indexOf(char)
    if (value < 0) fail('invalid_descriptor')
    symbols.push(value & 31)
    groups.push(value >> 5)
    if (groups.length === 3) {
      symbols.push(groups[0] * 9 + groups[1] * 3 + groups[2])
      groups = []
    }
  }
  if (groups.length) symbols.push(groups.reduce((sum, group) => sum * 3 + group, 0))
  let checksum = 1n
  for (const value of [...symbols, 0, 0, 0, 0, 0, 0, 0, 0]) {
    const top = checksum >> 35n
    checksum = ((checksum & 0x7ffffffffn) << 5n) ^ BigInt(value)
    GENERATOR.forEach((generator, i) => {
      if ((top >> BigInt(i)) & 1n) checksum ^= generator
    })
  }
  checksum ^= 1n
  return Array.from({ length: 8 }, (_, i) => CHECKSUM_CHARSET[Number((checksum >> BigInt(5 * (7 - i))) & 31n)]).join('')
}

const toXpub = (key) => {
  try {
    const bytes = Uint8Array.from(base58check.decode(key))
    const view = new DataView(bytes.buffer)
    if (bytes.length !== 78 || view.getUint32(0) !== VERSIONS[key.slice(0, 4)]) return
    view.setUint32(0, XPUB)
    const node = HDKey.fromExtendedKey(base58check.encode(bytes))
    return node.privateKey ? undefined : node
  } catch {
    return
  }
}

const addressFor = (script, pubkey) => {
  if (script === 'wpkh') return p2wpkh(pubkey, NETWORK).address
  if (script === 'tr') return p2tr(pubkey.slice(1), undefined, NETWORK).address
  if (script === 'pkh') return p2pkh(pubkey, NETWORK).address
  return p2sh(p2wpkh(pubkey, NETWORK), NETWORK).address
}

const WRAPPERS = [
  ['sh-wpkh', 'sh(wpkh(', '))'],
  ['wpkh', 'wpkh(', ')'],
  ['pkh', 'pkh(', ')'],
  ['tr', 'tr(', ')'],
]

const singleKey = (script, key) => {
  const text = key.toLowerCase()
  // 32-byte keys only exist inside tr(). Uncompressed keys never match (BIP-382).
  if (text.length === 64 && script !== 'tr') return
  const compressed = text.length === 64 ? '02' + text : text
  try {
    const point = secp256k1.Point.fromHex(compressed)
    return point.toHex(true) === compressed ? point.toBytes(true) : undefined
  } catch {
    return
  }
}

/**
 * Parses a mainnet receive descriptor, or a bare ypub/zpub account key.
 * `receive` is true only for a ranged descriptor whose addresses are the external branch (`/0/*`).
 */
export function parseDescriptor(raw) {
  const input = typeof raw === 'string' ? raw.trim() : ''
  if (!input) fail('empty')
  // Checked first, so a pasted secret is named as such and goes no further.
  if (PRIVATE_RE.test(input) || WORDS_RE.test(input)) fail('private_key')

  const hash = input.indexOf('#')
  const body = hash < 0 ? input : input.slice(0, hash)
  if (hash >= 0 && input.slice(hash + 1) !== descriptorChecksum(body)) fail('checksum')
  if (/(?:^|[(\]])[tuv]pub/.test(body) || /\[[0-9a-fA-F]{8}\/(?:\d+['h]?\/)?1['h]/.test(body))
    fail('unsupported_network')
  if (/^xpub/.test(body)) fail('descriptor_needed') // It does not say which address type to use.

  const wrapper = WRAPPERS.find(([, open, close]) => body.startsWith(open) && body.endsWith(close))
  const script = wrapper ? wrapper[0] : IMPLIED_SCRIPT[body.slice(0, 4)]
  if (!script) fail('invalid_descriptor')
  const expression = wrapper ? body.slice(wrapper[1].length, -wrapper[2].length) : body

  const single = SINGLE_KEY_RE.exec(expression)
  if (single) {
    const pubkey = singleKey(script, single[2])
    if (!pubkey) fail('invalid_descriptor')
    const address = addressFor(script, pubkey)
    return { descriptor: input, body, script, ranged: false, receive: false, derive: () => address }
  }

  const match = KEY_RE.exec(expression)
  const key = match && toXpub(match[2])
  if (!key) fail('invalid_descriptor')
  const prefix = match[2].slice(0, 4)
  if (IMPLIED_SCRIPT[prefix] && IMPLIED_SCRIPT[prefix] !== script) fail('invalid_descriptor')
  const steps = match[3]
    .split('/')
    .filter(Boolean)
    // Multipath <0;1> (BIP-389): the receive branch is the first one.
    .map((part) => Number(part.startsWith('<') ? part.slice(1, part.indexOf(';')) : part))
  if (steps.some((step) => !Number.isSafeInteger(step) || step >= HARDENED)) fail('invalid_descriptor')
  // A key without path or wildcard is the account key: receive addresses live under /0/*.
  if (!match[4]) {
    if (steps.length) fail('invalid_descriptor')
    steps.push(0)
  }
  // Equivalent spellings share one body, and with it one checksum and one hash.
  const open = WRAPPERS.find(([name]) => name === script)
  const origin = match[1].replace(/'/g, 'h').toLowerCase()
  const normalized = `${open[1]}${origin}${key.publicExtendedKey}${steps.map((s) => '/' + s).join('')}/*${open[2]}`
  let branch
  try {
    branch = steps.reduce((node, step) => node.deriveChild(step), key)
  } catch {
    fail('invalid_descriptor')
  }
  return {
    descriptor: input,
    body: normalized,
    script,
    ranged: true,
    receive: steps.at(-1) === 0,
    derive(index) {
      if (!Number.isSafeInteger(index) || index < 0 || index >= HARDENED) fail('invalid_descriptor')
      return addressFor(script, branch.deriveChild(index).publicKey)
    },
  }
}

/** The descriptor as Bitcoin Core prints it: one spelling, with its checksum. */
export const canonicalDescriptor = (parsed) => `${parsed.body}#${descriptorChecksum(parsed.body)}`

export const descriptorHash = (parsed) => bytesToHex(sha256(utf8ToBytes(canonicalDescriptor(parsed))))

/** BIP-385 for the exact boarding script watched by Daemon. Never used for HD rotation. */
export function boardingDescriptor(address) {
  if (typeof address !== 'string' || !/^bc1p[a-z0-9]{58}$/.test(address)) fail('invalid_descriptor')
  return canonicalDescriptor({ body: `addr(${address})` })
}
