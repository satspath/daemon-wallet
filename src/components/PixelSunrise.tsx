import { createPortal } from 'react-dom'
import { motion } from 'framer-motion'
import { EASE_OUT_QUINT_TUPLE } from '../lib/animations'

interface PixelSunriseProps {
  show: boolean
  reducedMotion: boolean
}

export default function PixelSunrise({ show, reducedMotion }: PixelSunriseProps) {
  const gradient = (
    <div
      style={{
        width: '100%',
        height: '45%',
        background:
          'radial-gradient(ellipse 220% 90% at 50% 0%, color-mix(in srgb, var(--brand-red) 14%, transparent) 0%, color-mix(in srgb, var(--brand-red) 6%, transparent) 38%, transparent 78%)',
      }}
    />
  )

  const wrapperStyle: React.CSSProperties = {
    position: 'fixed',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 1,
    pointerEvents: 'none',
    transformOrigin: 'top center',
  }

  let content: React.ReactNode

  if (reducedMotion) {
    content = show ? <div style={wrapperStyle}>{gradient}</div> : null
  } else {
    content = (
      <motion.div
        initial={{ opacity: 0, scaleY: 0.3 }}
        animate={show ? { opacity: 1, scaleY: 1 } : { opacity: 0, scaleY: 0.3 }}
        transition={{
          duration: 1.4,
          ease: EASE_OUT_QUINT_TUPLE,
        }}
        style={wrapperStyle}
      >
        {gradient}
      </motion.div>
    )
  }

  // Portal to document.body so the gradient escapes IonPage's max-width container
  return createPortal(content, document.body)
}
