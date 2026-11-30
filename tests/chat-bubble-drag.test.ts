import { expect, test } from 'bun:test'
import {
  cornerPoint,
  inCorner,
  landingCorner,
  PANEL_MARGIN,
  placeFloatingRect,
} from '../src/main/chat-presentation'
import { dragWithSlop } from '../src/renderer/src/lib/pointer-drag'
import { BUBBLE, TOOLBAR_HEIGHT } from '../src/shared/layout'

const AREA = { x: 0, y: TOOLBAR_HEIGHT, width: 1100, height: 680 - TOOLBAR_HEIGHT }
const PANEL = { width: 360, height: 480 }

test('dragWithSlop ignores sub-threshold jitter and sends full displacement once crossed', () => {
  const moves: [number, number][] = []
  const ends: [{ x: number; y: number }, boolean][] = []
  const click = dragWithSlop(
    5,
    (dx, dy) => moves.push([dx, dy]),
    (velocity, dragged) => ends.push([velocity, dragged]),
  )
  click.move(2, -1)
  click.move(1, 2)
  click.end({ x: 300, y: -150 })
  expect(moves).toEqual([])
  expect(ends).toEqual([[{ x: 0, y: 0 }, false]])

  moves.length = 0
  ends.length = 0
  const drag = dragWithSlop(
    5,
    (dx, dy) => moves.push([dx, dy]),
    (velocity, dragged) => ends.push([velocity, dragged]),
  )
  drag.move(2, 1)
  drag.move(1, 1)
  expect(moves).toEqual([])
  // Crosses 5 px from the press: emits the accumulated (6, 2), then incremental moves.
  drag.move(3, 0)
  drag.move(10, -4)
  drag.end({ x: 900, y: -400 })
  expect(moves).toEqual([
    [6, 2],
    [10, -4],
  ])
  expect(ends).toEqual([[{ x: 900, y: -400 }, true]])
})

test('a resting bubble sits in each corner of the canvas and shares its anchored corner with the panel', () => {
  const corners = [
    { x: 'left', y: 'top' },
    { x: 'right', y: 'top' },
    { x: 'left', y: 'bottom' },
    { x: 'right', y: 'bottom' },
  ] as const
  for (const corner of corners) {
    const anchor = { ...corner, dx: PANEL_MARGIN, dy: PANEL_MARGIN }
    const panel = placeFloatingRect({
      size: PANEL,
      area: AREA,
      anchor,
      point: null,
      contentWidth: AREA.width,
      highest: TOOLBAR_HEIGHT,
      bottom: AREA.y + AREA.height - PANEL.height,
    })
    const bubble = placeFloatingRect({
      size: BUBBLE,
      area: AREA,
      anchor,
      point: null,
      contentWidth: AREA.width,
      highest: TOOLBAR_HEIGHT,
      bottom: AREA.y + AREA.height - BUBBLE.height,
    })
    expect(bubble).toEqual(inCorner(panel, BUBBLE, corner))
    expect(cornerPoint(bubble, corner)).toEqual(cornerPoint(panel, corner))
  }
})

test('a dragged bubble reaches all edges of the window without hitting the panel size limit', () => {
  const anchor = { x: 'left', y: 'bottom', dx: PANEL_MARGIN, dy: PANEL_MARGIN } as const
  // Dragged all the way to the top-right edge while anchored bottom-left: clamped by BUBBLE, not PANEL.
  const rect = placeFloatingRect({
    size: BUBBLE,
    area: AREA,
    anchor,
    point: { x: AREA.width + 200, y: -50 },
    contentWidth: AREA.width,
    highest: 0,
    bottom: AREA.y + AREA.height - BUBBLE.height,
  })
  expect(rect).toEqual({
    x: AREA.width - BUBBLE.width,
    y: 0,
    width: BUBBLE.width,
    height: BUBBLE.height,
  })
})

test('landingCorner snaps a dropped bubble to the nearest corner and throws it toward release velocity', () => {
  const rightSide = { x: AREA.width - 120, y: AREA.y + 40, ...BUBBLE }
  expect(landingCorner(rightSide, AREA, { x: 0, y: 0 })).toEqual({ x: 'right', y: 'top' })

  const bottomLeft = {
    x: PANEL_MARGIN,
    y: AREA.y + AREA.height - PANEL_MARGIN - BUBBLE.height,
    ...BUBBLE,
  }
  expect(landingCorner(bottomLeft, AREA, { x: 0, y: 0 })).toEqual({ x: 'left', y: 'bottom' })
  // Flicked briskly across the canvas toward top-right.
  expect(landingCorner(bottomLeft, AREA, { x: 2400, y: -1800 })).toEqual({ x: 'right', y: 'top' })
})
