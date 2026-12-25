import { arkRail, PaymentRouter, type IWallet, type PaymentRequest, type RouteQuote } from '@arkade-os/sdk'
import { chooseLowestFeePreview, type FeePreviewQuote, type PreviewNetwork } from '@satspath/wasm/wallet'
import { discoverSatspathProfile } from './satspathProfile'
import { fetchAliasRails, isEligibleRailsContext } from './aliasRails'
import { isHostedLightningAlias, type HostedLightningFn } from './hostedLightning'
import {
  canonicalizeSatspathAlias,
  matchesArkOperator,
  parseWholeSats,
  resolveSatspath,
  satspathOperatorOrigin,
  satspathQuoteDeadline,
  validateSatspathBinding,
  walletToSatspathNetwork,
  type SatspathAdapterLike,
  type SatspathErrorCode,
  type SatspathRail,
  type SatspathResolveInput,
  type SatspathVerification,
  type SatspathWalletNetwork,
} from './satspath'
import {
  LIGHTNING_RAIL,
  lnSendRequest,
  ONCHAIN_SWAP_RAIL,
  PRICING_BUDGET_MS,
  WALLET_EXIT_RAIL,
  withinPricingBudget,
} from './sendRouter'

export interface SatspathAutoInput {
  alias: string
  amountSatsText: string
  walletNetwork: string | undefined
  operatorUrl: string | undefined
  operatorSigner?: string
  onchainAllowed: boolean
  offchainAllowed: boolean
  requestInvoice: boolean
  sendMax?: boolean
  maxExitSats?: () => Promise<number>
  availableBalance: number
  ownArkAddress?: string
  wallet: IWallet
  getRouter: () => Promise<PaymentRouter>
  isCurrent: () => boolean
  loadAdapter?: () => Promise<SatspathAdapterLike>
}

export type SatspathAutoResult =
  | { ok: true; verification: SatspathVerification; pendingLnSend?: RouteQuote; comparedRails: SatspathRail[] }
  | { ok: false; code: SatspathErrorCode }

interface ValidatedProfile {
  readonly profileDigest?: string
  readonly identityPin: string
  readonly receiverPin?: string
  readonly expiresAt: number
  readonly loadAdapter?: () => Promise<SatspathAdapterLike>
  readonly requestHostedInvoice?: HostedLightningFn
}

interface PricedCandidate {
  readonly verification: SatspathVerification
  readonly feeMsat: number
  readonly total: number
  readonly expiresAt: number
  readonly pendingLnSend?: RouteQuote
  readonly subRailId: string
}

type Bounded<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly timedOut: boolean }
type ResolveOutcome =
  | { readonly ok: true; readonly verification: SatspathVerification }
  | { readonly ok: false; readonly code: SatspathErrorCode; readonly timedOut?: true }
type CandidateOutcome =
  | { readonly ok: true; readonly candidate: PricedCandidate }
  | { readonly ok: false; readonly code: SatspathErrorCode }

const COMPRESSED_PUBKEY_RE = /^(02|03)[0-9a-f]{64}$/i
const HEX_32_RE = /^[0-9a-f]{64}$/i
const MAX_QUOTE_ATTEMPTS = 4
const AUTO_PRICE_TTL_SEC = 60
const MIN_INVOICE_TTL_SEC = 60
const RAILS_BUDGET_MS = 3_000

const ARK_RAILS = new Set(['ark'])
const ONCHAIN_RAILS = new Set([WALLET_EXIT_RAIL, ONCHAIN_SWAP_RAIL])
const LN_RAILS = new Set([LIGHTNING_RAIL])
const ARK_RETRY_CODES = new Set<SatspathErrorCode>(['resolution_failed', 'verification_failed', 'invalid_operator_pin'])
const ONCHAIN_SKIP_FALLBACK = new Set<SatspathErrorCode>([
  'sdk_unavailable',
  'onchain_not_allowed',
  'unsupported_network',
  'invalid_alias',
  'invalid_amount',
])
const RAIL_ORDER: Record<SatspathRail, number> = { ark: 0, lightning: 1, onchain: 2 }

