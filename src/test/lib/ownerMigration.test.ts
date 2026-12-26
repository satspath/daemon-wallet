import { SingleKey } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { expect, it, vi } from 'vitest'
import { walletOwnerSigner } from '../../lib/ownerIdentity'
import { mainnetArkDestination as ark } from '../fixtures/satspath'

vi.mock('../../lib/ownerMigration.json', async () => {
  const { mainnetArkDestination } = await import('../fixtures/satspath')
  const { sha256 } = await import('@noble/hashes/sha2.js')
  const { hex } = await import('@scure/base')
  return {
    default: Object.fromEntries(
      [...Array.from({ length: 15 }, (_, i) => 'test' + i), 'trujasx'].map((name) => [
        hex.encode(
          sha256(
            new TextEncoder().encode(
              JSON.stringify(['satspath-auto-owner-v1', name + '@satspath.com', mainnetArkDestination, 'btc']),
            ),
          ),
        ),
        '02' + 'a'.repeat(64),
      ]),
    ),
  }
})
it('prepares only matching aliases locally, reuses the proof and blocks stale or locked sessions', async () => {
  const wallet = {
    identity: SingleKey.fromPrivateKey(crypto.getRandomValues(new Uint8Array(32))),
    getAddress: async () => ark,
    getBoardingAddress: async () => 'btc',
  }
  const signer = walletOwnerSigner(
    crypto.getRandomValues(new Uint8Array(32)),
    hex.encode(await wallet.identity.compressedPublicKey()),
  )
  const aliases = Array.from({ length: 15 }, (_, i) => 'test' + i + '@satspath.com')
  const signal = new AbortController().signal
  const directory = {
    alias: aliases[0],
    directoryKey: '02' + 'a'.repeat(64),
    ark,
    bitcoin: 'btc',
    expiresAt: Math.floor(Date.now() / 1000) + 120,
  }
  expect(await signer.prepare({ ...wallet, getBoardingAddress: async () => 'other' }, aliases, signal)).toEqual([])
  expect(
    await signer.prepare(wallet, [...aliases, 'trujasx@satspath.com', 'other@satspath.com', aliases[0]], signal),
  ).toEqual(aliases)
  const first = await signer.issue(wallet, directory, signal)
  await signer.prepare(wallet, aliases, signal)
  expect(await signer.issue(wallet, directory, signal)).toBe(first)
  await expect(signer.issue(wallet, { ...directory, directoryKey: '03' + 'b'.repeat(64) }, signal)).rejects.toThrow()
  await expect(signer.prepare(wallet, aliases, AbortSignal.abort())).rejects.toThrow()
  signer.destroy()
  await expect(signer.issue(wallet, directory, signal)).rejects.toThrow()
})
