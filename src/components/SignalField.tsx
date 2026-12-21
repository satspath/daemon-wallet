import { useId, useMemo } from 'react'
import '../screens/Wallet/home-en-registro.css'

export type SignalFieldVariant = 'hero' | 'init' | 'unlock'

interface SignalFieldProps {
  variant?: SignalFieldVariant
  className?: string
}

interface Point {
  x: number
  y: number
}

interface EngravedThread {
  id: string
  d: string
  opacity: number
  strokeWidth: number
  echo?: boolean
}

interface SignalFieldGeometry {
  viewBox: string
  preserveAspectRatio: string
  width: number
  height: number
  primary: EngravedThread[]
  echo: EngravedThread[]
  signalPath: string
  terminal: Point
}

function round(value: number): string {
  return value.toFixed(2)
}

/**
 * Converts a sampled polyline into a continuous Catmull-Rom cubic Bezier SVG path
 * so guilloche ribbons read as smooth engraved copperplate lines at any DPI.
 */
function smoothPath(points: Point[]): string {
  if (points.length < 2) return ''
  let d = `M${round(points[0].x)},${round(points[0].y)}`
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[Math.max(0, i - 1)]
    const p1 = points[i]
    const p2 = points[i + 1]
    const p3 = points[Math.min(points.length - 1, i + 2)]

    const cp1x = p1.x + (p2.x - p0.x) / 6
    const cp1y = p1.y + (p2.y - p0.y) / 6
    const cp2x = p2.x - (p3.x - p1.x) / 6
    const cp2y = p2.y - (p3.y - p1.y) / 6

    d += ` C${round(cp1x)},${round(cp1y)} ${round(cp2x)},${round(cp2y)} ${round(p2.x)},${round(p2.y)}`
  }
  return d
}

function buildHeroGeometry(): SignalFieldGeometry {
  const width = 960
  const height = 300
  const threadCount = 40
  const echoCount = 14
  const samples = 40

  // A twisted fan of lines with a narrow crossover and a wide, illuminated edge.
  const samplePoint = (t: number, u: number): Point => {
    const phase = t * Math.PI * 2
    const x = 150 + 880 * t + 44 * u * Math.sin(phase - 0.7)
    const spine = 151 + 75 * Math.cos(phase - 2.12 + u * 0.84)
    const fold = 95 * u * Math.sin(phase * 1.32 - 0.7 + 0.38 * u)
    return { x, y: spine + fold }
  }

  const primary: EngravedThread[] = []
  for (let i = 0; i < threadCount; i++) {
    const norm = i / (threadCount - 1)
    const u = norm * 2 - 1
    const points: Point[] = []
    for (let s = 0; s <= samples; s++) {
      points.push(samplePoint(s / samples, u))
    }
    const centerBias = 1 - Math.abs(u)
    primary.push({
      id: `hp-${i}`,
      d: smoothPath(points),
      opacity: 0.17 + 0.52 * centerBias,
      strokeWidth: 0.72 + 0.36 * centerBias,
    })
  }

  // Secondary counter-register threads evoke intaglio under-engraving
  const echo: EngravedThread[] = []
  for (let i = 0; i < echoCount; i++) {
    const norm = i / (echoCount - 1)
    const u = norm * 2 - 1
    const points: Point[] = []
    for (let s = 0; s <= samples; s++) {
      const t = s / samples
      const x = 215 + t * 820
      const y = 168 + 65 * Math.sin(t * Math.PI * 2.6 + 1.25 + u * 0.95) + u * 28
      points.push({ x, y })
    }
    echo.push({
      id: `he-${i}`,
      d: smoothPath(points),
      opacity: 0.1 + 0.17 * (1 - Math.abs(u)),
      strokeWidth: 0.8,
      echo: true,
    })
  }

  // Single vivid Señal path running along a privileged ribbon thread to a lit terminal point
  const signalU = 0.15
  const signalStart = 5
  const signalEnd = 32
  const signalPoints: Point[] = []
  for (let s = signalStart; s <= signalEnd; s++) {
    signalPoints.push(samplePoint(s / samples, signalU))
  }

  return {
    viewBox: `0 0 ${width} ${height}`,
    preserveAspectRatio: 'xMaxYMid slice',
    width,
    height,
    primary,
    echo,
    signalPath: smoothPath(signalPoints),
    terminal: signalPoints[signalPoints.length - 1],
  }
}

