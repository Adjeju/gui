import { describe, expect, test } from 'bun:test'
import { SHIFT } from '../src/main/device/iphone-input'
import { type Native, Phone } from '../src/main/device/iphone-phone'
import type { FromHelper } from '../src/main/device/iphone-protocol'
import { MAX_DEVICE_TEXT } from '../src/shared/bounded'
import { devicePoint } from '../src/shared/coords'

// The helper process's phone, with native code that only writes down what it's told: what
// reaches the simulator, in which order, and when it's said to be done.

const SETUP = [1, 0x64, 0, 0x33, 0xff, 0xe1, 0, 2, 0x67, 1, 1, 0, 1, 0x68, 0xfd]
const packet = (kind: number, held: number[]) => new Uint8Array([0, 0, 0, 0, kind, ...held])

/** `untouchable`: how many tries touch setup fails. */
function phone({ untouchable = 0, keyMs = 1 } = {}) {
  const did: { what: string; at: number }[] = []
  const said: FromHelper[] = []
  const note = (what: string) => did.push({ what, at: Date.now() })
  const fails = new Set<string>()
  let tries = 0
  let draw!: (data: Uint8Array, width: number, height: number) => Promise<void>
  const native = {
    SimCapture: class {
      async start() {}
      async subscribe(_codec: number, frame: typeof draw) {
        draw = frame
      }
      async updateStreamSettings() {}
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
  const on = new Phone(native, 'udid', (message) => said.push(message), keyMs)
  const is = (what: FromHelper['is']) => said.filter((message) => message.is === what)
  let settles = 0
  return {
    on,
    said,
    fails,
    /** What reached the simulator, forgotten */
    did: () => did.splice(0).map(({ what }) => what),
    /** The same, with its times */
    times: () => did.splice(0),
    is,
    async frames() {
      await draw(packet(1, SETUP), 100, 200)
      await draw(packet(2, [0, 0, 0, 1, 0x65]), 100, 200)
    },
    async up() {
      await on.start()
      await this.frames()
    },
    touch: (phase: 'down' | 'move' | 'up', x: number, y = 0) =>
      on.input({ kind: 'touch', phase, pointer: 0, at: devicePoint(x, y) }),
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
