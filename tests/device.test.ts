import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { createServer, type Server } from 'node:net'
import type { DeviceDriver, DeviceEvents } from '../src/main/device/driver'
import { FakeDevice, type FakeStage } from '../src/main/device/fake'
import { FramePipe, type FramePort } from '../src/main/device/frames'
import { type DeviceSession, showDevice } from '../src/main/device/session'
import { deviceUrl } from '../src/main/device/url'
import { ProjectResources } from '../src/main/project-resources'
import { MAX_DEVICE_FRAMES_IN_FLIGHT, MAX_DEVICE_TEXT } from '../src/shared/bounded'
import { devicePoint } from '../src/shared/coords'
import {
  DEVICE_UNDRAWN,
  type DeviceFrame,
  type DeviceState,
  isDeviceInput,
} from '../src/shared/device'

const opened: ProjectResources[] = []
const servers: Server[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((resources) => resources.dispose()))
  for (const server of servers.splice(0)) server.close()
})

function opening() {
  const resources = new ProjectResources({ release: () => {}, retire: () => {} })
  opened.push(resources)
  return resources
}

const draw = () => ({ jpeg: () => new Uint8Array([1]), png: () => new Uint8Array([2]) })
const fake = (fail?: FakeStage) => new FakeDevice({ fail, fps: 200, draw })

