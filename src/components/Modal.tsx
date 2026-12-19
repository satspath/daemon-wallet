import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion } from 'framer-motion'
import { EASE_OUT_QUINT_TUPLE } from '../lib/animations'
import { useReducedMotion } from '../hooks/useReducedMotion'

interface ModalProps {
  ariaLabel?: string
  children: React.ReactNode
  open?: boolean
  onOpenChange?: (open: boolean) => void
  onExitComplete?: () => void
}

interface SavedElementState {
  hadInertAttr: boolean
  prevAriaHidden: string | null
  prevInert: boolean
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'textarea:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

const IGNORED_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'NOSCRIPT', 'TEMPLATE'])

const modalStack: string[] = []
const savedBackgroundState = new Map<HTMLElement, SavedElementState>()

function restoreElementState(el: HTMLElement, state: SavedElementState) {
  if (!el.isConnected) return
  el.inert = state.prevInert
  if (state.hadInertAttr) el.setAttribute('inert', '')
  else el.removeAttribute('inert')
  if (state.prevAriaHidden !== null) el.setAttribute('aria-hidden', state.prevAriaHidden)
  else el.removeAttribute('aria-hidden')
}

function syncBackgroundInert() {
  if (typeof document === 'undefined') return

  if (modalStack.length === 0) {
    savedBackgroundState.forEach((state, el) => restoreElementState(el, state))
    savedBackgroundState.clear()
    return
  }

  const topId = modalStack[modalStack.length - 1]

  savedBackgroundState.forEach((state, el) => {
    if (!el.isConnected) {
      savedBackgroundState.delete(el)
      return
    }
    if (el.dataset.spModalId === topId) {
      restoreElementState(el, state)
      savedBackgroundState.delete(el)
    }
  })

  for (const child of Array.from(document.body.children)) {
    if (!(child instanceof HTMLElement)) continue
    if (IGNORED_TAGS.has(child.tagName)) continue
    if (child.hasAttribute('data-sonner-toaster')) continue
    if (child.dataset.spModalId === topId) continue

    if (!savedBackgroundState.has(child)) {
      savedBackgroundState.set(child, {
        hadInertAttr: child.hasAttribute('inert'),
        prevAriaHidden: child.getAttribute('aria-hidden'),
        prevInert: Boolean(child.inert),
      })
    }
    child.inert = true
    child.setAttribute('inert', '')
    child.setAttribute('aria-hidden', 'true')
  }
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.hasAttribute('disabled')) return false
    if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false
    const style = window.getComputedStyle(el)
    return style.display !== 'none' && style.visibility !== 'hidden'
  })
}

export default function Modal({ ariaLabel, children, open = true, onOpenChange, onExitComplete }: ModalProps) {
  const prefersReduced = useReducedMotion()
  const modalId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  const onOpenChangeRef = useRef(onOpenChange)
  onOpenChangeRef.current = onOpenChange
  const [stackIndex, setStackIndex] = useState(0)

  useEffect(() => {
    if (!open || typeof document === 'undefined') return

    const activeBeforeOpen = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const previousFocus = activeBeforeOpen && !dialogRef.current?.contains(activeBeforeOpen) ? activeBeforeOpen : null

    const existingIdx = modalStack.indexOf(modalId)
    if (existingIdx >= 0) modalStack.splice(existingIdx, 1)
    modalStack.push(modalId)
    setStackIndex(modalStack.length - 1)
    syncBackgroundInert()

    const dialog = dialogRef.current
    if (dialog && !dialog.contains(document.activeElement)) {
      const focusables = getFocusableElements(dialog)
      const target = focusables[0] ?? dialog
      target.focus({ preventScroll: true })
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return
      if (modalStack[modalStack.length - 1] !== modalId) return

      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onOpenChangeRef.current?.(false)
        return
      }

      if (event.key === 'Tab') {
        const currentDialog = dialogRef.current
        if (!currentDialog) return
        const focusables = getFocusableElements(currentDialog)
        if (focusables.length === 0) {
          event.preventDefault()
          currentDialog.focus({ preventScroll: true })
          return
        }
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
        if (!active || !currentDialog.contains(active)) {
          event.preventDefault()
          ;(event.shiftKey ? last : first).focus({ preventScroll: true })
          return
        }
        if (event.shiftKey) {
          if (active === first || active === currentDialog) {
            event.preventDefault()
            last.focus({ preventScroll: true })
          }
        } else if (active === last) {
          event.preventDefault()
          first.focus({ preventScroll: true })
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown, true)

    return () => {
      window.removeEventListener('keydown', handleKeyDown, true)
      const wasTop = modalStack[modalStack.length - 1] === modalId
      const idx = modalStack.indexOf(modalId)
      if (idx >= 0) modalStack.splice(idx, 1)
      syncBackgroundInert()
      if (wasTop && previousFocus && previousFocus.isConnected && typeof previousFocus.focus === 'function') {
        previousFocus.focus({ preventScroll: true })
      }
    }
  }, [open, modalId])

  if (typeof document === 'undefined') return null

  const transition = prefersReduced ? { duration: 0 } : { duration: 0.2, ease: EASE_OUT_QUINT_TUPLE }
  const overlayZIndex = 60 + stackIndex * 2
  const wrapZIndex = overlayZIndex + 1

  return createPortal(
    <AnimatePresence onExitComplete={onExitComplete}>
      {open ? (
        <motion.div
          key='modal-overlay'
          className='sp-modal-overlay'
          data-sp-modal-id={modalId}
          style={{ zIndex: overlayZIndex }}
          initial={prefersReduced ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={prefersReduced ? undefined : { opacity: 0 }}
          transition={transition}
          onClick={() => {
            if (open) onOpenChangeRef.current?.(false)
          }}
        />
      ) : null}
      {open ? (
        <motion.div
          key='modal-content'
          className='sp-modal-wrap'
          data-sp-modal-id={modalId}
          style={{ zIndex: wrapZIndex }}
          initial={prefersReduced ? false : { opacity: 0, scale: 0.96 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={prefersReduced ? undefined : { opacity: 0, scale: 0.96 }}
          transition={transition}
        >
          <div
            ref={dialogRef}
            className='sp-modal-card'
            role='dialog'
            aria-modal='true'
            aria-label={ariaLabel}
            tabIndex={-1}
          >
            {children}
          </div>
        </motion.div>
      ) : null}
    </AnimatePresence>,
    document.body,
  )
}
