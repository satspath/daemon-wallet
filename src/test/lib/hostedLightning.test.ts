import { secp256k1 } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { hex } from '@scure/base'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createHostedLightningRequester,
  HOSTED_INVOICE_ENDPOINT,
  hostedInvoiceSigningHash,
  isHostedLightningAlias,
  isHostedLightningProfile,
} from '../../lib/hostedLightning'
import { buildTestBolt11 } from '../fixtures/hostedInvoice'

const NOW = 1_750_000_000
const ALIAS = 'alice@daemon.satspath.com'
const AMOUNT_SATS = 2_500
const HRP = 'lnbc25u'
const PROFILE_HASH = 'ab'.repeat(32)
const NONCE = '0123456789abcdef0123456789abcdef'
const OPERATOR_URL = 'https://arkade.computer'
const HASH_A = sha256(new TextEncoder().encode('hosted-test-invoice-a'))
const HASH_B = sha256(new TextEncoder().encode('hosted-test-invoice-b'))

type ReqBody = { alias: string; profileHash: string; amountSats: number; challenge: string }

const randomKeypair = () => {
  const sk = secp256k1.utils.randomSecretKey()
  return { sk, pk: hex.encode(secp256k1.getPublicKey(sk, true)) }
}

const makeProfile = (
  identityPk: string,
  overrides: Record<string, unknown> = {},
  methodOverrides: Record<string, unknown> = {},
) => ({
  alias: ALIAS,
  identity_pubkey: identityPk,
  methods: [
    {
      bolt12: null,
      label: 'Arkade LNURL v1',
      lightning_address: ALIAS,
      lnurl: null,
      receiver_pubkey: null,
      type: 'Lightning',
      ...methodOverrides,
    },
  ],
  nonce: NONCE,
  pqc_required: false,
  revoked: false,
  sequence: 1,
  updated_at: NOW,
  ...overrides,
})

const signResponse = (
  body: ReqBody,
  opts: { invoice: string; receiverPin: string; expiresAt?: number; signerSk: Uint8Array },
) => {
  const expiresAt = opts.expiresAt ?? NOW + 120
  const hash = hostedInvoiceSigningHash({
    alias: body.alias,
    profileHash: body.profileHash,
    amountSats: body.amountSats,
    challenge: body.challenge,
    invoice: opts.invoice,
    receiverPin: opts.receiverPin,
    expiresAt,
  })
  const signature = hex.encode(secp256k1.sign(hash, opts.signerSk, { prehash: false, format: 'compact', lowS: true }))
  return { invoice: opts.invoice, receiverPin: opts.receiverPin, expiresAt, signature }
}

const parseBody = (init?: RequestInit): ReqBody => JSON.parse(String(init?.body)) as ReqBody

const jsonResponse = (data: unknown, init: ResponseInit = {}): Response =>
  new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    ...init,
  })