async function until(done: () => boolean) {
  for (let tries = 0; tries < 400; tries++) {
    if (done()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('Never happened')
}

class TestPort implements FramePort {
  readonly sent: DeviceFrame[] = []
  closed = false
  private readonly heard = new Map<string, (event?: { data?: unknown }) => void>()
  /** Answers each frame at once. */
  constructor(private readonly keepUp = false) {}
  postMessage(frame: unknown) {
    this.sent.push(frame as DeviceFrame)
    if (this.keepUp) queueMicrotask(() => this.drawn())
  }
  on(event: string, listener: (event?: { data?: unknown }) => void) {
    this.heard.set(event, listener)
  }
  start() {}
  close() {
    this.closed = true
  }
  drawn() {
    this.heard.get('message')?.({ data: null })
  }
  undrawn() {
    this.heard.get('message')?.({ data: DEVICE_UNDRAWN })
  }
  /** The page that drew it is gone. */
  lost() {
    this.heard.get('close')?.()
  }
}

function show(resources: ProjectResources, driver: DeviceDriver = fake()) {
  const states: DeviceState[] = []
  const usage: unknown[] = []
  const session = showDevice(
    resources,
    'iphone',
    driver,
    (state) => states.push(state),
    (event, ...props) => usage.push([event, ...props]),
  )
  return { session, states, usage }
}

const running = (session: DeviceSession) => until(() => session.state.status === 'running')

describe('device session', () => {
  test('checks, starts, runs, and takes input only while it runs', async () => {
    const driver = fake()
    const { session, states, usage } = show(opening(), driver)
    const down = {
      kind: 'touch',
      phase: 'down',
      pointer: 0,
      at: devicePoint(1, 2),
    } as const
    session.input(down)
    await expect(session.screenshot()).rejects.toThrow('isn’t running')
    await running(session)
    session.input(down)
    expect(driver.inputs).toEqual([down])
    expect(await session.screenshot()).toEqual(new Uint8Array([2]))
    expect(states.map((state) => state.status)).toEqual([
      'checking',
      'starting',
      'starting',
      'running',
    ])
    expect(usage).toEqual([['phone_preview_started', { kind: 'iphone' }]])
  })

  test('fingers down lift, where they are, when the port closes or is replaced', async () => {
    const driver = fake()
    const { session } = show(opening(), driver)
    await running(session)
    const touch = (phase: 'down' | 'move' | 'up', pointer: number, x: number) =>
      session.input({ kind: 'touch', phase, pointer, at: devicePoint(x, 0) })
    const told = () =>
      driver.inputs.splice(0).map((input) => {
        if (input.kind !== 'touch') throw new Error('Not a touch')
        return `${input.phase} ${input.pointer} ${input.at.x}`
      })
    const first = new TestPort()
    session.watch(first)
    touch('down', 0, 1)
    touch('move', 0, 2)
    touch('down', 1, 8)
    first.lost()
    expect(told()).toEqual(['down 0 1', 'move 0 2', 'down 1 8', 'up 0 2', 'up 1 8'])
    const second = new TestPort()
    session.watch(second)
    expect(told()).toEqual([])
    touch('down', 0, 3)
    touch('up', 0, 3)
    touch('down', 0, 4)
    session.watch(new TestPort())
    expect(second.closed).toBe(true)
    // Its page going afterwards changes nothing.
    touch('down', 0, 5)
    second.lost()
    expect(told()).toEqual(['down 0 3', 'up 0 3', 'down 0 4', 'up 0 4', 'down 0 5'])
  })

  test('input is settled only on a phone that runs', async () => {
    const driver = fake()
    let settled = 0
    driver.settled = async () => void settled++
    const { session } = show(opening(), driver)
    await expect(session.settled()).rejects.toThrow('isn’t running')
    await running(session)
    await session.settled()
    await session.dispose()
    await expect(session.settled()).rejects.toThrow('isn’t running')
    expect(settled).toBe(1)
  })

  test('closing the project ends the driver, and waits for it', async () => {
    const resources = opening()
    const driver = fake()
    let exited!: () => void
    driver.dispose = () => {
      driver.disposed = true
      return new Promise<void>((resolve) => {
        exited = resolve
      })
    }
    const { session } = show(resources, driver)
    await running(session)
    const port = new TestPort()
    session.watch(port)
    let closed = false
    const closing = resources.dispose().then(() => {
      closed = true
    })
    expect(driver.disposed).toBe(true)
    expect(port.closed).toBe(true)
    expect(resources.device).toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(closed).toBe(false)
    exited()
    await closing
  })

  test('frames and states from before the project closed are dropped', async () => {
    const resources = opening()
    const driver = fake()
    let on!: DeviceEvents
    const start = driver.start.bind(driver)
    driver.start = (events) => {
      on = events
      return start(events)
    }
    const { session, states, usage } = show(resources, driver)
    await running(session)
    const port = new TestPort(true)
    session.watch(port)
    await until(() => port.sent.length > 1)
    await resources.dispose()
    const sent = port.sent.length
    const told = states.length
    on.frame({ kind: 'jpeg', data: new Uint8Array(1), width: 1, height: 1 })
    on.state({ status: 'failed', reason: 'stream_failed', message: 'Late' })
    driver.refresh()
    expect(port.sent.length).toBe(sent)
    expect(states.length).toBe(told)
    expect(usage).toEqual([['phone_preview_started', { kind: 'iphone' }]])
  })

  test('closed while it checks or boots, it never starts', async () => {
    const resources = opening()
    const driver = fake()
    let checked!: () => void
    let started = false
    driver.check = () =>
      new Promise((resolve) => {
        checked = () => resolve({ status: 'off' })
      })
    driver.start = async () => {
      started = true
    }
    const { states, usage } = show(resources, driver)
    await until(() => checked !== undefined)
    await resources.dispose()
    checked()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(started).toBe(false)
    expect(states).toEqual([{ status: 'checking' }])
    expect(usage).toEqual([])
  })

  test('back to the web and to the phone again: the new one waits for the old to let go', async () => {
    const resources = opening()
    const first = fake()
    let exited!: () => void
    first.dispose = () => {
      first.disposed = true
      return new Promise<void>((resolve) => {
        exited = resolve
      })
    }
    const before = show(resources, first)
    await running(before.session)
    void resources.closeDevice()
    expect(first.disposed).toBe(true)
    expect(resources.device).toBeNull()
    const second = fake()
    const after = show(resources, second)
    expect(after.session.id).not.toBe(before.session.id)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(after.session.state.status).toBe('checking')
    exited()
    await running(after.session)
    expect(before.states.at(-1)?.status).toBe('running')
    await resources.dispose()
    expect(second.disposed).toBe(true)
  })

  test('opens the app once it runs, and again when its address changes or it restarts', async () => {
    const driver = fake()
    const { session } = show(opening(), driver)
    session.setUrl('http://localhost:1/one')
    await until(() => driver.opened.length === 1)
    session.setUrl('http://localhost:1/one')
    session.setUrl('http://127.0.0.1:2/two')
    await until(() => driver.opened.length === 2)
    session.setUrl(null)
    session.setUrl('http://127.0.0.1:2/two')
    await until(() => driver.opened.length === 3)
    expect(driver.opened).toEqual([
      'http://127.0.0.1:1/one',
      'http://127.0.0.1:2/two',
      'http://127.0.0.1:2/two',
    ])
  })

  const failures = [
    ['check', { status: 'needs_setup', reason: 'no_runtime' }, false],
    ['start', { status: 'failed', reason: 'boot_failed' }, false],
    ['stream', { status: 'failed', reason: 'stream_failed' }, true],
    ['open', { status: 'failed', reason: 'open_failed' }, true],
  ] as const
  for (const [stage, state, ran] of failures) {
    test(`failing at ${stage} says so, ends the driver and is counted once`, async () => {
      const driver = fake(stage)
      const { session, usage } = show(opening(), driver)
      session.setUrl('http://127.0.0.1:1/')
      await until(() => session.over)
      expect(session.state).toMatchObject(state)
      expect(driver.disposed).toBe(true)
      const port = new TestPort()
      session.watch(port)
      expect(port.closed).toBe(true)
      const { reason } = state
      expect(usage).toEqual([
        ...(ran ? [['phone_preview_started', { kind: 'iphone' }]] : []),
        ['phone_preview_failed', { kind: 'iphone', reason }],
      ])
    })
  }

  test('a screen that can’t be drawn here fails the phone, and choosing it again starts over', async () => {
    const resources = opening()
    const driver = fake()
    const { session } = show(resources, driver)
    await running(session)
    const port = new TestPort(true)
    session.watch(port)
    port.undrawn()
    expect(session.state).toEqual({
      status: 'failed',
      reason: 'stream_failed',
      message: 'Gui couldn’t draw the iPhone’s screen. Try again.',
    })
    expect(driver.disposed).toBe(true)
    expect(port.closed).toBe(true)
    await running(show(resources).session)
  })

  test('a failed screenshot rejects and the phone goes on', async () => {
    const { session } = show(opening(), fake('screenshot'))
    await running(session)
    await expect(session.screenshot()).rejects.toThrow('screenshot')
    expect(session.state.status).toBe('running')
  })

  test('an unexpected error never reaches the user or its reason', async () => {
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    const driver = fake()
    driver.start = () => Promise.reject(new Error('/Users/me/secret failed'))
    const { session } = show(opening(), driver)
    await until(() => session.over)
    expect(session.state).toEqual({
      status: 'failed',
      reason: 'other',
      message: 'The phone couldn’t start.',
    })
    expect(logged).toHaveBeenCalledTimes(1)
    logged.mockRestore()
  })
})

describe('frames to a renderer', () => {
  const jpeg = (n: number): DeviceFrame => ({
    kind: 'jpeg',
    data: new Uint8Array([n]),
    width: 1,
    height: 1,
  })
  const config = { codec: 'avc1.42e01f', width: 1, height: 1 }
  const key: DeviceFrame = { kind: 'h264', data: new Uint8Array([1]), key: true, config }
  const delta: DeviceFrame = { kind: 'h264', data: new Uint8Array([0]), key: false }
  const full = MAX_DEVICE_FRAMES_IN_FLIGHT

  test('a slow one gets the newest JPEG, not every one', () => {
    const port = new TestPort()
    const pipe = new FramePipe(
      port,
      () => {},
      () => {},
    )
    for (let n = 0; n < full + 5; n++) pipe.send(jpeg(n))
    expect(port.sent.length).toBe(full)
    port.drawn()
    expect(port.sent.at(-1)?.data).toEqual(new Uint8Array([full + 4]))
    expect(port.sent.length).toBe(full + 1)
  })

  test('H.264 starts on a key frame, and after a drop asks for one once', () => {
    const port = new TestPort()
    let asked = 0
    const pipe = new FramePipe(
      port,
      () => asked++,
      () => {},
    )
    expect(asked).toBe(1)
    pipe.send(delta)
    expect(port.sent.length).toBe(0)
    pipe.send(key)
    for (let n = 0; n < full + 3; n++) pipe.send(delta)
    expect(port.sent.length).toBe(full)
    expect(asked).toBe(1)
    port.drawn()
    port.drawn()
    expect(asked).toBe(2)
    pipe.send(delta)
    expect(port.sent.length).toBe(full)
    pipe.send(key)
    pipe.send(delta)
    expect(port.sent.slice(full)).toEqual([key, delta])
  })

  test('sends only a frame’s own bytes of a larger buffer', () => {
    const port = new TestPort()
    new FramePipe(
      port,
      () => {},
      () => {},
    ).send({ ...jpeg(0), data: new Uint8Array(64).subarray(8, 10) })
    expect(port.sent[0]?.data.buffer.byteLength).toBe(2)
  })
})

describe('the address a phone opens', () => {
  const listen = (host: string) =>
    new Promise<number>((resolve) => {
      const server = createServer()
      servers.push(server)
      server.listen(0, host, () => resolve((server.address() as { port: number }).port))
    })

  test('localhost by number, on ::1 when only that answers; other hosts stay', async () => {
    const four = await listen('127.0.0.1')
    expect(await deviceUrl(`http://localhost:${four}/a?b`)).toBe(`http://127.0.0.1:${four}/a?b`)
    const six = await listen('::1')
    expect(await deviceUrl(`http://localhost:${six}/`)).toBe(`http://[::1]:${six}/`)
    expect(await deviceUrl('http://[::1]:5/')).toBe('http://[::1]:5/')
    expect(await deviceUrl('http://shop.localhost:5/')).toBe('http://shop.localhost:5/')
  })
})

test('device input is checked before a driver sees it', () => {
  const at = devicePoint(1, 2)
  expect(isDeviceInput({ kind: 'touch', phase: 'move', pointer: 1, at })).toBe(true)
  expect(isDeviceInput({ kind: 'text', text: 'a\n' })).toBe(true)
  expect(isDeviceInput({ kind: 'key', key: 'home' })).toBe(true)
  expect(isDeviceInput({ kind: 'text', text: 'x'.repeat(MAX_DEVICE_TEXT) })).toBe(true)
  for (const bad of [
    null,
    { kind: 'touch', phase: 'hover', pointer: 0, at },
    { kind: 'touch', phase: 'down', pointer: 10, at },
    { kind: 'touch', phase: 'down', pointer: 0, at: { x: Number.NaN, y: 0 } },
    { kind: 'touch', phase: 'down', pointer: 0 },
    { kind: 'text', text: '' },
    { kind: 'key', key: 'power' },
    { kind: 'key', key: 'lock' },
    { kind: 'rotate', to: 'landscape' },
    { kind: 'text', text: 'x'.repeat(MAX_DEVICE_TEXT + 1) },
  ])
    expect(isDeviceInput(bad)).toBe(false)
})
