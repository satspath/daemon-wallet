import { ALIAS_DOMAINS, encodeLnurl } from './externalAlias'

/**
 * The public side of a SatsPath Lightning Address: the LUD-16 endpoint any wallet calls. It is fixed
 * by the alias, so its QR keeps working when the owner changes the receiving wallet.
 */

const TIMEOUT_MS = 12_000

export interface LightningAliasStatus {
  minSats: number
  maxSats: number
  /** The receiver named in the provider's metadata, when it names one. */
  receiver?: string
}

/** `localOrigin` points at the development service, where the alias is not published on its domain. */
export const lightningAliasEndpoint = (alias: string, localOrigin?: string): string => {
  const [name, domain] = alias.split('@')
  if (!(ALIAS_DOMAINS as readonly string[]).includes(domain)) throw new Error('alias_domain')
  if (localOrigin) return `${localOrigin}/.well-known/lnurlp/${name}?domain=${encodeURIComponent(domain)}`
  return `https://${domain}/.well-known/lnurlp/${name}`
}

export const lightningAliasLnurl = (alias: string, localOrigin?: string): string =>
  encodeLnurl(lightningAliasEndpoint(alias, localOrigin))

const receiverIn = (metadata: string): string | undefined => {
  const entries: unknown = JSON.parse(metadata)
  if (
    !Array.isArray(entries) ||
    !entries.every((e) => Array.isArray(e) && e.length === 2 && typeof e[0] === 'string' && typeof e[1] === 'string') ||
    !entries.some(([k, v]) => k === 'text/plain' && v.length > 0)
  )
    throw new Error('metadata')
  const ids = entries.filter(([k]) => k === 'text/identifier')
  if (ids.length > 1) throw new Error('metadata')
  return ids[0]?.[1]
}

/** Asks exactly what a payer's wallet would ask. Null when the alias cannot be paid over Lightning now. */
export async function checkLightningAlias(alias: string, localOrigin?: string): Promise<LightningAliasStatus | null> {
  try {
    const response = await fetch(lightningAliasEndpoint(alias, localOrigin), {
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!response.ok) return null
    const pay = await response.json()
    if (
      pay?.tag !== 'payRequest' ||
      pay.status === 'ERROR' ||
      typeof pay.callback !== 'string' ||
      typeof pay.metadata !== 'string' ||
      !Number.isSafeInteger(pay.minSendable) ||
      !Number.isSafeInteger(pay.maxSendable) ||
      pay.minSendable < 1 ||
      pay.maxSendable < pay.minSendable
    )
      return null
    const minSats = Math.ceil(pay.minSendable / 1000)
    const maxSats = Math.floor(pay.maxSendable / 1000)
    if (maxSats < 1 || maxSats < minSats) return null
    return {
      minSats,
      maxSats,
      receiver: receiverIn(pay.metadata),
    }
  } catch {
    return null
  }
}