const nowSec = (): number => Math.floor(Date.now() / 1000)

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

const deriveArkPins = (signer?: string): string[] => {
  if (typeof signer !== 'string') return []
  const normalized = signer.trim().toLowerCase()
  if (COMPRESSED_PUBKEY_RE.test(normalized)) return [normalized]
  // x-only signerPubkey lacks parity; try both compressed forms under SDK pin verification.
  return HEX_32_RE.test(normalized) ? [`02${normalized}`, `03${normalized}`] : []
}

const validateProfile = (raw: unknown, now: number): ValidatedProfile | undefined => {
  if (!isRecord(raw)) return undefined
  const { identityPin, receiverPin, expiresAt, loadAdapter, requestHostedInvoice } = raw
  if (typeof identityPin !== 'string' || !COMPRESSED_PUBKEY_RE.test(identityPin.trim())) return undefined
  if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= now) return undefined
  if (
    receiverPin !== undefined &&
    (typeof receiverPin !== 'string' || !COMPRESSED_PUBKEY_RE.test(receiverPin.trim()))
  ) {
    return undefined
  }
  if (loadAdapter !== undefined && typeof loadAdapter !== 'function') return undefined
  if (requestHostedInvoice !== undefined && typeof requestHostedInvoice !== 'function') return undefined
  return {
    identityPin: identityPin.trim().toLowerCase(),
    ...(typeof raw.profileDigest === 'string' ? { profileDigest: raw.profileDigest } : {}),
    ...(typeof receiverPin === 'string' ? { receiverPin: receiverPin.trim().toLowerCase() } : {}),
    expiresAt,
    ...(typeof loadAdapter === 'function' ? { loadAdapter: loadAdapter as () => Promise<SatspathAdapterLike> } : {}),
    ...(receiverPin === undefined && typeof requestHostedInvoice === 'function'
      ? { requestHostedInvoice: requestHostedInvoice as HostedLightningFn }
      : {}),
  }
}

const clipExpiry = (expiresAt: number | null, cap: number, now: number): number | null => {
  if (!Number.isSafeInteger(cap) || (expiresAt !== null && !Number.isSafeInteger(expiresAt))) return null
  const clipped = expiresAt === null ? cap : Math.min(expiresAt, cap)
  return Number.isSafeInteger(clipped) && clipped > now ? clipped : null
}

const arkOperatorOk = (verification: SatspathVerification, input: SatspathAutoInput): boolean =>
  Boolean(
    input.ownArkAddress &&
      verification.operatorPin &&
      matchesArkOperator(input.ownArkAddress, verification.operatorPin, verification.network),
  )

const bindingCtx = (verification: SatspathVerification, input: SatspathAutoInput, pendingLnSend?: RouteQuote) => ({
  ...(verification.rail === 'onchain'
    ? { address: verification.address }
    : verification.rail === 'ark'
      ? { arkAddress: verification.address }
      : { invoice: verification.address, ...(pendingLnSend ? { pendingLnSend } : {}) }),
  satoshis: verification.amountSats,
  network: input.walletNetwork,
  operatorUrl: input.operatorUrl ?? '',
  operatorSigner: input.operatorSigner,
  onchainAllowed: input.onchainAllowed,
  offchainAllowed: input.offchainAllowed,
})

const commonResolveFields = (input: SatspathAutoInput) => ({
  walletNetwork: input.walletNetwork,
  operatorUrl: input.operatorUrl,
  onchainAllowed: input.onchainAllowed,
  offchainAllowed: input.offchainAllowed,
})

const runBounded = async <T>(
  isCurrent: () => boolean,
  work: (isActive: () => boolean) => Promise<T>,
  budgetMs = PRICING_BUDGET_MS,
): Promise<Bounded<T>> => {
  if (!isCurrent()) return { ok: false, timedOut: false }
  let timedOut = false
  const isActive = () => !timedOut && isCurrent()
  const guarded = Promise.resolve()
    .then(() => {
      if (!isActive()) throw new Error('cancelled')
      return work(isActive)
    })
    .then(
      (value) => ({ ok: true as const, value }),
      () => ({ ok: false as const, timedOut: false }),
    )
  const result = await withinPricingBudget(guarded, budgetMs)
  if (result === undefined) {
    timedOut = true
    return { ok: false, timedOut: true }
  }
  return result
}

