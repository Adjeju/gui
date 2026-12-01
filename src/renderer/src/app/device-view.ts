import { MAX_DEVICE_TEXT } from '../../../shared/bounded'
import {
  type DevicePoint,
  deviceFromView,
  devicePoint,
  deviceRect,
  onScreen,
  pointsFromDevice,
  type ViewPoint,
  viewFromViewport,
  viewportPoint,
} from '../../../shared/coords'
import type { DeviceInput, RunningDevice } from '../../../shared/device'
import { placeFrame } from '../../../shared/layout'
import type { Rect } from '../../../shared/types'

/*
 * Where a phone's screen is drawn, and the Mac's pointer, wheel and keys as what a finger and
 * the phone's keyboard do (app/device-screen.tsx).
 */

type Screen = Pick<RunningDevice, 'screen' | 'scale'>

/** Corner radius of a modern Face ID iPhone display, in logical iOS points. */
export const IPHONE_CORNER_RADIUS_PT = 55

/**
 * Where the screen goes in `area`: at its size in points, as a device frame (`placeFrame`).
 * `scale` is view pixels per device pixel, as the converters in shared/coords.ts take it,
 * and `radius` is the display's corner radius in view pixels.
 */
export function placeDevice({ screen, scale }: Screen, area: Rect) {
  const points = pointsFromDevice(deviceRect(0, 0, screen.width, screen.height), scale)
  const placed = placeFrame(points, area)
  const radius = viewFromViewport(viewportPoint(IPHONE_CORNER_RADIUS_PT, 0), placed.scale).x
  return { bounds: placed.bounds, scale: placed.scale / scale, radius }
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

/** The device pixel at `at` in the view, or the nearest one on the screen. */
export function devicePixelAt(at: ViewPoint, scale: number, screen: Screen['screen']): DevicePoint {
  return onScreen(deviceFromView(at, scale), screen)
}

interface Key {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  isComposing: boolean
}

/** What a key types on the phone; null for one that's Gui's or the system's. */
export function typedText({ key, metaKey, ctrlKey, isComposing }: Key): string | null {
  if (metaKey || ctrlKey || isComposing) return null
  if (key === 'Enter') return '\n'
  if (key === 'Backspace') return '\b'
  return [...key].length === 1 ? key : null
}

/** What a paste types: as much as a phone takes (MAX_DEVICE_TEXT), and no more. */
export const pastedText = (pasted: string) =>
  pasted.replaceAll(/\r\n?/g, '\n').slice(0, MAX_DEVICE_TEXT)

/** The one finger the mouse and the wheel are. */
export const POINTER = 0

/** The wheel at rest this long is the finger lifting. */
export const WHEEL_PAUSE_MS = 100
/** A scroll shorter than this many points is nothing: the phone would take it for a tap. */
const TAP_SLOP = 12
/** Where a drag may start, as shares of the screen: from its edges, swipes are the system's. */
const EDGE = 0.1
/** Minimum travel (as a share of the axis) before a re-grab pulls the start point away from the cursor. */
const REGRAB_MIN_TRAVEL = 0.35
/** Safe middle band (as shares of the axis) for re-grabs, clear of bars, sheets and keyboards. */
const REGRAB_LOW = 0.3
const REGRAB_HIGH = 0.6

function regrabAxis(clamped: number, size: number, delta: number): number {
  const minTravel = size * REGRAB_MIN_TRAVEL
  if (delta > 0 && clamped < minTravel) {
    return Math.round(clamp(size * REGRAB_HIGH, 0, size - 1))
  }
  if (delta < 0 && size - 1 - clamped < minTravel) {
    return Math.round(clamp(size * REGRAB_LOW, 0, size - 1))
  }
  return clamped
}

/**
 * The wheel as a finger: down at the cursor, along with the scrolling, up once it pauses. A
 * finger that reaches the screen's edge lifts and starts again at the cursor, or from the safe
 * middle band when the cursor leaves too little room in the scroll direction.
 */
export class WheelDrag {
  private from: DevicePoint | null = null
  private at: DevicePoint | null = null
  private down = false
  /** Which axes hit the screen edge on the last lift, so the next grab can pull off the edge if needed. */
  private regrabX = false
  private regrabY = false
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly device: Screen,
    private readonly send: (input: DeviceInput) => void,
  ) {}

  /** Scrolled by `delta` (device pixels, as the wheel says) with the cursor at `cursor`. */
  wheel(cursor: DevicePoint, delta: DevicePoint) {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => this.end(), WHEEL_PAUSE_MS)
    const { width, height } = this.device.screen
    if (!this.from) {
      const minX = Math.round(clamp(width * EDGE, 0, width - 1))
      const maxX = Math.round(clamp(width * (1 - EDGE), 0, width - 1))
      const minY = Math.round(clamp(height * EDGE, 0, height - 1))
      const maxY = Math.round(clamp(height * (1 - EDGE), 0, height - 1))
      const clampedX = Math.round(clamp(cursor.x, minX, maxX))
      const clampedY = Math.round(clamp(cursor.y, minY, maxY))
      const horizontal = Math.abs(delta.x) > Math.abs(delta.y)
      const x = this.regrabX && horizontal ? regrabAxis(clampedX, width, delta.x) : clampedX
      const y = this.regrabY && delta.y !== 0 ? regrabAxis(clampedY, height, delta.y) : clampedY
      this.from = devicePoint(x, y)
      this.regrabX = false
      this.regrabY = false
    }
    const last = this.at ?? this.from
    // The content follows the finger, so it goes the other way.
    const x = last.x - delta.x
    const y = last.y - delta.y
    const next = devicePoint(
      clamp(Math.round(x), 0, width - 1),
      clamp(Math.round(y), 0, height - 1),
    )
    this.at = next
    if (!this.down) {
      const moved = Math.hypot(next.x - this.from.x, next.y - this.from.y)
      if (moved < TAP_SLOP * this.device.scale) return
      this.down = true
      this.touch('down', this.from)
    }
    this.touch('move', next)
    const hitX = next.x <= 0 || next.x >= width - 1
    const hitY = next.y <= 0 || next.y >= height - 1
    if (hitX || hitY) {
      this.lift()
      this.regrabX = hitX
      this.regrabY = hitY
    }
  }

  /** The finger lifts now: the wheel paused, or the mouse was pressed. */
  end() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.lift()
  }

  private lift() {
    if (this.down && this.at) this.touch('up', this.at)
    this.down = false
    this.from = null
    this.at = null
    this.regrabX = false
    this.regrabY = false
  }

  private touch(phase: 'down' | 'move' | 'up', at: DevicePoint) {
    this.send({ kind: 'touch', phase, pointer: POINTER, at })
  }
}
