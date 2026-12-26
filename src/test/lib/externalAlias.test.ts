import { descriptorChecksum } from '../../../server/aliases/descriptor.mjs'
import { describe, expect, it } from 'vitest'
import { sha256 } from '@noble/hashes/sha2.js'
import { bech32, createBase58check, hex } from '@scure/base'
import { p2sh, p2tr, p2wpkh, NETWORK } from '@scure/btc-signer'
import { HDKey } from '@scure/bip32'
import { mnemonicToSeedSync } from '@scure/bip39'
import {
  canonicalJson,
  encodeLnurl,
  hasAnyRoute,
  parseArk,
  parseDescriptor,
  parseLightning,
  parseOnchain,
  publicRoutes,
  unifiedPaymentUri,
} from '@/lib/externalAlias'
import { lightningAliasLnurl } from '@/lib/lightningAlias'
import { arkDestination, mainnetArkDestination, pilotArkAddress } from '../fixtures/satspath'

// BIP-84/86/49 test vectors: "abandon ×11 about", account 0, first receive address.
const seed = mnemonicToSeedSync(
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
)
const root = HDKey.fromMasterSeed(seed)
const accountXpub = (path: string) => root.derive(path).publicExtendedKey
const b58 = createBase58check(sha256)
const withVersion = (xpub: string, version: number) => {
  const bytes = Uint8Array.from(b58.decode(xpub))
  new DataView(bytes.buffer).setUint32(0, version)
  return b58.encode(bytes)
}

const BIP84_FIRST = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu'
const BIP86_FIRST = 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr'
const BIP49_FIRST = '37VucYSaXLCAsxYyAPfbSi9eh4iEcbShgf'

describe('parseDescriptor', () => {
  const xpub84 = accountXpub("m/84'/0'/0'")
  const xpub86 = accountXpub("m/86'/0'/0'")
  const xpub49 = accountXpub("m/49'/0'/0'")

  it('derives wpkh addresses from a descriptor with origin, multipath and checksum', () => {
    const body = `wpkh([73c5da0a/84h/0h/0h]${xpub84}/<0;1>/*)`
    const r = parseDescriptor(`${body}#${descriptorChecksum(body)}`, 3)
    expect(parseDescriptor(`${body}#abcdefgh`)).toEqual({ ok: false, error: 'checksum' })
    expect(r.ok && r.value.kind === 'descriptor' && r.value.addresses[0]).toBe(BIP84_FIRST)
    expect(r.ok && r.value.kind === 'descriptor' && r.value.addresses).toHaveLength(3)
  })

  it('derives taproot addresses', () => {
    const r = parseDescriptor(`tr(${xpub86}/0/*)`, 1)
    expect(r.ok && r.value.kind === 'descriptor' && r.value.addresses[0]).toBe(BIP86_FIRST)
  })

  it('derives nested segwit addresses', () => {
    const r = parseDescriptor(`sh(wpkh(${xpub49}/0/*))`, 1)
    expect(r.ok && r.value.kind === 'descriptor' && r.value.addresses[0]).toBe(BIP49_FIRST)
  })

  it('accepts a bare zpub and ypub with their implied script', () => {
    const z = parseDescriptor(withVersion(xpub84, 0x04b24746), 1)
    expect(z.ok && z.value.kind === 'descriptor' && z.value.addresses[0]).toBe(BIP84_FIRST)
    const y = parseDescriptor(withVersion(xpub49, 0x049d7cb2), 1)
    expect(y.ok && y.value.kind === 'descriptor' && y.value.addresses[0]).toBe(BIP49_FIRST)
  })

  it('asks for a descriptor when given a bare xpub', () => {
    expect(parseDescriptor(xpub84)).toEqual({ ok: false, error: 'descriptor_needed' })
  })

  it('rejects private keys, test networks, hardened steps and garbage', () => {
    expect(parseDescriptor(`wpkh(${root.derive("m/84'/0'/0'").privateExtendedKey}/0/*)`).ok).toBe(false)
    expect(parseDescriptor(`wpkh(${withVersion(xpub84, 0x043587cf)}/0/*)`).ok).toBe(false)
    expect(parseDescriptor(`wpkh(${xpub84}/0h/*)`).ok).toBe(false)
    expect(parseDescriptor('wpkh(nope)').ok).toBe(false)
  })
})

