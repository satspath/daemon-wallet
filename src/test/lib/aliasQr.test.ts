// @vitest-environment node
import { readFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import { initSync, verify_signed_profile, sign_profile_json } from '@satspath/wasm/signed-profile'
import { detectAliasKeys } from '../../lib/detectAliasKeys'
import { MAINNET_OPERATOR } from '../../lib/aliasClaim'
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
  const ark =
    'ark1qzpq904am6clw3pgqwyh4p02708fy4xs0hcpwt7rwfdttuxsjameetl3ujgrw8089sl27rtp79aqcl0xspkahwnm4teg5lmhe47pxulw9m6rn8'
  const btc = 'bc1pqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqfy7ys3'
  const profile = {
    alias,
    identity_pubkey: hex.encode(secp256k1.getPublicKey(key)),
    methods: [
      {
        type: 'Ark',
        label: 'Arkade',
        server: 'https://arkade.computer',
        pubkey: hex.encode(secp256k1.getPublicKey(generateSecretKey())),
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
  const content = JSON.stringify({ profile, signature: sign_profile_json(JSON.stringify(profile), hex.encode(key)) })
  expect(verify_signed_profile(content)).toBe(true)
  const profileEvent = finalizeEvent(
    { kind: 30078, created_at: now, tags: [['d', 'satspath-profile:' + alias]], content },
    key,
  )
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
  await expect(verify()).resolves.toEqual({ author, identity: profile.identity_pubkey, expiresAt: now + 600 })
  await expect(detectAliasKeys(state, ark, btc, new AbortController().signal)).resolves.toEqual({
    identityPubkey: profile.identity_pubkey,
    arkadeOperatorPubkey: MAINNET_OPERATOR,
  })
  await expect(detectAliasKeys(state, ark, 'other', new AbortController().signal)).rejects.toThrow()
  const checkKeys = (expected: Parameters<typeof verifyAliasQrProfile>[4]) =>
    verifyAliasQrProfile(state, ark, btc, new AbortController().signal, expected)
  await expect(checkKeys({ identityPubkey: profile.identity_pubkey })).resolves.toMatchObject({ author })
  await expect(checkKeys({ identityPubkey: hex.encode(secp256k1.getPublicKey(generateSecretKey())) })).rejects.toThrow()
  await expect(checkKeys({ lightningReceiverPubkey: profile.identity_pubkey })).rejects.toThrow()
  await expect(checkKeys({ arkadeOperatorPubkey: profile.identity_pubkey })).rejects.toThrow()
  expect(fetch).toHaveBeenCalledWith('https://satspath.com/.well-known/nostr.json?name=alice', expect.anything())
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
