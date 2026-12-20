import { bech32 } from '@scure/base'
import { hostedAliasDomain, isPilotLnurl } from './aliasClaim'

// A signed Lightning address names a lookup, not its receiver. Match the actual
// callback to the active wallet without requesting an invoice.
export async function matchesAliasReceiver(alias: string, lnurl: string, signal: AbortSignal): Promise<boolean> {
  const domain = hostedAliasDomain(alias)
  if (!domain || !isPilotLnurl(lnurl.toUpperCase())) return false
  const { words } = bech32.decode(lnurl as `lnurl1${string}`, 200)
  const url = new TextDecoder().decode(Uint8Array.from(bech32.fromWords(words)))
  const [name] = alias.split('@')
  const response = await fetch('https://' + domain + '/.well-known/lnurlp/' + name, {
    signal,
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
  })
  if (!response.ok || response.redirected) return false
  const info = await response.json()
  return info?.tag === 'payRequest' && info.callback === url + '/callback'
}
