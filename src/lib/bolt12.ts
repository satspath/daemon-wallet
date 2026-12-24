// Shared with the alias service, so both accept the same offers.
import { readOffer } from '../../server/aliases/offer.mjs'

// An alias needs a reusable, amountless offer. A valid offer does not prove
// control of the receiving node, so always review it as an external destination.
export function mainnetOffer(value: unknown, reusable = false): string | undefined {
  try {
    const { offer, reusable: open, expiresAt } = readOffer(value as string)
    return reusable && (!open || expiresAt !== null) ? undefined : offer
  } catch {
    return
  }
}
