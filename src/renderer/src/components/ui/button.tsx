import { Button as ButtonPrimitive } from '@ui-sdk/react/button'
import { cva, type VariantProps } from 'class-variance-authority'
import type { ComponentProps, ReactNode } from 'react'
import { cn } from '../../lib/cn'
import type { IconComponent } from '../../lib/icons'
import { PRESS, Spinner } from '../../lib/ui'
import { useDelayedLoading } from '../../lib/use-delayed-loading'

/**
 * brijr/ui Button primitive built on `@ui-sdk/react/button`, adapted to Gui's compact macOS
 * desktop tokens (28px default height, 12px control type, SF Pro, `no-drag`, `PRESS`).
 */
const buttonVariants = cva(
  `group/button no-drag relative inline-flex shrink-0 items-center justify-center rounded-md border border-transparent bg-clip-padding font-medium whitespace-nowrap transition-[color,background-color,border-color,opacity,transform] outline-none select-none focus-visible:ring-3 focus-visible:ring-line-strong data-pending:cursor-progress data-disabled:cursor-not-allowed [&_svg]:pointer-events-none [&_svg]:shrink-0 motion-safe:active:not-aria-disabled:not-disabled:scale-[0.97] ${PRESS}`,
  {
    variants: {
      variant: {
        default:
          'bg-accent text-accent-fg enabled:not-aria-disabled:hover:bg-accent-hover disabled:bg-fill disabled:text-subtle aria-disabled:bg-fill aria-disabled:text-subtle',
        secondary:
          'border-line-strong bg-raised text-fg shadow-control enabled:not-aria-disabled:hover:tint disabled:opacity-40 aria-disabled:opacity-40',
        ghost:
          'text-muted enabled:not-aria-disabled:hover:bg-hover enabled:not-aria-disabled:hover:text-fg disabled:opacity-40 aria-disabled:opacity-40',
        destructive:
          'bg-danger-soft text-danger enabled:not-aria-disabled:hover:tint disabled:opacity-40 aria-disabled:opacity-40',
        link: 'text-accent-text underline-offset-2 enabled:not-aria-disabled:hover:underline disabled:opacity-40 aria-disabled:opacity-40',
      },
      size: {
        default: 'h-7 gap-1.5 px-2.5 text-small',
        sm: 'h-6 gap-1 px-2 text-small',
        lg: 'h-8 gap-1.5 px-3 text-body',
        icon: 'size-7',
        'icon-sm': 'size-6',
      },
    },
    defaultVariants: {
      variant: 'secondary',
      size: 'default',
    },
  },
)

const ICON_INSET = {
  default: 'pl-2',
  sm: 'pl-1.5',
  lg: 'pl-2.5',
  icon: '',
  'icon-sm': '',
} as const

const TRAILING_INSET = {
  default: 'pr-2',
  sm: 'pr-1.5',
  lg: 'pr-2.5',
  icon: '',
  'icon-sm': '',
} as const

type ButtonProps = Omit<ComponentProps<typeof ButtonPrimitive>, 'className' | 'children'> &
  VariantProps<typeof buttonVariants> & {
    className?: string
    children?: ReactNode
    /** Leading icon, 14px */
    icon?: IconComponent
    /** Trailing glyph, 12px */
    trailingIcon?: IconComponent
    /** Working: disables clicks and shows a spinner after a brief delay */
    loading?: boolean
  }

function Button({
  className,
  variant = 'secondary',
  size = 'default',
  icon: Icon,
  trailingIcon: Trailing,
  loading = false,
  disabled,
  children,
  ...props
}: ButtonProps) {
  const showSpinner = useDelayedLoading(loading)
  const resolvedSize = size ?? 'default'
  return (
    <ButtonPrimitive
      data-variant={variant}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cn(
        buttonVariants({ variant, size: resolvedSize }),
        Icon && ICON_INSET[resolvedSize],
        Trailing && TRAILING_INSET[resolvedSize],
        className,
      )}
      {...props}
    >
      {Icon ? (
        showSpinner ? (
          <Spinner className="size-3.5" />
        ) : (
          <Icon className="size-3.5 shrink-0" aria-hidden="true" />
        )
      ) : null}
      {children !== undefined && children !== null && children !== false && (
        <span className="relative inline-flex min-w-0 items-center justify-center">
          <span
            className={cn('inline-flex min-w-0 items-center', showSpinner && !Icon && 'invisible')}
          >
            {children}
          </span>
          {showSpinner && !Icon && (
            <Spinner className="absolute top-1/2 left-1/2 size-3.5 -translate-x-1/2 -translate-y-1/2" />
          )}
        </span>
      )}
      {Trailing && <Trailing className="size-3 shrink-0 opacity-70" aria-hidden="true" />}
    </ButtonPrimitive>
  )
}

export { Button, buttonVariants }
