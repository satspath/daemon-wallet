import { useEffect, useState } from 'react'
import { bech32 } from '@scure/base'
import { hostedAliasDomain, isPilotLnurl } from '../lib/aliasClaim'

// Share the SatsPath name only when the LNURL-pay callback is bound to this
// wallet's stable receiver. Never substitute an alias for an invoice.
export function useAliasLightningAddress(alias: string | undefined, lnurl: string, providerAddress: string): string {
  const [verified, setVerified] = useState<{ alias: string; lnurl: string }>()
  useEffect(() => {
    setVerified(undefined)
    if (!alias || !isPilotLnurl(lnurl.toUpperCase())) return
    const name = alias.split('@')[0]
    const domain = hostedAliasDomain(alias)
    if (!domain) return
    const abort = new AbortController()
    const check = async () => {
      const { words } = bech32.decode(lnurl as `lnurl1${string}`, 200)
      const url = new TextDecoder().decode(Uint8Array.from(bech32.fromWords(words)))
      const r = await fetch('https://' + domain + '/.well-known/lnurlp/' + name, {
        signal: abort.signal,
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      })
      if (!r.ok || r.redirected) return
      const info = await r.json()
      if (!abort.signal.aborted && info?.tag === 'payRequest' && info.callback === url + '/callback')
        setVerified({ alias, lnurl })
    }
    void check().catch(() => {})
    return () => abort.abort()
  }, [alias, lnurl])
  if (!alias) return providerAddress
  return verified?.alias === alias && verified.lnurl === lnurl ? alias : ''
}
