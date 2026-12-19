import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from '../../providers/language'
import {
  arkadeLnurl,
  bootstrapReceiver,
  resolveLnurlRails,
  type ArkadeLnurl,
  type ArkadeSigner,
  type ClaimOptions,
  type NameOptions,
  type LnurlRailType,
  type Receiver,
} from '@arkade-os/lnurl-client/arkade'
import {
  createLnurlClient,
  LnurlError,
  type AddressListEntry,
  type DomainCapabilities,
  type LnurlAddressErrorCode,
  type LnurlClient,
  type PaymentSyncStore,
} from '@arkade-os/lnurl-client'
import { consoleError } from '../logs'
import { extractError } from '../error'
import { fromRuntimeEnv } from '../constants'
import { lnurlPaymentSyncStore } from '../lnurlPaymentRepository'
import { ARKADE_LNURL_OPT_IN_STORAGE_KEY } from '../storageKeys'

export { lnurlRailLimits, type LnurlRailType } from '@arkade-os/lnurl-client/arkade'

export type LnurlServer = {
  baseUrl: string
  domain: string
}

export const ARKADE_PUBLIC_LNURL_SERVER: LnurlServer = {
  baseUrl: 'https://lnurl.arkade.sh',
  domain: 'arkade.money',
}

type StoredArkadeLnurlOptIn = {
  enabled: true
  baseUrl: string
  domain: string
  network: 'bitcoin'
}

const COMPRESSED_PUBKEY_HEX = /^0[23][0-9a-f]{64}$/

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const normalizeWalletPubkey = (walletPubkey?: string): string | undefined => {
  const normalized = walletPubkey?.trim().toLowerCase()
  return normalized && COMPRESSED_PUBKEY_HEX.test(normalized) ? normalized : undefined
}

const isValidArkadeOptIn = (value: unknown): value is StoredArkadeLnurlOptIn =>
  isPlainObject(value) &&
  value.enabled === true &&
  value.baseUrl === ARKADE_PUBLIC_LNURL_SERVER.baseUrl &&
  value.domain === ARKADE_PUBLIC_LNURL_SERVER.domain &&
  value.network === 'bitcoin'

const readArkadeOptInMap = (): Record<string, StoredArkadeLnurlOptIn> => {
  try {
    const raw = localStorage.getItem(ARKADE_LNURL_OPT_IN_STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainObject(parsed)) return {}
    const valid: Record<string, StoredArkadeLnurlOptIn> = {}
    for (const [key, value] of Object.entries(parsed)) {
      const normalized = normalizeWalletPubkey(key)
      if (normalized && normalized === key && isValidArkadeOptIn(value)) {
        valid[normalized] = value
      }
    }
    return valid
  } catch {
    return {}
  }
}

let arkadeOptInVersion = 0
const arkadeOptInListeners = new Set<() => void>()

const notifyArkadeLnurlOptIn = (): void => {
  arkadeOptInVersion += 1
  arkadeOptInListeners.forEach((fn) => fn())
}

const onArkadeOptInStorage = (event: StorageEvent): void => {
  if (event.key === ARKADE_LNURL_OPT_IN_STORAGE_KEY || event.key === null) {
    notifyArkadeLnurlOptIn()
  }
}

export const getArkadeLnurlOptInVersion = (): number => arkadeOptInVersion

export const subscribeArkadeLnurlOptIn = (fn: () => void): (() => void) => {
  if (typeof window !== 'undefined' && arkadeOptInListeners.size === 0) {
    window.addEventListener('storage', onArkadeOptInStorage)
  }
  arkadeOptInListeners.add(fn)
  return () => {
    if (arkadeOptInListeners.delete(fn) && typeof window !== 'undefined' && arkadeOptInListeners.size === 0) {
      window.removeEventListener('storage', onArkadeOptInStorage)
    }
  }
}

