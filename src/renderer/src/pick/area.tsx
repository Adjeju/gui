import type { ReactNode, PointerEvent as ReactPointerEvent } from 'react'
import type { Point, Rect } from '../../../shared/types'
import { cn } from '../lib/cn'
import { Counter, Kbd } from '../lib/ui'

/*
 * An area being dragged out, what's been picked, and the hint, as Design mode draws them: over the page
 * (pick/overlay.tsx) and over a phone's screen (app/device-screen.tsx). Places are in the
 * overlay's own pixels, from its top-left corner; `room` is its size.
 */

type Room = { width: number; height: number }

/** A press that moves less than this is a click; further, a drag for an area. */
export const DRAG_THRESHOLD = 4
/** Smaller than this either way, a drag is taken as a click after all. */
const MIN_AREA = 8
/** The label's height (h-5) */
const LABEL_HEIGHT = 20
/** Between the label and the outline, so the label doesn't sit on what's above the element */
const LABEL_GAP = 4
/** Labels this close to the right edge hang from the outline's right end instead */
const LABEL_ROOM = 180

export const isArea = ({ width, height }: Rect) => width >= MIN_AREA && height >= MIN_AREA

/** The area, with its size at `scale`. */
export function DraggedArea({
  area,
  scale,
  room,
  radius,
}: {
  area: Rect
  scale: number
  room: Room
  /** Clips the dimmed scrim to a phone's rounded screen while leaving the size label unclipped. */
  radius?: number
}) {
  const box = (
    <div
      data-dragged-area=""
      className="pointer-events-none absolute rounded-sm border border-accent bg-accent-soft"
      // What's outside the area dims, the way a screenshot tool shows what it takes.
      style={{ ...place(area), boxShadow: '0 0 0 100vmax var(--scrim)' }}
    />
  )
  return (
    <>
      {radius ? (
        <div
          className="pointer-events-none absolute inset-0 overflow-hidden"
          style={{ borderRadius: radius }}
        >
          {box}
        </div>
      ) : (
        box
      )}
      <AreaLabel rect={area} room={room} below>
        <span className="tabular-nums">
          {Math.round(area.width / scale)} × {Math.round(area.height / scale)}
        </span>
      </AreaLabel>
    </>
  )
}

/** The outline's name tag: over its top-left corner, or inside it when there's no room above. */
export function AreaLabel({
  rect,
  room,
  below = false,
  children,
}: {
  rect: Rect
  room: Room
  below?: boolean
  children: ReactNode
}) {
  const nearRight = rect.x > room.width - LABEL_ROOM
  const top = below
    ? Math.min(rect.y + rect.height + LABEL_GAP, room.height - LABEL_HEIGHT)
    : rect.y >= LABEL_HEIGHT + LABEL_GAP
      ? rect.y - LABEL_HEIGHT - LABEL_GAP
      : Math.max(rect.y + LABEL_GAP, 2)
  const right = Math.max(2, room.width - rect.x - rect.width)
  const left = Math.max(2, rect.x)
  // Never past the view's far edge: a long name truncates instead.
  const horizontal = nearRight
    ? { right, maxWidth: room.width - right - 2 }
    : { left, maxWidth: room.width - left - 2 }
  return (
    <div
      data-label=""
      className="pointer-events-none absolute flex h-5 items-center gap-1.5 overflow-hidden whitespace-nowrap rounded-sm bg-accent px-1.5 text-caption text-accent-fg shadow-raised"
      style={{ top, ...horizontal }}
    >
      {children}
    </div>
  )
}

