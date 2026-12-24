import { useEffect, useState } from 'react'
import type { IWallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { fetchAliasRails, isRailsEqual, hasActiveRail, sha256Hex, type AliasRailsState } from '../lib/aliasRails'
import { verifyAliasQrProfile } from '../lib/aliasQr'
import { readLocalPublicKeys, getLocalPublicKeysStorageKey, validateCompressedPubkey } from '../lib/aliasClaim'

type QrWallet = Pick<IWallet, 'identity' | 'getAddress' | 'getBoardingAddress'>
type QrResult = { key: string; wallet?: QrWallet; state?: AliasRailsState; author?: string; identity?: string }

// The per-alias author and the active wallet's spending key are different identities.
export function useAliasQr(
  alias: string | undefined,
  address: string | undefined,
  network: string | undefined,
  wallet: QrWallet | undefined,
  walletPubkey: string | undefined,
  boardingAddress: string | undefined,
  attempt = 0,
) {
  const [result, setResult] = useState<QrResult>()
  const key = JSON.stringify([alias, address, network, walletPubkey, boardingAddress, attempt])
  useEffect(() => {
    setResult(undefined)
    if (!alias || !address || !wallet || !boardingAddress || network !== 'bitcoin') return
    const scope = { alias, network, walletId: walletPubkey }
    const storageKey = getLocalPublicKeysStorageKey(scope)
    let active: AbortController | undefined
    let expiry: number
    const check = async () => {
      active?.abort()
      window.clearTimeout(expiry)
      setResult(undefined)
      if (document.hidden) return
      const controller = new AbortController()
      active = controller
      const signal = controller.signal
      const timeout = window.setTimeout(() => {
        if (signal.aborted) return
        controller.abort()
        setResult({ key, wallet })
      }, 15000)
      try {
        const pubkey = validateCompressedPubkey(walletPubkey)
        if (!pubkey.ok || hex.encode(await wallet.identity.compressedPublicKey()) !== pubkey.value) throw new Error()
        const res = await fetchAliasRails(alias, { network, signal })
        if (
          !res.ok ||
          res.state.alias !== alias ||
          res.state.pending ||
          !hasActiveRail(res.state.rails) ||
          res.state.digest !== (await sha256Hex(address))
        )
          throw new Error()
        const local = readLocalPublicKeys(scope)
        if (!local.ok) throw new Error()
        const { author, expiresAt, identity } = await verifyAliasQrProfile(
          res.state,
          address,
          boardingAddress,
          signal,
          local.keys,
        )
        const latest = await fetchAliasRails(alias, { network, signal })
        if (
          !latest.ok ||
          latest.state.pending ||
          latest.state.alias !== alias ||
          latest.state.revision !== res.state.revision ||
          latest.state.digest !== res.state.digest ||
          !isRailsEqual(latest.state.rails, res.state.rails) ||
          latest.state.hasBolt12 !== res.state.hasBolt12 ||
          latest.state.lightningAddress !== res.state.lightningAddress
        )
          throw new Error()
        const [ark, btc] = await Promise.all([wallet.getAddress(), wallet.getBoardingAddress()])
        if (signal.aborted) return
        const ttl = expiresAt * 1000 - Date.now()
        if (ark !== address || btc !== boardingAddress || !(ttl > 0)) throw new Error()
        setResult({ key, wallet, state: res.state, author, identity })
        if (ttl <= 60000) expiry = window.setTimeout(() => setResult({ key, wallet }), ttl)
      } catch {
        if (!signal.aborted) setResult({ key, wallet })
      } finally {
        window.clearTimeout(timeout)
      }
    }
    void check()
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key === storageKey) void check()
    }
    window.addEventListener('storage', changed)
    const timer = window.setInterval(check, 60000)
    document.addEventListener('visibilitychange', check)
    return () => {
      active?.abort()
      window.clearTimeout(expiry)
      window.removeEventListener('storage', changed)
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', check)
    }
  }, [key, alias, address, network, wallet, walletPubkey, boardingAddress])
  return result?.key === key && result.wallet === wallet ? result : undefined
}
