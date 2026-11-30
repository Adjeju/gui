import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Events } from '../src/shared/ipc'
import type { PickOverlayState, Rect } from '../src/shared/types'
import { ELECTRON_EXPORTS } from './electron-stand-in'

type Op =
  | { kind: 'send'; state: PickOverlayState }
  | { kind: 'bounds'; rect: Rect }
  | { kind: 'visible'; visible: boolean }
  | { kind: 'focus' }

const userData = await mkdtemp(join(tmpdir(), 'gui-picker-flash-'))
let reducedMotion = false
let ops: Op[] = []

class FakeWebContents extends EventEmitter {
  private destroyed = false
  setWindowOpenHandler = () => undefined
  isDestroyed = () => this.destroyed
  getURL = () => 'file:///pick.html'
  loadURL = async () => undefined
  loadFile = async () => undefined
  reload = () => undefined
  focus = () => {
    ops.push({ kind: 'focus' })
  }
  send = (channel: string, payload: unknown) => {
    if (channel === Events.pickState) {
      ops.push({ kind: 'send', state: structuredClone(payload as PickOverlayState) })
    }
  }
  close = () => {
    this.destroyed = true
  }
}

class FakeWebContentsView {
  webContents = new FakeWebContents()
  private visible = false
  private bounds: Rect = { x: 0, y: 0, width: 0, height: 0 }
  setBackgroundColor = () => undefined
  setVisible = (visible: boolean) => {
    this.visible = visible
    ops.push({ kind: 'visible', visible })
  }
  getVisible = () => this.visible
  setBounds = (rect: Rect) => {
    this.bounds = { ...rect }
    ops.push({ kind: 'bounds', rect: { ...rect } })
  }
  getBounds = () => ({ ...this.bounds })
}

mock.module('electron', () => ({
  ...ELECTRON_EXPORTS,
  app: { ...ELECTRON_EXPORTS.app, isPackaged: false, getPath: () => userData },
  systemPreferences: {
    getUserDefault: () => 0.4,
    getAnimationSettings: () => ({ prefersReducedMotion: reducedMotion }),
  },
  WebContentsView: FakeWebContentsView,
}))

const { Picker } = await import('../src/main/picker')

