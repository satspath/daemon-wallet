import { toPayRequestUrl } from '@arkade-os/lnurl-client'
import { canonicalizeSatspathAlias } from './satspathHistory'

// Undefined leaves unrelated Lightning payments alone. Null blocks ambiguous
// hosted targets, including secondary DNS names presented as LNURL endpoints.
export function hostedRecipient(input?: string): string | null | undefined {
  const value = input?.trim().replace(/^lightning:/i, '')
  if (!value) return
  const alias = canonicalizeSatspathAlias(value)
  if (alias?.endsWith('@satspath.com') || alias?.endsWith('@daemon.satspath.com')) return alias
  if (alias?.endsWith('.satspath.com')) return null
  if (!/^(lnurl1|https?:\/\/)/i.test(value) && !value.includes('@')) return
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : toPayRequestUrl(value).url)
    const host = url.hostname.replace(/\.$/, '')
    if (host !== 'satspath.com' && !host.endsWith('.satspath.com')) return
    const user = /^\/\.well-known\/lnurlp\/([a-z0-9_-]+)$/i.exec(url.pathname)?.[1]
    if (
      !user ||
      (host !== 'satspath.com' && host !== 'daemon.satspath.com') ||
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port ||
      url.search ||
      url.hash
    )
      return null
    return canonicalizeSatspathAlias(user + '@' + host)
  } catch {
    return undefined
  }
}
