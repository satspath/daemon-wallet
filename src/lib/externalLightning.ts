// These origins are also enforced by the edge worker. Never proxy arbitrary URLs.
export const lightningProviders: Record<string, readonly string[]> = {
  'blink.sv': ['blink.sv', 'lnurl.blink.sv'],
  'getalby.com': ['getalby.com', 'api.getalby.com', 'ln.getalby.com'],
  'walletofsatoshi.com': ['walletofsatoshi.com', 'www.walletofsatoshi.com'],
  'strike.me': ['strike.me', 'api.strike.me'],
}

export function externalAddress(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 254) return
  const normalized = value.trim().toLowerCase()
  const match = /^([a-z0-9][a-z0-9._-]{0,63})@([a-z0-9.-]+)$/.exec(normalized)
  if (
    !match ||
    match[1].endsWith('.') ||
    match[1].includes('..') ||
    !Object.prototype.hasOwnProperty.call(lightningProviders, match[2])
  )
    return
  return normalized
}

export type LightningDraft = { kind: 'address' | 'bolt12'; value: string }
export function lightningDraft(keys: { bolt12?: string; lightningAddress?: string }): LightningDraft | undefined {
  if (keys.lightningAddress) return { kind: 'address', value: keys.lightningAddress }
  if (keys.bolt12) return { kind: 'bolt12', value: keys.bolt12 }
}
