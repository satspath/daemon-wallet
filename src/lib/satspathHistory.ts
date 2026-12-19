import type { SatspathVerification } from './satspath'

const ALIAS_USER_RE = /^[a-z0-9._+-]{1,64}$/i
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
const ASCII_NO_WS_CTRL_RE = /^[\x21-\x7e]+$/

/**
 * Canonicalizes a BIP-353 / SatsPath alias (`user@domain` with optional leading `₿`).
 * Performs no network I/O and never logs input values.
 */
export const canonicalizeSatspathAlias = (raw: string): string | null => {
  if (typeof raw !== 'string') return null
  let value = raw.trim()
  if (value.startsWith('₿')) value = value.slice(1)
  if (!value || value.length > 254 || !ASCII_NO_WS_CTRL_RE.test(value)) return null

  const at = value.indexOf('@')
  if (at <= 0 || at !== value.lastIndexOf('@') || at === value.length - 1) return null

  const user = value.slice(0, at)
  const rawDomain = value.slice(at + 1)
  if (!ALIAS_USER_RE.test(user) || user.startsWith('.') || user.endsWith('.') || user.includes('..')) {
    return null
  }

  const domain = rawDomain.endsWith('.') ? rawDomain.slice(0, -1) : rawDomain
  if (!domain || domain.length > 253) return null
  const labels = domain.split('.')
  if (labels.length < 2 || labels.some((label) => !DNS_LABEL_RE.test(label))) return null

  return `${user.toLowerCase()}@${domain.toLowerCase()}`
}

/**
 * Validates and returns the canonical form of a stored SatsPath alias.
 * Performs no DNS resolution and never logs input values.
 */
export function historyAlias(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  return canonicalizeSatspathAlias(value) === value ? value : undefined
}

/**
 * Returns the canonical SatsPath alias to store for a payment when the
 * payment destination matches the verified binding address and rail is present.
 * Performs no DNS resolution, logging, or spend-confirmation changes.
 */
export const paidAlias = (
  binding: SatspathVerification | undefined,
  destination: string | undefined,
  rail: SatspathVerification['rail'] | undefined,
): string | undefined => {
  if (!binding || binding.rail !== rail || !destination || binding.address !== destination) return undefined
  return historyAlias(binding.alias)
}
