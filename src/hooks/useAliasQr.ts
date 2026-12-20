import { useEffect, useState } from 'react'
import { fetchAliasRails, hasActiveRail, sha256Hex, type AliasRailsState } from '../lib/aliasRails'

// An owner-directory match alone must never promote an alias to a payment destination.
export function useAliasQr(alias: string | undefined, address: string | undefined, network: string | undefined) {
  const [result, setResult] = useState<{ key: string; state?: AliasRailsState }>()
  const key = JSON.stringify([alias, address, network])
  useEffect(() => {
    setResult(undefined)
    if (!alias || !address) return
    let active: AbortController | undefined
    const check = async () => {
      active?.abort()
      setResult(undefined)
      if (document.hidden) return
      const controller = new AbortController()
      active = controller
      const signal = controller.signal
      try {
        const res = await fetchAliasRails(alias, { network, signal })
        if (
          !res.ok ||
          res.state.pending ||
          !hasActiveRail(res.state.rails) ||
          res.state.digest !== (await sha256Hex(address))
        )
          throw new Error()
        if (!signal.aborted) setResult({ key, state: res.state })
      } catch {
        if (!signal.aborted) setResult({ key })
      }
    }
    void check()
    const timer = window.setInterval(check, 60000)
    document.addEventListener('visibilitychange', check)
    return () => {
      active?.abort()
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', check)
    }
  }, [key, alias, address, network])
  return result?.key === key ? result : undefined
}
