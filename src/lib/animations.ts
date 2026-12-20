import { TargetAndTransition, Variants } from 'framer-motion'

// Easing: Emil Kowalski's curves
export const EASE_OUT_QUINT = [0.23, 1, 0.32, 1]
export const EASE_OUT_QUINT_TUPLE = EASE_OUT_QUINT as [number, number, number, number]
// ease-in-out-quint: for on-screen elements moving between positions
export const EASE_IN_OUT_QUINT = [0.86, 0, 0.07, 1]
export const EASE_IN_OUT_QUINT_TUPLE = EASE_IN_OUT_QUINT as [number, number, number, number]

// Page transition timing
export const PAGE_TRANSITION_DURATION = 0.3
export const PAGE_TRANSITION_EXIT_DURATION = 0.24 // 20% faster exit

// Stagger timing for wallet load-in
export const STAGGER_DELAY = 0.06
export const STAGGER_DURATION = 0.3

// Keep the same short travel on phones and full-width desktop pages.
const SLIDE_OFFSET = 28

// Dynamic page transition variants — direction is passed via Framer Motion's `custom` prop.
// AnimatePresence's `custom` overrides the child's `custom` for exiting elements,
// ensuring exit animations always use the CURRENT direction, not the stale one from mount time.
export const pageTransitionVariants: Variants = {
  initial: (direction: string) => {
    if (direction === 'forward') return { x: SLIDE_OFFSET, opacity: 0 }
    if (direction === 'back') return { x: -SLIDE_OFFSET, opacity: 0 }
    return { x: 0, opacity: 1 }
  },
  animate: (direction: string) => ({
    x: 0,
    opacity: 1,
    transition: { duration: direction === 'none' ? 0 : 0.24, ease: EASE_OUT_QUINT_TUPLE },
  }),
  exit: (direction: string) => ({
    x: direction === 'forward' ? -SLIDE_OFFSET / 2 : direction === 'back' ? SLIDE_OFFSET / 2 : 0,
    opacity: 0,
    pointerEvents: 'none' as const,
    transition: { duration: direction === 'none' ? 0 : 0.15, ease: EASE_OUT_QUINT_TUPLE },
  }),
}

// Fullscreen overlay style (keyboard, scanner, etc.)
export const overlayStyle = {
  position: 'absolute' as const,
  inset: 0,
  zIndex: 10,
  display: 'flex',
  flexDirection: 'column' as const,
  background: 'var(--background-color)',
}

// Overlay slide-up animation — used for keyboard, scanner, etc.
export const overlaySlideUp: Variants = {
  initial: { y: '100%' },
  animate: {
    y: '0%',
    transition: { duration: PAGE_TRANSITION_DURATION, ease: EASE_OUT_QUINT_TUPLE },
  },
  exit: {
    y: '100%',
    transition: { duration: PAGE_TRANSITION_EXIT_DURATION, ease: EASE_OUT_QUINT_TUPLE },
  },
}

export const walletLoadInContainer: Variants = {
  initial: {},
  animate: {
    transition: { staggerChildren: 0.065 },
  },
}

export const walletLoadInChild: Variants = {
  initial: { transform: 'translate3d(0, 10px, 0)', opacity: 0 },
  animate: {
    transform: 'translate3d(0, 0, 0)',
    opacity: 1,
    transition: { duration: 0.34, ease: EASE_OUT_QUINT_TUPLE },
  },
}

// Onboarding stagger — fade up, slightly more pronounced for first-time experience
export const ONBOARD_STAGGER_DELAY = 0.08

export const onboardStaggerContainer: Variants = {
  initial: {},
  animate: {
    transition: { staggerChildren: ONBOARD_STAGGER_DELAY },
  },
}

export const onboardStaggerChild: Variants = {
  initial: { y: 16, opacity: 0 },
  animate: {
    y: 0,
    opacity: 1,
    transition: { duration: STAGGER_DURATION, ease: EASE_OUT_QUINT_TUPLE },
  },
}

const EASE_IN = [0.55, 0, 1, 0.45] as [number, number, number, number]

export const SQUASH: TargetAndTransition = {
  y: 20,
  scaleY: 0.75,
  scaleX: 1.15,
  transition: { duration: 0.06, ease: EASE_IN },
}

export const SPRING_BACK: TargetAndTransition = {
  y: 0,
  scaleY: 1,
  scaleX: 1,
  transition: { type: 'spring', stiffness: 600, damping: 18, mass: 0.6 },
}
