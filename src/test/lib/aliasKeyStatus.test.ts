import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { expect, it } from 'vitest'
import { compareAliasCard } from '../../lib/aliasKeyStatus'

const alias = 'demo@satspath.com'
const secret = generateSecretKey()
const author = getPublicKey(secret)
const keys = { identityPubkey: '02' + author }
const state = {
  alias,
  revision: 1,
  digest: '0'.repeat(64),
  pending: false,
  rails: { ark: true, lightning: true, onchain: true },
}
const registered = { ...state, publicKeys: keys }
function card(content: unknown, created_at = 1) {
  return finalizeEvent({ kind: 0, created_at, tags: [], content: JSON.stringify(content) }, secret)
}
const match = card({ nip05: alias, satspath_public_keys: keys })
const empty = card({ nip05: alias }, 2)
it('does not count a signed profile or an empty card as published keys', () => {
  expect(compareAliasCard(state, author, [empty])).toBe('keysAbsent')
  expect(compareAliasCard(state, author, [match])).toBe('keysMismatch')
  expect(compareAliasCard({ ...registered, pending: true }, author, [match])).toBe('keysPending')
})
it('requires the latest signed kind 0 card, alias and exact registered keys', () => {
  expect(compareAliasCard(registered, author, [match])).toBe('keysMatched')
  expect(compareAliasCard(registered, author, [match, empty])).toBe('keysMismatch')
  expect(
    compareAliasCard(registered, author, [card({ nip05: 'other@satspath.com', satspath_public_keys: keys })]),
  ).toBe('keysMismatch')
  expect(
    compareAliasCard(registered, author, [
      card({ nip05: alias, satspath_public_keys: { ...keys, lightningReceiverPubkey: keys.identityPubkey } }),
    ]),
  ).toBe('keysMismatch')
  expect(compareAliasCard(registered, author, [{ ...JSON.parse(JSON.stringify(match)), sig: '0'.repeat(128) }])).toBe(
    'keysNoCard',
  )
  expect(compareAliasCard(registered, getPublicKey(generateSecretKey()), [match])).toBe('keysNoCard')
})