const resolveBounded = async (
  input: SatspathAutoInput,
  req: SatspathResolveInput,
  loadAdapterOverride?: () => Promise<SatspathAdapterLike>,
  budgetMs = PRICING_BUDGET_MS,
): Promise<ResolveOutcome> => {
  // Let resolveSatspath read fresh completion time rather than pinning a pre-await timestamp.
  // A cold Ark lookup verifies DNSSEC and then fetches the operator pin.
  // Keep the shorter pricing deadline for quotes and all other rails.
  const res = await runBounded(
    input.isCurrent,
    (isActive) => resolveSatspath({ ...req, isCurrent: isActive }, loadAdapterOverride ?? input.loadAdapter),
    budgetMs,
  )
  if (!input.isCurrent()) return { ok: false, code: 'resolution_failed' }
  if (!res.ok) return { ok: false, code: 'resolution_failed', ...(res.timedOut ? { timedOut: true as const } : {}) }
  return res.value
}

const compareCandidates = (a: PricedCandidate, b: PricedCandidate): number =>
  a.feeMsat - b.feeMsat ||
  RAIL_ORDER[a.verification.rail] - RAIL_ORDER[b.verification.rail] ||
  b.expiresAt - a.expiresAt ||
  Number(b.subRailId === WALLET_EXIT_RAIL) - Number(a.subRailId === WALLET_EXIT_RAIL)

const pickError = (codes: SatspathErrorCode[]): SatspathErrorCode => {
  if (codes.length === 0) return 'resolution_failed'
  if (codes.includes('insufficient_funds')) return 'insufficient_funds'
  if (codes.every((code) => code === codes[0])) return codes[0]
  return codes.includes('resolution_failed') ? 'resolution_failed' : codes[0]
}

const buildCandidate = (
  verification: SatspathVerification,
  quote: RouteQuote,
  expectedRailId: string,
  requireZeroFee: boolean,
  input: SatspathAutoInput,
): CandidateOutcome => {
  const quoteNow = nowSec()
  if (!isRecord(quote) || quote.railId !== expectedRailId || typeof quote.send !== 'function' || quote.assets) {
    return { ok: false, code: 'invalid_quote' }
  }
  const { amount, fee, total } = quote
  if (amount !== verification.amountSats) return { ok: false, code: 'amount_mismatch' }
  if (!Number.isSafeInteger(fee) || fee < 0 || !Number.isSafeInteger(total) || total !== amount + fee) {
    return { ok: false, code: 'invalid_quote' }
  }
  if (requireZeroFee && (fee !== 0 || total !== verification.amountSats)) return { ok: false, code: 'invalid_quote' }
  const feeMsat = fee * 1000
  if (!Number.isSafeInteger(feeMsat) || feeMsat < 0) return { ok: false, code: 'invalid_quote' }

  const deadline = satspathQuoteDeadline(quote)
  if (deadline !== undefined && (!Number.isSafeInteger(deadline) || deadline <= quoteNow)) {
    return { ok: false, code: 'invalid_quote' }
  }
  if (!Number.isSafeInteger(input.availableBalance) || (!input.sendMax && input.availableBalance < total)) {
    return { ok: false, code: 'insufficient_funds' }
  }

  const priceCap =
    deadline === undefined ? quoteNow + AUTO_PRICE_TTL_SEC : Math.min(quoteNow + AUTO_PRICE_TTL_SEC, deadline)
  const expiresAt = clipExpiry(verification.expiresAt, priceCap, quoteNow)
  if (expiresAt === null) return { ok: false, code: 'expired_proof' }

  const pendingLnSend = verification.rail === 'lightning' ? quote : undefined
  const finalVerification: SatspathVerification = Object.freeze({
    ...verification,
    expiresAt,
    autoFeeSats: fee,
    ...(verification.rail === 'onchain' ? { autoOnchainRailId: expectedRailId } : {}),
  })
  if (finalVerification.rail === 'ark' && !arkOperatorOk(finalVerification, input)) {
    return { ok: false, code: 'invalid_operator_pin' }
  }
  const bindingError = validateSatspathBinding(
    finalVerification,
    bindingCtx(finalVerification, input, pendingLnSend),
    quoteNow,
  )
  if (bindingError) return { ok: false, code: bindingError }

  return {
    ok: true,
    candidate: {
      verification: finalVerification,
      feeMsat,
      total,
      expiresAt,
      ...(pendingLnSend ? { pendingLnSend } : {}),
      subRailId: expectedRailId,
    },
  }
}

