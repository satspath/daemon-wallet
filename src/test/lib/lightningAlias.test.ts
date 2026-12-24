import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkLightningAlias, lightningAliasEndpoint, lightningAliasLnurl } from '@/lib/lightningAlias'
import { encodeLnurl, LIGHTNING_PROVIDERS, parseLightning, publicRoutes } from '@/lib/externalAlias'
import { checkNewDestinations, routesFromRecord } from '@/lib/aliasControl'
import { PROVIDERS } from '../../../server/aliases/lightning.mjs'

const pay = {
  tag: 'payRequest',
  callback: 'https://lnurl.blink.sv/lnurlp/one/invoice',
  minSendable: 1500,
  maxSendable: 5000999,
  metadata: '[["text/plain","x"],["text/identifier","one@blink.sv"]]',
}

afterEach(() => vi.unstubAllGlobals())

describe('Lightning alias', () => {
  it('has one endpoint and LNURL per alias, whatever the destination is', () => {
    expect(lightningAliasEndpoint('truja@satspath.com')).toBe('https://satspath.com/.well-known/lnurlp/truja')
    expect(lightningAliasEndpoint('truja@satspath.com', 'http://localhost:3002')).toBe(
      'http://localhost:3002/.well-known/lnurlp/truja?domain=satspath.com',
    )
    expect(lightningAliasEndpoint('truja@daemon.satspath.com', 'http://localhost:3002')).toBe(
      'http://localhost:3002/.well-known/lnurlp/truja?domain=daemon.satspath.com',
    )
    expect(lightningAliasLnurl('truja@satspath.com')).toBe(encodeLnurl('https://satspath.com/.well-known/lnurlp/truja'))
    expect(() => lightningAliasEndpoint('truja@blink.sv')).toThrow()
  })

  it('reports whole-sat limits and the receiver named by the provider', async () => {
    const fetch = vi.fn(async () => Response.json(pay))
    vi.stubGlobal('fetch', fetch)
    expect(await checkLightningAlias('truja@satspath.com')).toEqual({
      minSats: 2,
      maxSats: 5000,
      receiver: 'one@blink.sv',
    })
    expect(fetch).toHaveBeenCalledWith(
      'https://satspath.com/.well-known/lnurlp/truja',
      expect.objectContaining({ redirect: 'error', credentials: 'omit' }),
    )
  })

  it.each([
    { status: 'ERROR', reason: 'x' },
    { ...pay, status: 'ERROR' },
    { ...pay, minSendable: 0 },
    { ...pay, minSendable: 1, maxSendable: 999 },
    { ...pay, maxSendable: 1 },
    { ...pay, metadata: 'nope' },
    { ...pay, metadata: '[["text/identifier","one@blink.sv"]]' },
    { ...pay, metadata: '[["text/plain",""]]' },
    { ...pay, metadata: '[["text/plain","x"],["text/identifier","a@blink.sv"],["text/identifier","b@blink.sv"]]' },
    null,
  ])('is unavailable for %j', async (body) => {
    vi.stubGlobal('fetch', async () => Response.json(body))
    expect(await checkLightningAlias('truja@satspath.com')).toBeNull()
  })

  it('is unavailable on non-2xx HTTP status even with a payRequest body', async () => {
    vi.stubGlobal('fetch', async () => Response.json(pay, { status: 503 }))
    expect(await checkLightningAlias('truja@satspath.com')).toBeNull()
  })

  it('names the same providers the service approves', () => {
    expect([...PROVIDERS.keys()]).toEqual([...LIGHTNING_PROVIDERS])
  })

  it('turns a link to a Lightning Address endpoint into that address', () => {
    expect(parseLightning(encodeLnurl('https://blink.sv/.well-known/lnurlp/one'))).toEqual({
      ok: true,
      value: { kind: 'address', address: 'one@blink.sv' },
    })
  })

  it('keeps the backup and the off switch between device and service', () => {
    const published = { lightning: { address: 'one@blink.sv', fallback: 'two@blink.sv', enabled: false as const } }
    expect(publicRoutes(routesFromRecord(published))).toEqual(published)
  })

  it('allows an unchanged published LNURL during unrelated updates but rejects new LNURLs', async () => {
    const lnurl = { kind: 'lnurl' as const, lnurl: 'LNURL1' + 'Q'.repeat(30), url: '' }
    const other = { kind: 'lnurl' as const, lnurl: 'LNURL1' + 'P'.repeat(30), url: '' }
    await expect(checkNewDestinations({ lightning: lnurl }, { lightning: lnurl })).resolves.toBeUndefined()
    await expect(checkNewDestinations({ lightning: lnurl }, {})).rejects.toMatchObject({ code: 'provider_not_allowed' })
    await expect(checkNewDestinations({ lightning: other }, { lightning: lnurl })).rejects.toMatchObject({
      code: 'provider_not_allowed',
    })
  })
})