describe('single-key descriptors', () => {
  const key = root.derive("m/84'/0'/0'/0/0").publicKey!
  const hexKey = hex.encode(key)

  it('maps wpkh(pubkey) to its one address (BIP-84 vector key)', () => {
    expect(parseOnchain(`wpkh(${hexKey})`)).toEqual({
      ok: true,
      value: { kind: 'descriptor', descriptor: `wpkh(${hexKey})`, script: 'wpkh', addresses: [BIP84_FIRST] },
    })
  })

  it('accepts origin info, checksum and upper-case hex', () => {
    const body = `wpkh([73c5da0a/84h/0h/0h/0/0]${hexKey.toUpperCase()})`
    const r = parseDescriptor(`${body}#${descriptorChecksum(body)}`)
    expect(r.ok && r.value.kind === 'descriptor' && r.value.addresses).toEqual([BIP84_FIRST])
  })

  it('accepts the descriptor from the issue report', () => {
    const user = '03e736dd9d06081423ba79d9a805760f2eb280b7151c3de892a4e4e4e9b53277f5'
    const r = parseOnchain(`wpkh(${user})`)
    expect(r.ok && r.value.kind === 'descriptor' && r.value.addresses).toEqual([
      p2wpkh(hex.decode(user), NETWORK).address,
    ])
  })

  it('supports sh(wpkh()) and tr() with compressed or x-only keys', () => {
    const sh = parseDescriptor(`sh(wpkh(${hexKey}))`)
    expect(sh.ok && sh.value.kind === 'descriptor' && sh.value.addresses).toEqual([
      p2sh(p2wpkh(key, NETWORK), NETWORK).address,
    ])
    const tr = p2tr(key.slice(1), undefined, NETWORK).address
    const x = parseDescriptor(`tr(${hexKey.slice(2)})`)
    expect(x.ok && x.value.kind === 'descriptor' && x.value.addresses).toEqual([tr])
  })

  it('rejects x-only keys outside tr(), uncompressed and off-curve keys', () => {
    expect(parseDescriptor(`wpkh(${hexKey.slice(2)})`).ok).toBe(false)
    expect(parseDescriptor(`wpkh(04${'11'.repeat(64)})`).ok).toBe(false)
    expect(parseDescriptor(`wpkh(02${'ff'.repeat(32)})`).ok).toBe(false)
  })
})

describe('parseOnchain', () => {
  it('accepts a mainnet address and normalizes bech32 case', () => {
    expect(parseOnchain(BIP84_FIRST.toUpperCase())).toEqual({
      ok: true,
      value: { kind: 'address', address: BIP84_FIRST },
    })
    expect(parseOnchain(BIP49_FIRST).ok).toBe(true)
  })

  it('rejects testnet addresses and typos', () => {
    expect(parseOnchain('tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx')).toEqual({
      ok: false,
      error: 'unsupported_network',
    })
    expect(parseOnchain(BIP84_FIRST.slice(0, -1) + 'q')).toEqual({ ok: false, error: 'invalid_address' })
    expect(parseOnchain('  ')).toEqual({ ok: false, error: 'empty' })
  })
})

describe('parseLightning', () => {
  it('accepts a Lightning Address', () => {
    expect(parseLightning('Truja@Blink.sv')).toEqual({
      ok: true,
      value: { kind: 'address', address: 'truja@blink.sv' },
    })
  })

  it('accepts an LNURL to a public HTTPS host, with or without scheme', () => {
    const lnurl = encodeLnurl('https://pay.example.org/lnurlp/truja')
    const r = parseLightning('lightning:' + lnurl.toLowerCase())
    expect(r).toEqual({ ok: true, value: { kind: 'lnurl', lnurl, url: 'https://pay.example.org/lnurlp/truja' } })
  })

  it('rejects plain HTTP, private hosts and the alias domains', () => {
    expect(parseLightning(encodeLnurl('http://pay.example.org/x')).ok).toBe(false)
    expect(parseLightning(encodeLnurl('https://localhost/x')).ok).toBe(false)
    expect(parseLightning('me@satspath.com').ok).toBe(false)
    expect(parseLightning('not-a-thing').ok).toBe(false)
  })
})