const priceOptions = async ({
  input,
  verification,
  getRouter,
  request,
  allowedRailIds,
  requireZeroFee = false,
  requireSingle = false,
}: {
  input: SatspathAutoInput
  verification: SatspathVerification
  getRouter: () => Promise<Bounded<PaymentRouter>>
  request: PaymentRequest
  allowedRailIds: Set<string>
  requireZeroFee?: boolean
  requireSingle?: boolean
}): Promise<CandidateOutcome> => {
  if (!input.isCurrent()) return { ok: false, code: 'resolution_failed' }
  if (verification.rail === 'ark' && !arkOperatorOk(verification, input)) {
    return { ok: false, code: 'invalid_operator_pin' }
  }
  const preError = validateSatspathBinding(verification, bindingCtx(verification, input), nowSec())
  if (preError) return { ok: false, code: preError }

  const router = await getRouter()
  if (!input.isCurrent() || !router.ok) return { ok: false, code: 'resolution_failed' }

  const options = await runBounded(input.isCurrent, () => router.value.options(request))
  if (!input.isCurrent() || !options.ok || !Array.isArray(options.value)) {
    return { ok: false, code: 'resolution_failed' }
  }
  const eligible = options.value.filter((o) => o && allowedRailIds.has(o.railId) && typeof o.quote === 'function')
  if (eligible.length === 0 || (requireSingle && eligible.length !== 1)) {
    return { ok: false, code: 'resolution_failed' }
  }

  const outcomes = await Promise.all(
    eligible.map(async (option): Promise<CandidateOutcome> => {
      try {
        const quoted = await runBounded(input.isCurrent, () => option.quote())
        if (!input.isCurrent()) return { ok: false, code: 'resolution_failed' }
        if (!quoted.ok) return { ok: false, code: quoted.timedOut ? 'resolution_failed' : 'invalid_quote' }
        return buildCandidate(verification, quoted.value, option.railId, requireZeroFee, input)
      } catch {
        return { ok: false, code: 'invalid_quote' }
      }
    }),
  )
  if (!input.isCurrent()) return { ok: false, code: 'resolution_failed' }

  const valid: PricedCandidate[] = []
  const errors: SatspathErrorCode[] = []
  for (const outcome of outcomes) {
    if (outcome.ok) valid.push(outcome.candidate)
    else errors.push(outcome.code)
  }
  if (valid.length === 0) return { ok: false, code: pickError(errors) }
  valid.sort(compareCandidates)
  return { ok: true, candidate: valid[0] }
}

const resolveArk = async (
  input: SatspathAutoInput,
  alias: string,
  amountSatsText: string,
  pins: string[],
): Promise<ResolveOutcome> => {
  const arkNetwork = input.walletNetwork as SatspathWalletNetwork
  if (!input.ownArkAddress || !matchesArkOperator(input.ownArkAddress, pins[0], arkNetwork)) {
    return { ok: false, code: 'invalid_operator_pin' }
  }
  let last: ResolveOutcome = { ok: false, code: 'resolution_failed' }
  const deadline = performance.now() + 20_000
  for (const operatorPin of pins) {
    const remaining = deadline - performance.now()
    if (remaining <= 0) return { ok: false, code: 'resolution_failed', timedOut: true }
    if (!input.isCurrent()) return { ok: false, code: 'resolution_failed' }
    last = await resolveBounded(
      input,
      {
        rail: 'ark',
        alias,
        amountSatsText,
        operatorPin,
        operatorSigner: input.operatorSigner,
        ...commonResolveFields(input),
      },
      undefined,
      remaining,
    )
    if (last.ok || last.timedOut || !ARK_RETRY_CODES.has(last.code)) return last
  }
  return last
}

