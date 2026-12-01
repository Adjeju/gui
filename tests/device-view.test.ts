import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { placePreview } from '../src/main/viewport'
import { FramePainter } from '../src/renderer/src/app/device-frames'
import {
  devicePixelAt,
  IPHONE_CORNER_RADIUS_PT,
  pastedText,
  placeDevice,
  typedText,
  WHEEL_PAUSE_MS,
  WheelDrag,
} from '../src/renderer/src/app/device-view'
import { MAX_DEVICE_TEXT } from '../src/shared/bounded'
import { devicePoint, viewPoint } from '../src/shared/coords'
import type { DeviceFrame, DeviceInput } from '../src/shared/device'

const area = (width: number, height: number) => ({ x: 0, y: 0, width, height })
const phone = { screen: { width: 1170, height: 2532 }, scale: 3 }

describe('where the phone’s screen goes', () => {
  test('at its size in points, never larger, as the Mobile viewport’s frame', () => {
    const { bounds, scale, radius } = placeDevice(phone, area(2000, 2000))
    expect(bounds).toMatchObject({ width: 390, height: 844 })
    expect(scale).toBeCloseTo(1 / 3)
    expect(radius).toBeCloseTo(IPHONE_CORNER_RADIUS_PT)
    expect(bounds).toEqual(placePreview('mobile', area(2000, 2000)).bounds)
  })

  test('smaller to fit, as a viewport’s frame would be', () => {
    const { bounds, scale, radius } = placeDevice(phone, area(900, 600))
    const web = placePreview('mobile', area(900, 600))
    expect(bounds).toEqual(web.bounds)
    expect(scale).toBeCloseTo((web.emulation?.scale ?? 0) / 3)
    expect(radius).toBeCloseTo(IPHONE_CORNER_RADIUS_PT * (web.emulation?.scale ?? 0))
  })

  test('the pointer is at a device pixel, the nearest one outside the screen', () => {
    const at = (x: number, y: number) => devicePixelAt(viewPoint(x, y), 1 / 3, phone.screen)
    expect(at(100, 200)).toEqual(devicePoint(300, 600))
    expect(at(-40, 9000)).toEqual(devicePoint(0, 2531))
  })
})

describe('keys', () => {
  const key = (key: string, held = {}) =>
    typedText({ key, metaKey: false, ctrlKey: false, isComposing: false, ...held })

  test('characters, Return and Delete are typed', () => {
    expect(['a', 'R', ' ', 'é', '😀', 'Enter', 'Backspace'].map((each) => key(each))).toEqual([
      'a',
      'R',
      ' ',
      'é',
      '😀',
      '\n',
      '\b',
    ])
  })

  test('shortcuts and the other keys are not', () => {
    for (const other of ['Tab', 'Escape', 'ArrowDown', 'F6', 'Shift', 'Dead'])
      expect(key(other)).toBeNull()
    expect(key('v', { metaKey: true })).toBeNull()
    expect(key('1', { ctrlKey: true })).toBeNull()
    expect(key('Enter', { metaKey: true })).toBeNull()
    expect(key('a', { isComposing: true })).toBeNull()
  })

  test('a paste is typed, as much of it as a phone takes', () => {
    expect(pastedText('a\r\nb\rc')).toBe('a\nb\nc')
    expect(pastedText('')).toBe('')
    expect(pastedText('x'.repeat(MAX_DEVICE_TEXT * 5))).toBe('x'.repeat(MAX_DEVICE_TEXT))
  })
})

