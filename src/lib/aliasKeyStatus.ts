import { verifyEvent, type Event } from 'nostr-tools/pure'
import { hostedAliasDomain } from './aliasClaim'
import { fetchAliasRails, keyValues, validKeys, type AliasPublicKeys, type AliasRailsState } from './aliasRails'

export function compareAliasCard(state: AliasRailsState, author: string, events: Event[]) {
  if (state.pending) return 'keysPending'
  const registered = state.publicKeys
  const hasKeys = registered && Object.keys(registered).length > 0
  const latest = events
    .filter((event) => event.kind === 0 && event.pubkey === author && verifyEvent(event))
    .sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id))[0]
  if (!latest) return hasKeys ? 'keysNoCard' : 'keysAbsent'
  try {
    const card = JSON.parse(latest.content)
    if (card.nip05 !== state.alias) return 'keysMismatch'
    const keys = card.satspath_public_keys === undefined ? {} : card.satspath_public_keys
    if (!validKeys(keys) || keyValues(keys) !== keyValues(registered)) return 'keysMismatch'
    return hasKeys ? 'keysMatched' : 'keysAbsent'
  } catch {
    return 'keysUnknown'
  }
}

export async function checkAliasKeys(alias: string, author: string, signal: AbortSignal, saved?: AliasPublicKeys) {
  if (!hostedAliasDomain(alias)) return 'keysUnchecked'
  const { sharedNostrPool, nostrRelayUrls } = await import('./nostr')
  const [registry, events] = await Promise.all([
    fetchAliasRails(alias, { network: 'bitcoin', signal }),
    sharedNostrPool().querySync([...nostrRelayUrls], { kinds: [0], authors: [author], limit: 1 }, { maxWait: 4500 }),
  ])
  if (!registry.ok) return 'keysUnknown'
  const status = compareAliasCard(registry.state, author, events)
  if (
    status === 'keysMatched' &&
    saved &&
    keyValues(saved) !== keyValues() &&
    keyValues(saved) !== keyValues(registry.state.publicKeys)
  )
    return 'keysDiffer'
  return status
}
