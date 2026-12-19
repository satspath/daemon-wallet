import { useEffect, useState } from 'react'
import { hex } from '@scure/base'
import { hostedAliasDomain, isExactTesterAuthOrigin, isPilotAddress, MAINNET_OPERATOR } from '../lib/aliasClaim'
import { resolveSatspath } from '../lib/satspath'

type VerifiedAlias = { alias: string; expiresAtMs: number }

// Match the public directory on-device. Never send a wallet identifier or
// receive address to discover an alias, and never trust a directory as proof.
async function candidates(address: string, signal: AbortSignal): Promise<string[]> {
  const response = await fetch('/api/aliases/published', {
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    mode: 'same-origin',
    signal,
  })
  if (!response.ok || response.redirected) throw new Error('Alias directory unavailable')
  const payload: unknown = await response.json()
  if (
    !payload ||
    typeof payload !== 'object' ||
    !('routes' in payload) ||
    !Array.isArray(payload.routes) ||
    payload.routes.length > 512
  )
    return []
  const digest = hex.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(address))))
  const seen = new Set<string>()
  const matches: string[] = []
  for (const row of payload.routes) {
    if (!row || typeof row.alias !== 'string' || seen.has(row.alias)) return []
    if (!hostedAliasDomain(row.alias)) return []
    seen.add(row.alias)
    if (row.digest === digest) matches.push(row.alias)
  }
  return matches
}

async function verifyAlias(alias: string, address: string, isCurrent: () => boolean): Promise<VerifiedAlias | null> {
  const result = await resolveSatspath({
    rail: 'ark',
    alias,
    amountSatsText: '1000',
    walletNetwork: 'bitcoin',
    operatorUrl: 'https://arkade.computer',
    operatorPin: MAINNET_OPERATOR,
    operatorSigner: MAINNET_OPERATOR,
    offchainAllowed: true,
    onchainAllowed: false,
    isCurrent,
  })
  if (!isCurrent() || !result.ok) return null
  const proof = result.verification
  if (proof.alias !== alias || proof.address !== address || proof.proofSource !== 'dnssec' || !proof.expiresAt)
    return null
  return { alias, expiresAtMs: proof.expiresAt * 1000 }
}

export function useReceiveAliases(
  arkAddress: string | undefined,
  network: string | undefined,
): { aliases: string[]; pending: boolean; checkingDirectory: boolean } {
  // The isolated local browser pilot mirrors only the read-only directory.
  const site = isExactTesterAuthOrigin() || window.location.origin === 'http://127.0.0.1:18983'
  const address = site && network === 'bitcoin' && isPilotAddress(arkAddress) ? arkAddress : ''
  const [state, setState] = useState<{ address: string; entries: VerifiedAlias[]; unlisted?: boolean }>()

  useEffect(() => {
    setState(undefined)
    if (!address) return
    let current: AbortController | undefined
    let retry: number
    let timeout: number
    const stop = () => {
      current?.abort()
      window.clearTimeout(retry)
      window.clearTimeout(timeout)
    }
    const run = async () => {
      stop()
      if (document.hidden) {
        setState(undefined)
        return
      }
      const controller = new AbortController()
      current = controller
      const isCurrent = () => !controller.signal.aborted
      // A stalled DNS request must not block later checks or publish a late result.
      timeout = window.setTimeout(() => {
        controller.abort()
        retry = window.setTimeout(run, 30_000)
      }, 20_000)
      let delay = 30_000
      try {
        const names = await candidates(address, controller.signal)
        if (!isCurrent()) return
        if (!names.length) {
          setState({ address, entries: [], unlisted: true })
          return
        }
        setState((prev) => ({
          address,
          entries: prev?.address === address ? prev.entries.filter((entry) => names.includes(entry.alias)) : [],
        }))
        const results = await Promise.allSettled(names.map((alias) => verifyAlias(alias, address, isCurrent)))
        if (!isCurrent()) return
        const entries: VerifiedAlias[] = []
        for (const row of results) {
          if (row.status === 'fulfilled' && row.value && row.value.expiresAtMs > Date.now()) entries.push(row.value)
        }
        setState({ address, entries })
        if (entries.length) {
          const remaining = Math.min(...entries.map((entry) => entry.expiresAtMs)) - Date.now()
          const refresh = Math.max(5000, remaining - 5000)
          delay = entries.length === names.length ? refresh : Math.min(delay, refresh)
        }
      } catch {
        // Keep the waiting message only if the directory already matched this wallet.
        if (isCurrent())
          setState((prev) => (prev?.address === address && !prev.unlisted ? { address, entries: [] } : undefined))
      } finally {
        if (isCurrent()) {
          window.clearTimeout(timeout)
          retry = window.setTimeout(run, delay)
        }
      }
    }
    document.addEventListener('visibilitychange', run)
    void run()
    return () => {
      document.removeEventListener('visibilitychange', run)
      stop()
    }
  }, [address])

  useEffect(() => {
    if (!state?.entries.length || state.address !== address) return
    const next = Math.min(...state.entries.map((entry) => entry.expiresAtMs))
    const expiry = window.setTimeout(
      () => {
        setState((prev) =>
          prev === state
            ? {
                address,
                entries: prev.entries.filter((entry) => entry.expiresAtMs > Date.now()),
              }
            : prev,
        )
      },
      Math.max(0, next - Date.now()),
    )
    return () => window.clearTimeout(expiry)
  }, [address, state])

  const aliases =
    address && state?.address === address
      ? state.entries.filter((entry) => entry.expiresAtMs > Date.now()).map((entry) => entry.alias)
      : []
  return {
    aliases,
    pending: !!address && state?.address === address && !state.unlisted && aliases.length === 0,
    checkingDirectory: !!address && state?.address !== address,
  }
}
