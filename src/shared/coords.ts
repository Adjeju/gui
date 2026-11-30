/**
 * Distinct coordinate spaces. Mixing them is a type error: for the preview, page (document)
 * CSS pixels, viewport CSS pixels, and the preview view's scaled pixels are not
 * interchangeable; nor are a phone's pixels, nor the canvas board's and board view's (below).
 */

declare const pagePx: unique symbol
declare const viewportPx: unique symbol
declare const viewPx: unique symbol

export interface PagePoint {
  readonly x: number
  readonly y: number
  readonly [pagePx]: never
}

export interface ViewportPoint {
  readonly x: number
  readonly y: number
  readonly [viewportPx]: never
}

/** Overlay / preview view pixels: page CSS pixels times the device-frame or zoom scale. */
export interface ViewPoint {
  readonly x: number
  readonly y: number
  readonly [viewPx]: never
}

export interface PageRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly [pagePx]: never
}

export interface ViewportRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly [viewportPx]: never
}

export interface ViewRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly [viewPx]: never
}

export const pagePoint = (x: number, y: number) => ({ x, y }) as PagePoint
export const viewportPoint = (x: number, y: number) => ({ x, y }) as ViewportPoint
export const viewPoint = (x: number, y: number) => ({ x, y }) as ViewPoint

export const pageRect = (x: number, y: number, width: number, height: number) =>
  ({ x, y, width, height }) as PageRect
export const viewportRect = (x: number, y: number, width: number, height: number) =>
  ({ x, y, width, height }) as ViewportRect
export const viewRect = (x: number, y: number, width: number, height: number) =>
  ({ x, y, width, height }) as ViewRect

/** Protocol / IPC numbers as a viewport point (CSS pixels in the visible page). */
export const viewportPointFrom = (point: { x: number; y: number }) =>
  viewportPoint(point.x, point.y)
export const viewportRectFrom = (rect: { x: number; y: number; width: number; height: number }) =>
  viewportRect(rect.x, rect.y, rect.width, rect.height)
export const viewPointFrom = (point: { x: number; y: number }) => viewPoint(point.x, point.y)
export const viewRectFrom = (rect: { x: number; y: number; width: number; height: number }) =>
  viewRect(rect.x, rect.y, rect.width, rect.height)
export const pageRectFrom = (rect: { x: number; y: number; width: number; height: number }) =>
  pageRect(rect.x, rect.y, rect.width, rect.height)

/** Document coordinates: viewport plus how far the page is scrolled. */
export function pageFromViewport(point: ViewportPoint, scroll: PagePoint): PagePoint {
  return pagePoint(point.x + scroll.x, point.y + scroll.y)
}

export function viewportFromPage(point: PagePoint, scroll: PagePoint): ViewportPoint {
  return viewportPoint(point.x - scroll.x, point.y - scroll.y)
}

export function pageRectFromViewport(rect: ViewportRect, scroll: PagePoint): PageRect {
  return pageRect(rect.x + scroll.x, rect.y + scroll.y, rect.width, rect.height)
}

export function viewportRectFromPage(rect: PageRect, scroll: PagePoint): ViewportRect {
  return viewportRect(rect.x - scroll.x, rect.y - scroll.y, rect.width, rect.height)
}

export function viewFromViewport(point: ViewportPoint, scale: number): ViewPoint {
  return viewPoint(point.x * scale, point.y * scale)
}

export function viewportFromView(point: ViewPoint, scale: number): ViewportPoint {
  return viewportPoint(point.x / scale, point.y / scale)
}

export function viewRectFromViewport(rect: ViewportRect, scale: number): ViewRect {
  return viewRect(rect.x * scale, rect.y * scale, rect.width * scale, rect.height * scale)
}

export function viewportRectFromView(rect: ViewRect, scale: number): ViewportRect {
  return viewportRect(rect.x / scale, rect.y / scale, rect.width / scale, rect.height / scale)
}

/*
 * A phone's screen (shared/device.ts) has its own pixels, from its top-left corner. The
 * view it's drawn in is in view pixels, from the same corner; `scale` is view pixels per
 * device pixel.
 */

declare const devicePx: unique symbol

export interface DevicePoint {
  readonly x: number
  readonly y: number
  readonly [devicePx]: never
}

export interface DeviceRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly [devicePx]: never
}

export const devicePoint = (x: number, y: number) => ({ x, y }) as DevicePoint
export const deviceRect = (x: number, y: number, width: number, height: number) =>
  ({ x, y, width, height }) as DeviceRect

export function deviceFromView(point: ViewPoint, scale: number): DevicePoint {
  return devicePoint(point.x / scale, point.y / scale)
}

export function deviceRectFromView(rect: ViewRect, scale: number): DeviceRect {
  return deviceRect(rect.x / scale, rect.y / scale, rect.width / scale, rect.height / scale)
}

export function viewFromDevice(point: DevicePoint, scale: number): ViewPoint {
  return viewPoint(point.x * scale, point.y * scale)
}

export function viewRectFromDevice(rect: DeviceRect, scale: number): ViewRect {
  return viewRect(rect.x * scale, rect.y * scale, rect.width * scale, rect.height * scale)
}

