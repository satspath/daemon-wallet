import { initSatsPathWasm, isolatedVerification } from './satspathWasm'

export async function verifyNostrAlias(alias: string, signal: AbortSignal, pin?: string) {
  const [sdk, { resolveNostrAlias }, { verifyEvent }, { nostrRelayUrls, sharedNostrPool }] = await Promise.all([
    import('@satspath/wasm/signed-profile'),
    import('@satspath/wasm/wallet'),
    import('nostr-tools/pure'),
    import('./nostr'),
  ])
  const isolated = await initSatsPathWasm(sdk).then(
    () => false,
    (error) => {
      if (error instanceof WebAssembly.CompileError) return true
      throw error
    },
  )
  const expirations = new Map<string, number>()
  const result = await resolveNostrAlias({
    alias,
    identityPin: pin || undefined,
    signal,
    fetchImpl: fetch,
    verifyEvent: (event) => {
      if (!verifyEvent(event)) return false
      const expiry = event.tags.find(([name]) => name === 'expiration')
      if (expiry) expirations.set(event.id, Number(expiry[1]))
      return true
    },
    verifySignedProfile: isolated
      ? async (content) => (await isolatedVerification('profile', content)) === true
      : sdk.verify_signed_profile,
    readEvents: (filter) =>
      signal.aborted
        ? Promise.resolve([])
        : sharedNostrPool().querySync([...nostrRelayUrls], filter, { maxWait: 5000 }),
  })
  return Object.freeze({ ...result, eventExpiresAt: expirations.get(result.eventId) })
}
