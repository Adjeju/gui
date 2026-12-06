import { describe, expect, test } from 'bun:test'
import { measureSpacing, sameBox } from '../src/renderer/src/pick/measure'

describe('measureSpacing', () => {
  test('measures all 4 inset edges for a child inside its parent, skipping 0px edges', () => {
    const parent = { x: 100, y: 100, width: 200, height: 100 }
    const child = { x: 116, y: 112, width: 100, height: 60 }
    const result = measureSpacing(child, parent, 1)
    expect(result?.guides).toEqual([])
    expect(result?.lines).toEqual([
      { orientation: 'v', x1: 166, y1: 100, x2: 166, y2: 112, px: 12 },
      { orientation: 'v', x1: 166, y1: 172, x2: 166, y2: 200, px: 28 },
      { orientation: 'h', x1: 100, y1: 142, x2: 116, y2: 142, px: 16 },
      { orientation: 'h', x1: 216, y1: 142, x2: 300, y2: 142, px: 84 },
    ])

    // Flush top-left child omits 0px top and left edges.
    const flush = { x: 100, y: 100, width: 80, height: 40 }
    expect(measureSpacing(flush, parent, 1)?.lines.map((l) => l.px)).toEqual([60, 120])
  })

  test('measures gaps between separated siblings and adds dashed guides when offset', () => {
    const left = { x: 20, y: 50, width: 80, height: 40 }
    const right = { x: 124, y: 50, width: 80, height: 40 }
    const aligned = measureSpacing(left, right, 1)
    expect(aligned?.guides).toEqual([])
    expect(aligned?.lines).toEqual([{ orientation: 'h', x1: 100, y1: 70, x2: 124, y2: 70, px: 24 }])

    // Diagonally offset siblings get both H and V gap lines plus dashed extension guides.
    const lowerRight = { x: 124, y: 120, width: 80, height: 40 }
    const diag = measureSpacing(left, lowerRight, 1)
    expect(diag?.lines.map((l) => [l.orientation, l.px])).toEqual([
      ['h', 24],
      ['v', 30],
    ])
    expect(diag?.guides).toHaveLength(2)
  })

  test('converts view distances back to page CSS pixels using scale', () => {
    const a = { x: 10, y: 10, width: 40, height: 20 }
    const b = { x: 66, y: 10, width: 40, height: 20 }
    // View gap is 16px; at scale 0.5 that represents 32 CSS px.
    expect(measureSpacing(a, b, 0.5)?.lines[0]?.px).toBe(32)
  })

  test('returns null for identical boxes', () => {
    const box = { x: 10, y: 20, width: 100, height: 40 }
    expect(sameBox(box, { x: 10.4, y: 20.2, width: 100, height: 40 })).toBe(true)
    expect(measureSpacing(box, box, 1)).toBeNull()
  })
})