describe('the wheel as a finger', () => {
  const screen = { screen: { width: 1000, height: 2000 }, scale: 2 }
  const drag = () => {
    const sent: string[] = []
    const wheel = new WheelDrag(screen, (input: DeviceInput) => {
      if (input.kind === 'touch') sent.push(`${input.phase} ${input.at.x},${input.at.y}`)
    })
    return { wheel, sent }
  }
  const paused = () => new Promise((resolve) => setTimeout(resolve, WHEEL_PAUSE_MS + 50))

  test('down at the cursor, along against the scrolling, up after a pause', async () => {
    const { wheel, sent } = drag()
    wheel.wheel(devicePoint(500, 1000), devicePoint(0, 100))
    wheel.wheel(devicePoint(500, 1000), devicePoint(10, 50))
    expect(sent).toEqual(['down 500,1000', 'move 500,900', 'move 490,850'])
    await paused()
    expect(sent.slice(3)).toEqual(['up 490,850'])
    wheel.wheel(devicePoint(600, 900), devicePoint(0, -100))
    expect(sent.slice(4)).toEqual(['down 600,900', 'move 600,1000'])
    wheel.end()
    expect(sent.at(-1)).toBe('up 600,1000')
  })

  test('a scroll too short to be one isn’t a tap, and low-slop scrolls respond right away', async () => {
    const { wheel, sent } = drag()
    // 5 pt (10 px at 2x) is below the 8 pt tap slop.
    wheel.wheel(devicePoint(500, 1000), devicePoint(0, 10))
    expect(sent).toEqual([])
    // Accumulated to 10 pt (20 px at 2x), it starts immediately.
    wheel.wheel(devicePoint(500, 1000), devicePoint(0, 10))
    expect(sent).toEqual(['down 500,1000', 'move 500,980'])
    await paused()
    // A single 10 pt (20 px) scroll starts right away without needing a second event.
    wheel.wheel(devicePoint(500, 1000), devicePoint(0, 20))
    expect(sent.slice(3)).toEqual(['down 500,1000', 'move 500,980'])
    await paused()
    // Another sub-slop scroll that pauses never taps.
    wheel.wheel(devicePoint(500, 1000), devicePoint(0, 10))
    await paused()
    expect(sent).toHaveLength(6)
  })

  test('it starts clear of the edges, and at one lifts to re-grab from the opposite safe side', async () => {
    const { wheel, sent } = drag()
    wheel.wheel(devicePoint(5, 1999), devicePoint(0, 1900))
    expect(sent).toEqual(['down 100,1800', 'move 100,0', 'up 100,0'])
    wheel.wheel(devicePoint(5, 1999), devicePoint(0, 100))
    expect(sent.slice(3)).toEqual(['down 100,1800', 'move 100,1700'])
    wheel.end()

    // Cursor near the top scrolling down: after hitting y=0, re-grabs at y=1800 (opposite safe edge).
    const vertical = drag()
    vertical.wheel.wheel(devicePoint(500, 300), devicePoint(0, 400))
    expect(vertical.sent).toEqual(['down 500,300', 'move 500,0', 'up 500,0'])
    vertical.wheel.wheel(devicePoint(500, 300), devicePoint(0, 100))
    expect(vertical.sent.slice(3)).toEqual(['down 500,1800', 'move 500,1700'])
    // After pausing, a new scroll starts at the cursor again.
    await paused()
    vertical.wheel.wheel(devicePoint(500, 300), devicePoint(0, 100))
    expect(vertical.sent.slice(6)).toEqual(['down 500,300', 'move 500,200'])
    vertical.wheel.end()

    // Cursor near the bottom scrolling up: after hitting y=1999, re-grabs at y=200.
    const up = drag()
    up.wheel.wheel(devicePoint(500, 1700), devicePoint(0, -400))
    expect(up.sent).toEqual(['down 500,1700', 'move 500,1999', 'up 500,1999'])
    up.wheel.wheel(devicePoint(500, 1700), devicePoint(0, -100))
    expect(up.sent.slice(3)).toEqual(['down 500,200', 'move 500,300'])
    up.wheel.end()

    // Horizontal scroll hitting the left edge re-grabs at the right safe edge while keeping y.
    const horizontal = drag()
    horizontal.wheel.wheel(devicePoint(200, 600), devicePoint(300, 0))
    expect(horizontal.sent).toEqual(['down 200,600', 'move 0,600', 'up 0,600'])
    horizontal.wheel.wheel(devicePoint(200, 600), devicePoint(100, 0))
    expect(horizontal.sent.slice(3)).toEqual(['down 900,600', 'move 800,600'])
    horizontal.wheel.end()
  })

  test('every touch stays on screen and every drag starts inside the safe zone', () => {
    const events: { phase: string; x: number; y: number }[] = []
    const wheel = new WheelDrag(screen, (input: DeviceInput) => {
      if (input.kind === 'touch') events.push({ phase: input.phase, x: input.at.x, y: input.at.y })
    })
    for (const [cx, cy, dx, dy] of [
      [0, 0, 500, 500],
      [999, 1999, -500, -500],
      [10, 1990, 0, 2500],
      [10, 1990, 0, 2500],
      [990, 10, -2000, 0],
      [990, 10, -2000, 0],
    ] as const) {
      wheel.wheel(devicePoint(cx, cy), devicePoint(dx, dy))
    }
    wheel.end()
    expect(events.length).toBeGreaterThan(0)
    for (const { phase, x, y } of events) {
      expect(x).toBeGreaterThanOrEqual(0)
      expect(x).toBeLessThanOrEqual(screen.screen.width - 1)
      expect(y).toBeGreaterThanOrEqual(0)
      expect(y).toBeLessThanOrEqual(screen.screen.height - 1)
      if (phase === 'down') {
        expect(x).toBeGreaterThanOrEqual(screen.screen.width * 0.1)
        expect(x).toBeLessThanOrEqual(screen.screen.width * 0.9)
        expect(y).toBeGreaterThanOrEqual(screen.screen.height * 0.1)
        expect(y).toBeLessThanOrEqual(screen.screen.height * 0.9)
      }
    }
  })
})