/*
 * A picture of the phone's screen: the same corner, at `scale` picture pixels per device pixel.
 * An agent names places in the pixels of the one it was shown.
 */

declare const shotPx: unique symbol

export interface ShotPoint {
  readonly x: number
  readonly y: number
  readonly [shotPx]: never
}

export interface ShotRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly [shotPx]: never
}

export const shotPoint = (x: number, y: number) => ({ x, y }) as ShotPoint

export const shotRect = (x: number, y: number, width: number, height: number) =>
  ({ x, y, width, height }) as ShotRect

export function deviceFromShot(point: ShotPoint, scale: number): DevicePoint {
  return devicePoint(point.x / scale, point.y / scale)
}

export function shotRectFromDevice(rect: DeviceRect, scale: number): ShotRect {
  return shotRect(rect.x * scale, rect.y * scale, rect.width * scale, rect.height * scale)
}

/** The device pixel nearest `point` that's on the phone's screen. */
export function onScreen(
  point: DevicePoint,
  screen: { width: number; height: number },
): DevicePoint {
  const within = (value: number, size: number) => Math.min(Math.max(Math.round(value), 0), size - 1)
  return devicePoint(within(point.x, screen.width), within(point.y, screen.height))
}

/** The whole device pixels `rect` covers of the phone's screen. */
export function onScreenRect(
  rect: DeviceRect,
  screen: { width: number; height: number },
): DeviceRect {
  const left = Math.max(0, Math.floor(rect.x))
  const top = Math.max(0, Math.floor(rect.y))
  const right = Math.min(screen.width, Math.ceil(rect.x + rect.width))
  const bottom = Math.min(screen.height, Math.ceil(rect.y + rect.height))
  return deviceRect(left, top, Math.max(0, right - left), Math.max(0, bottom - top))
}

/** Device pixels in the phone's points, `scale` of them to a point: its CSS pixels. */
export function pointsFromDevice(rect: DeviceRect, scale: number): ViewRect {
  return viewRectFromDevice(rect, 1 / scale)
}

export function pointFromDevice(point: DevicePoint, scale: number): ViewPoint {
  return viewFromDevice(point, 1 / scale)
}

export function deviceRectFromPoints(rect: ViewRect, scale: number): DeviceRect {
  return deviceRectFromView(rect, 1 / scale)
}

/*
 * The canvas board has two spaces of its own. Board pixels are where frames are kept
 * (`BoardFrameLayout`); board-view pixels are the board element's CSS pixels, from its
 * top-left corner, which the camera maps board pixels to. Device pixels are never a rect in
 * script: whatever draws the board is given board-view rects and the display's scale.
 */

declare const boardPx: unique symbol
declare const boardViewPx: unique symbol

export interface BoardPoint {
  readonly x: number
  readonly y: number
  readonly [boardPx]: never
}

export interface BoardRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly [boardPx]: never
}

export interface BoardViewPoint {
  readonly x: number
  readonly y: number
  readonly [boardViewPx]: never
}

export interface BoardViewRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly [boardViewPx]: never
}

export const boardPoint = (x: number, y: number) => ({ x, y }) as BoardPoint
export const boardRect = (x: number, y: number, width: number, height: number) =>
  ({ x, y, width, height }) as BoardRect
export const boardViewPoint = (x: number, y: number) => ({ x, y }) as BoardViewPoint
export const boardViewRect = (x: number, y: number, width: number, height: number) =>
  ({ x, y, width, height }) as BoardViewRect

/** A frame's or a section's place, as the manifest keeps it. */
export const boardRectFrom = (rect: { x: number; y: number; width: number; height: number }) =>
  boardRect(rect.x, rect.y, rect.width, rect.height)

/** Where the board looks: the board point at the view's top-left corner, and its zoom. */
interface BoardCameraLike {
  readonly x: number
  readonly y: number
  readonly zoom: number
}

export function boardViewFromBoard(point: BoardPoint, camera: BoardCameraLike): BoardViewPoint {
  return boardViewPoint((point.x - camera.x) * camera.zoom, (point.y - camera.y) * camera.zoom)
}

export function boardFromBoardView(point: BoardViewPoint, camera: BoardCameraLike): BoardPoint {
  return boardPoint(point.x / camera.zoom + camera.x, point.y / camera.zoom + camera.y)
}

export function boardViewRectFromBoard(rect: BoardRect, camera: BoardCameraLike): BoardViewRect {
  return boardViewRect(
    (rect.x - camera.x) * camera.zoom,
    (rect.y - camera.y) * camera.zoom,
    rect.width * camera.zoom,
    rect.height * camera.zoom,
  )
}

export function boardRectFromBoardView(rect: BoardViewRect, camera: BoardCameraLike): BoardRect {
  return boardRect(
    rect.x / camera.zoom + camera.x,
    rect.y / camera.zoom + camera.y,
    rect.width / camera.zoom,
    rect.height / camera.zoom,
  )
}

/**
 * Room around a picked element in its crop. The turn's after image frames the element
 * with the same margin, so the two line up.
 */
export const CROP_MARGIN = 8
