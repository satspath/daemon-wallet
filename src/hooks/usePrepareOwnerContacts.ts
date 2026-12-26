import { useContext, useEffect, useState } from 'react'
import { WalletContext } from '../providers/wallet'
import { isExactTesterAuthOrigin } from '../lib/aliasClaim'

// Reuse verified Receive names. Opening a wallet never sends a new alias query.
export function usePrepareOwnerContacts(aliases: string[]) {
  const { prepareOwnerContacts } = useContext(WalletContext)
  const key = aliases.join('\n')
  const [ready, setReady] = useState<{ key: string; prepare: typeof prepareOwnerContacts; names: string[] }>()
  useEffect(() => {
    if (!key || !prepareOwnerContacts || !isExactTesterAuthOrigin()) return
    const controller = new AbortController()
    void prepareOwnerContacts(key.split('\n'), controller.signal)
      .then((names) => {
        if (!controller.signal.aborted) setReady({ key, prepare: prepareOwnerContacts, names })
      })
      .catch(() => {}) // Manual issuance remains available.
    return () => controller.abort()
  }, [key, prepareOwnerContacts])
  return ready?.key === key && ready.prepare === prepareOwnerContacts ? ready.names : []
}
