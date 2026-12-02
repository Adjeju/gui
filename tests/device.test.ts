import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import type { DeviceDriver, DeviceEvents } from '../src/main/device/driver'
import { FakeDevice, type FakeStage } from '../src/main/device/fake'
import { FramePipe, type FramePort } from '../src/main/device/frames'
import { type DeviceSession, type OpenApp, showDevice } from '../src/main/device/session'
import { deviceUrl } from '../src/main/device/url'
import { ProjectResources } from '../src/main/project-resources'
import { MAX_DEVICE_FRAMES_IN_FLIGHT, MAX_DEVICE_TEXT } from '../src/shared/bounded'
import { devicePoint } from '../src/shared/coords'
import {
  DEVICE_NEED_KEY,
  DEVICE_UNDRAWN,
  type DeviceFrame,
  type DeviceState,
  isDeviceInput,
} from '../src/shared/device'

const opened: ProjectResources[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((resources) => resources.dispose()))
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
  needKey() {
    this.heard.get('message')?.({ data: DEVICE_NEED_KEY })
  }
  undrawn() {
    this.heard.get('message')?.({ data: DEVICE_UNDRAWN })
  }
  /** The page that drew it is gone. */
  lost() {
    this.heard.get('close')?.()
  }
}

const GO = { id: 'app', version: '1', path: '/app', refused: 'No.' }