describe('the phone’s frames', () => {
  class Decoder {
    static made: Decoder[] = []
    static supported = true
    static async isConfigSupported() {
      return { supported: Decoder.supported }
    }
    state = 'unconfigured'
    decoded: number[] = []
    constructor(readonly on: { output: (frame: unknown) => void; error: (error: Error) => void }) {
      Decoder.made.push(this)
    }
    configure() {
      this.state = 'configured'
    }
    decode({ timestamp }: { timestamp: number }) {
      this.decoded.push(timestamp)
    }
    close() {
      this.state = 'closed'
    }
    output(timestamp: number) {
      this.on.output({ timestamp, displayWidth: 10, displayHeight: 20, close() {} })
    }
  }
  const scope = globalThis as Record<string, unknown>
  scope.VideoDecoder = Decoder
  scope.EncodedVideoChunk = class {
    constructor(init: object) {
      Object.assign(this, init)
    }
  }
  const errors = spyOn(console, 'error').mockImplementation(() => {})
  afterEach(() => {
    Decoder.made = []
    Decoder.supported = true
    errors.mockClear()
  })

  const data = new Uint8Array([1])
  const key = (codec = 'avc1.42e01f', width = 10): DeviceFrame => ({
    kind: 'h264',
    data,
    key: true,
    config: { codec, width, height: 20 },
  })
  const delta: DeviceFrame = { kind: 'h264', data, key: false }
  const ticks = () => new Promise((resolve) => setTimeout(resolve, 5))
  const painter = () => {
    const drawn: unknown[] = []
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage: (frame: unknown) => drawn.push(frame) }),
    }
    let givenUp = 0
    let neededKey = 0
    const painter = new FramePainter(
      canvas as unknown as HTMLCanvasElement,
      () => givenUp++,
      () => neededKey++,
    )
    return { drawn, canvas, painter, givenUp: () => givenUp, neededKey: () => neededKey }
  }

  test('a frame is answered once it’s drawn, at its own size', async () => {
    const { painter: p, drawn, canvas } = painter()
    let answered = false
    const done = p.draw(key()).then(() => {
      answered = true
    })
    await ticks()
    expect(answered).toBe(false)
    Decoder.made[0]?.output(1)
    await done
    expect(drawn).toHaveLength(1)
    expect([canvas.width, canvas.height]).toEqual([10, 20])
    p.close()
    expect(Decoder.made[0]?.state).toBe('closed')
  })

  test('a frame the decoder holds back is answered anyway', async () => {
    const { painter: p } = painter()
    await p.draw(key())
    p.close()
  })

  test('a new config is a new decoder; the same one goes on', async () => {
    const { painter: p } = painter()
    for (const frame of [key(), key(), key('avc1.42e01f', 20)]) {
      const done = p.draw(frame)
      await ticks()
      Decoder.made.at(-1)?.output(99)
      await done
    }
    expect(Decoder.made).toHaveLength(2)
    expect(Decoder.made[0]?.decoded).toEqual([1, 2])
    expect(Decoder.made[0]?.state).toBe('closed')
    p.close()
  })

  /** Draws a key frame that the decoder then fails at. */
  const broken = async (p: FramePainter) => {
    const done = p.draw(key())
    await ticks()
    Decoder.made.at(-1)?.on.error(new Error('broken'))
    await done
  }

  test('after an error it asks for a key frame, drops until one comes, and goes on if drawn', async () => {
    const { painter: p, drawn, givenUp, neededKey } = painter()
    for (let turn = 1; turn <= 2; turn++) {
      await broken(p)
      expect(neededKey()).toBe(turn)
      const made = Decoder.made.length
      await p.draw(delta)
      expect(Decoder.made).toHaveLength(made)
      const again = p.draw(key())
      await ticks()
      Decoder.made.at(-1)?.output(turn * 10)
      await again
      expect(drawn).toHaveLength(turn)
    }
    expect(givenUp()).toBe(0)
    p.close()
  })

  test('failing again before anything is drawn, it gives up, once', async () => {
    const { painter: p, givenUp, neededKey } = painter()
    await broken(p)
    expect(givenUp()).toBe(0)
    expect(neededKey()).toBe(1)
    await broken(p)
    expect(givenUp()).toBe(1)
    expect(neededKey()).toBe(1)
    await p.draw(key())
    expect(Decoder.made).toHaveLength(2)
    expect(givenUp()).toBe(1)
  })

  test('so it does for a stream nothing here decodes', async () => {
    const { painter: p, givenUp } = painter()
    Decoder.supported = false
    await p.draw(key())
    expect(givenUp()).toBe(0)
    await p.draw(key())
    await p.draw(key())
    expect(givenUp()).toBe(1)
    expect(Decoder.made).toHaveLength(0)
  })
})
