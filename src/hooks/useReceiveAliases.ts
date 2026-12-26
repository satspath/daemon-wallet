import { useCallback, useEffect, useState } from 'react'
import { hex } from '@scure/base'
import { hostedAliasDomain, isExactTesterAuthOrigin, isPilotAddress } from '../lib/aliasClaim'
import { retryHostedDnsViaRelay } from '../lib/aliasDnsTransport'
import type { Tx } from '../lib/types'
import { resolveDisplayAlias } from '../lib/satspathProfile'

function failureCode(error: unknown) {
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
  switch (code) {
    case 'DnsUnavailable':
    case 'DnssecUnsigned':
    case 'DnssecBogus':
    case 'DnssecDisagreement':
    case 'NoPaymentInstruction':
      return code
    case 'worker_unavailable':
    case 'worker_message_error':
    case 'worker_error':
    case 'invalid_worker_message':
    case 'compile_timeout':
    case 'compile_failed':
    case 'fetch_failed':
    case 'fetch_timeout':
    case 'invalid_wasm_bytes':
      return 'WASM-' + code
    default:
      return 'Resolver'
  }
}

type Match = { alias: string; address: string; arkDisabled: boolean }
type VerifiedAlias = { alias: string; address: string; expiresAtMs: number }

// Match the public directory on-device. Never send a wallet identifier or
// receive address to discover an alias, and never trust a directory as proof.
async function candidates(addresses: string[], signal: AbortSignal): Promise<Match[]> {
  const byDigest = new Map(
    await Promise.all(
      addresses.map(async (address) => {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(address))
        return [hex.encode(new Uint8Array(digest)), address] as const
      }),
    ),
  )
  const seen = new Set<string>()
  const matches: Match[] = []
  let after = ''
  do {
    const response = await fetch('/api/aliases/published' + (after ? '?after=' + encodeURIComponent(after) : ''), {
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
    for (const row of payload.routes) {
      if (!row || typeof row.alias !== 'string' || seen.has(row.alias)) return []
      if (!hostedAliasDomain(row.alias)) return []
      if (row.arkDisabled !== undefined && typeof row.arkDisabled !== 'boolean') return []
      seen.add(row.alias)
      const address = byDigest.get(row.digest)
      if (address) matches.push({ alias: row.alias, address, arkDisabled: row.arkDisabled === true })
    }
    const cursor: unknown = 'after' in payload ? payload.after : undefined
    if (cursor === undefined) break
    if (
      typeof cursor !== 'string' ||
      !hostedAliasDomain(cursor) ||
      (after !== '' &&
        (hostedAliasDomain(after) === hostedAliasDomain(cursor)
          ? cursor <= after
          : hostedAliasDomain(after) !== 'satspath.com')) ||
      cursor !== payload.routes.at(-1)?.alias
    )
      return []
    after = cursor
  } while (!signal.aborted)
  return matches
}

async function verifyAlias(alias: string, address: string, isCurrent: () => boolean): Promise<VerifiedAlias | null> {
  const proof = await resolveDisplayAlias(alias, isCurrent, true)
  if (!isCurrent() || !proof || proof.alias !== alias || proof.address !== address || !proof.expiresAt) return null
  return { alias, address, expiresAtMs: proof.expiresAt * 1000 }
}

// Group the visible history by destination before reading the directory. Only
// matched names go to the resolvers. Never persist a reverse match as a paid alias.
function useVerifiedAliases(addresses: (string | undefined)[], network: string | undefined, progressive = false) {
  const site = isExactTesterAuthOrigin() || window.location.origin === 'http://127.0.0.1:18983'
  const key = site && network === 'bitcoin' ? [...new Set(addresses)].filter(isPilotAddress).sort().join('\n') : ''
  const [state, setState] = useState<{
    key: string
    entries: VerifiedAlias[]
    issue?: string
    matched?: string[]
    management?: { candidates: string[]; arkDisabled: string[] }
    unlisted?: boolean
  }>()

  const [attempt, setAttempt] = useState(0)
  const refresh = useCallback(() => setAttempt((n) => n + 1), [])
  useEffect(() => {
    // Keep names only, never payment eligibility, across same-wallet retries.
    setState((prev) =>
      key && prev?.key === key && prev.matched?.length ? { key, matched: prev.matched, entries: [] } : undefined,
    )
    if (!key) return
    const targets = key.split('\n')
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
      let publish: (() => VerifiedAlias[]) | undefined
      // A stalled DNS request must not block later checks or publish a late result.
      timeout = window.setTimeout(() => {
        publish?.()
        setState((prev) =>
          prev?.key === key && prev.entries.length
            ? { ...prev, issue: 'Timeout' }
            : {
                key,
                entries: [],
                matched: prev?.key === key ? prev.matched : [],
                management: prev?.key === key ? prev.management : undefined,
                issue: 'Timeout',
              },
        )
        controller.abort()
        retry = window.setTimeout(run, 30_000)
      }, 20_000)
      let delay = 30_000
      try {
        const allMatches = await candidates(targets, controller.signal)
        if (!isCurrent()) return
        if (!allMatches.length) {
          setState({ key, entries: [], unlisted: true })
          return
        }
        const management = progressive
          ? undefined
          : {
              candidates: allMatches.map((m) => m.alias),
              arkDisabled: allMatches.filter((m) => m.arkDisabled).map((m) => m.alias),
            }
        // Rows marked arkDisabled stay visible only to owner rail management; never verify or label them.
        const matches = allMatches.filter((m) => !m.arkDisabled)
        if (!matches.length) {
          setState({ key, entries: [], matched: [], management, unlisted: true })
          return
        }
        const matched = progressive ? [] : matches.map((m) => m.alias)
        setState((prev) => ({
          key,
          matched,
          management,
          issue: prev?.key === key ? prev.issue : undefined,
          entries:
            prev?.key === key
              ? prev.entries.filter((entry) =>
                  matches.some((m) => m.alias === entry.alias && m.address === entry.address),
                )
              : [],
        }))
        const results = new Map<string, VerifiedAlias>()
        publish = () => {
          const entries = matches
            .flatMap(({ alias }) => results.get(alias) ?? [])
            .filter((entry) => entry.expiresAtMs > Date.now())
          setState({ key, entries, matched, management })
          return entries
        }
        const attempts = await Promise.allSettled(
          matches.map(async ({ alias, address }) => {
            const proof = await verifyAlias(alias, address, isCurrent)
            if (!isCurrent() || !proof) return
            results.set(alias, proof)
            publish?.()
          }),
        )
        if (!isCurrent()) return
        const entries = publish()
        if (entries.length < matches.length) {
          const error = attempts.find((item) => item.status === 'rejected')
          setState({ key, entries, matched, management, issue: error ? failureCode(error.reason) : 'DNS-Mismatch' })
        }
        if (entries.length) {
          const remaining = Math.min(...entries.map((entry) => entry.expiresAtMs)) - Date.now()
          const refresh = Math.max(5000, remaining - 5000)
          delay = entries.length === matches.length ? refresh : Math.min(delay, refresh)
        }
      } catch {
        if (isCurrent())
          setState((prev) => ({
            key,
            entries: [],
            matched: prev?.key === key ? prev.matched : undefined,
            issue: 'Directory',
          }))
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
  }, [key, progressive, attempt])

  useEffect(() => {
    if (!state?.entries.length || state.key !== key) return
    const next = Math.min(...state.entries.map((entry) => entry.expiresAtMs))
    const expiry = window.setTimeout(
      () => {
        setState((prev) =>
          prev === state
            ? {
                key,
                matched: prev.matched,
                management: prev.management,
                entries: prev.entries.filter((entry) => entry.expiresAtMs > Date.now()),
              }
            : prev,
        )
      },
      Math.max(0, next - Date.now()),
    )
    return () => window.clearTimeout(expiry)
  }, [key, state])

  const current = state?.key === key ? state : undefined
  const aliases = new Map<string, string[]>()
  for (const entry of current?.entries ?? []) {
    if (entry.expiresAtMs > Date.now()) {
      const names = aliases.get(entry.address) ?? []
      names.push(entry.alias)
      aliases.set(entry.address, names)
    }
  }
  return {
    aliases,
    pending: !!current && !current.unlisted && aliases.size === 0,
    checkingDirectory: !!key && !current,
    pendingNames: (current?.matched ?? []).filter(
      (name) => !current?.entries.some((entry) => entry.alias === name && entry.expiresAtMs > Date.now()),
    ),
    // Management candidates stay separate from verified aliases so rail toggles work even without an active Ark TXT.
    ...(!progressive
      ? {
          managementCandidates: current?.management?.candidates ?? [],
          arkDisabledAliases: current?.management?.arkDisabled ?? [],
          refresh,
        }
      : {}),
    ...(current?.issue ? { issue: current.issue } : {}),
    retry: () => {
      if (!progressive) retryHostedDnsViaRelay()
      setAttempt((n) => n + 1)
    },
  }
}

export function useReceiveAliases(arkAddress: string | undefined, network: string | undefined) {
  const result = useVerifiedAliases([arkAddress], network)
  return { ...result, aliases: (arkAddress && result.aliases.get(arkAddress)) || [] }
}

export function legacyArkDestination(tx?: Tx) {
  return tx?.type === 'sent' &&
    !tx.satspathAlias &&
    !tx.boardingTxid &&
    !tx.cash &&
    !tx.assetAction &&
    !tx.lnurl &&
    !tx.lnSend &&
    typeof tx.destination === 'string' &&
    tx.destination.startsWith('ark1')
    ? tx.destination
    : undefined
}

export function useHistoryAliases(txs: Tx[], network: string | undefined) {
  const { aliases } = useVerifiedAliases(txs.map(legacyArkDestination), network, true)
  return (tx: Tx) => aliases.get(legacyArkDestination(tx) ?? '') ?? []
}
