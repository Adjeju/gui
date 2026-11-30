import type { ReactNode } from 'react'
import { FRAME_LABEL_HEIGHT } from '../../../shared/layout'
import type { Rect } from '../../../shared/types'
import { cn } from '../lib/cn'

/**
 * The edge and shadow around a device's screen on the canvas, at `rect`, and its name above,
 * with a control at the name's end when it has one.
 */
export function DeviceFrame({
  rect,
  name,
  detail,
  trailing,
  radius,
  agentActive = false,
  agentViewport = false,
}: {
  rect: Rect
  name: string
  detail?: string
  trailing?: ReactNode
  /** Corner radius of the screen inside this frame, in view pixels. */
  radius?: number
  agentActive?: boolean
  agentViewport?: boolean
}) {
  const box = {
    left: rect.x - 1,
    top: rect.y - 1,
    width: rect.width + 2,
    height: rect.height + 2,
    borderRadius: radius ? radius + 1 : undefined,
  }
  return (
    <>
      {/* The device sits on the canvas like a card rather than floating over it, so it takes
          the raised shadow; its strong edge is what sets the screen apart. */}
      <div
        aria-hidden="true"
        data-device-frame=""
        className="pointer-events-none absolute border border-line-strong shadow-raised"
        style={box}
      />
      {/* Soft ambient gradient around the frame while an agent uses it; opacity-only transition. */}
      <div
        aria-hidden="true"
        data-agent-active={agentActive ? '' : undefined}
        className={cn(
          'pointer-events-none absolute border preview-agent-aura transition-opacity duration-(--motion-pop) motion-reduce:transition-none',
          agentActive ? 'opacity-100' : 'opacity-0',
        )}
        style={box}
      />
      <p
        className="absolute flex items-center justify-between gap-2 text-caption whitespace-nowrap text-subtle tabular-nums"
        style={{
          left: rect.x,
          top: rect.y - FRAME_LABEL_HEIGHT,
          height: FRAME_LABEL_HEIGHT,
          // As wide as the screen, so what's at its end is at the screen's.
          minWidth: trailing ? rect.width : undefined,
        }}
      >
        <span>
          <span className="font-medium text-muted">{name}</span>
          {detail}
          {agentViewport && <span className="text-accent-text"> · Checking</span>}
        </span>
        {trailing}
      </p>
    </>
  )
}
