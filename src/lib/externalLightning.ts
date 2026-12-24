import { bech32 } from '@scure/base'
// Syntax only. The worker checks public DNS and the LNURL-pay response.
export function publicLightningHost(host: string): boolean {
  if (host.length > 253 || !host.includes('.') || host === 'satspath.com' || host === 'daemon.satspath.com')
    return false
  const labels = host.split('.')
  if (!labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return false
  const suffix = labels[labels.length - 1]
  return (
    /^(?:[a-z]{2,63}|xn--[a-z0-9-]+)$/.test(suffix) &&
    !['localhost', 'local', 'internal', 'home', 'lan', 'arpa', 'invalid', 'example', 'test', 'onion', 'alt'].includes(
      suffix,
    )
  )
}

export function externalAddress(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 254) return
  const parts = value.trim().split('@')
  if (parts.length !== 2) return
  const user = parts[0].toLowerCase() || '_'
  if (!/^[a-z0-9._+-]{1,64}$/.test(user) || user === '.' || user === '..') return
  // Normalize international domain names without accepting URL components.
  if (!/^[\p{L}\p{N}\p{M}.-]+$/u.test(parts[1])) return
  try {
    const host = new URL('https://' + parts[1]).hostname
    const address = user + '@' + host
    if (publicLightningHost(host) && address.length <= 254) return address
  } catch {
    return
  }
}

export type LightningDraft = { kind: 'address' | 'bolt12'; value: string }
export function lightningDraft(keys: { bolt12?: string; lightningAddress?: string }): LightningDraft | undefined {
  if (keys.lightningAddress) return { kind: 'address', value: keys.lightningAddress }
  if (keys.bolt12) return { kind: 'bolt12', value: keys.bolt12 }
}

// Hosted profiles bind a Lightning Address. Never discard opaque paths, query tokens or credentials.
export function lightningAddressInput(raw: string): string | undefined {
  const input = raw.trim().replace(/^lightning:/i, '')
  if (!/^lnurl1/i.test(input) || input.includes('@')) return externalAddress(input)
  try {
    const { prefix, words } = bech32.decode(input as `${string}1${string}`, 2000)
    if (prefix !== 'lnurl') return
    const url = new TextDecoder('utf-8', { fatal: true }).decode(bech32.fromWords(words))
    const match = /^https:\/\/([a-zA-Z0-9.-]+)\/\.well-known\/lnurlp\/([a-z0-9._+-]+)$/.exec(url)
    if (match) return externalAddress(match[2] + '@' + match[1])
  } catch {
    return
  }
}
