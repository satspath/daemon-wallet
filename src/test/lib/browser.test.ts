import { afterEach, describe, expect, it, vi } from 'vitest'
import { isInAppBrowser } from '../../lib/browser'

const ios =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'

describe('iOS home-screen launch', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('allows an installed wallet whose user agent omits Safari', () => {
    vi.stubGlobal('navigator', { userAgent: ios, standalone: true })
    expect(isInAppBrowser()).toBe(false)
  })

  it('also recognizes the standalone display mode', () => {
    vi.stubGlobal('navigator', { userAgent: ios })
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(display-mode: standalone)' }))
    expect(isInAppBrowser()).toBe(false)
  })

  it('still blocks generic embedded web views and known in-app browsers', () => {
    vi.stubGlobal('navigator', { userAgent: ios, standalone: false })
    expect(isInAppBrowser()).toBe(true)
    vi.stubGlobal('navigator', { userAgent: ios + ' Instagram', standalone: true })
    expect(isInAppBrowser()).toBe(true)
  })
})