describe('hostedLightning', () => {
  const identity = randomKeypair()
  const other = randomKeypair()
  const payee = randomKeypair()
  const invoiceA = buildTestBolt11({
    hrp: HRP,
    timestamp: NOW,
    expiry: 300,
    secretKey: payee.sk,
    includePayee: true,
    paymentHash: HASH_A,
  })
  const invoiceB = buildTestBolt11({
    hrp: HRP,
    timestamp: NOW,
    expiry: 300,
    secretKey: payee.sk,
    includePayee: true,
    paymentHash: HASH_B,
  })
  const shortInvoice = buildTestBolt11({
    hrp: HRP,
    timestamp: NOW,
    expiry: 80,
    secretKey: payee.sk,
    includePayee: true,
    paymentHash: HASH_A,
  })
  const wrongAmountInvoice = buildTestBolt11({
    hrp: 'lnbc21u',
    timestamp: NOW,
    expiry: 300,
    secretKey: payee.sk,
    includePayee: true,
    paymentHash: HASH_A,
  })
  const spyOnFetch = () => vi.spyOn(globalThis, 'fetch')
  let fetchSpy: ReturnType<typeof spyOnFetch>

  const requester = (expiresAt = NOW + 300) =>
    createHostedLightningRequester({ alias: ALIAS, profileHash: PROFILE_HASH, identityPin: identity.pk, expiresAt })
  const call = (overrides: Record<string, unknown> = {}, expiresAt = NOW + 300) =>
    requester(expiresAt)({
      amountSats: AMOUNT_SATS,
      walletNetwork: 'bitcoin',
      operatorUrl: OPERATOR_URL,
      requestInvoice: true,
      ...overrides,
    })

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW * 1000)
    fetchSpy = spyOnFetch()
  })

  afterEach(() => {
    fetchSpy.mockRestore()
    vi.useRealTimers()
  })

  it('matches only eligible hosted aliases and rejects legacy special names', () => {
    expect.soft(isHostedLightningAlias('alice@daemon.satspath.com')).toBe(true)
    expect.soft(isHostedLightningAlias('alice@satspath.com')).toBe(true)
    expect.soft(isHostedLightningAlias('a1-b2@satspath.com')).toBe(true)
    for (const bad of [
      'Alice@daemon.satspath.com',
      'chello@daemon.satspath.com',
      'chello@satspath.com',
      'mutinynet-ark@satspath.com',
      'mutinynet-ark@daemon.satspath.com',
      'signet-onchain@satspath.com',
      'signet-onchain@daemon.satspath.com',
      'alice@btc.daemon.satspath.com',
      'alice@example.com',
      '-alice@satspath.com',
      'alice-@satspath.com',
    ]) {
      expect(isHostedLightningAlias(bad), bad).toBe(false)
    }
  })

  it('enforces the exact hosted signed-profile shape and freshness', () => {
    expect(isHostedLightningProfile(makeProfile(identity.pk), ALIAS, NOW)).toBe(true)
    expect(isHostedLightningProfile(makeProfile(identity.pk, { updated_at: NOW + 60 }), ALIAS, NOW)).toBe(true)
    for (const bad of [
      makeProfile(identity.pk, { expires_at: NOW + 300 }),
      makeProfile(identity.pk, { extra: true }),
      makeProfile(identity.pk, { alias: 'bob@daemon.satspath.com' }),
      makeProfile(identity.pk, { identity_pubkey: identity.pk.toUpperCase() }),
      makeProfile(identity.pk, { nonce: NONCE.toUpperCase() }),
      makeProfile(identity.pk, { nonce: 'ab'.repeat(15) }),
      makeProfile(identity.pk, { pqc_required: true }),
      makeProfile(identity.pk, { revoked: true }),
      makeProfile(identity.pk, { sequence: 0 }),
      makeProfile(identity.pk, { updated_at: NOW + 61 }),
      makeProfile(identity.pk, { updated_at: 0 }),
      makeProfile(identity.pk, { methods: [] }),
      makeProfile(identity.pk, {}, { label: 'Other' }),
      makeProfile(identity.pk, {}, { lightning_address: 'bob@daemon.satspath.com' }),
      makeProfile(identity.pk, {}, { lightning_address: 'alice@blink.sv' }),
      makeProfile(identity.pk, {}, { lnurl: 'lnurl1abc' }),
      makeProfile(identity.pk, {}, { bolt12: 'lno1abc' }),
      makeProfile(identity.pk, {}, { receiver_pubkey: payee.pk }),
      makeProfile(identity.pk, {}, { type: 'Onchain' }),
      makeProfile(identity.pk, {}, { extra: null }),
    ]) {
      expect(isHostedLightningProfile(bad, ALIAS, NOW)).toBe(false)
    }

    for (const blinkAddr of ['alice@blink.sv', 'a.b_c+d-e@blink.sv', '_@blink.sv']) {
      expect(
        isHostedLightningProfile(
          makeProfile(identity.pk, {}, { label: 'Blink LNURL v1', lightning_address: blinkAddr }),
          ALIAS,
          NOW,
        ),
        blinkAddr,
      ).toBe(true)
    }

    for (const badBlink of [
      ALIAS,
      'alice@example.com',
      'alice@sub.blink.sv',
      'alice@blink.sv.evil.com',
      'alice@BLINK.SV',
      'Alice@blink.sv',
      ' alice@blink.sv',
      'alice@blink.sv ',
      '@blink.sv',
      '.@blink.sv',
      '..@blink.sv',
      'a@b@blink.sv',
      'a'.repeat(65) + '@blink.sv',
      null,
    ]) {
      expect(
        isHostedLightningProfile(
          makeProfile(identity.pk, {}, { label: 'Blink LNURL v1', lightning_address: badBlink }),
          ALIAS,
          NOW,
        ),
        String(badBlink),
      ).toBe(false)
    }
  })

  it('fetches, verifies signature and real BOLT11 terms, and returns a signed_profile verification', async () => {
    let seenUrl = ''
    let seenInit: RequestInit = {}
    let seenBody: ReqBody | undefined
    fetchSpy.mockImplementationOnce(async (input, init) => {
      seenUrl = String(input)
      seenInit = init ?? {}
      seenBody = parseBody(init)
      return jsonResponse(
        signResponse(seenBody, { invoice: invoiceA.invoice, receiverPin: invoiceA.receiverPin, signerSk: identity.sk }),
      )
    })

    const result = await call({}, NOW + 90)
    expect(seenUrl).toBe(HOSTED_INVOICE_ENDPOINT)
    expect(seenInit).toMatchObject({
      method: 'POST',
      mode: 'same-origin',
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'origin',
      cache: 'no-store',
    })
    expect(seenBody).toMatchObject({ alias: ALIAS, profileHash: PROFILE_HASH, amountSats: AMOUNT_SATS })
    expect(seenBody?.challenge).toMatch(/^[0-9a-f]{64}$/)
    expect(result).toEqual({
      ok: true,
      verification: {
        rail: 'lightning',
        receiverPin: invoiceA.receiverPin,
        alias: ALIAS,
        displayAlias: ALIAS,
        address: invoiceA.invoice,
        amountSats: AMOUNT_SATS,
        network: 'bitcoin',
        proofSource: 'signed_profile',
        proofSubject: identity.pk,
        expiresAt: NOW + 90,
        verifiedAt: NOW,
        operatorUrl: OPERATOR_URL,
      },
    })
  })

  it('refuses to call fetch on invalid pre-flight state', async () => {
    const aborted = new AbortController()
    aborted.abort()
    const cases: [string, Record<string, unknown>, number, string][] = [
      ['no consent', { requestInvoice: false }, NOW + 300, 'invoice_consent_required'],
      ['signet', { walletNetwork: 'signet' }, NOW + 300, 'unsupported_network'],
      ['regtest', { walletNetwork: 'regtest' }, NOW + 300, 'unsupported_network'],
      ['zero amount', { amountSats: 0 }, NOW + 300, 'invalid_amount'],
      ['inactive', { isActive: () => false }, NOW + 300, 'resolution_failed'],
      ['aborted', { signal: aborted.signal }, NOW + 300, 'resolution_failed'],
      ['stale profile', {}, NOW + 59, 'expired_proof'],
    ]
    for (const [label, overrides, expiresAt, code] of cases) {
      expect(await call(overrides, expiresAt), label).toEqual({ ok: false, code })
    }
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('rejects exact-invoice substitution when amount, payee, timestamp, and expiry match', async () => {
    expect(invoiceA.invoice).not.toBe(invoiceB.invoice)
    expect(invoiceA.receiverPin).toBe(invoiceB.receiverPin)
    expect(invoiceA.expiresAt).toBe(invoiceB.expiresAt)

    fetchSpy.mockImplementationOnce(async (_u, init) => {
      const signed = signResponse(parseBody(init), {
        invoice: invoiceA.invoice,
        receiverPin: invoiceA.receiverPin,
        signerSk: identity.sk,
      })
      return jsonResponse({ ...signed, invoice: invoiceB.invoice })
    })
    expect(await call()).toEqual({ ok: false, code: 'verification_failed' })
  })

  it('rejects forged signatures, mismatched terms, and invalid HTTP responses without logging', async () => {
    const logSpy = vi.spyOn(console, 'log')
    const warnSpy = vi.spyOn(console, 'warn')
    const errorSpy = vi.spyOn(console, 'error')
    const baseOpts = { invoice: invoiceA.invoice, receiverPin: invoiceA.receiverPin, signerSk: identity.sk }

    const cases: [string, (body: ReqBody) => Response, string][] = [
      [
        'wrong signer',
        (b) => jsonResponse(signResponse(b, { ...baseOpts, signerSk: other.sk })),
        'verification_failed',
      ],
      [
        'wrong profileHash',
        (b) => jsonResponse(signResponse({ ...b, profileHash: 'cd'.repeat(32) }, baseOpts)),
        'verification_failed',
      ],
      [
        'wrong challenge',
        (b) => jsonResponse(signResponse({ ...b, challenge: 'ef'.repeat(32) }, baseOpts)),
        'verification_failed',
      ],
      [
        'wrong amount bound',
        (b) => jsonResponse(signResponse({ ...b, amountSats: AMOUNT_SATS + 1 }, baseOpts)),
        'verification_failed',
      ],
      [
        'mismatched receiverPin',
        (b) => jsonResponse(signResponse(b, { ...baseOpts, receiverPin: other.pk })),
        'verification_failed',
      ],
      ['expiry < 60s', (b) => jsonResponse(signResponse(b, { ...baseOpts, expiresAt: NOW + 59 })), 'expired_proof'],
      ['expiry > 120s', (b) => jsonResponse(signResponse(b, { ...baseOpts, expiresAt: NOW + 121 })), 'expired_proof'],
      [
        'expiry > invoice expiry',
        (b) => jsonResponse(signResponse(b, { ...baseOpts, invoice: shortInvoice.invoice, expiresAt: NOW + 90 })),
        'expired_proof',
      ],
      [
        'real BOLT11 amount mismatch',
        (b) => jsonResponse(signResponse(b, { ...baseOpts, invoice: wrongAmountInvoice.invoice })),
        'invalid_invoice',
      ],
      ['extra field', (b) => jsonResponse({ ...signResponse(b, baseOpts), extra: true }), 'verification_failed'],
      [
        'uppercase signature',
        (b) => {
          const s = signResponse(b, baseOpts)
          return jsonResponse({ ...s, signature: s.signature.toUpperCase() })
        },
        'verification_failed',
      ],
      [
        'uppercase receiverPin',
        (b) => {
          const s = signResponse(b, baseOpts)
          return jsonResponse({ ...s, receiverPin: s.receiverPin.toUpperCase() })
        },
        'invalid_receiver_pin',
      ],
      [
        'redirected',
        (b) => {
          const res = jsonResponse(signResponse(b, baseOpts))
          Object.defineProperty(res, 'redirected', { value: true })
          return res
        },
        'verification_failed',
      ],
      [
        'wrong content-type',
        (b) =>
          new Response(JSON.stringify(signResponse(b, baseOpts)), {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          }),
        'resolution_failed',
      ],
      [
        'absent body stream',
        (b) => {
          const res = jsonResponse(signResponse(b, baseOpts))
          Object.defineProperty(res, 'body', { value: null })
          return res
        },
        'resolution_failed',
      ],
      [
        'oversized body',
        () => new Response('a'.repeat(17 * 1024), { status: 200, headers: { 'content-type': 'application/json' } }),
        'resolution_failed',
      ],
      [
        'non-200 status',
        () => new Response('{}', { status: 503, headers: { 'content-type': 'application/json' } }),
        'resolution_failed',
      ],
      [
        'invalid json',
        () => new Response('{', { status: 200, headers: { 'content-type': 'application/json' } }),
        'verification_failed',
      ],
    ]

    for (const [label, makeResponse, code] of cases) {
      fetchSpy.mockImplementationOnce(async (_u, init) => makeResponse(parseBody(init)))
      expect(await call(), label).toEqual({ ok: false, code })
    }

    expect(logSpy).not.toHaveBeenCalled()
    expect(warnSpy).not.toHaveBeenCalled()
    expect(errorSpy).not.toHaveBeenCalled()
  })
})
