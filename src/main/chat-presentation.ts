import type { BrowserWindow, WebContents } from 'electron'
import { project } from '../shared/motion'
import type { ChatForm, PanelCorner, Rect } from '../shared/types'
import { onDisplayFrames, type Point, prefersReducedMotion } from './panel-flight'
import type { ChatSize } from './prefs'

/** A window appearing fades in over this long (--motion-fade), unless motion is reduced. */
const WINDOW_FADE_MS = 150

/**
 * Fades a window in as it's shown (a popped-out chat), so it arrives rather than blinks on, on
 * the frames of `contents` (the page it shows). Opacity only, which macOS draws for any window;
 * with reduced motion it's simply there.
 */
export function fadeIn(win: BrowserWindow, contents: WebContents) {
  if (prefersReducedMotion()) return
  win.setOpacity(0)
  const start = performance.now()
  const stop = onDisplayFrames(contents, () => {
    if (win.isDestroyed()) return stop()
    const t = Math.min(1, (performance.now() - start) / WINDOW_FADE_MS)
    // Eases out, as every arrival does (--ease-out).
    win.setOpacity(1 - (1 - t) ** 3)
    if (t === 1) stop()
  })
}

/** Space the floating panel leaves around itself in the window. */
export const PANEL_MARGIN = 12

/** The anchor at `corner` of `area` (the canvas) that puts the floating panel at `rect`. */
export function anchorFor(rect: Rect, area: Rect, corner: PanelCorner): Anchor {
  return {
    x: corner.x,
    y: corner.y,
    dx: corner.x === 'left' ? rect.x - area.x : area.x + area.width - rect.x - rect.width,
    dy: corner.y === 'top' ? rect.y - area.y : area.y + area.height - rect.y - rect.height,
  }
}

/** The point at `rect`'s `corner`. */
export function cornerPoint(rect: Rect, corner: PanelCorner): Point {
  return {
    x: corner.x === 'left' ? rect.x : rect.x + rect.width,
    y: corner.y === 'top' ? rect.y : rect.y + rect.height,
  }
}

/** A box of `size` in `rect`'s `corner`. */
export function inCorner(rect: Rect, size: ChatSize, corner: PanelCorner): Rect {
  return {
    x: corner.x === 'left' ? rect.x : rect.x + rect.width - size.width,
    y: corner.y === 'top' ? rect.y : rect.y + rect.height - size.height,
    width: size.width,
    height: size.height,
  }
}

/**
 * The canvas a floating panel leaves uncovered above or below it on a short window, so the top
 * of the page (its heading) stays in view. All of it on a canvas up to SHORT_CANVAS tall,
 * easing to none at TALL_CANVAS, where the panel can be as tall as the canvas again.
 */
const PAGE_CLEAR = 240
const SHORT_CANVAS = 600
const TALL_CANVAS = 800

/**
 * The largest the floating panel can be: the window's width, and the canvas's (`area`)
 * height less what a short window keeps clear, but not below `minHeight` while it fits.
 */
export function maxFloatingSize(contentWidth: number, area: Rect, minHeight: number): ChatSize {
  const fits = area.height - PANEL_MARGIN * 2
  const short = Math.min(1, Math.max(0, (TALL_CANVAS - area.height) / (TALL_CANVAS - SHORT_CANVAS)))
  const clear = Math.max(PANEL_MARGIN * 2, Math.round(PAGE_CLEAR * short))
  return {
    width: contentWidth - PANEL_MARGIN * 2,
    height: Math.min(fits, Math.max(area.height - clear, minHeight)),
  }
}

/** A corner of the canvas, and how far the floating panel's own corner there is from it. */
export interface Anchor extends PanelCorner {
  /** From the canvas's left or right edge */
  dx: number
  /** From the canvas's top or bottom edge */
  dy: number
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), Math.max(min, max))
}

/**
 * Places a floating box of `size` (the panel, its message box, or its bubble) from its anchored
 * corner (at `point` while dragged, flying, or held, or at `anchor` inside `area`), clamped to
 * the window's horizontal bounds and `[highest, bottom]` vertically.
 */
export function placeFloatingRect({
  size,
  area,
  anchor,
  point,
  contentWidth,
  highest,
  bottom,
}: {
  size: ChatSize
  area: Rect
  anchor: Anchor
  point: Point | null
  contentWidth: number
  highest: number
  bottom: number
}): Rect {
  const corner = point ?? {
    x: anchor.x === 'left' ? area.x + anchor.dx : area.x + area.width - anchor.dx,
    y: anchor.y === 'top' ? area.y + anchor.dy : area.y + area.height - anchor.dy,
  }
  const left = anchor.x === 'left' ? corner.x : corner.x - size.width
  const top = anchor.y === 'top' ? corner.y : corner.y - size.height
  return {
    x: Math.round(clamp(left, 0, contentWidth - size.width)),
    y: Math.round(clamp(top, highest, bottom)),
    width: size.width,
    height: size.height,
  }
}

/**
 * Places the floating panel or its bubble. At rest (`point === null`), the bubble sits in the
 * panel's anchored corner (`inCorner`) so clamping a tight window never separates the two; while
 * dragged, flying, or held (`point !== null`), the bubble clamps to its own size so it can reach
 * every edge of the window.
 */
export function placeFloatingForm({
  form,
  panelSize,
  bubbleSize,
  area,
  anchor,
  point,
  contentWidth,
  highest,
  bottomEdge,
}: {
  form: ChatForm
  panelSize: ChatSize
  bubbleSize: ChatSize
  area: Rect
  anchor: Anchor
  point: Point | null
  contentWidth: number
  highest: number
  bottomEdge: number
}): Rect {
  if (form === 'bubble' && point === null) {
    const panel = placeFloatingRect({
      size: panelSize,
      area,
      anchor,
      point: null,
      contentWidth,
      highest,
      bottom: bottomEdge - panelSize.height,
    })
    return inCorner(panel, bubbleSize, anchor)
  }
  const size = form === 'bubble' ? bubbleSize : panelSize
  return placeFloatingRect({
    size,
    area,
    anchor,
    point,
    contentWidth,
    highest,
    bottom: bottomEdge - size.height,
  })
}

/**
 * The corner of `area` a floating box at `rect`, let go at `velocity`, lands in: where its
 * center projects to.
 */
export function landingCorner(rect: Rect, area: Rect, velocity: Point): PanelCorner {
  const landing = {
    x: project(rect.x + rect.width / 2, velocity.x),
    y: project(rect.y + rect.height / 2, velocity.y),
  }
  return {
    x: landing.x < area.x + area.width / 2 ? 'left' : 'right',
    y: landing.y < area.y + area.height / 2 ? 'top' : 'bottom',
  }
}
