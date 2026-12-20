import { useEffect, useRef, useState } from 'react'
import type { IWallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { fetchAliasRails, hasActiveRail, sha256Hex, type AliasRailsState } from '../lib/aliasRails'
import { matchesAliasReceiver } from '../lib/aliasLightning'
import { verifyAliasQrProfile } from '../lib/aliasQr'
import { validateCompressedPubkey } from '../lib/aliasClaim'

type QrWallet = Pick<IWallet, 'identity' | 'getAddress' | 'getBoardingAddress'>
type QrResult = { key: string; wallet?: QrWallet; state?: AliasRailsState; author?: string }

// The per-alias author and the active wallet's spending key are different identities.
export function useAliasQr(
  alias: string | undefined,
  address: string | undefined,
  network: string | undefined,
  wallet: QrWallet | undefined,
  walletPubkey: string | undefined,
  boardingAddress: string | undefined,
  attempt = 0,
  lnurl = '',
) {
  const [result, setResult] = useState<QrResult>()
  // Never silently adopt a different Nostr author during this Receive visit.
  const authors = useRef(new Map<string, string>())
  useEffect(() => {
    authors.current.clear()
  }, [wallet, walletPubkey, network])
  const key = JSON.stringify([alias, address, network, walletPubkey, boardingAddress, attempt, lnurl])
  useEffect(() => {
    setResult(undefined)
    if (!alias || !address || !wallet || !boardingAddress || network !== 'bitcoin') return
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
        const nativeLightning = res.state.rails.lightning && !res.state.lightningAddress
        const [{ author, expiresAt }, receiverMatches] = await Promise.all([
          verifyAliasQrProfile(res.state, address, boardingAddress, signal),
          !nativeLightning || matchesAliasReceiver(alias, lnurl, signal),
        ])
        if (signal.aborted) return
        const previous = authors.current.get(alias)
        if (!receiverMatches || (previous && previous !== author)) throw new Error()
        const [ark, btc, currentKey] = await Promise.all([
          wallet.getAddress(),
          wallet.getBoardingAddress(),
          wallet.identity.compressedPublicKey(),
        ])
        if (signal.aborted) return
        const ttl = expiresAt * 1000 - Date.now()
        if (hex.encode(currentKey) !== pubkey.value || ark !== address || btc !== boardingAddress || !(ttl > 0))
          throw new Error()
        authors.current.set(alias, author)
        setResult({ key, wallet, state: res.state, author })
        if (ttl <= 60000) expiry = window.setTimeout(() => setResult({ key, wallet }), ttl)
      } catch {
        if (!signal.aborted) {
          controller.abort()
          setResult({ key, wallet })
        }
      } finally {
        window.clearTimeout(timeout)
      }
    }
    void check()
    const timer = window.setInterval(check, 60000)
    document.addEventListener('visibilitychange', check)
    return () => {
      active?.abort()
      window.clearTimeout(expiry)
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', check)
    }
  }, [key, alias, address, network, wallet, walletPubkey, boardingAddress, lnurl])
  return result?.key === key && result.wallet === wallet ? result : undefined
}
