import { afterAll, beforeAll, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cornerPoint,
  inCorner,
  landingCorner,
  PANEL_MARGIN,
  placeFloatingForm,
  placeFloatingRect,
} from '../src/main/chat-presentation'
import {
  createPostDragClickGuard,
  dragWithSlop,
  trackDrag,
} from '../src/renderer/src/lib/pointer-drag'
import { BUBBLE, PANEL_SHADOW_MARGIN, TOOLBAR_HEIGHT } from '../src/shared/layout'
import type { ChatFloat, Rect } from '../src/shared/types'
import { ELECTRON_EXPORTS } from './electron-stand-in'

let userData = ''
let dockTargetViewsShown = 0

class FakeDockView {
  private visible = false
  private bounds: Rect = { x: 0, y: 0, width: 0, height: 0 }
  readonly webContents = {
    on() {},
    setWindowOpenHandler() {},
    loadURL: async () => undefined,
    executeJavaScript: async () => undefined,
    isDestroyed: () => false,
  }
  setBackgroundColor() {}
  setVisible(on: boolean) {
    this.visible = on
    if (on) dockTargetViewsShown++
  }
  getVisible() {
    return this.visible
  }
  setBounds(rect: Rect) {
    this.bounds = rect
  }
  getBounds() {
    return this.bounds
  }
}

mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: { ...ELECTRON_EXPORTS.app, isPackaged: false, getPath: () => userData },
  systemPreferences: { getAnimationSettings: () => ({ prefersReducedMotion: false }) },
  WebContentsView: FakeDockView,
}))

const { flushPrefsSync, setPrefs } = await import('../src/main/prefs')
const { ChatPanel } = await import('../src/main/tab-chat-panel')
type ChatPanelOwner = import('../src/main/tab-chat-panel').ChatPanelOwner

beforeAll(() => {
  userData = mkdtempSync(join(tmpdir(), 'gui-bubble-drag-test-'))
})

afterAll(() => {
  flushPrefsSync()
  rmSync(userData, { recursive: true, force: true })
})

const AREA = { x: 0, y: TOOLBAR_HEIGHT, width: 1100, height: 680 - TOOLBAR_HEIGHT }
const PANEL = { width: 360, height: 480 }
const SHADOW = PANEL_SHADOW_MARGIN
const BUBBLE_VIEW = BUBBLE.width + SHADOW * 2

