import {
  Collapsible,
  CollapsiblePanel as CollapsiblePanelPrimitive,
  CollapsibleTrigger,
  createCollapsibleController,
} from '@ui-sdk/react/collapsible'
import type { ComponentProps } from 'react'
import { cn } from '../../lib/cn'

/**
 * brijr/ui Collapsible built on `@ui-sdk/react/collapsible`, animating panel height with Gui's
 * layout motion token and zero motion under reduced motion.
 */
function CollapsibleContent({
  className,
  ...props
}: Omit<ComponentProps<typeof CollapsiblePanelPrimitive>, 'className'> & {
  className?: string
}) {
  return (
    <CollapsiblePanelPrimitive
      className={cn(
        '-mx-1 h-(--collapsible-panel-height) overflow-hidden px-1 transition-[height] duration-(--duration-layout) ease-(--easing-move) data-ending-style:h-0 data-starting-style:h-0 motion-reduce:transition-none',
        className,
      )}
      {...props}
    />
  )
}

export { Collapsible, CollapsibleContent, CollapsibleTrigger, createCollapsibleController }
