import { afterEach, describe, expect, it, vi } from 'vitest'
import { aliasServiceAvailable, bip353Available } from '@/lib/aliasControl'

const hosted = { hostname: 'daemon.satspath.com', protocol: 'https:' }

describe('alias service rollout', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('keeps the wallet-only flow until the Worker release is enabled', () => {
    vi.stubEnv('VITE_ALIAS_V2', undefined)
    expect(aliasServiceAvailable(hosted)).toBe(false)
    vi.stubEnv('VITE_ALIAS_V2', 'false')
    expect(aliasServiceAvailable(hosted)).toBe(false)
    vi.stubEnv('VITE_ALIAS_V2', 'true')
    expect(aliasServiceAvailable(hosted)).toBe(true)
    expect(aliasServiceAvailable({ ...hosted, protocol: 'http:' })).toBe(false)
    expect(aliasServiceAvailable({ ...hosted, hostname: 'preview.satspath.com' })).toBe(false)
  })

  it('only opts in to preview on the production origin in a preview build', () => {
    const preview = { ...hosted, search: '?alias-preview=1' }
    vi.stubEnv('VITE_ALIAS_V2', 'false')
    expect(aliasServiceAvailable(preview)).toBe(false)
    vi.stubEnv('VITE_ALIAS_V2', 'preview')
    expect(aliasServiceAvailable(hosted)).toBe(false)
    expect(aliasServiceAvailable(preview)).toBe(true)
    expect(aliasServiceAvailable({ ...preview, hostname: 'preview.satspath.com' })).toBe(false)
    expect(aliasServiceAvailable({ ...preview, protocol: 'http:' })).toBe(false)
  })

  it('keeps the localhost mock limited to development', () => {
    const local = { hostname: 'localhost', protocol: 'http:' }
    vi.stubEnv('DEV', true)
    expect(aliasServiceAvailable(local)).toBe(true)
    vi.stubEnv('DEV', false)
    expect(aliasServiceAvailable(local)).toBe(false)
  })
})

it('can publish BIP-353 from the production wallet without enabling passkey registration', () => {
  try {
    vi.stubEnv('VITE_ALIAS_V2', 'false')
    vi.stubEnv('VITE_BIP353', 'true')
    expect(bip353Available(hosted)).toBe(true)
    expect(aliasServiceAvailable(hosted)).toBe(false)
    expect(bip353Available({ ...hosted, protocol: 'http:' })).toBe(false)
    expect(bip353Available({ ...hosted, hostname: 'preview.satspath.com' })).toBe(false)
  } finally {
    vi.unstubAllEnvs()
  }
})
