import { useEffect, useState } from 'react'
import { matchesAliasReceiver } from '../lib/aliasLightning'
import { hostedAliasDomain, isPilotLnurl } from '../lib/aliasClaim'

type Lookup = { key: string; lnurl: string; verified: string[] }

// Share a DNSSEC-verified name only if the public callback belongs to the
// active receiver. Never substitute an alias for an amount-specific invoice.
export function useAliasLightningAddress(aliases: string[], lnurl: string, providerAddress: string) {
  const key = aliases.filter(hostedAliasDomain).slice(0, 8).join('\n')
  const [result, setResult] = useState<Lookup>()
  const eligible = !!key && isPilotLnurl(lnurl.toUpperCase())
  useEffect(() => {
    setResult(undefined)
    if (!eligible) return
    let active: AbortController | undefined
    let retry: number
    let timeout: number
    const stop = () => {
      active?.abort()
      window.clearTimeout(timeout)
      window.clearTimeout(retry)
    }
    const check = async () => {
      stop()
      setResult(undefined)
      if (document.hidden) return
      const controller = new AbortController()
      active = controller
      const names = key.split('\n')
      const matches = new Set<string>()
      const finish = () => {
        if (controller.signal.aborted) return
        window.clearTimeout(timeout)
        controller.abort()
        const verified = names.filter((name) => matches.has(name))
        setResult({ key, lnurl, verified })
        retry = window.setTimeout(check, verified.length === names.length ? 300_000 : 30_000)
      }
      timeout = window.setTimeout(finish, 12000)
      await Promise.allSettled(
        names.map(async (alias) => {
          if (await matchesAliasReceiver(alias, lnurl, controller.signal)) matches.add(alias)
        }),
      )
      finish()
    }
    document.addEventListener('visibilitychange', check)
    void check()
    return () => {
      stop()
      document.removeEventListener('visibilitychange', check)
    }
  }, [key, lnurl, eligible])
  const current = eligible && result?.key === key && result.lnurl === lnurl ? result : undefined
  const verified = current?.verified ?? []
  return { address: aliases.length ? (verified[0] ?? '') : providerAddress, checking: eligible && !current, verified }
}