function createPanelHarness({
  selecting = true,
  width = 1100,
  height = 680,
  corner = { x: 'left', y: 'bottom' } as const,
}: {
  selecting?: boolean
  width?: number
  height?: number
  corner?: { x: 'left' | 'right'; y: 'top' | 'bottom' }
} = {}) {
  setPrefs({ chatCorner: corner, chatSidebar: false, chatSidebarSide: 'left' })
  dockTargetViewsShown = 0
  let chatBounds: Rect = { x: 0, y: 0, width: 0, height: 0 }
  let chatVisible = false
  let chatFocused = false
  let docked = false
  let dockCalls = 0
  let focusPageCalls = 0
  const selectingChanges: boolean[] = []
  let floatSent: ChatFloat | null = null
  const children: unknown[] = []

  const chatView = {
    getBounds: () => chatBounds,
    setBounds: (rect: Rect) => {
      chatBounds = rect
    },
    getVisible: () => chatVisible,
    setVisible: (on: boolean) => {
      chatVisible = on
    },
    webContents: {
      isDestroyed: () => false,
      isFocused: () => chatFocused,
      focus: () => {
        chatFocused = true
      },
      getZoomFactor: () => 1,
      send: () => {},
    },
  }
  children.push(chatView)

  const win = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isFocused: () => true,
    isFullScreen: () => false,
    getContentSize: () => [width, height] as [number, number],
    getContentBounds: () => ({ x: 100, y: 50, width, height }),
    contentView: {
      children,
      addChildView(view: unknown, index?: number) {
        if (index === undefined) children.push(view)
        else children.splice(index, 0, view)
      },
      removeChildView(view: unknown) {
        const at = children.indexOf(view)
        if (at !== -1) children.splice(at, 1)
      },
    },
    webContents: {
      isDestroyed: () => false,
      send: () => {},
      focus: () => {
        chatFocused = false
      },
    },
  }

  const host = {
    win,
    focusMode: false,
    sheetShown: false,
    chromeHeight: TOOLBAR_HEIGHT,
    canvas: { x: 0, y: TOOLBAR_HEIGHT, width, height: height - TOOLBAR_HEIGHT },
    isActive: () => true,
    tabChanged: () => {},
  }

  const state = {
    chatVisible: true,
    sidebarWidth: 0,
    sidebarSide: 'left' as const,
    preview: { selecting },
  }

  const chatResource = {
    meta: {
      get docked() {
        return docked
      },
      selection: [] as unknown[],
    },
    turnRunning: false,
    awaitingPermission: false,
    setSidebarSide: () => {},
    setTrafficLights: () => {},
    setTabRow: () => {},
    setPopped: () => {},
  }

  const morph = { active: false, moving: false }

  let panel!: InstanceType<typeof ChatPanel>
  const owner = {
    id: 'tab-1',
    host,
    chatView,
    resources: { chat: chatResource },
    disposed: false,
    hasProject: true,
    title: 'Test',
    morph,
    state,
    agentInput: false,
    patch(patch: Record<string, unknown>) {
      Object.assign(state, patch)
    },
    sendChat(channel: string, payload: unknown) {
      if (channel === 'chat:float') floatSent = payload as ChatFloat
    },
    sendChrome: () => {},
    leaveFocusMode() {
      host.focusMode = false
    },
    async setSelecting(on: boolean) {
      selectingChanges.push(on)
      state.preview.selecting = on
      panel.layoutChat()
    },
    morphLayout: () => {},
    setDocked(on: boolean) {
      dockCalls++
      docked = on
      panel.layoutChat()
    },
    layout() {
      panel.layoutChat()
    },
    chatPlaced: () => {},
    focusPage() {
      focusPageCalls++
      chatFocused = false
    },
  }

  panel = new ChatPanel(owner as unknown as ChatPanelOwner)
  panel.layoutChat()

  return {
    panel,
    owner,
    host,
    state,
    morph,
    get bounds() {
      return chatBounds
    },
    get floatSent() {
      return floatSent
    },
    get dockCalls() {
      return dockCalls
    },
    get focusPageCalls() {
      return focusPageCalls
    },
    get selectingChanges() {
      return selectingChanges
    },
    setChatFocused(focused: boolean) {
      chatFocused = focused
    },
    settleToBubble() {
      const f = panel.float()
      panel.chatMorphed('bubble', f.seq)
    },
    dispose() {
      panel.dispose()
    },
  }
}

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
    const panel = placeFloatingForm({
      form: 'panel',
      panelSize: PANEL,
      bubbleSize: BUBBLE,
      area: AREA,
      anchor,
      point: null,
      contentWidth: AREA.width,
      highest: TOOLBAR_HEIGHT,
      bottomEdge: AREA.y + AREA.height,
    })
    const bubble = placeFloatingForm({
      form: 'bubble',
      panelSize: PANEL,
      bubbleSize: BUBBLE,
      area: AREA,
      anchor,
      point: null,
      contentWidth: AREA.width,
      highest: TOOLBAR_HEIGHT,
      bottomEdge: AREA.y + AREA.height,
    })
    expect(bubble).toEqual(inCorner(panel, BUBBLE, corner))
    expect(cornerPoint(bubble, corner)).toEqual(cornerPoint(panel, corner))
  }
})