describe('parseArk', () => {
  it('accepts valid mainnet Ark addresses including uppercase and ark: prefix', () => {
    expect(parseArk(pilotArkAddress)).toEqual({ ok: true, value: { address: pilotArkAddress } })
    expect(parseArk(mainnetArkDestination.toUpperCase())).toEqual({
      ok: true,
      value: { address: mainnetArkDestination },
    })
    expect(parseArk(`ark:${pilotArkAddress}`)).toEqual({ ok: true, value: { address: pilotArkAddress } })
  })

  it('rejects test-network, corrupted checksum, empty, and invalid Ark addresses', () => {
    expect(parseArk(arkDestination)).toEqual({ ok: false, error: 'unsupported_network' })
    expect(parseArk('tark1qqqq')).toEqual({ ok: false, error: 'invalid_ark' })
    const badChecksum = pilotArkAddress.slice(0, -1) + (pilotArkAddress.endsWith('8') ? '9' : '8')
    expect(parseArk(badChecksum)).toEqual({ ok: false, error: 'invalid_ark' })
    expect(parseArk('  ')).toEqual({ ok: false, error: 'empty' })
    expect(parseArk('hello')).toEqual({ ok: false, error: 'invalid_ark' })
  })
})

describe('publication', () => {
  it('publishes destinations only, never the descriptor', () => {
    const onchain = parseDescriptor(`tr(${accountXpub("m/86'/0'/0'")}/0/*)`, 2)
    if (!onchain.ok) throw new Error('fixture')
    const out = publicRoutes({ onchain: onchain.value, lightning: { kind: 'address', address: 'a@blink.sv' } })
    expect(out).toEqual({
      onchain: { addresses: onchain.value.kind === 'descriptor' ? onchain.value.addresses : [] },
      lightning: { address: 'a@blink.sv' },
    })
    expect(JSON.stringify(out)).not.toContain('pub')
  })

  it('requires at least one route', () => {
    expect(hasAnyRoute({})).toBe(false)
    expect(hasAnyRoute({ lightning: { kind: 'address', address: 'a@blink.sv' } })).toBe(true)
    expect(hasAnyRoute({ ark: { address: pilotArkAddress } })).toBe(true)
  })

  it('serializes canonically regardless of key order', () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: undefined }] })).toBe('{"a":[{"d":2}],"b":1}')
  })
})

describe('unifiedPaymentUri', () => {
  const lnurl = lightningAliasLnurl('truja@satspath.com')

  it('encodes the alias LUD-16 endpoint', () => {
    const { words } = bech32.decode(lnurl.toLowerCase() as `lnurl1${string}`, 2000)
    expect(new TextDecoder().decode(Uint8Array.from(bech32.fromWords(words)))).toBe(
      'https://satspath.com/.well-known/lnurlp/truja',
    )
    // The alias domain is never accepted as someone's own Lightning route: it would point at itself.
    expect(parseLightning(lnurl).ok).toBe(false)
  })

  it('uses BIP-21 with a lightning fallback when both rails exist', () => {
    expect(unifiedPaymentUri({ onchainAddress: BIP84_FIRST, lnurl, sats: 2500 })).toBe(
      `bitcoin:${BIP84_FIRST}?amount=0.000025&lightning=${lnurl}`,
    )
  })

  it('encodes ark= alone, with lnurl, with on-chain + lnurl, and with amount', () => {
    expect(unifiedPaymentUri({ arkAddress: pilotArkAddress })).toBe(`bitcoin:?ark=${pilotArkAddress}`)
    expect(unifiedPaymentUri({ arkAddress: pilotArkAddress, lnurl })).toBe(
      `bitcoin:?ark=${pilotArkAddress}&lightning=${lnurl}`,
    )
    expect(unifiedPaymentUri({ onchainAddress: BIP84_FIRST, arkAddress: pilotArkAddress, lnurl })).toBe(
      `bitcoin:${BIP84_FIRST}?ark=${pilotArkAddress}&lightning=${lnurl}`,
    )
    expect(unifiedPaymentUri({ arkAddress: pilotArkAddress, sats: 2500 })).toBe(
      `bitcoin:?amount=0.000025&ark=${pilotArkAddress}`,
    )
  })

  it('shows a single rail on its own', () => {
    expect(unifiedPaymentUri({ onchainAddress: BIP84_FIRST })).toBe(`bitcoin:${BIP84_FIRST}`)
    expect(unifiedPaymentUri({ lnurl })).toBe(`lightning:${lnurl}`)
    expect(unifiedPaymentUri({})).toBe('')
  })
})
