import { Input as InputPrimitive } from '@ui-sdk/react/input'
import type { ComponentProps } from 'react'
import { cn } from '../../lib/cn'

const inputClassName =
  'h-7 w-full min-w-0 rounded-md border border-edge bg-raised px-2.5 text-body text-fg outline-none transition-[border-color,box-shadow] placeholder:text-subtle focus-visible:border-muted focus-visible:ring-3 focus-visible:ring-line-strong aria-invalid:border-danger disabled:pointer-events-none disabled:opacity-40'

/** brijr/ui Input built on `@ui-sdk/react/input`, styled with Gui's compact 28px field tokens. */
function Input({
  className,
  mono,
  ...props
}: Omit<ComponentProps<typeof InputPrimitive>, 'className' | 'children'> & {
  className?: string
  mono?: boolean
}) {
  return (
    <InputPrimitive
      className={cn(inputClassName, mono && 'font-mono text-small', className)}
      {...props}
    />
  )
}

export { Input, inputClassName }