export function PickHint({
  shown,
  inset,
  children,
}: {
  shown: boolean
  /** Top offset in px, so the pill stays clear of a phone's rounded top corners */
  inset?: number
  children: ReactNode
}) {
  return (
    <div
      aria-hidden={!shown}
      className={cn(
        // As wide as its words, up to the overlay's width less the margins (a phone frame is
        // narrow): then whole phrases wrap to a second row, never a phrase across two.
        'pointer-events-none absolute top-2 right-2 left-2 flex w-fit flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-line bg-overlay px-2.5 py-1.5 text-small text-muted shadow-popover transition-opacity duration-(--motion-panel) *:whitespace-nowrap',
        shown
          ? 'opacity-100'
          : 'opacity-0 duration-(--motion-exit) ease-out motion-reduce:duration-(--motion-fade)',
      )}
      style={inset ? { top: Math.max(8, inset) } : undefined}
    >
      {/* Gestures in words, keys as keycaps */}
      {children}
      <span className="flex items-center gap-1">
        <Kbd>Esc</Kbd> when done
      </span>
    </div>
  )
}

export function ClickHint({ what }: { what: string }) {
  return (
    <span>
      <span className="font-medium text-fg">Click</span> {what}
    </span>
  )
}

export function DragHint() {
  return (
    <span>
      <span className="font-medium text-fg">Drag</span> for a screenshot
    </span>
  )
}

export function rectBetween(a: Point, b: Point): Rect {
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  return { x, y, width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) }
}

export const place = (rect: Rect) => ({
  left: rect.x,
  top: rect.y,
  width: rect.width,
  height: rect.height,
})

export function Outline({
  rect,
  kind,
  children,
}: {
  rect: Rect
  kind: 'hover' | 'picked'
  children?: ReactNode
}) {
  return (
    <div
      data-outline={kind}
      className={cn(
        'pointer-events-none absolute rounded-sm border-accent',
        kind === 'hover'
          ? 'border bg-accent-soft'
          : 'motion-safe:animate-fade-in motion-reduce:animate-row-fade border-2',
      )}
      style={place(rect)}
    >
      {children}
    </div>
  )
}

/** Something picked, with the number its marker in the message box shows and optional inline note. */
export function PickedOutline({
  rect,
  number,
  note,
  editing = false,
  onEditNote,
}: {
  rect: Rect
  number: number
  note?: string
  editing?: boolean
  onEditNote?: () => void
}) {
  // Inside the corner when the element is at the view's edge, where it'd be cut off.
  const corner = rect.x < 8 || rect.y < 8 ? 'top-0.5 left-0.5' : '-top-2 -left-2'
  if (!onEditNote) {
    return (
      <Outline rect={rect} kind="picked">
        <Counter data-pick-badge={number} className={cn('absolute shadow-raised', corner)}>
          {number}
        </Counter>
      </Outline>
    )
  }
  const stop = (event: ReactPointerEvent) => event.stopPropagation()
  return (
    <Outline rect={rect} kind="picked">
      <div className={cn('absolute flex items-center gap-1', corner)}>
        <button
          type="button"
          data-pick-badge={number}
          title={note ? 'Edit note' : 'Add a note'}
          aria-label={
            note ? `Edit note for selection ${number}` : `Add a note to selection ${number}`
          }
          onPointerDown={stop}
          onPointerMove={stop}
          onPointerUp={stop}
          onClick={(event) => {
            event.stopPropagation()
            onEditNote()
          }}
          className="pointer-events-auto flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-full bg-accent text-caption font-medium text-accent-fg tabular-nums shadow-raised transition-[transform,opacity] motion-safe:[@media(hover:hover)_and_(pointer:fine)]:hover:scale-110 motion-safe:active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
        >
          {number}
        </button>
        {note && !editing && (
          <button
            type="button"
            data-pick-note-pill=""
            title={note}
            aria-label={`Edit note for selection ${number}: ${note}`}
            onPointerDown={stop}
            onPointerMove={stop}
            onPointerUp={stop}
            onClick={(event) => {
              event.stopPropagation()
              onEditNote()
            }}
            className="pointer-events-auto max-w-44 cursor-pointer truncate rounded-md border border-line bg-overlay px-1.5 py-0.5 text-caption font-medium text-fg shadow-raised transition-[background-color,border-color,transform] hover:border-line-strong hover:bg-raised motion-safe:active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
          >
            {note}
          </button>
        )}
      </div>
    </Outline>
  )
}
