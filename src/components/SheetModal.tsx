import { hapticLight } from '../lib/haptics'
import { Drawer, DrawerContent } from '@/components/ui/drawer'

interface SheetModalProps {
  children?: React.ReactNode
  isOpen: boolean
  dismissible?: boolean
  onClose: () => void
  /** Names the dialog for assistive tech when its heading is not a DrawerTitle. */
  ariaLabel?: string
}

export default function SheetModal({ ariaLabel, children, dismissible = true, isOpen, onClose }: SheetModalProps) {
  const handleOpenChange = (open: boolean) => {
    if (!open) {
      hapticLight()
      onClose()
    }
  }

  return (
    <Drawer dismissible={dismissible} open={isOpen} onOpenChange={handleOpenChange}>
      <DrawerContent aria-label={ariaLabel} className='sp-sheet-content mx-auto max-w-[640px]'>
        <div className='sp-sheet-body'>{children}</div>
      </DrawerContent>
    </Drawer>
  )
}
