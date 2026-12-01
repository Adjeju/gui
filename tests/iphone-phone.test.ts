import { afterEach, describe, expect, test } from 'bun:test'
import { SHIFT } from '../src/main/device/iphone-input'
import { type Native, Phone } from '../src/main/device/iphone-phone'
import type { FromHelper } from '../src/main/device/iphone-protocol'
import { MAX_DEVICE_TEXT } from '../src/shared/bounded'
import { devicePoint } from '../src/shared/coords'

// The helper process's phone, with native code that only writes down what it's told: what
// reaches the simulator, in which order, and when it's said to be done.

const SETUP = [1, 0x64, 0, 0x33, 0xff, 0xe1, 0, 2, 0x67, 1, 1, 0, 1, 0x68, 0xfd]
const packet = (kind: number, held: number[]) => new Uint8Array([0, 0, 0, 0, kind, ...held])

const activePhones: Phone[] = []
afterEach(() => {
  for (const instance of activePhones.splice(0)) instance.stop()
})

/** `untouchable`: how many tries touch setup fails. A touch in `hangs` never answers. */
function phone({ untouchable = 0, keyMs = 1, answerMs = 5000, keyRetryMs = 150 } = {}) {
  const did: { what: string; at: number }[] = []
  const said: FromHelper[] = []
  const captureArgs: unknown[][] = []
  const streamUpdates: unknown[][] = []
  const note = (what: string) => did.push({ what, at: Date.now() })
  const fails = new Set<string>()
  const hangs = new Set<string>()
  let tries = 0
  let draw!: (data: Uint8Array, width: number, height: number) => Promise<void>
  const native = {
    SimCapture: class {
      constructor(...args: unknown[]) {
        captureArgs.push(args)
      }
      async start() {}
      async subscribe(_codec: number, frame: typeof draw) {
        draw = frame
      }
      async updateStreamSettings(...args: unknown[]) {
        streamUpdates.push(args)
      }
      async screenshot() {
        return new Uint8Array([9])
      }
    },
    SimHID: class {
      async setScreen() {
        return ++tries > untouchable
      }
      async touch(phase: string, x: number, y: number) {
        note(`${phase} ${x * 100},${y * 200}`)
        if (hangs.has(phase)) await new Promise(() => {})
      }
      async multiTouch(phase: string, x1: number, y1: number, x2: number, y2: number) {
        note(`${phase} ${x1 * 100},${y1 * 200} ${x2 * 100},${y2 * 200}`)
      }
      async key(phase: string, usage: number) {
        await Promise.resolve()
        const what = `${phase} ${usage === SHIFT ? 'shift' : String.fromCharCode(93 + usage)}`
        if (fails.has(what)) throw new Error('Not now')
        note(what)
      }
    },
  } as unknown as Native
  const on = new Phone(native, 'udid', (message) => said.push(message), keyMs, answerMs, keyRetryMs)
  activePhones.push(on)
  const is = (what: FromHelper['is']) => said.filter((message) => message.is === what)
  let settles = 0
  return {
    on,
    said,
    captureArgs,
    streamUpdates,
    fails,
    hangs,
    /** What reached the simulator, forgotten */
    did: () => did.splice(0).map(({ what }) => what),
    /** The same, with its times */
    times: () => did.splice(0),
    is,
    async keyFrame() {
      await draw(packet(2, [0, 0, 0, 1, 0x65]), 100, 200)
    },
    async deltaFrame() {
      await draw(packet(3, [0, 0, 0, 1, 0x41]), 100, 200)
    },
    async frames() {
      await draw(packet(1, SETUP), 100, 200)
      await this.keyFrame()
    },
    async up() {
      await on.start()
      await this.frames()
    },
    touch: (phase: 'down' | 'move' | 'up', x: number, y = 0, pointer = 0) =>
      on.input({ kind: 'touch', phase, pointer, at: devicePoint(x, y) }),
    type: (text: string) => on.input({ kind: 'text', text }),
    async settled() {
      const id = ++settles
      on.settle(id)
      let answer: FromHelper | undefined
      await until(() => {
        answer = said.find((message) => message.is === 'settled' && message.id === id)
        return !!answer
      })
      return answer?.is === 'settled' && answer.ok
    },
  }
}

