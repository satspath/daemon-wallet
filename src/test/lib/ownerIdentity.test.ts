import { SingleKey } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ownerStorageKey, parseOwnerContact, readOwner, saveOwner, walletOwnerSigner } from '../../lib/ownerIdentity'
import { mainnetArkDestination as ark } from '../fixtures/satspath'

const bytes = () => crypto.getRandomValues(new Uint8Array(32))
const secret = bytes()
const wallet = {
  identity: SingleKey.fromPrivateKey(bytes()),
  getAddress: async () => ark,
  getBoardingAddress: async () => 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq',
}
const key = async () => hex.encode(await wallet.identity.compressedPublicKey())
const signal = new AbortController().signal
const scope = async () => ({
  alias: 'alice@satspath.com',
  directoryKey: await key(),
  ark,
  bitcoin: await wallet.getBoardingAddress(),
  expiresAt: Math.floor(Date.now() / 1000) + 60,
})
afterEach(() => {
  vi.useRealTimers()
  localStorage.clear()
})

describe('wallet-held per-alias identity', () => {
  it('restores the same alias author without reusing a spending key or correlating other aliases', async () => {
    const signer = walletOwnerSigner(secret, await key())
    const directory = await scope()
    const first = await signer.issue(wallet, directory, signal)
    expect(first.proof.pubkey).not.toBe(directory.directoryKey.slice(2))
    expect(first.proof.fingerprint.split(' ')).toHaveLength(8)
    expect(first.text).not.toContain(ark)
    expect(first.text).not.toContain(directory.bitcoin)
    for (const alias of ['alice@daemon.satspath.com', 'bob@satspath.com']) {
      const second = await signer.issue(wallet, { ...directory, alias }, signal)
      expect(second.proof.pubkey).not.toBe(first.proof.pubkey)
    }
    signer.destroy()
    await expect(signer.issue(wallet, directory, signal)).rejects.toThrow()
    const restored = await walletOwnerSigner(secret, await key()).issue(wallet, directory, signal)
    expect(restored.proof.pubkey).toBe(first.proof.pubkey)
    expect((await walletOwnerSigner(bytes(), await key()).issue(wallet, directory, signal)).proof.pubkey).not.toBe(
      first.proof.pubkey,
    )
  })
  it('refuses a stale session, unknown alias, foreign wallet or foreign address on either rail', async () => {
    const signer = walletOwnerSigner(secret, await key())
    const directory = await scope()
    for (const change of [
      { alias: 'alice@example.org' },
      { alias: 'ALICE@satspath.com' },
      { ark: ark + 'a' },
      { bitcoin: 'other' },
      { expiresAt: 0 },
      { ark: undefined, bitcoin: undefined },
    ]) {
      await expect(signer.issue(wallet, { ...directory, ...change }, signal)).rejects.toThrow()
    }
    await expect(signer.issue(wallet, directory, AbortSignal.abort())).rejects.toThrow()
    await expect(
      signer.issue({ ...wallet, identity: SingleKey.fromPrivateKey(bytes()) }, directory, signal),
    ).rejects.toThrow()
  })
  it('rejects changes to alias, signature, timestamp, QR syntax and expiration, and remembers the key across renewal', async () => {
    vi.useFakeTimers()
    const signer = walletOwnerSigner(secret, await key())
    const directory = await scope()
    const { text, proof } = await signer.issue(wallet, directory, signal)
    const storage = await ownerStorageKey(wallet, directory.alias)
    expect(parseOwnerContact(text)).toEqual(proof)
    expect(storage).not.toContain(directory.alias)
    for (const changed of [
      text.replace('alice', 'other'),
      text.replace('id:1', 'id:2'),
      text.slice(0, -1),
      text + ':',
      text + '?sats=1',
      text.replace(String(proof.created), String(proof.created - 1)),
      text.slice(0, -8) + (text.at(-8) === 'a' ? 'b' : 'a') + text.slice(-7),
    ]) {
      expect(parseOwnerContact(changed)).toBeNull()
    }
    saveOwner(storage, text, directory)
    vi.setSystemTime((proof.created - 120) * 1000)
    expect(parseOwnerContact(text)).toBeNull()
    vi.setSystemTime(proof.expiresAt * 1000)
    expect(parseOwnerContact(text)).toBeNull()
    const fresh = await scope()
    const changed = await walletOwnerSigner(bytes(), await key()).issue(wallet, fresh, signal)
    expect(() => saveOwner(storage, changed.text, fresh)).toThrow()
    const renewed = await signer.issue(wallet, fresh, signal)
    saveOwner(storage, renewed.text, fresh)
    expect(readOwner(storage, directory.alias)).toEqual(renewed.proof)
    vi.setSystemTime(proof.created * 1000)
    expect(() => saveOwner(storage, text, directory)).toThrow()
  })
})