const FULL_BOUNDS: Rect = { x: 0, y: 80, width: 1000, height: 600 }
const BAR = {
  labels: ['Original', '1 of 2 · Bold', '2 of 2 · Quiet'],
  index: 1,
  confirm: null,
  busy: false,
  error: null,
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

const pickers: InstanceType<typeof Picker>[] = []

function makePicker(boxImpl?: (node: number) => Promise<Rect | null>) {
  const inspector = {
    box: boxImpl ?? (async () => ({ x: 100, y: 120, width: 80, height: 40 })),
    nodeAt: async () => null,
    label: async () => null,
    scroll: async () => ({ x: 0, y: 0 }),
  }
  const preview = { sendInputEvent: () => undefined }
  const picker = new Picker(preview as never, inspector as never, () => 1)
  pickers.push(picker)
  return picker
}

afterEach(() => {
  reducedMotion = false
  for (const picker of pickers.splice(0)) picker.dispose()
  ops = []
})

afterAll(async () => {
  mock.module('electron', () => ELECTRON_EXPORTS)
  await rm(userData, { recursive: true, force: true })
})

describe('Picker mode transitions and flash prevention', () => {
  test('guide() defers setBounds and setVisible until mode: guide state is sent', async () => {
    const pendingBox = deferred<Rect | null>()
    const picker = makePicker(() => pendingBox.promise)
    ops = []

    expect(picker.guide(FULL_BOUNDS, 42, 'Check this button')).toBe(true)
    // Wait for scheduled refresh() to start and suspend inside inspector.box().
    await wait(15)

    // While measuring, the overlay must stay hidden and never apply bounds or flash idle/pick UI.
    expect(ops).toEqual([])
    expect(picker.view.getVisible()).toBe(false)

    // Even a resize while the first guide frame is pending must not expand or show the view yet.
    const resized: Rect = { x: 10, y: 90, width: 980, height: 580 }
    picker.setBounds(resized)
    expect(ops).toEqual([])

    pendingBox.resolve({ x: 100, y: 120, width: 80, height: 40 })
    await wait(20)

    expect(ops.map((op) => op.kind)).toEqual(['send', 'bounds', 'visible'])
    const sent = ops[0]
    expect(sent?.kind).toBe('send')
    if (sent?.kind === 'send') {
      expect(sent.state.mode).toBe('guide')
      expect(sent.state.guide?.caption).toBe('Check this button')
      expect(sent.state.guide?.rect).toEqual({ x: 100, y: 120, width: 80, height: 40 })
      expect(sent.state.guide?.leaving).toBe(false)
    }
    expect(ops[1]).toEqual({ kind: 'bounds', rect: resized })
    expect(ops[2]).toEqual({ kind: 'visible', visible: true })
  })

  test('start() sends mode: pick before showing, and stop() sends mode: idle before next guide', async () => {
    const picker = makePicker()
    ops = []

    picker.start(FULL_BOUNDS, null)
    const firstSend = ops.findIndex((op) => op.kind === 'send')
    const firstShow = ops.findIndex((op) => op.kind === 'visible' && op.visible)
    expect(firstSend).toBeGreaterThanOrEqual(0)
    expect(firstShow).toBeGreaterThan(firstSend)
    const startSend = ops[firstSend]
    if (startSend?.kind === 'send') {
      expect(startSend.state.mode).toBe('pick')
      expect(startSend.state.run).toBe(1)
    }

    ops = []
    picker.stop()
    expect(ops).toContainEqual({ kind: 'visible', visible: false })
    const stopSend = ops.find((op) => op.kind === 'send')
    expect(stopSend?.kind).toBe('send')
    if (stopSend?.kind === 'send') {
      expect(stopSend.state.mode).toBe('idle')
    }
  })

  test('variations bar never expands to full bounds at local (24, 16) when entering or exiting a guide', async () => {
    const pendingBox = deferred<Rect | null>()
    const picker = makePicker(() => pendingBox.promise)
    picker.placeBar(FULL_BOUNDS, null)
    ops = []

    picker.setBar(BAR)
    // Bar alone: mode is 'variations', sent before bounds, and view is smaller than full preview.
    expect(ops.map((op) => op.kind)).toEqual(['send', 'bounds', 'visible'])
    const barOp = ops[0]
    const smallBoundsOp = ops[1]
    expect(barOp?.kind).toBe('send')
    expect(smallBoundsOp?.kind).toBe('bounds')
    if (barOp?.kind === 'send' && smallBoundsOp?.kind === 'bounds') {
      expect(barOp.state.mode).toBe('variations')
      expect(smallBoundsOp.rect.width).toBeLessThan(FULL_BOUNDS.width)
      expect(smallBoundsOp.rect.height).toBeLessThan(FULL_BOUNDS.height)
    }

    // Enter guide: while measuring, view must NOT expand to FULL_BOUNDS yet.
    ops = []
    expect(picker.guide(FULL_BOUNDS, 7, 'Inspecting hero')).toBe(true)
    await wait(15)
    expect(ops).toEqual([])

    // Once measured, mode: 'guide' with full-preview variations.at is sent BEFORE expanding bounds.
    pendingBox.resolve({ x: 20, y: 30, width: 200, height: 50 })
    await wait(20)
    expect(ops.map((op) => op.kind)).toEqual(['send', 'bounds'])
    const guideOp = ops[0]
    if (guideOp?.kind === 'send') {
      expect(guideOp.state.mode).toBe('guide')
      expect(guideOp.state.variations?.at.y).toBeGreaterThan(400)
    }
    expect(ops[1]).toEqual({ kind: 'bounds', rect: FULL_BOUNDS })

    // Exit guide back to variations-only: mode: 'variations' with local offset is sent BEFORE shrinking.
    ops = []
    picker.endGuide()
    expect(ops.map((op) => op.kind)).toEqual(['send', 'bounds'])
    const backOp = ops[0]
    const shrunkOp = ops[1]
    if (backOp?.kind === 'send' && shrunkOp?.kind === 'bounds') {
      expect(backOp.state.mode).toBe('variations')
      expect(backOp.state.variations?.at.y).toBeLessThanOrEqual(16)
      expect(shrunkOp.rect.width).toBeLessThan(FULL_BOUNDS.width)
    }
  })

  test('hasCaption, hasGuideNode, and guideShowAt reflect and preserve pointer state', async () => {
    const picker = makePicker()
    expect(picker.hasCaption).toBe(false)
    expect(picker.hasGuideNode).toBe(false)

    picker.guide(FULL_BOUNDS, null, null)
    expect(picker.hasCaption).toBe(false)
    expect(picker.hasGuideNode).toBe(false)

    // No shownAt yet: guideShowAt places cursor immediately with glide 0.
    ops = []
    picker.guideShowAt({ x: 250, y: 180 })
    await wait(20)
    const first = ops.find((op) => op.kind === 'send')
    expect(first?.kind).toBe('send')
    if (first?.kind === 'send') {
      expect(first.state.guide?.cursor).toEqual({ x: 250, y: 180 })
      expect(first.state.guide?.glide).toBe(0)
    }

    // Already shown: guideShowAt leaves cursor alone.
    ops = []
    picker.guideShowAt({ x: 500, y: 400 })
    await wait(20)
    expect(ops.filter((op) => op.kind === 'send')).toEqual([])

    picker.guide(FULL_BOUNDS, 99, 'Caption text')
    expect(picker.hasCaption).toBe(true)
    expect(picker.hasGuideNode).toBe(true)
  })

  test('fadeOutGuide sets leaving: true then ends guide, and cancels on new input', async () => {
    const picker = makePicker()
    picker.guide(FULL_BOUNDS, null, null)
    picker.guideCursor({ x: 120, y: 140 }, 0)
    await wait(20)

    // Start fading out, then interrupt with guideCursor: must stay alive and clear leaving.
    ops = []
    picker.fadeOutGuide(40)
    await wait(15)
    const leavingSend = ops.find((op) => op.kind === 'send')
    expect(leavingSend?.kind).toBe('send')
    if (leavingSend?.kind === 'send') {
      expect(leavingSend.state.guide?.leaving).toBe(true)
    }

    ops = []
    picker.guideCursor({ x: 220, y: 240 }, 0)
    await wait(60)
    expect(picker.guiding).toBe(true)
    const resumed = ops.find((op) => op.kind === 'send')
    expect(resumed?.kind).toBe('send')
    if (resumed?.kind === 'send') {
      expect(resumed.state.guide?.leaving).toBe(false)
      expect(resumed.state.guide?.cursor).toEqual({ x: 220, y: 240 })
    }

    // Now let fadeOutGuide finish uninterrupted.
    ops = []
    picker.fadeOutGuide(30)
    await wait(60)
    expect(picker.guiding).toBe(false)
    expect(picker.view.getVisible()).toBe(false)
    const lastSend = [...ops].reverse().find((op) => op.kind === 'send')
    expect(lastSend?.kind).toBe('send')
    if (lastSend?.kind === 'send') {
      expect(lastSend.state.mode).toBe('idle')
    }
  })

  test('fadeOutGuide ends immediately when reduced motion is preferred', async () => {
    reducedMotion = true
    const picker = makePicker()
    picker.guide(FULL_BOUNDS, null, 'Step')
    await wait(20)

    ops = []
    picker.fadeOutGuide(160)
    expect(picker.guiding).toBe(false)
    expect(picker.view.getVisible()).toBe(false)
    const sent = ops.find((op) => op.kind === 'send')
    expect(sent?.kind).toBe('send')
    if (sent?.kind === 'send') {
      expect(sent.state.mode).toBe('idle')
    }
  })

  test('followScroll refreshes active guide outlines at ~60fps during agent scrolling', async () => {
    let calls = 0
    const picker = makePicker(async () => {
      calls++
      return { x: 100, y: 120 - calls * 5, width: 80, height: 40 }
    })
    picker.guide(FULL_BOUNDS, 5, 'Following')
    await wait(20)
    const before = calls

    picker.followScroll(100)
    await wait(110)

    // Without followScroll, IDLE_REFRESH_MS (250ms) would produce 0 refreshes in 110ms.
    expect(calls - before).toBeGreaterThanOrEqual(3)
  })
})
