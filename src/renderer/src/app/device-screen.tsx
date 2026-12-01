import {
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import {
  deviceFromView,
  deviceRectFromPoints,
  deviceRectFromView,
  type ViewPoint,
  viewPoint,
  viewPointFrom,
  viewRectFrom,
  viewRectFromDevice,
} from '../../../shared/coords'
import {
  DEVICE_NEED_KEY,
  DEVICE_PORT,
  DEVICE_UNDRAWN,
  type DeviceFrame,
  type DeviceInput,
  type RunningDevice,
} from '../../../shared/device'
import type { PhonePicks, Point, Rect } from '../../../shared/types'
import { gui } from '../lib/api'
import { cn } from '../lib/cn'
import { Button } from '../lib/ui'
import {
  ClickHint,
  DRAG_THRESHOLD,
  DraggedArea,
  DragHint,
  isArea,
  PickedOutline,
  PickHint,
  rectBetween,
} from '../pick/area'
import { DeviceFrame as FrameEdge } from './device-frame'
import { FramePainter } from './device-frames'
import {
  devicePixelAt,
  POINTER,
  pastedText,
  placeDevice,
  typedText,
  WheelDrag,
} from './device-view'

/** A wheel's line, for one that counts in lines (the event's `deltaMode`) */
const LINE = 16

/**
 * A phone's screen in the web preview's place, and the pointer, wheel and keys (while it has
 * the keyboard) that go to it.
 */
export function DeviceScreen({
  device,
  session,
  selecting,
  agentActive = false,
  picks,
  views,
}: {
  device: RunningDevice
  session: string
  /** Design mode is on: a drag picks an area, and the phone gets none of it */
  selecting: boolean
  agentActive?: boolean
  /** What's been picked there */
  picks: PhonePicks
  /** A click picks a view: it's an Expo app's screen */
  views: boolean
}) {
  const area = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const { screen, scale } = device

  useLayoutEffect(() => {
    const el = area.current
    if (!el) return
    const measure = () => setSize({ width: el.clientWidth, height: el.clientHeight })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => (canvas.current ? watch(session, canvas.current) : undefined), [session])

  const placed = placeDevice(device, { x: 0, y: 0, ...size })
  const { bounds, radius } = placed
  // As they are now, for the wheel's listener and a press that outlasts a render.
  const now = useRef({ placed, device, session })
  now.current = { placed, device, session }
  const pressed = useRef(false)

  const send = (input: DeviceInput) => gui.deviceInput(now.current.session, input)
  const pixel = (event: { offsetX: number; offsetY: number }) =>
    devicePixelAt(
      viewPoint(event.offsetX, event.offsetY),
      now.current.placed.scale,
      now.current.device.screen,
    )

  const wheel = useRef<WheelDrag | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `send` reads what's current; another screen starts over.
  useEffect(() => {
    const drag = new WheelDrag({ screen, scale }, send)
    wheel.current = drag
    return () => drag.end()
  }, [session, screen.width, screen.height, scale])

  const touch = (phase: 'down' | 'move' | 'up', event: ReactPointerEvent) =>
    send({ kind: 'touch', phase, pointer: POINTER, at: pixel(event.nativeEvent) })
  const release = (event: ReactPointerEvent) => {
    if (!pressed.current) return
    pressed.current = false
    touch('up', event)
  }

  return (
    <div ref={area} className="absolute inset-0 overflow-clip">
      <FrameEdge
        rect={bounds}
        radius={radius}
        name={device.name}
        agentActive={agentActive}
        trailing={
          <Button
            variant="ghost"
            size="sm"
            className="-mr-2 shrink-0"
            onClick={() => send({ kind: 'key', key: 'home' })}
          >
            Home
          </Button>
        }
      />
      <canvas
        ref={canvas}
        aria-label={`${device.name} screen`}
        tabIndex={0}
        inert={selecting}
        data-device-screen=""
        className="absolute touch-none bg-surface"
        style={{
          left: bounds.x,
          top: bounds.y,
          width: bounds.width,
          height: bounds.height,
          borderRadius: radius,
        }}
        onPointerDown={(event) => {
          if (event.button !== 0 || pressed.current) return
          wheel.current?.end()
          pressed.current = true
          event.currentTarget.setPointerCapture(event.pointerId)
          touch('down', event)
        }}
        onPointerMove={(event) => pressed.current && touch('move', event)}
        onPointerUp={(event) => event.button === 0 && release(event)}
        onPointerCancel={release}
        onLostPointerCapture={release}
        onWheel={(event) => {
          // With ⌃ it's a pinch, which the phone doesn't get.
          if (pressed.current || event.ctrlKey) return
          const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? LINE : 1
          const delta = viewPoint(event.deltaX * unit, event.deltaY * unit)
          wheel.current?.wheel(pixel(event.nativeEvent), deviceFromView(delta, placed.scale))
        }}
        onKeyDown={(event) => {
          const text = typedText(event.nativeEvent)
          if (text === null) return
          // Typed: not the chrome's own keys (⇧R), nor the page's.
          event.preventDefault()
          send({ kind: 'text', text })
        }}
        onPaste={(event) => {
          event.preventDefault()
          const text = pastedText(event.clipboardData.getData('text/plain'))
          if (text) send({ kind: 'text', text })
        }}
      />
      {selecting && (
        <AreaPick
          bounds={bounds}
          radius={radius}
          device={device}
          scale={placed.scale}
          picks={picks}
          onView={
            views
              ? (at) => gui.pickDeviceView(session, devicePixelAt(at, placed.scale, screen))
              : null
          }
          onArea={(area) =>
            gui.pickDeviceArea(session, deviceRectFromView(viewRectFrom(area), placed.scale))
          }
        />
      )}
    </div>
  )
}

/**
 * Design mode over the phone's screen at `bounds`, as over the page (pick/overlay.tsx): a drag
 * picks an area, and a click a view where it's an app whose views Gui finds. `scale` is view
 * pixels per device pixel.
 */
function AreaPick({
  bounds,
  radius,
  device,
  scale,
  picks,
  onView,
  onArea,
}: {
  bounds: Rect
  radius: number
  device: RunningDevice
  scale: number
  picks: PhonePicks
  onView: ((at: ViewPoint) => void) | null
  onArea: (area: Rect) => void
}) {
  const overlay = useRef<HTMLDivElement>(null)
  const press = useRef<{ start: Point; dragging: boolean } | null>(null)
  const [area, setArea] = useState<Rect | null>(null)
  const [hint, setHint] = useState(true)

  // Esc is heard here.
  useEffect(() => overlay.current?.focus({ preventScroll: true }), [])

  const pointAt = (event: ReactPointerEvent): Point => {
    const corner = event.currentTarget.getBoundingClientRect()
    return {
      x: Math.min(Math.max(event.clientX - corner.left, 0), bounds.width),
      y: Math.min(Math.max(event.clientY - corner.top, 0), bounds.height),
    }
  }
  const letGo = () => {
    press.current = null
    setArea(null)
  }

  return (
    <div
      ref={overlay}
      role="application"
      aria-label="Design mode"
      tabIndex={-1}
      data-device-pick=""
      className={cn(
        'absolute touch-none outline-none',
        picks.busy ? 'cursor-progress' : 'cursor-crosshair',
      )}
      style={{
        left: bounds.x,
        top: bounds.y,
        width: bounds.width,
        height: bounds.height,
        borderRadius: radius,
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return
        event.currentTarget.setPointerCapture(event.pointerId)
        press.current = { start: pointAt(event), dragging: false }
        if (onView) setHint(false)
      }}
      onPointerMove={(event) => {
        const pressed = press.current
        if (!pressed) return
        const at = pointAt(event)
        const moved = Math.hypot(at.x - pressed.start.x, at.y - pressed.start.y)
        if (!pressed.dragging && moved < DRAG_THRESHOLD) return
        pressed.dragging = true
        setHint(false)
        setArea(rectBetween(pressed.start, at))
      }}
      onPointerUp={(event) => {
        const pressed = press.current
        if (!pressed || event.button !== 0) return
        letGo()
        const picked = rectBetween(pressed.start, pointAt(event))
        if (pressed.dragging && isArea(picked)) onArea(picked)
        else if (!picks.busy) onView?.(viewPointFrom(pressed.start))
      }}
      onPointerCancel={letGo}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return
        // Focus mode's Esc is for later.
        event.preventDefault()
        // Mid-drag it lets go of the area, and picking goes on.
        if (press.current?.dragging) letGo()
        else gui.stopSelecting()
      }}
    >
      {picks.picked.map(({ id, number, rect }) => (
        <PickedOutline
          key={id}
          number={number}
          rect={viewRectFromDevice(deviceRectFromPoints(viewRectFrom(rect), device.scale), scale)}
        />
      ))}
      {area && (
        <DraggedArea area={area} scale={scale * device.scale} room={bounds} radius={radius} />
      )}
      <PickHint shown={hint} inset={radius}>
        {onView && <ClickHint what="a view" />}
        <DragHint />
      </PickHint>
    </div>
  )
}

/** Draws a phone's frames on `canvas` until told to stop (shared/device.ts). */
function watch(session: string, canvas: HTMLCanvasElement) {
  let port: MessagePort | null = null
  const painter = new FramePainter(
    canvas,
    () => port?.postMessage(DEVICE_UNDRAWN),
    () => port?.postMessage(DEVICE_NEED_KEY),
  )
  const onPort = (event: MessageEvent) => {
    if (event.source !== window || event.data?.type !== DEVICE_PORT) return
    if (event.data.session !== session) return
    const opened = event.ports[0]
    if (!opened) return
    window.removeEventListener('message', onPort)
    port = opened
    opened.onmessage = ({ data: frame }: MessageEvent<DeviceFrame>) => {
      void painter.draw(frame).finally(() => opened.postMessage(null))
    }
  }
  window.addEventListener('message', onPort)
  gui.watchDevice(session)
  return () => {
    window.removeEventListener('message', onPort)
    port?.close()
    painter.close()
  }
}
