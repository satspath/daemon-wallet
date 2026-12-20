// @vitest-environment node
import { ArkAddress } from '@arkade-os/sdk'
import { MAINNET_OPERATOR } from '../../lib/aliasClaim'
import { sha256Hex } from '../../lib/aliasRails'
import { readFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import { initSync, verify_signed_profile, sign_profile_json } from '@satspath/wasm/signed-profile'
import { verifyAliasQrProfile } from '../../lib/aliasQr'

const querySync = vi.hoisted(() => vi.fn())
vi.mock('../../lib/nostr', () => ({ nostrRelayUrls: [], sharedNostrPool: () => ({ querySync }) }))
vi.mock('../../lib/satspathWasm', () => ({ initSatsPathWasm: async () => {} }))
afterEach(() => vi.unstubAllGlobals())

it('requires the exact NIP-05 author, signed alias and published destinations', async () => {
  initSync({ module: readFileSync('node_modules/@satspath/wasm/signed-profile/satspath_wasm_bg.wasm') })
  const key = generateSecretKey()
  const author = getPublicKey(key)
  const alias = 'alice@satspath.com'
  const now = Math.floor(Date.now() / 1000)
  const output = secp256k1.getPublicKey(generateSecretKey())
  const ark = new ArkAddress(hex.decode(MAINNET_OPERATOR.slice(2)), output.slice(1), 'ark').encode()
  const btc = 'bc1pqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqfy7ys3'
  const profile = {
    alias,
    identity_pubkey: hex.encode(secp256k1.getPublicKey(key)),
    methods: [
      {
        type: 'Ark',
        label: 'Arkade',
        server: 'https://arkade.computer',
        pubkey: hex.encode(output),
        opaque_uri: ark,
        vtxo_pointer: null,
        proof: null,
        expires_at: null,
      },
      {
        type: 'Onchain',
        label: 'Bitcoin',
        network: 'Mainnet',
        address: btc,
        pubkey_hint: null,
        descriptor_hint: null,
      },
      {
        type: 'Lightning',
        label: 'Lightning',
        lightning_address: 'alice@blink.sv',
        lnurl: null,
        bolt12: null,
        receiver_pubkey: null,
      },
    ],
    updated_at: now,
    expires_at: now + 600,
    nonce: 'ab'.repeat(16),
    sequence: 1,
    revoked: false,
    pqc_required: false,
  }
  function signMethods(arkChanges = {}, lnChanges = {}) {
    const [arkMethod, btcMethod, lnMethod] = profile.methods
    const changed = { ...profile, methods: [{ ...arkMethod, ...arkChanges }, btcMethod, { ...lnMethod, ...lnChanges }] }
    const content = JSON.stringify({
      profile: changed,
      signature: sign_profile_json(JSON.stringify(changed), hex.encode(key)),
    })
    expect(verify_signed_profile(content)).toBe(true)
    return finalizeEvent({ kind: 30078, created_at: now, tags: [['d', 'satspath-profile:' + alias]], content }, key)
  }
  const profileEvent = signMethods()
  querySync.mockResolvedValue([profileEvent])
  const state = {
    alias,
    revision: 1,
    pending: false,
    digest: 'a'.repeat(64),
    rails: { ark: true, onchain: true, lightning: true },
    lightningAddress: 'alice@blink.sv',
  }
  const verify = (options = {}, offchain = ark, boarding = btc) =>
    verifyAliasQrProfile({ ...state, ...options }, offchain, boarding, new AbortController().signal)
  const directory = (alice: string) => Response.json({ names: { alice } })
  const fetch = vi.fn(async () => directory(author))
  vi.stubGlobal('fetch', fetch)
  await expect(verify()).resolves.toEqual({ author, expiresAt: now + 600 })
  expect(fetch).toHaveBeenCalledWith('https://satspath.com/.well-known/nostr.json?name=alice', expect.anything())
  // Valid signatures and the right address alone do not establish the Ark output key.
  querySync.mockResolvedValueOnce([signMethods({ pubkey: profile.identity_pubkey })])
  await expect(verify()).rejects.toThrow('Ark receiver changed')
  querySync.mockResolvedValueOnce([signMethods({ expires_at: now + 30 })])
  await expect(verify()).resolves.toEqual({ author, expiresAt: now + 30 })
  const bolt12 = 'lno1zcssy7d7vel0nh9m4326qc54e6rskpczn07dktww9rv4nu5ptvt0s9uc'
  const withOffer = signMethods({}, { lightning_address: alias, bolt12 })
  const registered = { lightningAddress: undefined, hasBolt12: true }
  querySync.mockResolvedValueOnce([withOffer]).mockResolvedValueOnce([withOffer]).mockResolvedValueOnce([withOffer])
  await expect(verify(registered)).rejects.toThrow()
  await expect(verify({ ...registered, bolt12Digest: 'b'.repeat(64) })).rejects.toThrow()
  await expect(verify({ ...registered, bolt12Digest: await sha256Hex(bolt12) })).resolves.toMatchObject({ author })
  await expect(verify({}, 'other', btc)).rejects.toThrow()
  await expect(verify({}, ark, 'other')).rejects.toThrow()
  await expect(verify({ rails: { ...state.rails, ark: false } })).rejects.toThrow()
  await expect(verify({ lightningAddress: 'bob@blink.sv' })).rejects.toThrow()
  querySync.mockResolvedValueOnce([{ ...profileEvent, sig: '0'.repeat(128) }])
  await expect(verify()).rejects.toThrow()
  await expect(verify({ alias: 'alice@daemon.satspath.com' })).rejects.toThrow()
  fetch.mockResolvedValueOnce(directory(getPublicKey(generateSecretKey())))
  await expect(verify()).rejects.toThrow()
})