const parseLnurlBaseUrl = (value: string): URL | undefined => {
  if (!/^[\x21-\x7e]+$/.test(value) || /[\\?#%]/.test(value)) return undefined
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined
    if (!parsed.hostname || parsed.username || parsed.password) return undefined
    if (parsed.search || parsed.hash) return undefined
    return parsed
  } catch {
    return undefined
  }
}

const isValidLnurlDomain = (domain: string): boolean =>
  Boolean(domain) && /^[\x21-\x7e]+$/.test(domain) && !/[/\\?#@%\s]/.test(domain)

/**
 * The server this build offers addresses at, or undefined when none is set.
 *
 * Configured rather than defaulted: which lnurl-server a wallet trusts with its
 * receive identity is not a choice to bake into a binary, and a wrong default
 * would be a bearer credential handed to someone the user never picked.
 * `VITE_LNURL_DOMAIN` is only needed where the LUD-16 domain differs from the
 * API host, which is the unusual case.
 */
export const configuredLnurlServer = (): LnurlServer | undefined => {
  const baseUrl = fromRuntimeEnv(import.meta.env.VITE_LNURL_SERVER?.trim())?.replace(/\/+$/, '')
  if (!baseUrl) return undefined
  const parsed = parseLnurlBaseUrl(baseUrl)
  if (!parsed) return undefined
  const domain = (fromRuntimeEnv(import.meta.env.VITE_LNURL_DOMAIN?.trim()) || parsed.hostname).toLowerCase()
  if (!isValidLnurlDomain(domain)) return undefined
  return { baseUrl, domain }
}

/** True when `VITE_LNURL_SERVER` is explicitly set (even if malformed), so we never fall back to the public provider. */
export const hasCustomLnurlEnvServer = (): boolean => Boolean(fromRuntimeEnv(import.meta.env.VITE_LNURL_SERVER?.trim()))

/** True only on explicit real Bitcoin mainnet when no custom `VITE_LNURL_SERVER` is configured. */
export const isArkadePublicLnurlAvailable = (network?: string): boolean =>
  !hasCustomLnurlEnvServer() && network === 'bitcoin'

/** Reads the local per-wallet opt-in for `@arkade.money`; defaults to false for absent, stale, or non-mainnet state. */
export const isArkadeLnurlOptedIn = (walletPubkey?: string, network?: string): boolean => {
  if (network !== 'bitcoin') return false
  const key = normalizeWalletPubkey(walletPubkey)
  if (!key) return false
  return Boolean(readArkadeOptInMap()[key])
}

/** Persists local per-wallet opt-in for `@arkade.money` without modifying provider records on opt-out. */
export const setArkadeLnurlOptIn = (
  walletPubkey: string | undefined,
  network: string | undefined,
  enabled: boolean,
): boolean => {
  const key = normalizeWalletPubkey(walletPubkey)
  if (!key) return false
  if (enabled && !isArkadePublicLnurlAvailable(network)) return false
  try {
    const next = readArkadeOptInMap()
    if (enabled) {
      next[key] = {
        enabled: true,
        baseUrl: ARKADE_PUBLIC_LNURL_SERVER.baseUrl,
        domain: ARKADE_PUBLIC_LNURL_SERVER.domain,
        network: 'bitcoin',
      }
    } else {
      delete next[key]
    }
    if (Object.keys(next).length > 0) {
      localStorage.setItem(ARKADE_LNURL_OPT_IN_STORAGE_KEY, JSON.stringify(next))
    } else {
      localStorage.removeItem(ARKADE_LNURL_OPT_IN_STORAGE_KEY)
    }
    notifyArkadeLnurlOptIn()
    return true
  } catch {
    return false
  }
}

/**
 * Active LNURL server for a wallet and network: an explicitly configured
 * `VITE_LNURL_SERVER` always wins and never falls back to the public provider;
 * otherwise `@arkade.money` is returned only on explicit Bitcoin mainnet after
 * per-wallet opt-in.
 */
export const resolveLnurlServer = (opts?: { network?: string; walletPubkey?: string }): LnurlServer | undefined => {
  const customEnv = configuredLnurlServer()
  if (customEnv) return customEnv
  if (hasCustomLnurlEnvServer()) return undefined
  if (opts?.network !== 'bitcoin') return undefined
  if (!isArkadeLnurlOptedIn(opts.walletPubkey, opts.network)) return undefined
  return ARKADE_PUBLIC_LNURL_SERVER
}

export function useLnurlServer(
  network?: string,
  walletPubkey?: string,
): {
  server: LnurlServer | undefined
  customEnv: boolean
  publicAvailable: boolean
  optedIn: boolean
} {
  useSyncExternalStore(subscribeArkadeLnurlOptIn, getArkadeLnurlOptInVersion, getArkadeLnurlOptInVersion)
  const customEnv = hasCustomLnurlEnvServer()
  const publicAvailable = !customEnv && network === 'bitcoin'
  const optedIn = publicAvailable && isArkadeLnurlOptedIn(walletPubkey, network)
  const server = resolveLnurlServer({ network, walletPubkey })
  return { server, customEnv, publicAvailable, optedIn }
}

/** The facade bound to the active server and receive identity, or undefined
 *  when unconfigured or opted out — claiming, discovery and payer routing all go through it. */
export function lnurlReceiver(deps: {
  identity: ArkadeSigner
  arkadeAddress: string
  boardingAddress?: string
  store?: PaymentSyncStore
  client?: LnurlClient
  server?: LnurlServer
  network?: string
  walletPubkey?: string
}): ArkadeLnurl | undefined {
  const { server: explicitServer, network, walletPubkey, ...rest } = deps
  const server = explicitServer ?? resolveLnurlServer({ network, walletPubkey })
  return server && arkadeLnurl({ ...rest, ...server })
}

type PerRail = Partial<Record<LnurlRailType, string>>

const lnurlClient = createLnurlClient()

/** `resolveLnurlRails` for the amount being requested, asked again whenever it changes. Lightning
 *  always goes through the LNURL; the Arkade and on-chain legs only when `allRails` is set. */
export function useLnurlRails(
  receiver: Receiver | undefined,
  amountSat: number,
  allRails: boolean,
  own: { arkade: string; onchain: string },
) {
  const { arkade: ownArkade, onchain: ownOnchain } = own
  const [targets, setTargets] = useState<PerRail>({})
  const [errors, setErrors] = useState<PerRail>({})
  const [generating, setGenerating] = useState(false)
  const [lightningFee, setLightningFee] = useState<number>()

  useEffect(() => {
    setTargets({})
    setErrors({})
    setLightningFee(undefined)
    setGenerating(Boolean(receiver) && amountSat > 0)
    if (!receiver || amountSat <= 0) return
    // A leg whose own address hasn't loaded yet would be refused as foreign; ask for it once it has.
    const rails: LnurlRailType[] = [
      'lightning',
      ...(allRails && ownArkade ? (['arkade'] as const) : []),
      ...(allRails && ownOnchain ? (['onchain'] as const) : []),
    ]
    let stale = false
    // The solver's fee comes out of the invoice's amount; the server can quote it beside the invoice.
    // Keyed by invoice, so only the Lightning answer the resolver accepts shows a fee.
    const fees = new Map<string, number>()
    const client: Pick<LnurlClient, 'requestInvoice'> = {
      requestInvoice: async (payRequest, opts) => {
        const result = await lnurlClient.requestInvoice(payRequest, opts)
        const { payment, receive } = (result.kind === 'bolt11' && result.paymentQuote) || {}
        if (result.kind === 'bolt11' && payment?.unit === 'msat' && receive?.unit === 'msat') {
          fees.set(result.pr, Math.ceil((Number(payment.amount) - Number(receive.amount)) / 1000))
        }
        return result
      },
    }
    resolveLnurlRails(receiver, amountSat, rails, { arkade: ownArkade, onchain: ownOnchain }, client)
      .then((results) => {
        if (stale) return
        const resolved: PerRail = {}
        const failed: PerRail = {}
        results.forEach((result, i) => {
          if (result.status === 'fulfilled') resolved[rails[i]] = result.value
          else {
            consoleError(result.reason, `lnurl ${rails[i]} request failed`)
            failed[rails[i]] = extractError(result.reason)
          }
        })
        setTargets(resolved)
        setErrors(failed)
        setLightningFee(resolved.lightning ? fees.get(resolved.lightning) : undefined)
      })
      .catch((err) => {
        if (stale) return
        consoleError(err, 'lnurl payRequest failed')
        setErrors(Object.fromEntries(rails.map((rail) => [rail, extractError(err)])))
      })
      .finally(() => {
        if (!stale) setGenerating(false)
      })
    return () => {
      stale = true
    }
  }, [receiver, amountSat, allRails, ownArkade, ownOnchain])

  return { targets, errors, generating, lightningFee }
}

// Literal t() calls, so the i18n check sees each key in use.
const claimErrorMessages = (t: (key: string) => string): Partial<Record<LnurlAddressErrorCode, string>> => ({
  taken: t('receive.claimTaken'),
  invalid_username: t('receive.claimNotAllowed'),
  blacklisted: t('receive.claimNotAllowed'),
  invalid_claim: t('receive.claimCodeInvalid'),
  username_required: t('receive.claimCodeNeedsName'),
  forbidden_mode: t('receive.claimModeUnavailable'),
  limit_reached: t('receive.claimRateLimited'),
})

/** User-facing text for a failed claim, keyed off the server's machine code
 *  where one exists so the message survives its wording changing. */
export const lnurlClaimErrorMessage = (error: unknown, t: (key: string) => string): string => {
  if (error instanceof LnurlError && error.code) {
    const message = claimErrorMessages(t)[error.code as LnurlAddressErrorCode]
    if (message) return message
  }
  return error instanceof Error ? error.message : t('receive.lnaddressClaimFailed')
}

/** A server allocation mode, as offered to the user. `admin` is a claim code for a reserved name. */
export type OnboardingChoice = 'self' | 'random' | 'admin' | 'session'

const CHOICE_ORDER: OnboardingChoice[] = ['self', 'random', 'admin', 'session']

/** The choices this server allows. None when it wants an API key, which the facade cannot send. */
export const onboardingChoices = (capabilities: DomainCapabilities): OnboardingChoice[] =>
  capabilities.requireApiKey ? [] : CHOICE_ORDER.filter((mode) => capabilities.allocationModes.includes(mode))

export interface LnurlRail {
  status: 'off' | 'loading' | 'onboarding' | 'ready' | 'failed'
  receiver: Receiver | undefined
  /** What the QR carries: the receiver's LNURL, or the wallet-id LNURL while it is still being registered. */
  lnurl: string | undefined
  choices: OnboardingChoice[]
  busy: boolean
  error: string
  /** Whether the identity holds a named address, the receiver's or another one. */
  ownsName: boolean
  /** The receiver it claimed, or undefined when the claim was refused. */
  claim: (opts: ClaimOptions) => Promise<Receiver | undefined>
  upgrade: (opts: NameOptions) => Promise<void>
  /** Every address this identity owns on the server, nameless ones included. */
  addresses: () => Promise<AddressListEntry[]>
}

export function useLnurlRail(deps: {
  enabled: boolean
  identity?: ArkadeSigner
  arkadeAddress?: string
  boardingAddress?: string
  /** Handle of the address to receive on when the identity owns several. */
  primary?: string
  server?: LnurlServer
  network?: string
  walletPubkey?: string
}): LnurlRail {
  const { enabled, identity, arkadeAddress, boardingAddress, primary, network, walletPubkey } = deps
  useSyncExternalStore(subscribeArkadeLnurlOptIn, getArkadeLnurlOptInVersion, getArkadeLnurlOptInVersion)
  const resolvedServer = deps.server ?? resolveLnurlServer({ network, walletPubkey })
  const serverBaseUrl = resolvedServer?.baseUrl
  const serverDomain = resolvedServer?.domain
  const { t } = useTranslation()
  const facade = useMemo(
    () =>
      enabled && identity && arkadeAddress && serverBaseUrl && serverDomain
        ? lnurlReceiver({
            identity,
            arkadeAddress,
            boardingAddress,
            store: lnurlPaymentSyncStore,
            server: { baseUrl: serverBaseUrl, domain: serverDomain },
          })
        : undefined,
    [enabled, identity, arkadeAddress, boardingAddress, serverBaseUrl, serverDomain],
  )
  const [receiver, setReceiver] = useState<Receiver>()
  const [choices, setChoices] = useState<OnboardingChoice[]>([])
  const [loadedFor, setLoadedFor] = useState<ArkadeLnurl>()
  const [loadFailed, setLoadFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [walletLnurl, setWalletLnurl] = useState<string>()
  const [namedElsewhere, setNamedElsewhere] = useState(false)
  const discovery = useRef<AbortController>()
  const current = useRef(facade)
  const currentTranslation = useRef(t)
  useLayoutEffect(() => {
    current.current = facade
    currentTranslation.current = t
  }, [facade, t])

  useEffect(() => {
    setReceiver(undefined)
    setChoices([])
    setError('')
    setLoadFailed(false)
    setBusy(false)
    setWalletLnurl(undefined)
    setLoadedFor(undefined)
    if (!facade) return
    let stale = false
    // Aborted with this facade, so neither discovery nor a claim started under it binds stale destinations.
    const controller = (discovery.current = new AbortController())
    // The wallet id is derived locally, so the QR need not wait on the server's round trips.
    // ponytail: a payer scanning before registration lands gets "no longer active"; retrying succeeds.
    facade
      .sessionLnurl()
      .then((lnurl) => !stale && setWalletLnurl(lnurl))
      .catch(() => {}) // load() reports the same failure
    const load = async () => {
      const result = await bootstrapReceiver(
        {
          owned: async (opts) => {
            const owned = await facade.owned({ ...opts, handle: primary || undefined })
            if (owned && !stale) setReceiver(owned)
            return owned
          },
          capabilities: facade.capabilities,
          claim: facade.claim,
        },
        { autoClaimNameless: true, refresh: true, signal: controller.signal },
      )
      if (stale) return
      if (result.capabilities) setChoices(onboardingChoices(result.capabilities))
      if (result.kind === 'ready') {
        setReceiver(result.receiver)
        if ('capabilitiesError' in result) {
          setError(lnurlClaimErrorMessage(result.capabilitiesError, currentTranslation.current))
        }
        if (result.claimed) {
          result.receiver.sync().catch((err) => consoleError(err, 'lnurl activity sync after claim failed'))
        }
      }
    }
    load()
      .catch((err) => {
        if (stale) return
        consoleError(err, 'lnurl address lookup failed')
        setError(lnurlClaimErrorMessage(err, currentTranslation.current))
        setLoadFailed(true)
      })
      .finally(() => {
        if (!stale) setLoadedFor(facade)
      })
    return () => {
      stale = true
      controller.abort()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new primary switches below, without a reload
  }, [facade])

  // Switches in place rather than re-bootstrapping, so the screen never falls back to "no address yet".
  useEffect(() => {
    if (!facade || loadedFor !== facade || !primary || !receiver || receiver.handle === primary) return
    let stale = false
    facade
      .owned({ handle: primary })
      .then((next) => !stale && next && setReceiver(next))
      .catch((err) => consoleError(err, 'lnurl primary address switch failed'))
    return () => {
      stale = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when the choice changes, not on every receiver
  }, [facade, loadedFor, primary])

  // A nameless receiver can sit beside a named address (the session one is picked first), so look once.
  useEffect(() => {
    setNamedElsewhere(false)
    if (!facade || !receiver || receiver.lightningAddress) return
    let stale = false
    facade
      .addresses()
      .then((all) => !stale && setNamedElsewhere(all.some((a) => a.status === 'active' && a.lightningAddress)))
      .catch((err) => consoleError(err, 'lnurl address list failed'))
    return () => {
      stale = true
    }
  }, [facade, receiver])

  const run = async (action: () => Promise<Receiver>, syncAfter: boolean) => {
    const owner = facade
    setBusy(true)
    setError('')
    try {
      const next = await action()
      if (current.current !== owner) return
      setReceiver(next)
      // The startup sync listed addresses before this one existed; without this a
      // payment arriving this session stays unattributed until the next start.
      if (syncAfter) next.sync().catch((err) => consoleError(err, 'lnurl activity sync after claim failed'))
      return next
    } catch (err) {
      consoleError(err, 'lnurl claim failed')
      if (current.current === owner) setError(lnurlClaimErrorMessage(err, currentTranslation.current))
    } finally {
      if (current.current === owner) setBusy(false)
    }
  }

  const status: LnurlRail['status'] = !facade
    ? 'off'
    : loadedFor !== facade
      ? 'loading'
      : loadFailed
        ? 'failed'
        : receiver
          ? 'ready'
          : 'onboarding'

  return {
    status,
    receiver,
    lnurl: receiver?.lnurl ?? (status === 'loading' ? walletLnurl : undefined),
    choices,
    busy,
    error,
    ownsName: Boolean(receiver?.lightningAddress) || namedElsewhere,
    claim: async (opts) => {
      if (!facade) return undefined
      const signal = discovery.current?.signal
      const claimed = await run(() => facade.claim(opts, { signal }), true)
      if (claimed) return claimed
      // A claim can register its address and then fail to bind it; a refresh binds whatever was left unbound,
      // and a wallet with no address yet adopts the one it finds, which is the one it just claimed.
      const hadReceiver = Boolean(receiver)
      facade
        .owned({ refresh: true, signal })
        .then((next) => {
          if (!next || hadReceiver || current.current !== facade) return
          setReceiver(next)
          setError('')
        })
        .catch(() => {})
      return undefined
    },
    upgrade: async (opts) => {
      if (receiver) await run(() => receiver.upgrade(opts), false)
    },
    addresses: async () => (facade ? facade.addresses() : []),
  }
}
