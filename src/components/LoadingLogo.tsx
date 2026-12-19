import { useContext, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { motion, useAnimationControls } from 'framer-motion'
import { EASE_OUT_QUINT_TUPLE, EASE_IN_OUT_QUINT_TUPLE } from '../lib/animations'
import { useReducedMotion } from '../hooks/useReducedMotion'
import { getLogoAnchor } from '../lib/logoAnchor'
import BrandMark from './BrandMark'
import Text from './Text'
import { gitCommit } from '../_gitCommit'
import { DevModeContext } from '../providers/devMode'

const LARGE_SIZE = 96
// Max frames to wait for the header logo anchor to mount before falling back to fly-up
const ANCHOR_RETRY_FRAMES = 10

interface LoadingLogoProps {
  text?: string
  done?: boolean
  exitMode?: 'fly-to-target' | 'fly-up' | 'none'
  onExitComplete?: () => void
}

export default function LoadingLogo({ text, done, exitMode = 'none', onExitComplete }: LoadingLogoProps) {
  const { devMode, handleTap } = useContext(DevModeContext)
  const reducedMotion = useReducedMotion()
  const [visible, setVisible] = useState(true)
  const showBackground = exitMode !== 'none'
  const containerRef = useRef<HTMLDivElement>(null)
  const flyControls = useAnimationControls()
  const flyControlsRef = useRef(flyControls)
  flyControlsRef.current = flyControls
  const exitModeRef = useRef(exitMode)
  exitModeRef.current = exitMode
  const onExitCompleteRef = useRef(onExitComplete)
  onExitCompleteRef.current = onExitComplete

  useEffect(() => {
    if (!done) return

    const mode = exitModeRef.current

    if (mode === 'none') {
      onExitCompleteRef.current?.()
      return
    }

    if (reducedMotion) {
      setVisible(false)
      onExitCompleteRef.current?.()
      return
    }

    const flyUp = () =>
      flyControlsRef.current.start({
        y: -160,
        scale: 0.6,
        opacity: 0,
        transition: { duration: 0.3, ease: EASE_OUT_QUINT_TUPLE },
      })

    async function runExit() {
      if (mode === 'fly-to-target') {
        // Wait for anchor to be mounted (may lag behind page render)
        let target = getLogoAnchor()
        if (!target) {
          for (let i = 0; i < ANCHOR_RETRY_FRAMES; i++) {
            await new Promise<void>((r) => requestAnimationFrame(() => r()))
            target = getLogoAnchor()
            if (target) break
          }
        }
        const container = containerRef.current
        if (target && container) {
          const targetRect = target.getBoundingClientRect()
          const containerRect = container.getBoundingClientRect()

          const dx = targetRect.left + targetRect.width / 2 - (containerRect.left + containerRect.width / 2)
          const dy = targetRect.top + targetRect.height / 2 - (containerRect.top + containerRect.height / 2)
          const targetScale = Math.min(targetRect.width, targetRect.height) / LARGE_SIZE

          // Fly to the logo position (background stays opaque throughout)
          await flyControlsRef.current.start({
            x: dx,
            y: dy,
            scale: targetScale,
            opacity: 1,
            transition: { duration: 0.36, ease: EASE_IN_OUT_QUINT_TUPLE },
          })
        } else {
          await flyUp()
        }
      } else {
        await flyUp()
      }

      setVisible(false)
      onExitCompleteRef.current?.()
    }

    runExit()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [done])

  const exiting = Boolean(done && exitModeRef.current !== 'none')

  if (!visible) return null

  return createPortal(
    <>
      {/* Theme background — covers page content during loading + exit fly */}
      {showBackground ? (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'var(--bg)',
            zIndex: 9,
          }}
        />
      ) : null}
      <div
        data-testid='loading-logo'
        style={{
          position: 'fixed',
          inset: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          pointerEvents: 'none',
          zIndex: 10,
          flexDirection: 'column',
          gap: '1rem',
        }}
      >
        <div style={{ pointerEvents: 'auto', cursor: 'default' }} onClick={handleTap}>
          <motion.div
            ref={containerRef}
            animate={flyControls}
            style={{ position: 'relative', x: 0, y: 0, scale: 1, opacity: 1 }}
          >
            <motion.div
              initial={reducedMotion ? false : { opacity: 0, scale: 0.94 }}
              animate={
                reducedMotion
                  ? { opacity: 1, scale: 1 }
                  : exiting
                    ? { opacity: 1, scale: 1 }
                    : { opacity: [0.82, 1, 0.82], scale: 1 }
              }
              transition={
                reducedMotion
                  ? { duration: 0 }
                  : exiting
                    ? { duration: 0.16, ease: EASE_OUT_QUINT_TUPLE }
                    : {
                        opacity: { duration: 1.8, repeat: Infinity, ease: 'easeInOut' },
                        scale: { duration: 0.25, ease: EASE_OUT_QUINT_TUPLE },
                      }
              }
            >
              <BrandMark size={LARGE_SIZE} variant='auto' alt='Daemon Wallet' />
            </motion.div>
          </motion.div>
        </div>
        <motion.div
          style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.25rem' }}
          animate={{ opacity: exiting ? 0 : 1 }}
          transition={{ duration: 0.18, ease: EASE_OUT_QUINT_TUPLE }}
        >
          <span
            style={{
              fontFamily: 'var(--font-family-sans)',
              fontSize: '0.9375rem',
              fontWeight: 500,
              letterSpacing: '-0.01em',
              color: 'var(--fg)',
            }}
          >
            Daemon Wallet
          </span>
          <span
            style={{
              fontFamily: 'var(--font-family-mono)',
              fontSize: '0.6875rem',
              letterSpacing: '0.12em',
              textTransform: 'uppercase',
              color: 'var(--neutral-500)',
            }}
          >
            SatsPath
          </span>
        </motion.div>
        {text && devMode ? (
          <motion.div
            style={{ paddingTop: '0.25rem' }}
            animate={{ opacity: exiting ? 0 : 1 }}
            transition={{ duration: 0.2, ease: EASE_OUT_QUINT_TUPLE }}
          >
            <Text centered small wrap heading>
              {text}
            </Text>
          </motion.div>
        ) : null}
      </div>
      {showBackground && devMode ? (
        <div
          style={{
            position: 'fixed',
            bottom: '1rem',
            left: 0,
            right: 0,
            textAlign: 'center',
            pointerEvents: 'none',
            zIndex: 10,
            fontFamily: 'var(--font-family-mono)',
            fontSize: '0.65rem',
            opacity: 0.45,
            color: 'var(--text-color)',
          }}
        >
          {gitCommit}
        </div>
      ) : null}
    </>,
    document.body,
  )
}