test('clamped-panel rest corner invariant: a resting bubble matches inCorner of a clamped panel', () => {
  // Tight canvas: panel height (360) equals canvas height (360), so bottom-left with PANEL_MARGIN
  // clamps the panel against `highest`, shifting its bottom edge down to `area.y + 360`.
  const tightArea = { x: 0, y: TOOLBAR_HEIGHT, width: 340, height: 360 }
  const tightPanel = { width: 340, height: 360 }
  const anchor = { x: 'left', y: 'bottom', dx: PANEL_MARGIN, dy: PANEL_MARGIN } as const

  const panel = placeFloatingForm({
    form: 'panel',
    panelSize: tightPanel,
    bubbleSize: BUBBLE,
    area: tightArea,
    anchor,
    point: null,
    contentWidth: tightArea.width,
    highest: TOOLBAR_HEIGHT,
    bottomEdge: tightArea.y + tightArea.height,
  })
  const restingBubble = placeFloatingForm({
    form: 'bubble',
    panelSize: tightPanel,
    bubbleSize: BUBBLE,
    area: tightArea,
    anchor,
    point: null,
    contentWidth: tightArea.width,
    highest: TOOLBAR_HEIGHT,
    bottomEdge: tightArea.y + tightArea.height,
  })
  // Panel is clamped to (0, TOOLBAR_HEIGHT), so resting bubble must sit at the panel's clamped
  // bottom-left corner rather than PANEL_MARGIN away from the canvas edge.
  expect(panel).toEqual({ x: 0, y: TOOLBAR_HEIGHT, width: 340, height: 360 })
  expect(restingBubble).toEqual(inCorner(panel, BUBBLE, anchor))
  expect(cornerPoint(restingBubble, anchor)).toEqual(cornerPoint(panel, anchor))
})