function show(resources: ProjectResources, driver: DeviceDriver = fake(), open?: OpenApp) {
  const states: DeviceState[] = []
  const usage: unknown[] = []
  const session = showDevice(
    resources,
    'iphone',
    driver,
    (state) => states.push(state),
    (event, ...props) => usage.push([event, ...props]),
    open,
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
      session.windowInput({ kind: 'touch', phase, pointer, at: devicePoint(x, 0) })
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

  test('the agent’s finger stays down when the window’s port closes', async () => {
    const driver = fake()
    const { session } = show(opening(), driver)
    await running(session)
    const port = new TestPort()
    session.watch(port)
    const down = { kind: 'touch', phase: 'down', pointer: 0, at: devicePoint(1, 2) } as const
    session.input(down)
    port.lost()
    expect(driver.inputs).toEqual([down])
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

  test('closing the project ends the driver, and doesn’t wait for it', async () => {
    const resources = opening()
    const driver = fake()
    driver.dispose = () => {
      driver.disposed = true
      return new Promise<void>(() => {})
    }
    const { session } = show(resources, driver)
    await running(session)
    const port = new TestPort()
    session.watch(port)
    const closing = resources.dispose()
    expect(driver.disposed).toBe(true)
    expect(port.closed).toBe(true)
    expect(resources.device).toBeNull()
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

  test('back to the web and to the phone again, another phone starts', async () => {
    const resources = opening()
    const first = fake()
    const before = show(resources, first)
    await running(before.session)
    resources.closeDevice()
    expect(first.disposed).toBe(true)
    expect(resources.device).toBeNull()
    const second = fake()
    const after = show(resources, second)
    expect(after.session.id).not.toBe(before.session.id)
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
      'http://localhost:1/one',
      'http://127.0.0.1:2/two',
      'http://127.0.0.1:2/two',
    ])
  })

  test('an opening can keep the phone out of sight, and say why', async () => {
    const driver = fake()
    const asked: string[] = []
    let opened!: () => void
    const open: OpenApp = async (url, phone) => {
      phone.busy()
      phone.busy('Getting the app… 40%')
      asked.push(url)
      await (await phone.ready())?.launch(GO, [url])
      await new Promise<void>((resolve) => {
        opened = resolve
      })
    }
    const { session, states, usage } = show(opening(), driver, open)
    session.setUrl('http://localhost:1/')
    await until(() => driver.launched.length === 1)
    expect(states.at(-1)).toEqual({
      status: 'starting',
      name: 'Fake phone',
      doing: 'Getting the app… 40%',
    })
    session.input({ kind: 'key', key: 'home' })
    expect(driver.inputs).toEqual([])
    expect(usage).toEqual([])
    opened()
    await running(session)
    // Reload: the phone stays in sight unless the app has to be got again.
    let before = states.length
    session.reopen()
    await until(() => driver.launched.length === 2)
    expect(states.slice(before).map(({ status }) => status)).toEqual(['starting'])
    opened()
    await running(session)
    before = states.length
    session.setUrl('http://localhost:2/')
    await until(() => driver.launched.length === 3)
    opened()
    await running(session)
    expect(driver.opened).toEqual([])
    expect(driver.launched[2]).toEqual({ app: GO, args: ['http://localhost:2/'] })
    expect(usage).toEqual([['phone_preview_started', { kind: 'iphone' }]])
  })

  test('once seen, an opening that doesn’t say why leaves the phone in sight', async () => {
    const driver = fake()
    const open: OpenApp = async (url, phone) => {
      phone.busy()
      await (await phone.ready())?.launch(GO, [url])
    }
    const { session, states } = show(opening(), driver, open)
    session.setUrl('http://localhost:1/')
    await running(session)
    const before = states.length
    session.reopen()
    await until(() => driver.launched.length === 2)
    expect(states.length).toBe(before)
  })

  test('an opening ends with the phone, and with the server', async () => {
    const resources = opening()
    const driver = fake()
    let given: unknown
    let signal!: AbortSignal
    let go!: () => void
    const open: OpenApp = async (_url, phone) => {
      signal = phone.signal
      phone.busy('Getting the app…')
      await new Promise<void>((resolve) => {
        go = resolve
      })
      given = await phone.ready()
    }
    const { session } = show(resources, driver, open)
    session.setUrl('http://localhost:1/')
    await until(() => go !== undefined)
    session.setUrl(null)
    go()
    await running(session)
    expect(given).toBeNull()
    expect(signal.aborted).toBe(false)
    given = undefined
    session.setUrl('http://localhost:1/')
    await until(() => session.state.status === 'starting')
    resources.closeDevice()
    expect(signal.aborted).toBe(true)
    go()
    await until(() => given === null)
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
    try {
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
    } finally {
      logged.mockRestore()
    }
  })

  test('identity is exposed only while live and started', async () => {
    const driver = fake()
    expect(driver.identity()).toBeNull()
    const { session } = show(opening(), driver)
    await running(session)
    expect(session.identity).toEqual({ name: 'Fake iPhone', udid: 'FAKE-UDID' })
    await session.dispose()
    expect(driver.identity()).toBeNull()
    expect(session.identity).toBeNull()
  })

  test('whenReady resolves for running, failed, needs_setup, disposed, and aborted signal', async () => {
    // Becomes running, then already-running resolves immediately.
    const driver = fake()
    let finishCheck!: () => void
    driver.check = () =>
      new Promise((resolve) => {
        finishCheck = () => resolve({ status: 'off' })
      })
    const { session } = show(opening(), driver)
    const waiting = session.whenReady()
    await until(() => finishCheck !== undefined)
    finishCheck()
    expect((await waiting).status).toBe('running')
    expect((await session.whenReady()).status).toBe('running')

    // Failed during start.
    const failed = show(opening(), fake('start')).session
    expect(await failed.whenReady()).toMatchObject({ status: 'failed', reason: 'boot_failed' })
    expect(await failed.whenReady()).toMatchObject({ status: 'failed', reason: 'boot_failed' })

    // Needs setup during check.
    const setup = show(opening(), fake('check')).session
    expect(await setup.whenReady()).toMatchObject({ status: 'needs_setup', reason: 'no_runtime' })

    // Disposed mid-boot.
    const slow = fake()
    slow.check = () => new Promise(() => {})
    const disposed = show(opening(), slow).session
    const waitingDisposed = disposed.whenReady()
    await disposed.dispose()
    expect(await waitingDisposed).toEqual({
      status: 'failed',
      reason: 'other',
      message: 'The phone was closed.',
    })
    expect(await disposed.whenReady()).toEqual({
      status: 'failed',
      reason: 'other',
      message: 'The phone was closed.',
    })

    // Aborted signal mid-boot and already-aborted signal.
    const stalled = fake()
    stalled.check = () => new Promise(() => {})
    const aborted = show(opening(), stalled).session
    const controller = new AbortController()
    const waitingAborted = aborted.whenReady(controller.signal)
    controller.abort()
    expect(await waitingAborted).toEqual({
      status: 'failed',
      reason: 'other',
      message: 'The phone was closed.',
    })
    expect(await aborted.whenReady(controller.signal)).toEqual({
      status: 'failed',
      reason: 'other',
      message: 'The phone was closed.',
    })
  })

  test('whenReady waits for the first openPage() and surfaces open_failed', async () => {
    // URL set before boot: whenReady waits until driver.open resolves.
    const driver = fake()
    let finishOpen!: () => void
    driver.open = (url) =>
      new Promise<void>((resolve) => {
        finishOpen = () => {
          driver.opened.push(url)
          resolve()
        }
      })
    const { session } = show(opening(), driver)
    session.setUrl('http://localhost:5173/')
    let resolved = false
    const ready = session.whenReady().then((state) => {
      resolved = true
      return state
    })
    await running(session)
    await until(() => finishOpen !== undefined)
    // Still opening Safari: not ready yet.
    expect(session.openingPage).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(resolved).toBe(false)

    // Abort while waiting on openPage() resolves cleanly without failing the session.
    const ac = new AbortController()
    const abortedDuringOpen = session.whenReady(ac.signal)
    ac.abort()
    expect(await abortedDuringOpen).toEqual({
      status: 'failed',
      reason: 'other',
      message: 'The phone was closed.',
    })
    expect(session.over).toBe(false)

    // Finishing open resolves the original waiter with running.
    finishOpen()
    expect((await ready).status).toBe('running')
    expect(session.openingPage).toBe(false)
    expect(driver.opened).toEqual(['http://localhost:5173/'])

    // Failing during open resolves whenReady with open_failed instead of running.
    const failing = show(opening(), fake('open')).session
    failing.setUrl('http://localhost:5173/')
    expect(await failing.whenReady()).toMatchObject({
      status: 'failed',
      reason: 'open_failed',
    })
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

  test('DEVICE_NEED_KEY asks for a key frame right away and holds deltas until it arrives', () => {
    const port = new TestPort()
    let asked = 0
    let failed = 0
    const pipe = new FramePipe(
      port,
      () => asked++,
      () => failed++,
    )
    expect(asked).toBe(1)
    pipe.send(key)
    port.drawn()
    pipe.send(delta)
    expect(port.sent).toEqual([key, delta])

    // Decoder error asks for a key frame without counting as a frame ack or failing.
    port.needKey()
    expect(asked).toBe(2)
    expect(failed).toBe(0)
    pipe.send(delta)
    expect(port.sent).toHaveLength(2)

    // The failed frame's own ack does not double-request a key frame.
    port.drawn()
    expect(asked).toBe(2)

    // Stream resumes cleanly on the next key frame.
    pipe.send(key)
    pipe.send(delta)
    expect(port.sent.slice(2)).toEqual([key, delta])
  })

  test('DEVICE_NEED_KEY while FramePipe is full requests once and recovers once room opens', () => {
    const port = new TestPort()
    let asked = 0
    let failed = 0
    const pipe = new FramePipe(
      port,
      () => asked++,
      () => failed++,
    )
    expect(asked).toBe(1)
    pipe.send(key)
    for (let n = 1; n < full; n++) pipe.send(delta)
    expect(port.sent).toHaveLength(full)

    // Pipe is now full (inFlight === MAX_DEVICE_FRAMES_IN_FLIGHT).
    port.needKey()
    expect(asked).toBe(2)
    expect(failed).toBe(0)

    // Deltas arriving while full are dropped without clearing `asked`.
    pipe.send(delta)
    expect(port.sent).toHaveLength(full)

    // Freeing a slot does not double-request when no key frame was dropped while full.
    port.drawn()
    expect(asked).toBe(2)
    pipe.send(key)
    expect(port.sent).toHaveLength(full + 1)

    // Pipe is full again (`inFlight === full`): trigger DEVICE_NEED_KEY; if a key frame arrives
    // while still full, it is dropped and a fresh key frame is requested once a slot frees up.
    port.needKey()
    expect(asked).toBe(3)
    pipe.send(key)
    expect(port.sent).toHaveLength(full + 1)
    port.drawn()
    port.drawn()
    expect(asked).toBe(4)
    pipe.send(key)
    pipe.send(delta)
    expect(port.sent.slice(full + 1)).toEqual([key, delta])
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

test('a phone opens the address the web preview shows', () => {
  for (const url of [
    'http://localhost:3000/a?b#c',
    'http://127.0.0.1:5/',
    'http://[::1]:5/',
    'http://shop.localhost:5/',
    'https://localhost:5/',
  ])
    expect(deviceUrl(url)).toBe(url)
  expect(deviceUrl('http://0.0.0.0:5/a?b')).toBe('http://localhost:5/a?b')
  expect(deviceUrl('http://[::]:5/')).toBe('http://localhost:5/')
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