function buildInitGeometry(): SignalFieldGeometry {
  const width = 640
  const height = 240
  const threadCount = 36
  const echoCount = 8
  const samples = 38

  // A folded ribbon that sweeps through the full width of the welcome screen.
  const samplePoint = (t: number, u: number): Point => {
    const phase = t * Math.PI * 2
    const x = -28 + t * 704 + u * 12 * Math.sin(phase)
    const spine = 121 + 39 * Math.sin(phase * 1.25 - 0.72 + u * 0.65)
    const fold = 58 * u * Math.cos(phase * 1.56 + u * 0.7)
    return { x, y: spine + fold }
  }

  const primary: EngravedThread[] = []
  for (let i = 0; i < threadCount; i++) {
    const u = (i / (threadCount - 1)) * 2 - 1
    const points: Point[] = []
    for (let s = 0; s <= samples; s++) points.push(samplePoint(s / samples, u))
    const centerBias = 1 - Math.abs(u)
    primary.push({
      id: `ip-${i}`,
      d: smoothPath(points),
      opacity: 0.16 + 0.46 * centerBias,
      strokeWidth: 0.55 + 0.3 * centerBias,
    })
  }

  const echo: EngravedThread[] = []
  for (let i = 0; i < echoCount; i++) {
    const u = (i / (echoCount - 1)) * 2 - 1
    const points: Point[] = []
    for (let s = 0; s <= samples; s++) {
      const t = s / samples
      const x = 10 + t * 670
      const spineY = 120 + 48 * Math.sin(t * Math.PI * 2.4 + 0.8)
      const y = spineY + u * (28 + 26 * Math.sin(t * Math.PI))
      points.push({ x, y })
    }
    echo.push({
      id: `ie-${i}`,
      d: smoothPath(points),
      opacity: 0.07 + 0.07 * (1 - Math.abs(u)),
      strokeWidth: 0.48,
      echo: true,
    })
  }

  const signalPoints: Point[] = []
  for (let s = 0; s <= 28; s++) {
    signalPoints.push(samplePoint(s / samples, 0.06))
  }

  return {
    viewBox: `0 0 ${width} ${height}`,
    preserveAspectRatio: 'xMidYMid slice',
    width,
    height,
    primary,
    echo,
    signalPath: smoothPath(signalPoints),
    terminal: signalPoints[signalPoints.length - 1],
  }
}

function buildUnlockGeometry(): SignalFieldGeometry {
  const width = 640
  const height = 148
  const threadCount = 20
  const echoCount = 6
  const samples = 34

  const samplePoint = (t: number, u: number): Point => {
    const x = 155 + t * 525 + u * 18 * Math.sin(t * Math.PI * 1.35)
    const spineY = 82 - 28 * Math.sin((t - 0.12) * Math.PI * 1.2) + 10 * Math.sin(t * Math.PI * 2.1 - 0.5)
    const halfSpan = 34 + 30 * Math.sin(t * Math.PI * 1.05 + 0.1) + 16 * t
    const fold = Math.sin(t * Math.PI * 1.4 + u * 0.58)
    const y = spineY + u * halfSpan * (0.62 + 0.38 * fold) + 6 * Math.sin(t * Math.PI * 2.5 + u * 1.5)
    return { x, y }
  }

  const primary: EngravedThread[] = []
  for (let i = 0; i < threadCount; i++) {
    const u = (i / (threadCount - 1)) * 2 - 1
    const points: Point[] = []
    for (let s = 0; s <= samples; s++) points.push(samplePoint(s / samples, u))
    const centerBias = 1 - Math.abs(u)
    primary.push({
      id: `up-${i}`,
      d: smoothPath(points),
      opacity: 0.12 + 0.36 * Math.pow(centerBias, 1.3),
      strokeWidth: 0.52 + 0.34 * centerBias,
    })
  }

  const echo: EngravedThread[] = []
  for (let i = 0; i < echoCount; i++) {
    const u = (i / (echoCount - 1)) * 2 - 1
    const points: Point[] = []
    for (let s = 0; s <= samples; s++) {
      const t = s / samples
      const x = 210 + t * 470
      const spineY = 66 + 22 * Math.sin(t * Math.PI * 1.35 + 0.6)
      const y = spineY + u * (20 + 18 * Math.sin(t * Math.PI))
      points.push({ x, y })
    }
    echo.push({
      id: `ue-${i}`,
      d: smoothPath(points),
      opacity: 0.08 + 0.06 * (1 - Math.abs(u)),
      strokeWidth: 0.45,
      echo: true,
    })
  }

  const signalPoints: Point[] = []
  for (let s = 4; s <= 26; s++) {
    signalPoints.push(samplePoint(s / samples, 0.08))
  }

  return {
    viewBox: `0 0 ${width} ${height}`,
    preserveAspectRatio: 'xMaxYMid slice',
    width,
    height,
    primary,
    echo,
    signalPath: smoothPath(signalPoints),
    terminal: signalPoints[signalPoints.length - 1],
  }
}

// Each screen needs only one of the three sets of Bézier paths on startup.
const builders = { hero: buildHeroGeometry, init: buildInitGeometry, unlock: buildUnlockGeometry }
const fields: Partial<Record<SignalFieldVariant, SignalFieldGeometry>> = {}

function getGeometry(variant: SignalFieldVariant) {
  return (fields[variant] ??= builders[variant]())
}

/**
 * Original parametric SatsPath "En registro" optical engraving field.
 * Always renders on dark ink / smoked glass plates with ivory guilloche threads
 * and a single vivid #FF273F signal path terminating at a lit signal point.
 */
