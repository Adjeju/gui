import {
  createSwitchController,
  Switch as SwitchPrimitive,
  SwitchThumb,
} from '@ui-sdk/react/switch'
import type { ComponentProps } from 'react'
import { cn } from '../../lib/cn'
import { PRESS } from '../../lib/ui'

/**
 * brijr/ui Switch built on `@ui-sdk/react/switch`, styled with Gui's compact macOS tokens
 * (`bg-accent` when checked, 3:1 `border-edge` track when off, `bg-knob` thumb).
 */
function Switch({
  className,
  size = 'default',
  ...props
}: Omit<ComponentProps<typeof SwitchPrimitive>, 'className' | 'children'> & {
  className?: string
  size?: 'sm' | 'default'
}) {
  return (
    <SwitchPrimitive
      data-size={size}
      className={cn(
        'peer group/switch no-drag relative inline-flex shrink-0 items-center rounded-full border p-px transition-[background-color,border-color,opacity] outline-none',
        'focus-visible:ring-3 focus-visible:ring-line-strong',
        'data-[size=default]:h-4 data-[size=default]:w-7 data-[size=sm]:h-3.5 data-[size=sm]:w-6',
        'data-checked:border-transparent data-checked:bg-accent',
        'data-unchecked:border-edge data-unchecked:bg-fill',
        'data-disabled:cursor-not-allowed data-disabled:opacity-40',
        PRESS,
        className,
      )}
      {...props}
    >
      <SwitchThumb
        className={cn(
          'pointer-events-none block rounded-full bg-knob shadow-control transition-transform duration-(--duration-state) ease-(--easing-state) motion-reduce:transition-none',
          'group-data-[size=default]/switch:size-3 group-data-[size=sm]/switch:size-2.5',
          'data-unchecked:translate-x-0 group-data-[size=default]/switch:data-checked:translate-x-3 group-data-[size=sm]/switch:data-checked:translate-x-2.5',
        )}
      />
    </SwitchPrimitive>
  )
}

export { createSwitchController, Switch }