const resolveOnchain = async (
  input: SatspathAutoInput,
  alias: string,
  amountSatsText: string,
  getProfile: () => Promise<ValidatedProfile | undefined>,
): Promise<ResolveOutcome> => {
  const base = { rail: 'onchain' as const, alias, amountSatsText, ...commonResolveFields(input) }
  const dns = await resolveBounded(input, base)
  if (dns.ok || dns.timedOut || ONCHAIN_SKIP_FALLBACK.has(dns.code) || !input.isCurrent()) return dns

  const profile = await getProfile()
  if (!input.isCurrent()) return { ok: false, code: 'resolution_failed' }
  if (!profile) return dns
  if (profile.expiresAt <= nowSec()) return { ok: false, code: 'expired_proof' }

  const signed = await resolveBounded(input, { ...base, identityPin: profile.identityPin }, profile.loadAdapter)
  if (!signed.ok) return signed
  const expiresAt = clipExpiry(signed.verification.expiresAt, profile.expiresAt, nowSec())
  return expiresAt === null
    ? { ok: false, code: 'expired_proof' }
    : {
        ok: true,
        verification: Object.freeze({ ...signed.verification, expiresAt, profileDigest: profile.profileDigest }),
      }
}

const resolveLightning = async (
  input: SatspathAutoInput,
  alias: string,
  amountSatsText: string,
  getProfile: () => Promise<ValidatedProfile | undefined>,
): Promise<ResolveOutcome> => {
  const profile = await getProfile()
  if (!input.isCurrent() || !profile) return { ok: false, code: 'resolution_failed' }
  if (!profile.receiverPin && !profile.requestHostedInvoice) return { ok: false, code: 'invalid_receiver_pin' }
  if (profile.expiresAt - nowSec() < MIN_INVOICE_TTL_SEC) return { ok: false, code: 'expired_proof' }

  if (!profile.receiverPin) {
    if (
      !profile.requestHostedInvoice ||
      input.walletNetwork !== 'bitcoin' ||
      input.requestInvoice !== true ||
      !isHostedLightningAlias(alias)
    ) {
      return { ok: false, code: 'invalid_receiver_pin' }
    }
    const amountSats = parseWholeSats(amountSatsText)
    if (amountSats === null) return { ok: false, code: 'invalid_amount' }
    const controller = new AbortController()
    const bounded = await runBounded(input.isCurrent, (isActive) =>
      profile.requestHostedInvoice!({
        amountSats,
        walletNetwork: input.walletNetwork,
        operatorUrl: input.operatorUrl,
        requestInvoice: input.requestInvoice,
        isActive,
        signal: controller.signal,
      }),
    )
    if (!bounded.ok && bounded.timedOut) controller.abort()
    if (!input.isCurrent()) return { ok: false, code: 'resolution_failed' }
    if (!bounded.ok) {
      return { ok: false, code: 'resolution_failed', ...(bounded.timedOut ? { timedOut: true as const } : {}) }
    }
    if (!bounded.value.ok) return bounded.value
    const afterNow = nowSec()
    const expiresAt = clipExpiry(bounded.value.verification.expiresAt, profile.expiresAt, afterNow)
    if (expiresAt === null || expiresAt - afterNow < MIN_INVOICE_TTL_SEC) {
      return { ok: false, code: 'expired_proof' }
    }
    return {
      ok: true,
      verification: Object.freeze({ ...bounded.value.verification, expiresAt, profileDigest: profile.profileDigest }),
    }
  }

  const resolved = await resolveBounded(
    input,
    {
      rail: 'lightning',
      alias,
      amountSatsText,
      identityPin: profile.identityPin,
      receiverPin: profile.receiverPin,
      requestInvoice: true,
      ...commonResolveFields(input),
    },
    profile.loadAdapter,
  )
  if (!resolved.ok) return resolved
  const expiresAt = clipExpiry(resolved.verification.expiresAt, profile.expiresAt, nowSec())
  return expiresAt === null
    ? { ok: false, code: 'expired_proof' }
    : {
        ok: true,
        verification: Object.freeze({ ...resolved.verification, expiresAt, profileDigest: profile.profileDigest }),
      }
}

