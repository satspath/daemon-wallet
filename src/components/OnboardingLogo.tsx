import { RefObject, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { motion, useAnimationControls } from 'framer-motion'
import { EASE_OUT_QUINT_TUPLE } from '../lib/animations'
import { sleep as delay } from '../lib/sleep'
import BrandMark from './BrandMark'

const LARGE_SIZE = 96
const SMALL_SIZE = 28

interface OnboardingLogoProps {
  targetRef: RefObject<HTMLDivElement | null>
  onComplete: () => void
  onFlyStart?: () => void
  reducedMotion: boolean
}

export default function OnboardingLogo({ targetRef, onComplete, onFlyStart, reducedMotion }: OnboardingLogoProps) {
  const [visible, setVisible] = useState(!reducedMotion)
  const flyControls = useAnimationControls()
  const containerRef = useRef<HTMLDivElement>(null)

  const onCompleteRef = useRef(onComplete)
  onCompleteRef.current = onComplete
  const onFlyStartRef = useRef(onFlyStart)
  onFlyStartRef.current = onFlyStart

  useEffect(() => {
    if (reducedMotion) {
      onCompleteRef.current()
      return
    }

    const cancelled = { current: false }

    async function runSequence() {
      // Brief pause showing the official SatsPath mark cleanly before settling into the header
      await delay(320)
      if (cancelled.current) return

      const target = targetRef.current
      const container = containerRef.current
      if (!target || !container) {
        setVisible(false)
        onCompleteRef.current()
        return
      }

      const targetRect = target.getBoundingClientRect()
      const containerRect = container.getBoundingClientRect()

      const dx = targetRect.left + targetRect.width / 2 - (containerRect.left + containerRect.width / 2)
      const dy = targetRect.top + targetRect.height / 2 - (containerRect.top + containerRect.height / 2)
      const targetScale = SMALL_SIZE / LARGE_SIZE

      onFlyStartRef.current?.()

      await flyControls.start({
        x: dx,
        y: dy,
        scale: targetScale,
        transition: { duration: 0.42, ease: EASE_OUT_QUINT_TUPLE },
      })

      if (cancelled.current) return
      setVisible(false)
      onCompleteRef.current()
    }

    runSequence()

    return () => {
      cancelled.current = true
      flyControls.stop()
    }
  }, [reducedMotion, flyControls, targetRef])

  if (!visible) return null

  return createPortal(
    <div
      style={{
        position: 'fixed',
        inset: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        pointerEvents: 'none',
        zIndex: 10,
      }}
    >
      <motion.div ref={containerRef} animate={flyControls} style={{ position: 'relative', x: 0, y: 0, scale: 1 }}>
        <motion.div
          initial={{ opacity: 0, scale: 0.94 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ duration: 0.25, ease: EASE_OUT_QUINT_TUPLE }}
        >
          <BrandMark size={LARGE_SIZE} variant='auto' alt='Daemon Wallet' />
        </motion.div>
      </motion.div>
    </div>,
    document.body,
  )
}
