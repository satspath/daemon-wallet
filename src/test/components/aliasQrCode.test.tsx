import { render } from '@testing-library/react'
import { Bitmap } from 'qr'
import decodeQR from 'qr/decode.js'
import { expect, it } from 'vitest'
import QrCode from '../../components/QrCode'
import { encodeSatspathQr, parseSatspathQr } from '../../lib/satspathQr'

// jsdom cannot rasterize SVG. Read the rendered unit squares, then mask the
// entire logo box so decoding cannot rely on modules hidden by the mark.
function scan(container: HTMLElement) {
  const svg = container.querySelector('svg')!
  const size = Number(svg.getAttribute('viewBox')!.split(' ')[2])
  const modules = new Bitmap(size).rect(0, size, false)
  const path = svg.querySelector('path')!.getAttribute('d')!
  for (const [, x, y] of path.matchAll(/M(\d+) (\d+)h1v1h-1z/g)) {
    modules.data[Number(y)][Number(x)] = true
  }
  const logo = container.querySelector('img[src="/brand/SatsPath-04-Marfil.svg"]')!
  const percent = Number(logo.parentElement!.className.match(/w-\[(\d+)%\]/)![1])
  const pixels = modules.scale(6)
  const margin = Math.floor((pixels.width * (100 - percent)) / 200)
  pixels.rect(margin, pixels.width - 2 * margin, false)
  return decodeQR(pixels.toImage())
}

it('scans the displayed SatsPath alias and amount after each change, including the longest hosted name', () => {
  const { container, rerender } = render(<QrCode plain value='' />)
  for (const [alias, sats] of [
    ['a@satspath.com', undefined],
    ['alice@satspath.com', 1611],
    ['alice@daemon.satspath.com', undefined],
    ['a'.repeat(63) + '@daemon.satspath.com', 2_100_000_000_000_000],
  ] as const) {
    const value = 'satspath:' + alias + (sats ? '?sats=' + sats : '')
    expect(encodeSatspathQr(alias, sats?.toString())).toBe(value)
    rerender(<QrCode plain value={value} />)
    const decoded = scan(container)
    expect(decoded).toBe(value)
    expect(parseSatspathQr(decoded)).toEqual({ alias, sats })
  }
})