test('a dragged bubble reaches all edges of the window without hitting the panel size limit', () => {
  const anchor = { x: 'left', y: 'bottom', dx: PANEL_MARGIN, dy: PANEL_MARGIN } as const
  // Dragged all the way to the top-right edge while anchored bottom-left: clamped by BUBBLE, not PANEL.
  const rect = placeFloatingForm({
    form: 'bubble',
    panelSize: PANEL,
    bubbleSize: BUBBLE,
    area: AREA,
    anchor,
    point: { x: AREA.width + 200, y: -50 },
    contentWidth: AREA.width,
    highest: 0,
    bottomEdge: AREA.y + AREA.height,
  })
  expect(rect).toEqual({
    x: AREA.width - BUBBLE.width,
    y: 0,
    width: BUBBLE.width,
    height: BUBBLE.height,
  })
  // Verify placeFloatingRect matches when called directly with BUBBLE.
  expect(
    placeFloatingRect({
      size: BUBBLE,
      area: AREA,
      anchor,
      point: { x: AREA.width + 200, y: -50 },
      contentWidth: AREA.width,
      highest: 0,
      bottom: AREA.y + AREA.height - BUBBLE.height,
    }),
  ).toEqual(rect)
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

test('createPostDragClickGuard never swallows detail === 0 keyboard activations and clears cancelled drags', async () => {
  const guard = createPostDragClickGuard()
  guard.arm()
  // Keyboard Enter/Space fires click with detail === 0: must never be suppressed.
  expect(guard.shouldSuppress(0)).toBe(false)
  // Pointer click (detail >= 1) right after a drag is suppressed once, then cleared.
  expect(guard.shouldSuppress(1)).toBe(true)
  expect(guard.shouldSuppress(1)).toBe(false)

  // Cancelled drag (no click follows): release() clears on the next turn.
  guard.arm()
  guard.release()
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(guard.shouldSuppress(1)).toBe(false)
  guard.dispose()
})

test('trackDrag ends cleanly when pointermove arrives with (buttons & 1) === 0 (lost pointerup)', () => {
  const windowListeners = new Map<string, Set<(e: PointerEvent) => void>>()
  const docListeners = new Map<string, Set<(e: PointerEvent) => void>>()
  let rafId = 0
  const rafQueue = new Map<number, () => void>()
  const root = {
    style: { cursor: '' },
    hasPointerCapture: () => false,
    setPointerCapture: () => {},
    releasePointerCapture: () => {},
  }
  const origWindow = globalThis.window
  const origDocument = globalThis.document
  const origRaf = globalThis.requestAnimationFrame
  const origCancelRaf = globalThis.cancelAnimationFrame

  Object.assign(globalThis, {
    window: {
      addEventListener(type: string, fn: (e: PointerEvent) => void) {
        const set = windowListeners.get(type) ?? new Set()
        set.add(fn)
        windowListeners.set(type, set)
      },
      removeEventListener(type: string, fn: (e: PointerEvent) => void) {
        windowListeners.get(type)?.delete(fn)
      },
    },
    document: {
      documentElement: root,
      addEventListener(type: string, fn: (e: PointerEvent) => void) {
        const set = docListeners.get(type) ?? new Set()
        set.add(fn)
        docListeners.set(type, set)
      },
      removeEventListener(type: string, fn: (e: PointerEvent) => void) {
        docListeners.get(type)?.delete(fn)
      },
    },
    requestAnimationFrame(cb: () => void) {
      const id = ++rafId
      rafQueue.set(id, cb)
      return id
    },
    cancelAnimationFrame(id: number) {
      rafQueue.delete(id)
    },
  })

  try {
    const moves: [number, number][] = []
    const ends: { x: number; y: number }[] = []
    const target = {
      isConnected: true,
      setPointerCapture: () => {},
    }
    const downEvent = {
      currentTarget: target,
      pointerId: 7,
      screenX: 100,
      screenY: 200,
      timeStamp: 10,
    } as unknown as Parameters<typeof trackDrag>[0]

    trackDrag(
      downEvent,
      (dx, dy) => moves.push([dx, dy]),
      (velocity) => ends.push(velocity),
    )

    const dispatch = (type: string, event: Partial<PointerEvent>) => {
      for (const fn of [...(windowListeners.get(type) ?? [])]) {
        fn({ type, pointerId: 7, ...event } as PointerEvent)
      }
    }

    // Active drag move while primary button is pressed.
    dispatch('pointermove', { screenX: 120, screenY: 215, buttons: 1, timeStamp: 26 })
    for (const cb of [...rafQueue.values()]) cb()
    rafQueue.clear()
    expect(moves).toEqual([[20, 15]])
    expect(ends).toEqual([])

    // Lost pointerup: next move has buttons === 0 -> drag ends with zero velocity and removes listeners.
    dispatch('pointermove', { screenX: 140, screenY: 230, buttons: 0, timeStamp: 42 })
    expect(ends).toEqual([{ x: 0, y: 0 }])
    expect(windowListeners.get('pointermove')?.size ?? 0).toBe(0)
    expect(windowListeners.get('pointerup')?.size ?? 0).toBe(0)
    expect(windowListeners.get('pointercancel')?.size ?? 0).toBe(0)
    expect(docListeners.get('lostpointercapture')?.size ?? 0).toBe(0)
    expect(root.style.cursor).toBe('')
  } finally {
    Object.assign(globalThis, {
      window: origWindow,
      document: origDocument,
      requestAnimationFrame: origRaf,
      cancelAnimationFrame: origCancelRaf,
    })
  }
})

test('interrupted bubble drag re-anchors to the nearest corner with PANEL_MARGIN (m1)', () => {
  const h = createPanelHarness({ selecting: true, corner: { x: 'left', y: 'bottom' } })
  try {
    h.settleToBubble()
    const center = BUBBLE_VIEW / 2
    const start = h.bounds
    h.panel.grabChat({
      screenX: 100 + start.x + center,
      screenY: 50 + start.y + center,
      clientX: center,
      clientY: center,
    })
    // Drag all the way from bottom-left into top-right.
    h.panel.dragChat(960, -520)

    // Interrupt via deactivate (tab switch) without endDragChat.
    h.panel.deactivate()
    expect(h.panel.float().corner).toEqual({ x: 'right', y: 'top' })

    // Reopen as panel: sits cleanly at top-right with PANEL_MARGIN (not old bottom-left + huge dx).
    h.state.preview.selecting = false
    h.panel.layoutChat()
    expect(h.bounds.x + h.bounds.width - SHADOW).toBe(1100 - PANEL_MARGIN)
    expect(h.bounds.y + SHADOW).toBe(TOOLBAR_HEIGHT + PANEL_MARGIN)

    // Also test interruption via ⌘B (toggleChat hides chat mid-drag).
    h.state.preview.selecting = true
    h.panel.layoutChat()
    h.settleToBubble()
    const topRight = h.bounds
    h.panel.grabChat({
      screenX: 100 + topRight.x + center,
      screenY: 50 + topRight.y + center,
      clientX: center,
      clientY: center,
    })
    h.panel.dragChat(-960, 520)
    h.panel.toggleChat() // hides chat mid-drag
    expect(h.panel.float().corner).toEqual({ x: 'left', y: 'bottom' })
    h.state.preview.selecting = false
    h.panel.toggleChat() // shows panel again
    expect(h.bounds.x + SHADOW).toBe(PANEL_MARGIN)
    expect(h.bounds.y + h.bounds.height - SHADOW).toBe(680 - PANEL_MARGIN)
  } finally {
    h.dispose()
  }
})

test('fromBubble drag never shows dock targets or docks on release even if bubbled flips mid-drag (m4)', () => {
  const h = createPanelHarness({ selecting: true, corner: { x: 'right', y: 'bottom' } })
  try {
    h.settleToBubble()
    const center = BUBBLE_VIEW / 2
    const start = h.bounds
    h.panel.grabChat({
      screenX: 100 + start.x + center,
      screenY: 50 + start.y + center,
      clientX: center,
      clientY: center,
    })
    // Move partway left, then flip selecting off (as Escape or a permission card would mid-drag).
    h.panel.dragChat(-300, -100)
    h.state.preview.selecting = false
    h.panel.layoutChat()
    // Continue dragging all the way into the left dock zone (pointer.x <= 56) and release.
    h.panel.dragChat(-750, 0)
    expect(dockTargetViewsShown).toBe(0)
    h.panel.endDragChat({ x: 0, y: 0 })
    expect(h.dockCalls).toBe(0)
    expect(dockTargetViewsShown).toBe(0)
  } finally {
    h.dispose()
  }
})

test('mid-flight bubble catch suppresses the immediate click, and programmatic expand lands cleanly without jumping (M1)', () => {
  const h = createPanelHarness({ selecting: true, corner: { x: 'left', y: 'bottom' } })
  try {
    h.settleToBubble()
    h.setChatFocused(true)
    // Throw bubble from bottom-left toward top-right.
    h.panel.endDragChat({ x: 3000, y: -2500 })
    expect(h.panel.float().corner).toEqual({ x: 'right', y: 'top' })
    const center = BUBBLE_VIEW / 2
    const mid = h.bounds

    // Click mid-flight bubble near the left edge while anchored right: must stay at `mid`
    // (never snapped by panel-width clamping) and suppress the immediate click.
    expect(mid.x + BUBBLE.width).toBeLessThan(PANEL.width)
    h.panel.grabChat({
      screenX: 100 + mid.x + center,
      screenY: 50 + mid.y + center,
      clientX: center,
      clientY: center,
    })
    expect(h.bounds).toEqual(mid)
    h.panel.endDragChat({ x: 0, y: 0 })
    // Focus returned to the page after catching the bubble (m5).
    expect(h.focusPageCalls).toBeGreaterThan(0)
    // Immediate post-catch click is suppressed once (whether via stopSelecting or expandChat).
    expect(h.panel.consumeCatchClick()).toBe(true)
    expect(h.panel.consumeCatchClick()).toBe(false)

    // Also verify expandChat() itself ignores the immediate post-catch click when tucked.
    h.state.preview.selecting = false
    h.panel.layoutChat()
    h.panel.pagePressed()
    h.settleToBubble()
    h.panel.endDragChat({ x: 3000, y: -2500 })
    const tuckedMid = h.bounds
    h.panel.grabChat({
      screenX: 100 + tuckedMid.x + center,
      screenY: 50 + tuckedMid.y + center,
      clientX: center,
      clientY: center,
    })
    h.panel.endDragChat({ x: 0, y: 0 })
    h.panel.expandChat()
    // Still tucked as a bubble!
    expect(h.panel.wantedForm()).toBe('bubble')
    // Next expandChat() (after the suppressed click was consumed) expands cleanly.
    h.panel.expandChat()
    expect(h.panel.wantedForm()).toBe('panel')

    // Programmatic expand while a bubble flight is in progress lands directly at the destination
    // corner instead of growing the view around the mid-air flight point.
    h.state.preview.selecting = true
    h.panel.layoutChat()
    h.settleToBubble()
    // Start at bottom-left, throw toward top-right.
    h.panel.grabChat({
      screenX: 100 + h.bounds.x + center,
      screenY: 50 + h.bounds.y + center,
      clientX: center,
      clientY: center,
    })
    h.panel.dragChat(-900, 500)
    h.panel.endDragChat({ x: 0, y: 0 })
    // Land at bottom-left, then throw toward top-right.
    h.panel.deactivate()
    h.panel.layoutChat()
    expect(h.panel.float().corner).toEqual({ x: 'left', y: 'bottom' })
    h.panel.endDragChat({ x: 3000, y: -2500 })
    expect(h.panel.float().corner).toEqual({ x: 'right', y: 'top' })
    // Bubble is still in flight near bottom-left; expand programmatically right now.
    h.state.preview.selecting = false
    h.panel.layoutChat()
    // Panel must be at top-right (destination corner), NOT clamped near bottom-left!
    expect(h.bounds.width).toBeGreaterThan(BUBBLE_VIEW)
    expect(h.bounds.x + h.bounds.width - SHADOW).toBe(1100 - PANEL_MARGIN)
    expect(h.bounds.y + SHADOW).toBe(TOOLBAR_HEIGHT + PANEL_MARGIN)
  } finally {
    h.dispose()
  }
})

test('mid-morph bubble drag does not snap viewForm to bubble before chatMorphed (m6)', () => {
  const h = createPanelHarness({ selecting: false, corner: { x: 'left', y: 'bottom' } })
  try {
    const panelWidth = h.bounds.width
    expect(panelWidth).toBeGreaterThan(BUBBLE_VIEW)
    // Start morphing into bubble (viewForm stays 'panel' until chatMorphed).
    h.state.preview.selecting = true
    h.panel.layoutChat()
    expect(h.bounds.width).toBe(panelWidth)

    // Pressing and dragging mid-morph must NOT snap the view down to BUBBLE_VIEW.
    h.panel.grabChat({ screenX: 120, screenY: 600, clientX: 20, clientY: 20 })
    h.panel.dragChat(100, -100)
    expect(h.bounds.width).toBe(panelWidth)

    // Once chatMorphed finishes, the view shrinks to the bubble cleanly.
    h.settleToBubble()
    expect(h.bounds.width).toBe(BUBBLE_VIEW)
  } finally {
    h.dispose()
  }
})

test('still bubble click re-layouts if canvas changes during press and ignores layout-morph heldAt', () => {
  const h = createPanelHarness({ selecting: true, corner: { x: 'left', y: 'bottom' } })
  try {
    h.settleToBubble()
    const center = BUBBLE_VIEW / 2
    const start = h.bounds

    // Layout morph hold (`heldAt`) before a plain click must not count as a mid-flight catch.
    h.morph.active = true
    h.panel.holdFloat()
    h.host.canvas = { x: 0, y: TOOLBAR_HEIGHT, width: 1100, height: 480 - TOOLBAR_HEIGHT }
    h.panel.grabChat({
      screenX: 100 + start.x + center,
      screenY: 50 + start.y + center,
      clientX: center,
      clientY: center,
    })
    h.panel.endDragChat({ x: 0, y: 0 })
    expect(h.panel.consumeCatchClick()).toBe(false)
    expect(h.focusPageCalls).toBe(0)
    h.panel.landFloat()
    h.morph.active = false

    // Plain click on resting bubble while canvas shrinks underneath: release re-layouts to new bottom.
    const beforePress = h.bounds
    h.panel.grabChat({
      screenX: 100 + beforePress.x + center,
      screenY: 50 + beforePress.y + center,
      clientX: center,
      clientY: center,
    })
    h.host.canvas = { x: 0, y: TOOLBAR_HEIGHT, width: 1100, height: 400 - TOOLBAR_HEIGHT }
    h.panel.endDragChat({ x: 0, y: 0 })
    expect(h.bounds.y + h.bounds.height - SHADOW).toBe(400 - PANEL_MARGIN)
    expect(h.panel.consumeCatchClick()).toBe(false)
  } finally {
    h.dispose()
  }
})
