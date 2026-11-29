import {
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { deviceFromView, viewPoint } from '../../../shared/coords'
import {
  DEVICE_PORT,
  type DeviceFrame,
  type DeviceInput,
  type RunningDevice,
} from '../../../shared/device'
import { gui } from '../lib/api'
import { Button } from '../lib/ui'
import { DeviceFrame as FrameEdge } from './device-frame'
import { FramePainter } from './device-frames'
import {
  devicePixelAt,
  POINTER,
  pastedInputs,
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
export function DeviceScreen({ device, session }: { device: RunningDevice; session: string }) {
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
  const { bounds } = placed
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
  // biome-ignore lint/correctness/useExhaustiveDependencies: `send` reads what's current; a turned phone starts over.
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
        name={device.name}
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
        data-device-screen=""
        className="absolute touch-none bg-surface"
        style={{ left: bounds.x, top: bounds.y, width: bounds.width, height: bounds.height }}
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
          for (const input of pastedInputs(event.clipboardData.getData('text/plain'))) send(input)
        }}
      />
    </div>
  )
}

/** Draws a phone's frames on `canvas` until told to stop (shared/device.ts). */
function watch(session: string, canvas: HTMLCanvasElement) {
  const painter = new FramePainter(canvas)
  let port: MessagePort | null = null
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
