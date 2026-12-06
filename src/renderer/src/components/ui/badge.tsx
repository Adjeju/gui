import { type PartProps, renderElement } from '@ui-sdk/react/primitive'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '../../lib/cn'

/** brijr/ui Badge built on `@ui-sdk/react/primitive`, styled with Gui's semantic status tokens. */
const badgeVariants = cva(
  'group/badge inline-flex h-5 w-fit max-w-full shrink-0 items-center justify-center gap-1 overflow-hidden rounded-sm border border-transparent px-1.5 text-caption font-medium whitespace-nowrap transition-colors outline-none [&>span]:min-w-0 [&>span]:truncate [&>svg]:pointer-events-none [&>svg]:size-3 [&>svg]:shrink-0',
  {
    variants: {
      variant: {
        default: 'bg-accent-soft text-accent-text',
        secondary: 'bg-fill text-muted',
        success: 'bg-success-soft text-success',
        warning: 'bg-warning-soft text-warning',
        destructive: 'bg-danger-soft text-danger',
        outline: 'border-line-strong text-muted',
      },
    },
    defaultVariants: {
      variant: 'secondary',
    },
  },
)

function Badge({
  className,
  variant = 'secondary',
  render,
  ...props
}: Omit<PartProps<'span'>, 'className'> &
  VariantProps<typeof badgeVariants> & { className?: string }) {
  return renderElement(
    'span',
    {
      'data-slot': 'badge',
      'data-variant': variant,
      className: cn(badgeVariants({ variant }), className),
      ...props,
    },
    render,
  )
}

export { Badge, badgeVariants }
