import type { Rect } from '../../../shared/types'

/**
 * Pure geometry for Option-hover spacing redlines in Design Mode.
 * Inputs (`from`, `to`) are in overlay view pixels; `px` distances are converted back to page CSS
 * pixels by dividing by `scale` so scaled device frames still report true CSS pixel spacing.
 */

export interface MeasureLine {
  orientation: 'h' | 'v'
  x1: number
  y1: number
  x2: number
  y2: number
  px: number
}

export interface MeasureGuide {
  orientation: 'h' | 'v'
  x1: number
  y1: number
  x2: number
  y2: number
}

export interface SpacingMeasurement {
  target: Rect
  lines: MeasureLine[]
  guides: MeasureGuide[]
}

const EPS = 0.5
const SAME_TOLERANCE = 1

const right = (r: Rect) => r.x + r.width
const bottom = (r: Rect) => r.y + r.height
const midX = (r: Rect) => r.x + r.width / 2
const midY = (r: Rect) => r.y + r.height / 2

/** Whether two overlay boxes refer to the same element (within 1 view px on each edge). */
export function sameBox(a: Rect, b: Rect) {
  return (
    Math.abs(a.x - b.x) <= SAME_TOLERANCE &&
    Math.abs(a.y - b.y) <= SAME_TOLERANCE &&
    Math.abs(a.width - b.width) <= SAME_TOLERANCE &&
    Math.abs(a.height - b.height) <= SAME_TOLERANCE
  )
}

function contains(outer: Rect, inner: Rect) {
  return (
    inner.x >= outer.x - EPS &&
    inner.y >= outer.y - EPS &&
    right(inner) <= right(outer) + EPS &&
    bottom(inner) <= bottom(outer) + EPS
  )
}

/**
 * Computes Figma-style spacing lines between `from` (the hovered element) and `to` (the reference
 * element — either the last picked element or `from`'s parent container).
 */
export function measureSpacing(from: Rect, to: Rect, scale: number): SpacingMeasurement | null {
  if (sameBox(from, to)) return null
  const safeScale = scale > 0 ? scale : 1
  const toPx = (dist: number) => Math.round(dist / safeScale)
  const lines: MeasureLine[] = []
  const guides: MeasureGuide[] = []

  const addLine = (orientation: 'h' | 'v', x1: number, y1: number, x2: number, y2: number) => {
    const dist = orientation === 'h' ? Math.abs(x2 - x1) : Math.abs(y2 - y1)
    const px = toPx(dist)
    if (px <= 0) return
    lines.push({
      orientation,
      x1: Math.min(x1, x2),
      y1: Math.min(y1, y2),
      x2: Math.max(x1, x2),
      y2: Math.max(y1, y2),
      px,
    })
  }

  // Case 1: one box encloses the other — measure inner edges to outer container edges.
  if (contains(to, from) || contains(from, to)) {
    const inner = contains(to, from) ? from : to
    const outer = contains(to, from) ? to : from
    const cx = midX(inner)
    const cy = midY(inner)
    addLine('v', cx, outer.y, cx, inner.y)
    addLine('v', cx, bottom(inner), cx, bottom(outer))
    addLine('h', outer.x, cy, inner.x, cy)
    addLine('h', right(inner), cy, right(outer), cy)
    return lines.length > 0 ? { target: to, lines, guides } : null
  }

  // Case 2: separated horizontally and/or vertically.
  const hGapLeft = right(from) < to.x - EPS
  const hGapRight = right(to) < from.x - EPS
  const vGapAbove = bottom(from) < to.y - EPS
  const vGapBelow = bottom(to) < from.y - EPS

  if (hGapLeft || hGapRight) {
    const x1 = hGapLeft ? right(from) : right(to)
    const x2 = hGapLeft ? to.x : from.x
    const oy1 = Math.max(from.y, to.y)
    const oy2 = Math.min(bottom(from), bottom(to))
    let y: number
    if (oy2 > oy1) {
      y = (oy1 + oy2) / 2
    } else {
      y = midY(from)
      const edgeX = hGapLeft ? to.x : right(to)
      const nearY = y < to.y ? to.y : bottom(to)
      guides.push({
        orientation: 'v',
        x1: edgeX,
        y1: Math.min(y, nearY),
        x2: edgeX,
        y2: Math.max(y, nearY),
      })
    }
    addLine('h', x1, y, x2, y)
  }

  if (vGapAbove || vGapBelow) {
    const y1 = vGapAbove ? bottom(from) : bottom(to)
    const y2 = vGapAbove ? to.y : from.y
    const ox1 = Math.max(from.x, to.x)
    const ox2 = Math.min(right(from), right(to))
    let x: number
    if (ox2 > ox1) {
      x = (ox1 + ox2) / 2
    } else {
      x = midX(from)
      const edgeY = vGapAbove ? to.y : bottom(to)
      const nearX = x < to.x ? to.x : right(to)
      guides.push({
        orientation: 'h',
        x1: Math.min(x, nearX),
        y1: edgeY,
        x2: Math.max(x, nearX),
        y2: edgeY,
      })
    }
    addLine('v', x, y1, x, y2)
  }

  // Case 3: partial overlap (neither contains the other, no gap on either axis).
  if (!hGapLeft && !hGapRight && !vGapAbove && !vGapBelow) {
    const cy = midY(from)
    const cx = midX(from)
    if (Math.abs(from.x - to.x) > EPS) addLine('h', from.x, cy, to.x, cy)
    if (Math.abs(from.y - to.y) > EPS) addLine('v', cx, from.y, cx, to.y)
  }

  return lines.length > 0 ? { target: to, lines, guides } : null
}
