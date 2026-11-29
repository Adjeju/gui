import type { Rect } from './types'

/**
 * Geometry main and the renderer both lay out against: main positions windows and native
 * views with it, the renderer draws the matching chrome.
 */

/** The window's toolbar; main lays the preview out below it. */
export const TOOLBAR_HEIGHT = 44

/** Where the window's traffic lights sit (main and Settings windows). */
export const TRAFFIC_LIGHTS = { x: 16, y: 15 } as const

/** The tab row above the toolbar, shown while a window has two or more tabs (tab-strip.tsx). */
export const TAB_ROW_HEIGHT = 36

/** The traffic lights while the tab row shows: centered in it. */
export const TAB_ROW_TRAFFIC_LIGHTS = { x: 16, y: 11 } as const

/** Focus mode's title bar, all there is above the preview: room to drag the window by. */
export const FOCUS_BAR_HEIGHT = 28

/** The traffic lights in focus mode's title bar: centered in it. */
export const FOCUS_TRAFFIC_LIGHTS = { x: 16, y: 7 } as const

/** Room the toolbar leaves on its left for the traffic lights. */
export const TRAFFIC_LIGHTS_INSET = 84

/** Transparent margin around the floating chat panel, so its shadow isn't clipped. */
export const PANEL_SHADOW_MARGIN = 18

/** The floating panel while the user picks an element: a round button at its anchored corner. */
export const BUBBLE = { width: 44, height: 44 } as const

/** Room a device frame (a fixed viewport) leaves around it on the canvas. */
export const FRAME_MARGIN = 24

/** The line above a device frame that names it: "Laptop · 1440 × 900 · 80%". */
export const FRAME_LABEL_HEIGHT = 24

/** Chromium's emulation needs a positive scale; a canvas this small shows nothing useful anyway. */
const MIN_FRAME_SCALE = 0.05

/**
 * Where a device frame of `size` goes in `area`: centered with its label above it, at its
 * size or scaled down to fit (or to `zoom`), never up.
 */
export function placeFrame(
  size: { width: number; height: number },
  area: Rect,
  zoom: number | null = null,
): { bounds: Rect; scale: number } {
  const room = {
    width: area.width - FRAME_MARGIN * 2,
    height: area.height - FRAME_MARGIN * 2 - FRAME_LABEL_HEIGHT,
  }
  const fit = Math.min(1, room.width / size.width, room.height / size.height)
  // In thousandths, so a layout that changed nothing re-emulates nothing.
  const largest = Math.max(MIN_FRAME_SCALE, Math.floor(fit * 1000) / 1000)
  const scale = zoom === null ? largest : Math.min(zoom, largest)
  const width = Math.round(size.width * scale)
  const height = Math.round(size.height * scale)
  // The label and the frame below it, centered together.
  const bounds = {
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + FRAME_LABEL_HEIGHT + (area.height - FRAME_LABEL_HEIGHT - height) / 2),
    width,
    height,
  }
  return { bounds, scale }
}

/** The rulers along the canvas's top and left edges (⇧R), which the preview moves over for. */
export const RULER_SIZE = 20

/**
 * The drawer under the canvas (⌘J): how tall its terminal area is, under its 36px tab row.
 * The user drags its top edge; Gui remembers the height (prefs `drawerHeight`).
 */
export const DRAWER_HEIGHT = {
  /** Where it starts, and where a double-click on its edge puts it back */
  default: 224,
  /** About seven lines, under the tab row */
  min: 120,
  /** One arrow key on its edge */
  step: 16,
} as const

/** The strip of the canvas the drawer always leaves above it, so the preview stays usable. */
export const DRAWER_CANVAS_MIN = 160

/**
 * How tall the drawer's terminal area is drawn: the remembered `height`, kept at least the
 * minimum and leaving the canvas `DRAWER_CANVAS_MIN` of `room`, the height the canvas and the
 * terminal area share. A window too short for the remembered height draws less, and the
 * height is still remembered; too short even for both minimums, the drawer keeps its own.
 */
export function drawerHeight(height: number, room: number): number {
  const max = Math.max(DRAWER_HEIGHT.min, Math.floor(room) - DRAWER_CANVAS_MIN)
  return Math.round(Math.min(Math.max(height, DRAWER_HEIGHT.min), max))
}
