import { afterEach, describe, expect, it, vi } from 'vitest'
import { aliasServiceAvailable } from '@/lib/aliasControl'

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

  it('keeps the localhost mock limited to development', () => {
    const local = { hostname: 'localhost', protocol: 'http:' }
    vi.stubEnv('DEV', true)
    expect(aliasServiceAvailable(local)).toBe(true)
    vi.stubEnv('DEV', false)
    expect(aliasServiceAvailable(local)).toBe(false)
  })
})