async function until(done: () => boolean) {
  for (let tries = 0; tries < 800; tries++) {
    if (done()) return
    await wait(5)
  }
  throw new Error('Never happened')
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('readiness', () => {
  test('it says it’s ready once it can be touched, not when its screen comes', async () => {
    const one = phone({ untouchable: 2 })
    const starting = one.on.start()
    await wait(20)
    await one.frames()
    expect(one.is('screen')).toEqual([{ is: 'screen', width: 100, height: 200 }])
    expect(one.is('frame')).toHaveLength(1)
    expect(one.is('ready')).toEqual([])
    await starting
    expect(one.said.at(-1)).toEqual({ is: 'ready' })
    one.touch('down', 10, 20)
    one.touch('up', 10, 20)
    expect(await one.settled()).toBe(true)
    expect(one.did()).toEqual(['begin 10,20', 'end 10,20'])
  })
})

describe('order', () => {
  test('a field tapped, typed in and left: the keys come between the taps', async () => {
    const one = phone()
    await one.up()
    one.touch('down', 10)
    one.touch('up', 10)
    one.type('aB')
    one.touch('down', 90)
    await wait(60)
    one.touch('up', 90)
    expect(one.is('settled')).toEqual([])
    expect(await one.settled()).toBe(true)
    const times = one.times()
    expect(times.map(({ what }) => what)).toEqual([
      'begin 10,0',
      'end 10,0',
      'down a',
      'up a',
      'down shift',
      'down b',
      'up b',
      'up shift',
      'begin 90,0',
      'end 90,0',
    ])
    const at = (what: string) => times.find((each) => each.what === what)?.at ?? 0
    // The keyboard has time to come up, once; and the tap that waited is still a tap.
    expect(at('down a') - at('end 10,0')).toBeGreaterThanOrEqual(990)
    // The keys have time to land before the finger does.
    expect(at('begin 90,0') - at('up shift')).toBeGreaterThanOrEqual(290)
    expect(at('end 90,0') - at('begin 90,0')).toBeGreaterThanOrEqual(50)
  })

  test('stream uses 60 fps / 20 Mbps and refresh retries maxDimension toggles until a KEY packet arrives', async () => {
    const one = phone({ keyRetryMs: 25 })
    await one.up()
    expect(one.captureArgs).toEqual([['udid', 60, 0.7, 0, 60, 20_000_000, 0]])
    expect(one.streamUpdates).toEqual([])

    one.on.refresh()
    expect(one.streamUpdates).toEqual([[60, 0.7, 4096, 60, 20_000_000]])

    // Delta packets do not satisfy the pending key-frame request: retries keep toggling maxDimension.
    await one.deltaFrame()
    await until(() => one.streamUpdates.length >= 3)
    expect(one.streamUpdates.slice(0, 3)).toEqual([
      [60, 0.7, 4096, 60, 20_000_000],
      [60, 0.7, 0, 60, 20_000_000],
      [60, 0.7, 4096, 60, 20_000_000],
    ])

    // Once a KEY packet arrives, the retry timer stops.
    await one.keyFrame()
    const countAfterKey = one.streamUpdates.length
    await wait(80)
    expect(one.streamUpdates.length).toBe(countAfterKey)

    // Stopping a phone also cancels an active retry timer cleanly.
    one.on.refresh()
    expect(one.streamUpdates.length).toBe(countAfterKey + 1)
    one.on.stop()
    await wait(80)
    expect(one.streamUpdates.length).toBe(countAfterKey + 1)
  })

  test('scrolls, drags and pinches do not stall typing, while wobbly taps within 48 px still wait', async () => {
    const one = phone()
    await one.up()

    // Scroll/drag (> 48 px): typing starts without the 1000 ms keyboard-up delay.
    one.touch('down', 50, 100)
    one.touch('move', 50, 40)
    one.touch('up', 50, 40)
    one.type('a')
    expect(await one.settled()).toBe(true)
    const drag = one.times()
    const dragAt = (what: string) => drag.find((each) => each.what === what)?.at ?? 0
    expect(dragAt('down a') - dragAt('end 50,40')).toBeLessThan(500)

    // Drag just past the 48 px slop (50 px) also skips the keyboard-up delay.
    one.touch('down', 50, 100)
    one.touch('move', 50, 50)
    one.touch('up', 50, 50)
    one.type('e')
    expect(await one.settled()).toBe(true)
    const shortDrag = one.times()
    const shortDragAt = (what: string) => shortDrag.find((each) => each.what === what)?.at ?? 0
    expect(shortDragAt('down e') - shortDragAt('end 50,50')).toBeLessThan(500)

    // Drag that moves away (> 48 px) and returns to start is still a drag, not a tap.
    one.touch('down', 50, 100)
    one.touch('move', 50, 40)
    one.touch('move', 50, 100)
    one.touch('up', 50, 100)
    one.type('b')
    expect(await one.settled()).toBe(true)
    const roundTrip = one.times()
    const roundTripAt = (what: string) => roundTrip.find((each) => each.what === what)?.at ?? 0
    expect(roundTripAt('down b') - roundTripAt('end 50,100')).toBeLessThan(500)

    // Multi-touch gesture is not a tap.
    one.touch('down', 20, 20, 0)
    one.touch('down', 80, 20, 1)
    one.touch('up', 20, 20, 0)
    one.type('c')
    expect(await one.settled()).toBe(true)
    const pinch = one.times()
    const pinchAt = (what: string) => pinch.find((each) => each.what === what)?.at ?? 0
    expect(pinchAt('down c') - pinchAt('end 20,20 80,20')).toBeLessThan(500)

    // A wobbly tap within 48 px (hypot(24, 32) = 40 px) still waits KEYBOARD_UP_MS (1000 ms).
    one.touch('down', 50, 100)
    one.touch('move', 74, 132)
    one.touch('up', 74, 132)
    one.type('d')
    expect(await one.settled()).toBe(true)
    const tap = one.times()
    const tapAt = (what: string) => tap.find((each) => each.what === what)?.at ?? 0
    expect(tapAt('down d') - tapAt('end 74,132')).toBeGreaterThanOrEqual(990)
  })

  test('later taps don’t hold up what was typed before them', async () => {
    const one = phone()
    await one.up()
    one.touch('down', 10)
    one.touch('up', 10)
    one.type('a')
    for (let i = 0; i < 4; i++) {
      await wait(200)
      one.touch('down', 90)
      one.touch('up', 90)
    }
    await one.settled()
    expect(one.did().slice(0, 4)).toEqual(['begin 10,0', 'end 10,0', 'down a', 'up a'])
  })

  test('keys go no faster than a phone takes them, and done is said once they landed', async () => {
    const one = phone({ keyMs: 20 })
    await one.up()
    const began = Date.now()
    one.type('abcdefghij')
    await one.settled()
    const keys = one.times().filter(({ what }) => what.startsWith('up'))
    expect((keys[9]?.at ?? 0) - began).toBeGreaterThanOrEqual(9 * 19)
    expect(Date.now() - (keys[9]?.at ?? 0)).toBeGreaterThanOrEqual(290)
  })

  test('done is said after all that came before it, each time', async () => {
    const one = phone()
    await one.up()
    one.type('a')
    const first = one.settled()
    one.type('b')
    expect(await first).toBe(true)
    expect(await one.settled()).toBe(true)
    expect(one.is('settled').map((message) => message.is === 'settled' && message.id)).toEqual([
      1, 2,
    ])
    expect(one.did()).toEqual(['down a', 'up a', 'down b', 'up b'])
  })
})

describe('what can’t be done', () => {
  test('a key that fails is said, Shift is let go, and the rest goes on', async () => {
    const one = phone()
    await one.up()
    one.fails.add('down b')
    one.type('Bc')
    expect(await one.settled()).toBe(false)
    expect(one.did()).toEqual(['down shift', 'up shift', 'down c', 'up c'])
    one.type('a')
    expect(await one.settled()).toBe(true)
  })

  test('a finger that’s down already, or was lifted by another, is said', async () => {
    const one = phone()
    await one.up()
    // The user's is down; the agent taps with the same one.
    one.touch('down', 10)
    expect(await one.settled()).toBe(true)
    one.touch('down', 90)
    expect(await one.settled()).toBe(false)
    // The agent's drags, and the user's lifts it.
    one.touch('up', 10)
    one.touch('down', 20)
    one.touch('up', 20)
    expect(await one.settled()).toBe(true)
    one.touch('move', 30)
    one.touch('up', 30)
    expect(await one.settled()).toBe(false)
    expect(one.did()).toEqual(['begin 10,0', 'end 10,0', 'begin 20,0', 'end 20,0'])
  })

  test('a drop is said by what comes after it, not by what was asked before', async () => {
    const one = phone({ keyMs: 20 })
    await one.up()
    one.type('abc')
    const before = one.settled()
    one.touch('up', 1)
    expect(await before).toBe(true)
    expect(await one.settled()).toBe(false)
  })

  test('a touch that never answers fails the phone, and what’s after it isn’t held up', async () => {
    const one = phone({ answerMs: 30 })
    await one.up()
    one.hangs.add('begin')
    one.touch('down', 10)
    one.type('a')
    expect(await one.settled()).toBe(false)
    expect(one.is('failed')).toEqual([{ is: 'failed', stage: 'input', detail: 'No answer' }])
    expect(one.did()).toEqual(['begin 10,0', 'down a', 'up a'])
  })

  test('Home drops the keys still queued, and what’s typed next is typed', async () => {
    const one = phone({ keyMs: 20 })
    await one.up()
    one.type('a'.repeat(400))
    await wait(50)
    one.on.dropKeys()
    const began = Date.now()
    one.touch('down', 90)
    one.touch('up', 90)
    expect(await one.settled()).toBe(false)
    expect(Date.now() - began).toBeLessThan(2000)
    const did = one.did()
    expect(did.length).toBeLessThan(20)
    expect(did.slice(-2)).toEqual(['begin 90,0', 'end 90,0'])
    one.type('b')
    expect(await one.settled()).toBe(true)
    expect(one.did()).toEqual(['down b', 'up b'])
  })

  test('a key waiting for the keyboard isn’t typed on the Home Screen', async () => {
    const one = phone()
    await one.up()
    one.touch('down', 10)
    one.touch('up', 10)
    one.type('a')
    await wait(50)
    one.on.dropKeys()
    expect(await one.settled()).toBe(false)
    expect(one.did()).toEqual(['begin 10,0', 'end 10,0'])
  })

  test('characters with no key are left out', async () => {
    const one = phone()
    await one.up()
    one.type('aé😀c')
    expect(await one.settled()).toBe(true)
    expect(one.did()).toEqual(['down a', 'up a', 'down c', 'up c'])
  })

  test('no more waits to be typed than the cap, however often it’s pasted', async () => {
    const one = phone({ keyMs: 0 })
    await one.up()
    for (let i = 0; i < 5; i++) one.type('a'.repeat(MAX_DEVICE_TEXT))
    expect(await one.settled()).toBe(false)
    expect(one.did()).toHaveLength(MAX_DEVICE_TEXT * 2)
    // With those typed, there's room again.
    one.type('b')
    expect(await one.settled()).toBe(true)
    expect(one.did()).toEqual(['down b', 'up b'])
  })
})
