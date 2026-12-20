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
  return resolveNostrAlias({
    alias,
    identityPin: pin || undefined,
    signal,
    fetchImpl: fetch,
    verifyEvent,
    verifySignedProfile: isolated
      ? async (content) => (await isolatedVerification('profile', content)) === true
      : sdk.verify_signed_profile,
    readEvents: (filter) =>
      signal.aborted
        ? Promise.resolve([])
        : sharedNostrPool().querySync([...nostrRelayUrls], filter, { maxWait: 5000 }),
  })
}
