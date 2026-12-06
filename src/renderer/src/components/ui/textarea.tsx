import { Textarea as TextareaPrimitive } from '@ui-sdk/react/textarea'
import type { ComponentProps } from 'react'
import { cn } from '../../lib/cn'

/** brijr/ui Textarea built on `@ui-sdk/react/textarea`, styled with Gui's compact field tokens. */
function Textarea({
  className,
  mono,
  ...props
}: Omit<ComponentProps<typeof TextareaPrimitive>, 'className' | 'children'> & {
  className?: string
  mono?: boolean
}) {
  return (
    <TextareaPrimitive
      className={cn(
        'w-full min-w-0 resize-none rounded-md border border-edge bg-raised px-2.5 py-1.5 text-body text-fg outline-none transition-[border-color,box-shadow] placeholder:text-subtle focus-visible:border-muted focus-visible:ring-3 focus-visible:ring-line-strong aria-invalid:border-danger disabled:pointer-events-none disabled:opacity-40',
        mono && 'font-mono text-small',
        className,
      )}
      {...props}
    />
  )
}

export { Textarea }