export default function SignalField({ variant = 'hero', className }: SignalFieldProps) {
  const rawId = useId()
  const uid = useMemo(() => rawId.replace(/[^a-zA-Z0-9_-]/g, ''), [rawId])
  const geometry = getGeometry(variant)

  const fadeId = `sf-fade-${uid}`
  const signalFadeId = `sf-sig-${uid}`
  const haloId = `sf-halo-${uid}`
  const maskId = `sf-mask-${uid}`

  const classes = ['sf-root', `sf-root--${variant}`, className].filter(Boolean).join(' ')
  const { terminal } = geometry
  const fadeStart = variant === 'init' ? '0%' : '18%'
  const fadeMid = variant === 'init' ? '26%' : '46%'

  return (
    <svg
      className={classes}
      viewBox={geometry.viewBox}
      preserveAspectRatio={geometry.preserveAspectRatio}
      aria-hidden='true'
      focusable='false'
    >
      <defs>
        <linearGradient id={fadeId} x1='0%' y1='0%' x2='100%' y2='0%'>
          <stop offset={fadeStart} stopColor='#ffffff' stopOpacity={variant === 'init' ? '0.35' : '0'} />
          <stop offset={fadeMid} stopColor='#ffffff' stopOpacity={variant === 'init' ? '0.9' : '0.45'} />
          <stop offset='78%' stopColor='#ffffff' stopOpacity='1' />
          <stop offset='100%' stopColor='#ffffff' stopOpacity='0.92' />
        </linearGradient>
        <mask id={maskId}>
          <rect x='0' y='0' width={geometry.width} height={geometry.height} fill={`url(#${fadeId})`} />
        </mask>
        <linearGradient id={signalFadeId} x1='0%' y1='0%' x2='100%' y2='0%'>
          <stop offset='0%' stopColor='#FF273F' stopOpacity='0.14' />
          <stop offset='35%' stopColor='#FF273F' stopOpacity='0.78' />
          <stop offset='100%' stopColor='#FF273F' stopOpacity='1' />
        </linearGradient>
        <radialGradient id={haloId} cx='50%' cy='50%' r='50%'>
          <stop offset='0%' stopColor='#FF273F' stopOpacity='0.65' />
          <stop offset='40%' stopColor='#FF273F' stopOpacity='0.24' />
          <stop offset='100%' stopColor='#FF273F' stopOpacity='0' />
        </radialGradient>
      </defs>

      <g mask={`url(#${maskId})`} fill='none'>
        {/* Subtle datum axis passing through the signal terminal */}
        <line
          x1={variant === 'init' ? 0 : geometry.width * 0.25}
          y1={round(terminal.y)}
          x2={geometry.width}
          y2={round(terminal.y)}
          stroke='#A7A9A7'
          strokeOpacity='0.16'
          strokeWidth='0.6'
          strokeDasharray='2 5'
        />

        {/* Counter-register echo threads */}
        {geometry.echo.map((thread) => (
          <path
            key={thread.id}
            d={thread.d}
            stroke='#A7A9A7'
            strokeOpacity={thread.opacity}
            strokeWidth={thread.strokeWidth}
          />
        ))}

        {/* Primary ivory off-register guilloche threads */}
        {geometry.primary.map((thread) => (
          <path
            key={thread.id}
            d={thread.d}
            stroke='#EEEAE2'
            strokeOpacity={thread.opacity}
            strokeWidth={thread.strokeWidth}
          />
        ))}

        {/* Single vivid Señal path with restrained ambient bloom */}
        <path
          className='sf-trace'
          pathLength={1}
          d={geometry.signalPath}
          stroke='#FF273F'
          strokeOpacity='0.16'
          strokeWidth='5.5'
          strokeLinecap='round'
        />
        <path
          className='sf-trace'
          pathLength={1}
          d={geometry.signalPath}
          stroke={`url(#${signalFadeId})`}
          strokeWidth={variant === 'unlock' ? '1.35' : '1.6'}
          strokeLinecap='round'
        />
      </g>

      {/* Lit terminal signal point */}
      <g className='sf-terminal'>
        <circle
          className='sf-signal-halo'
          cx={round(terminal.x)}
          cy={round(terminal.y)}
          r={variant === 'unlock' ? 18 : 26}
          fill={`url(#${haloId})`}
        />
        <circle
          className='sf-signal-ring'
          cx={round(terminal.x)}
          cy={round(terminal.y)}
          r={variant === 'unlock' ? 7.5 : 10}
          fill='none'
          stroke='#FF273F'
          strokeWidth='0.85'
          strokeOpacity='0.48'
        />
        <circle cx={round(terminal.x)} cy={round(terminal.y)} r={variant === 'unlock' ? 2.75 : 3.4} fill='#FF273F' />
        <circle
          cx={round(terminal.x)}
          cy={round(terminal.y)}
          r={variant === 'unlock' ? 1 : 1.2}
          fill='#FFE7EA'
          fillOpacity='0.92'
        />
      </g>
    </svg>
  )
}