const selectSatspathRouteOnce = async (
  input: SatspathAutoInput,
): Promise<SatspathAutoResult | { retryAmount: number }> => {
  if (!input.isCurrent()) return { ok: false, code: 'resolution_failed' }
  const alias = canonicalizeSatspathAlias(input.alias)
  if (!alias) return { ok: false, code: 'invalid_alias' }
  const amountSats = parseWholeSats(input.amountSatsText)
  if (amountSats === null) return { ok: false, code: 'invalid_amount' }

  const onchainNet = walletToSatspathNetwork(input.walletNetwork, 'onchain')
  const lnNet = walletToSatspathNetwork(input.walletNetwork, 'lightning')
  const arkNet = walletToSatspathNetwork(input.walletNetwork, 'ark')
  const previewNetwork: PreviewNetwork | null = onchainNet ?? arkNet ?? lnNet
  if (!previewNetwork) return { ok: false, code: 'unsupported_network' }

  const arkOrigin = satspathOperatorOrigin(input.operatorUrl)
  const arkPins = deriveArkPins(input.operatorSigner)
  let onchainOk = Boolean(onchainNet) && input.onchainAllowed
  let lnOk = Boolean(lnNet) && input.offchainAllowed && input.requestInvoice === true
  let arkOk = Boolean(arkNet) && input.offchainAllowed && Boolean(arkOrigin) && arkPins.length > 0

  const pickNoRouteCode = (arkEligible: boolean, lnEligible: boolean, onchainEligible: boolean): SatspathErrorCode => {
    if (!input.onchainAllowed && !input.offchainAllowed) {
      return onchainEligible ? 'onchain_not_allowed' : 'offchain_not_allowed'
    }
    if (onchainEligible && !input.onchainAllowed && !arkEligible && !lnEligible) return 'onchain_not_allowed'
    if ((arkEligible || lnEligible) && !input.offchainAllowed && !onchainEligible) return 'offchain_not_allowed'
    if (arkEligible && input.offchainAllowed && !arkOrigin) return 'invalid_operator_origin'
    if (arkEligible && input.offchainAllowed && arkPins.length === 0) return 'invalid_operator_pin'
    if (lnEligible && input.offchainAllowed && !input.requestInvoice) return 'invoice_consent_required'
    return 'resolution_failed'
  }

  if (!onchainOk && !lnOk && !arkOk) {
    return { ok: false, code: pickNoRouteCode(Boolean(arkNet), Boolean(lnNet), Boolean(onchainNet)) }
  }

  if (!Number.isSafeInteger(input.availableBalance) || input.availableBalance < amountSats) {
    return { ok: false, code: 'insufficient_funds' }
  }

  // Authoritative registry veto before DNS/WASM/invoice tasks; never authorizes a route.
  const loc = typeof window !== 'undefined' ? window.location : undefined
  if (isHostedLightningAlias(alias) && isEligibleRailsContext(input.walletNetwork, loc)) {
    const controller = new AbortController()
    const bounded = await runBounded(
      input.isCurrent,
      () => fetchAliasRails(alias, { network: input.walletNetwork, signal: controller.signal }),
      RAILS_BUDGET_MS,
    )
    if (!input.isCurrent() || !bounded.ok) {
      controller.abort()
      return { ok: false, code: 'resolution_failed' }
    }
    if (!bounded.value.ok) {
      if (bounded.value.code !== 'not_eligible') return { ok: false, code: 'resolution_failed' }
    } else {
      const { pending, rails } = bounded.value.state
      if (pending) return { ok: false, code: 'resolution_failed' }
      arkOk = arkOk && rails.ark
      lnOk = lnOk && rails.lightning
      onchainOk = onchainOk && rails.onchain
      if (!onchainOk && !lnOk && !arkOk) {
        return {
          ok: false,
          code: pickNoRouteCode(
            Boolean(arkNet) && rails.ark,
            Boolean(lnNet) && rails.lightning,
            Boolean(onchainNet) && rails.onchain,
          ),
        }
      }
    }
  }

  const amountSatsText = String(amountSats)
  let profilePromise: Promise<ValidatedProfile | undefined> | undefined
  let routerPromise: Promise<Bounded<PaymentRouter>> | undefined

  const getProfile = () => {
    if (!input.isCurrent()) return Promise.resolve(undefined)
    profilePromise ??= runBounded(input.isCurrent, async (isActive) =>
      validateProfile(await discoverSatspathProfile(alias, amountSats, isActive), nowSec()),
    ).then((res) => (res.ok ? res.value : undefined))
    return profilePromise
  }
  const getSharedRouter = () => {
    if (!input.isCurrent()) return Promise.resolve<Bounded<PaymentRouter>>({ ok: false, timedOut: false })
    routerPromise ??= runBounded(input.isCurrent, () => input.getRouter())
    return routerPromise
  }
  const getArkRouter = (): Promise<Bounded<PaymentRouter>> =>
    runBounded(input.isCurrent, async () => new PaymentRouter({ wallet: input.wallet, prefs: {} }).use(arkRail()))

  const runRail = async (
    resolve: () => Promise<ResolveOutcome>,
    getRouter: () => Promise<Bounded<PaymentRouter>>,
    allowedRailIds: Set<string>,
    buildRequest: (v: SatspathVerification) => PaymentRequest,
    opts?: { requireZeroFee?: boolean; requireSingle?: boolean },
  ): Promise<CandidateOutcome> => {
    try {
      const resolved = await resolve()
      if (!resolved.ok) return { ok: false, code: resolved.code }
      return await priceOptions({
        input,
        verification: resolved.verification,
        getRouter,
        request: buildRequest(resolved.verification),
        allowedRailIds,
        ...opts,
      })
    } catch {
      return { ok: false, code: 'resolution_failed' }
    }
  }

  const tasks: Promise<CandidateOutcome>[] = []
  if (arkOk) {
    tasks.push(
      runRail(
        () => resolveArk(input, alias, amountSatsText, arkPins),
        getArkRouter,
        ARK_RAILS,
        (v) => ({ raw: v.address, amount: v.amountSats }),
        { requireZeroFee: true, requireSingle: true },
      ),
    )
  }
  if (lnOk) {
    tasks.push(
      runRail(
        () => resolveLightning(input, alias, amountSatsText, getProfile),
        getSharedRouter,
        LN_RAILS,
        (v) => lnSendRequest(v.address, v.amountSats),
      ),
    )
  }
  let onchainResolved = false
  if (onchainOk) {
    tasks.push(
      runRail(
        async () => {
          const result = await resolveOnchain(input, alias, amountSatsText, getProfile)
          onchainResolved = result.ok
          return result
        },
        getSharedRouter,
        ONCHAIN_RAILS,
        (v) => ({ raw: v.address, amount: v.amountSats }),
      ),
    )
  }

  const outcomes = await Promise.all(tasks)
  if (!input.isCurrent()) return { ok: false, code: 'resolution_failed' }

  const candidates: PricedCandidate[] = []
  const failureCodes: SatspathErrorCode[] = []
  for (const outcome of outcomes) {
    if (outcome.ok) candidates.push(outcome.candidate)
    else failureCodes.push(outcome.code)
  }
  // The wallet exit planner refuses a gross quote when the balance cannot also pay
  // the fees. Its capacity is only a retry hint. Re-resolve and quote the exact payout.
  if (
    input.sendMax &&
    input.maxExitSats &&
    onchainResolved &&
    amountSats === input.availableBalance &&
    !candidates.some((c) => c.feeMsat === 0 || c.subRailId === WALLET_EXIT_RAIL)
  ) {
    const capacity = await runBounded(input.isCurrent, input.maxExitSats)
    if (!input.isCurrent()) return { ok: false, code: 'resolution_failed' }
    if (
      capacity.ok &&
      Number.isSafeInteger(capacity.value) &&
      capacity.value > 0 &&
      capacity.value < amountSats &&
      candidates.every((c) => c.feeMsat > (amountSats - capacity.value) * 1000)
    ) {
      return { retryAmount: capacity.value }
    }
  }
  if (candidates.length === 0) return { ok: false, code: pickError(failureCodes) }

  // Pre-sort so chooseLowestFeePreview's stable sort breaks exact fee ties deterministically.
  candidates.sort(compareCandidates)
  let preview
  try {
    preview = chooseLowestFeePreview({
      amountSats,
      recipient: alias,
      network: previewNetwork,
      nowSec: nowSec(),
      quotes: candidates.map(
        ({ verification, expiresAt, feeMsat }): FeePreviewQuote => ({
          rail: verification.rail,
          network: previewNetwork,
          recipient: alias,
          amountSats,
          senderSupported: true,
          recipientSupported: true,
          ownershipCurrent: true,
          expiresAt,
          feeMsat,
        }),
      ),
    })
  } catch {
    return { ok: false, code: 'resolution_failed' }
  }

  if (!input.isCurrent()) return { ok: false, code: 'resolution_failed' }
  if (
    preview.status !== 'preview' ||
    preview.canPay !== false ||
    preview.selected === null ||
    preview.network !== previewNetwork ||
    preview.recipient !== alias ||
    preview.amountSats !== amountSats
  ) {
    return {
      ok: false,
      code: preview.status === 'no_route' && failureCodes.length === 0 ? 'expired_proof' : pickError(failureCodes),
    }
  }

  const { rail, feeMsat, expiresAt } = preview.selected
  const winner = candidates.find(
    (c) => c.verification.rail === rail && c.feeMsat === feeMsat && c.expiresAt === expiresAt,
  )
  if (!winner) return { ok: false, code: 'verification_failed' }

  const commitNow = nowSec()
  if (winner.expiresAt <= commitNow) return { ok: false, code: 'expired_proof' }
  if (!Number.isSafeInteger(input.availableBalance) || (!input.sendMax && input.availableBalance < winner.total)) {
    return { ok: false, code: 'insufficient_funds' }
  }
  if (winner.verification.rail === 'ark' && !arkOperatorOk(winner.verification, input)) {
    return { ok: false, code: 'invalid_operator_pin' }
  }
  const finalError = validateSatspathBinding(
    winner.verification,
    bindingCtx(winner.verification, input, winner.pendingLnSend),
    commitNow,
  )
  if (finalError) return { ok: false, code: finalError }

  // A Max probe prices the fee only. Never expose a route until the verified total matches the budget.
  if (input.sendMax && winner.total !== input.availableBalance) {
    const fee = winner.verification.autoFeeSats
    if (fee === undefined || fee === 0) return { ok: false, code: 'invalid_quote' }
    const retryAmount = input.availableBalance - fee
    return retryAmount > 0 ? { retryAmount } : { ok: false, code: 'insufficient_funds' }
  }

  return {
    ok: true,
    verification: winner.verification,
    ...(winner.pendingLnSend ? { pendingLnSend: winner.pendingLnSend } : {}),
    comparedRails: preview.candidates.map((c) => c.rail),
  }
}

export const selectSatspathRoute = async (input: SatspathAutoInput): Promise<SatspathAutoResult> => {
  if (input.sendMax) {
    if (!Number.isSafeInteger(input.availableBalance) || input.availableBalance <= 0) {
      return { ok: false, code: 'insufficient_funds' }
    }
    if (parseWholeSats(input.amountSatsText) !== input.availableBalance) return { ok: false, code: 'invalid_amount' }
  }

  let request = input
  const seen = new Set<string>()
  for (let attempt = 0; attempt < MAX_QUOTE_ATTEMPTS; attempt++) {
    seen.add(request.amountSatsText)
    const result = await selectSatspathRouteOnce(request)
    if (!input.isCurrent()) return { ok: false, code: 'resolution_failed' }
    if (!('retryAmount' in result)) return result

    // Re-resolve every rail for the net amount, including a fresh amount-bound Lightning invoice.
    const next = String(result.retryAmount)
    if (seen.has(next)) break
    request = { ...input, amountSatsText: next }
  }
  return { ok: false, code: 'invalid_quote' }
}
