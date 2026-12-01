import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { annexB, readAvcC } from '../src/main/device/h264'
import { eraseIPhones, forgetLoaded, IPhone, type IPhoneTools } from '../src/main/device/iphone'
import { Fingers, keyFor, untypeable } from '../src/main/device/iphone-input'
import { keepBooted } from '../src/main/device/iphone-process'
import type { FromHelper, ToHelper } from '../src/main/device/iphone-protocol'
import { forgetReady, iPhoneProblem } from '../src/main/device/iphone-setup'
import { type Run, RunError, Simulators } from '../src/main/device/simulators'
import { devicePoint } from '../src/shared/coords'
import type { DeviceFrame, DeviceState } from '../src/shared/device'

const PREFIX = 'Gui iPhone'
const PRO = 'iPhone-18-Pro'
const DUO = 'iPhone-Duo'
const IOS = 'iOS-27-2'

interface FakeDevice {
  udid: string
  name: string
  state: string
  isAvailable: boolean
  dataPath: string
  deviceTypeIdentifier: string
}

const type = (identifier: string, modelIdentifier: string, productFamily = 'iPhone') => ({
  identifier,
  name: identifier.replaceAll('-', ' '),
  productFamily,
  modelIdentifier,
  bundlePath: '/nowhere',
})
const TYPES = [
  type(DUO, 'iPhone19,4'),
  type('iPhone-18-Pro-Max', 'iPhone19,3'),
  type('iPad', 'iPad20,1', 'iPad'),
  type('iPhone-17', 'iPhone18,3'),
  type(PRO, 'iPhone19,2'),
]
const runtime = (identifier: string, version: string, types: string[]) => ({
  identifier,
  version,
  platform: 'iOS',
  isAvailable: true,
  supportedDeviceTypes: TYPES.filter((each) => types.includes(each.identifier)),
})
const every = TYPES.map((each) => each.identifier)

/** Xcode and its simulators, as commands see them. */
class FakeXcode {
  devices: FakeDevice[] = []
  runtimes = [
    runtime('iOS-27-0', '27.0', every),
    runtime('iOS-27-2-Duo', '27.2', [DUO]),
    runtime(IOS, '27.2', every),
  ]
  folder: string | null = '/Applications/Xcode.app/Contents/Developer'
  installed = true
  /** Commands that fail, by a word in them */
  fail: Record<string, RunError> = {}
  /** Runs as a device is being made */
  creating = async () => {}
  readonly ran: string[] = []
  /** Commands' answers, by a word in them */
  answers: Record<string, string> = {}

  constructor(readonly home: string) {}

  async add(name: string, more: Partial<FakeDevice> = {}) {
    const udid = `udid-${this.devices.length + 1}`
    const device = {
      udid,
      name,
      state: 'Shutdown',
      isAvailable: true,
      dataPath: await mkdtemp(join(this.home, 'device-')),
      deviceTypeIdentifier: PRO,
      ...more,
    }
    this.devices.push(device)
    return device
  }

  named = (name: string) => this.devices.find((device) => device.name === name)

  readonly run: Run = async (file, args, { signal } = {}) => {
    if (signal?.aborted) throw new RunError(null, 'aborted')
    const command = [file, ...args].join(' ')
    this.ran.push(command)
    for (const [word, error] of Object.entries(this.fail)) if (command.includes(word)) throw error
    for (const [word, answer] of Object.entries(this.answers))
      if (command.includes(word)) return `${answer}\n`
    if (command.includes('xcode-select')) {
      if (!this.folder) throw new RunError(2, 'unable to get active developer directory')
      return `${this.folder}\n`
    }
    if (command.includes('Xcode.app') && file === '/bin/ls') {
      if (!this.installed) throw new RunError(1, 'No such file')
      return ''
    }
    const [, action, udid = ''] = args
    const device = this.devices.find((each) => each.udid === udid)
    if (action === 'list') {
      const { runtimes, devices } = this
      return JSON.stringify({ runtimes, devicetypes: TYPES, devices: { any: devices } })
    }
    if (action === 'create') {
      await this.creating()
      // Interrupted, simctl may have made it all the same.
      const made = await this.add(udid)
      if (signal?.aborted) throw new RunError(null, 'aborted')
      return `${made.udid}\n`
    }
    if (action === 'erase' && device) await rm(device.dataPath, { recursive: true, force: true })
    if (action === 'delete') this.devices = this.devices.filter((each) => each !== device)
    if (action === 'shutdown' && device) device.state = 'Shutdown'
    return ''
  }
}

let home = ''
let xcode: FakeXcode
let logged: ReturnType<typeof spyOn>
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'gui-iphone-'))
  xcode = new FakeXcode(home)
  forgetReady()
  forgetLoaded()
  logged = spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(async () => {
  logged.mockRestore()
  await rm(home, { recursive: true, force: true })
})

const KEYBOARD = 'Library/Preferences/com.apple.Preferences.plist'
const keyboard = (name: string) =>
  readFile(join(xcode.named(name)?.dataPath ?? '', KEYBOARD), 'utf8')
const simulators = () => new Simulators(PREFIX, xcode.run)
const MAC = { platform: 'darwin', arch: 'arm64', kernel: '27.0.0' }

describe('what an iPhone needs', () => {
  const check = (machine = MAC, loads = true) =>
    iPhoneProblem(
      xcode.run,
      simulators(),
      async () => loads,
      new AbortController().signal,
      machine,
    ).then((problem) => problem && `${problem.reason}: ${problem.message}`)

  test('a Mac with all of it, its licence not looked at again', async () => {
    expect(await check()).toBeNull()
    const asked = () => xcode.ran.filter((each) => each.includes('xcodebuild')).length
    const first = asked()
    expect(first).toBe(2)
    expect(await check()).toBeNull()
    expect(asked()).toBe(first)
  })

  test('a Mac that can’t', async () => {
    expect(await check({ ...MAC, platform: 'linux' })).toMatch(/^unsupported_os/)
    expect(await check({ ...MAC, arch: 'x64' })).toMatch(/^unsupported_os.*Apple silicon/)
    expect(await check({ ...MAC, kernel: '22.6.0' })).toMatch(/^unsupported_os.*macOS 14/)
    expect(xcode.ran).toEqual([])
  })

  test('no Xcode: nothing is run that would offer to install the command line tools', async () => {
    xcode.folder = null
    expect(await check()).toMatch(/^no_xcode.*App Store/)
    xcode.folder = '/Library/Developer/CommandLineTools'
    expect(await check()).toMatch(/^no_xcode.*xcode-select -s/)
    xcode.installed = false
    expect(await check()).toMatch(/^no_xcode.*App Store/)
    expect(xcode.ran.some((each) => each.includes('xcrun'))).toBe(false)
  })

  test('an Xcode that was moved, not agreed to, or not finished', async () => {
    xcode.fail = { '-license': new RunError('ENOENT', '') }
    expect(await check()).toMatch(/^no_xcode/)
    xcode.fail = { '-license': new RunError(69, '') }
    expect(await check()).toMatch(/^licence.*agree/)
    xcode.fail = { checkFirstLaunch: new RunError(69, '') }
    expect(await check()).toMatch(/^licence.*Open it once/)
    xcode.fail = { simctl: new RunError(69, 'You have not agreed to the Xcode license') }
    expect(await check()).toMatch(/^licence.*agree/)
    xcode.fail = { simctl: new RunError(1, 'something else') }
    expect(await check()).toMatch(/^no_xcode.*didn’t answer/)
  })

  test('an Xcode deleted or moved since it was found ready: no xcrun', async () => {
    expect(await check()).toBeNull()
    xcode.ran.length = 0
    xcode.installed = false
    expect(await check()).toMatch(/^no_xcode.*App Store/)
    expect(xcode.ran.some((each) => each.includes('xcrun'))).toBe(false)
    xcode.installed = true
    expect(await check()).toBeNull()
    expect(xcode.ran.some((each) => each.includes('xcodebuild'))).toBe(false)
  })

  test('no iOS, or no helper', async () => {
    xcode.runtimes = [{ ...runtime(IOS, '27.2', every), isAvailable: false }]
    expect(await check()).toMatch(/^no_runtime/)
    xcode.runtimes = [runtime(IOS, '27.2', ['iPad'])]
    expect(await check()).toMatch(/^no_runtime/)
    xcode.runtimes = [runtime(IOS, '27.2', every)]
    expect(await check(MAC, false)).toMatch(/^helper_missing/)
  })
})

describe('Gui’s simulators', () => {
  test('one is made: the newest main iPhone on the newest iOS, its keyboard changing nothing', async () => {
    const claim = await simulators().claim()
    expect(claim).toMatchObject({ name: PREFIX, model: 'iPhone 18 Pro', scale: 3 })
    expect(xcode.ran).toContain(`/usr/bin/xcrun simctl create Gui iPhone ${PRO} ${IOS}`)
    expect(await keyboard(PREFIX)).toContain('<key>KeyboardAutocorrection</key><false/>')
  })

  test('closed while one is being made, it’s made all the same, and used next', async () => {
    const pool = simulators()
    const ended = new AbortController()
    xcode.creating = async () => ended.abort()
    await expect(pool.claim(ended.signal)).rejects.toThrow()
    xcode.creating = async () => {}
    expect((await pool.claim()).udid).toBe(xcode.named(PREFIX)?.udid ?? '')
    expect(xcode.devices).toHaveLength(1)
    expect(await keyboard(PREFIX)).toContain('<key>KeyboardAutocorrection</key><false/>')
  })

  test('one Gui quit on while making gets its keyboard; what a phone wrote there stays', async () => {
    await xcode.add(PREFIX)
    const pool = simulators()
    const claim = await pool.claim()
    expect(await keyboard(PREFIX)).toContain('<key>KeyboardAutocorrection</key><false/>')
    await claim.release()
    const file = join(xcode.named(PREFIX)?.dataPath ?? '', KEYBOARD)
    await writeFile(file, 'iOS’s own')
    await pool.claim()
    expect(await keyboard(PREFIX)).toBe('iOS’s own')
  })

  test('one being let go is waited for, unless it never is', async () => {
    const pool = new Simulators(PREFIX, xcode.run, 50)
    const first = await pool.claim()
    let down!: () => void
    const freed = first.release(
      new Promise<void>((resolve) => {
        down = resolve
      }),
    )
    const waiting = pool.claim()
    await new Promise((resolve) => setTimeout(resolve, 10))
    down()
    expect((await waiting).udid).toBe(first.udid)
    await freed
    expect(xcode.devices).toHaveLength(1)

    void (await waiting).release(new Promise(() => {}))
    const ended = new AbortController()
    const closed = pool.claim(ended.signal)
    ended.abort()
    await expect(closed).rejects.toThrow()
    expect(xcode.devices).toHaveLength(1)
    expect((await pool.claim()).udid).not.toBe(first.udid)
    expect(xcode.devices.map(({ name }) => name)).toEqual([PREFIX, `${PREFIX} 2`])
  })

  test('erased: those no one has, with the keyboard again when next used', async () => {
    const pool = simulators()
    const [used, first, second] = await Promise.all([pool.claim(), pool.claim(), pool.claim()])
    await first.release()
    const other = await xcode.add(`${PREFIX} 4`, { state: 'Booted' })
    await writeFile(join(other.dataPath, 'gui-owner'), String(process.ppid))
    await xcode.add('iPhone 18 Pro')
    let down!: () => void
    void second.release(
      new Promise<void>((resolve) => {
        down = resolve
      }),
    )
    const erasing = pool.erase()
    const next = pool.claim()
    down()
    await erasing
    expect(xcode.ran.filter((each) => / erase |shutdown|delete/.test(each))).toEqual(
      [first, second].map(({ udid }) => `/usr/bin/xcrun simctl erase ${udid}`),
    )
    expect((await next).udid).toBe(first.udid)
    expect(await keyboard(`${PREFIX} 2`)).toContain('<key>KeyboardAutocorrection</key><false/>')
    expect(used.udid).toBe(xcode.named(PREFIX)?.udid ?? '')
  })

  test('one that can’t be erased doesn’t keep the rest from it, and is said once', async () => {
    const pool = simulators()
    const gone = await xcode.add(PREFIX, { isAvailable: false })
    const [, stuck, last] = [2, 3, 4].map((n) => `${PREFIX} ${n}`)
    await xcode.add(`${PREFIX} 2`)
    const wedged = await xcode.add(stuck ?? '', { state: 'Booted' })
    const fine = await xcode.add(last ?? '')
    xcode.fail = {
      [`delete ${gone.udid}`]: new RunError(1, 'no'),
      'erase udid-2': new RunError(1, 'no'),
      [`shutdown ${wedged.udid}`]: new RunError(1, 'no'),
    }
    const ended = spyOn(Date, 'now')
    let now = 0
    ended.mockImplementation(() => (now += 20_000))
    await expect(pool.erase()).rejects.toThrow('couldn’t be erased')
    ended.mockRestore()
    expect(xcode.ran.filter((each) => each.includes(' erase '))).toEqual([
      '/usr/bin/xcrun simctl erase udid-2',
      `/usr/bin/xcrun simctl erase ${fine.udid}`,
    ])
  })

  test('erasing says why it can’t, unless no phone can be there', async () => {
    const erase = (machine = MAC) =>
      eraseIPhones({ run: xcode.run, simulators: simulators() }, machine, home)
    const erased = () => xcode.ran.splice(0).filter((each) => / (erase|delete) /.test(each))
    await xcode.add(PREFIX)
    await erase({ ...MAC, platform: 'linux' })
    xcode.folder = null
    await erase()
    xcode.folder = '/Library/Developer/CommandLineTools'
    xcode.installed = false
    await erase()
    expect(erased()).toEqual([])

    // Xcode isn't ready: said only to someone who has a phone of Gui's on this Mac.
    xcode.installed = true
    await erase()
    await mkdir(join(home, 'ABCD'))
    await writeFile(join(home, 'ABCD', 'device.plist'), `<string>${PREFIX} Mine</string>`)
    await erase()
    expect(erased()).toEqual([])
    await writeFile(join(home, 'ABCD', 'device.plist'), `<key>name</key><string>${PREFIX}</string>`)
    await expect(erase()).rejects.toThrow('xcode-select')
    xcode.folder = '/Applications/Xcode.app/Contents/Developer'
    xcode.fail = { '-license': new RunError(69, '') }
    await expect(erase()).rejects.toThrow('license')
    xcode.fail = { simctl: new RunError(null, '') }
    await expect(erase()).rejects.toThrow('didn’t answer')
    expect(erased()).toEqual([])
    xcode.fail = {}
    await erase()
    expect(erased()).toEqual(['/usr/bin/xcrun simctl erase udid-1'])

    // Its iOS gone, what it kept is still there.
    xcode.runtimes = []
    for (const device of xcode.devices) device.isAvailable = false
    await erase()
    expect(erased()).toEqual(['/usr/bin/xcrun simctl delete udid-1'])
  })

  test('two sessions have two, and each is used again', async () => {
    const pool = simulators()
    const [first, second] = await Promise.all([pool.claim(), pool.claim()])
    expect(xcode.devices.map(({ name }) => name)).toEqual([PREFIX, `${PREFIX} 2`])
    expect(first.udid).not.toBe(second.udid)
    await first.release()
    expect((await pool.claim()).udid).toBe(first.udid)
    expect((await pool.claim()).udid).not.toBe(second.udid)
    expect(xcode.devices.at(-1)?.name).toBe(`${PREFIX} 3`)
    expect(xcode.ran.some((each) => each.includes('shutdown'))).toBe(false)
  })

  test('the user’s own, and another prefix’s, are left alone', async () => {
    for (const name of ['iPhone 18 Pro', 'Gui iPhone mine', 'Gui Dev iPhone', 'My Gui iPhone']) {
      await xcode.add(name, { state: 'Booted' })
    }
    await xcode.add('iPhone 12', { isAvailable: false })
    const claim = await simulators().claim()
    expect(claim.udid).toBe(xcode.named(PREFIX)?.udid ?? '')
    expect(xcode.ran.filter((each) => /shutdown|delete/.test(each))).toEqual([])
    expect(xcode.devices).toHaveLength(6)
  })

  test('one a crashed Gui left running is shut down first', async () => {
    const device = await xcode.add(PREFIX, { state: 'Booted' })
    await writeFile(join(device.dataPath, 'gui-owner'), '999999')
    expect((await simulators().claim()).udid).toBe(device.udid)
    expect(device.state).toBe('Shutdown')
    expect(await readFile(join(device.dataPath, 'gui-owner'), 'utf8')).toBe(String(process.pid))
  })

  test('another running Gui keeps its own, running or about to', async () => {
    const device = await xcode.add(PREFIX, { state: 'Booted' })
    const file = join(device.dataPath, 'gui-owner')
    await writeFile(file, String(process.ppid))
    const pool = simulators()
    expect((await pool.claim()).udid).not.toBe(device.udid)
    expect(device.state).toBe('Booted')
    device.state = 'Shutdown'
    expect((await pool.claim()).udid).not.toBe(device.udid)
    // Long marked and not running: that pid is something else now.
    const long = new Date(Date.now() - 10 * 60_000)
    await utimes(file, long, long)
    expect((await pool.claim()).udid).toBe(device.udid)
  })

  test('one whose iOS is gone is made again, under its name', async () => {
    const gone = await xcode.add(PREFIX, { isAvailable: false })
    const claim = await simulators().claim()
    expect(claim.udid).toBe(xcode.named(PREFIX)?.udid ?? '')
    expect(xcode.devices.some((device) => device === gone)).toBe(false)
    expect(xcode.ran).toContain(`/usr/bin/xcrun simctl delete ${gone.udid}`)
  })

  test('none can be made', async () => {
    xcode.fail = { create: new RunError(1, 'no') }
    const pool = simulators()
    await expect(pool.claim()).rejects.toMatchObject({ reason: 'boot_failed' })
    xcode.fail = {}
    expect((await pool.claim()).model).toBe('iPhone 18 Pro')
  })
})

// keepBooted runs /bin/sh and a POSIX shell stand-in for xcrun (macOS iPhone simulator only).
describe.skipIf(process.platform === 'win32')('a simulator kept booted', () => {
  /** An `xcrun` that writes what it's asked to a file; `boot` and `shutdown` are shell. */
  async function standIn(boot: string, shutdown = '') {
    const file = join(home, 'xcrun')
    const log = join(home, 'log')
    await writeFile(
      file,
      `#!/bin/sh
case $2 in
  boot) ${boot} ;;
  shutdown) echo "begins $3" >> "${log}"; ${shutdown} ;;
esac
echo "$2 $3" >> "${log}"`,
      { mode: 0o755 },
    )
    const asked = async () =>
      (await readFile(log, 'utf8').catch(() => '')).split('\n').filter((line) => line)
    return { file, asked }
  }

  test('let go while it boots, it’s shut down once it has, however long that took', async () => {
    const { file, asked } = await standIn('sleep 2')
    const keeper = keepBooted('phone', file, 1500)
    keeper.release()
    await keeper.over
    expect(await asked()).toEqual(['boot phone', 'begins phone', 'shutdown phone'])
    await keeper.booted
  }, 30_000)

  test('let go once it booted, it’s shut down, once', async () => {
    const { file, asked } = await standIn(':')
    const keeper = keepBooted('phone', file)
    await keeper.booted
    keeper.release()
    await keeper.over
    expect(await asked()).toEqual(['boot phone', 'begins phone', 'shutdown phone'])
  })

  test('a shutdown that hangs is ended and asked for again, and that one is ended too', async () => {
    const { file, asked } = await standIn(':', 'exec sleep 60')
    const keeper = keepBooted('phone', file, 1500)
    await keeper.booted
    keeper.release()
    await keeper.over
    expect(await asked()).toEqual(['boot phone', 'begins phone', 'begins phone'])
  }, 30_000)

  test('let go while it boots and it never does, it’s ended and shut down', async () => {
    const { file, asked } = await standIn('exec sleep 60')
    const keeper = keepBooted('phone', file, 5000, 1000)
    keeper.release()
    await keeper.over
    expect(await asked()).toEqual(['begins phone', 'shutdown phone'])
    await expect(keeper.booted).rejects.toMatchObject({ reason: 'boot_failed' })
  }, 30_000)

  test('one that can’t boot isn’t shut down', async () => {
    const { file, asked } = await standIn('exit 1')
    const keeper = keepBooted('phone', file)
    await expect(keeper.booted).rejects.toMatchObject({ reason: 'boot_failed' })
    expect(await asked()).toEqual([])
  })
})

function phone(more: Partial<IPhoneTools> = {}) {
  const told: ToHelper[] = []
  const events: string[] = []
  const states: DeviceState[] = []
  const frames: DeviceFrame[] = []
  const pool = simulators()
  let hear!: (message: FromHelper) => void
  let boot!: () => void
  let refuse!: (error: Error) => void
  let helperOver!: () => void
  let keeperOver!: () => void
  let pid: number | null = process.pid
  const tools: IPhoneTools = {
    run: xcode.run,
    simulators: pool,
    keep: (udid) => {
      events.push(`keep ${udid}`)
      const booted = new Promise<void>((resolve, reject) => {
        boot = resolve
        refuse = reject
      })
      booted.catch(() => {})
      const over = new Promise<void>((resolve) => {
        keeperOver = resolve
      })
      return { booted, over, release: () => events.push('release') }
    },
    helper: (listener) => {
      hear = listener
      events.push('helper')
      const over = new Promise<void>((resolve) => {
        helperOver = resolve
      })
      return { send: (message) => told.push(message), kill: () => events.push('kill'), over }
    },
    rootPid: async () => pid,
    firstMs: 5,
    screenMs: 10_000,
    tickMs: 5,
    ...more,
  }
  const driver = new IPhone(tools)
  const start = () =>
    driver.start({
      frame: (frame) => frames.push(frame),
      state: (state) => states.push(state),
    })
  const frame = () =>
    hear({
      is: 'frame',
      frame: {
        kind: 'h264',
        key: true,
        data: new Uint8Array([1]),
        config: { codec: 'avc1.640033', width: 1206, height: 2622 },
      },
    })
  return {
    driver,
    told,
    events,
    states,
    frames,
    start,
    frame,
    hear: (message: FromHelper) => hear(message),
    boot: () => boot(),
    refuse: (error: Error) => refuse(error),
    endHelper: () => helperOver(),
    endKeeper: () => keeperOver(),
    rootIs: (next: number | null) => {
      pid = next
    },
    /** Up, with a frame on screen */
    async up() {
      const starting = start()
      await until(() => events.some((each) => each.startsWith('keep')))
      boot()
      await until(() => told.some((each) => each.do === 'start'))
      hear({ is: 'screen', width: 1206, height: 2622 })
      hear({ is: 'ready' })
      frame()
      await starting
    },
  }
}

async function until(done: () => boolean) {
  for (let tries = 0; tries < 400; tries++) {
    if (done()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('Never happened')
}
/** Keeps frames coming, as a screen does. */
const stream = (frame: () => void) => {
  const timer = setInterval(frame, 5)
  return () => clearInterval(timer)
}
const last = (states: DeviceState[]) => states.at(-1) as Record<string, unknown>

describe('the iPhone driver', () => {
  test('its helper is started by the check, and used', async () => {
    const one = phone()
    if (process.platform !== 'darwin' || process.arch !== 'arm64') {
      expect(await one.driver.check()).toMatchObject({ reason: 'unsupported_os' })
      return
    }
    const checking = one.driver.check()
    await until(() => one.events.includes('helper'))
    one.hear({ is: 'loaded' })
    expect(await checking).toEqual({ status: 'off' })
    await one.up()
    expect(one.events.filter((each) => each === 'helper')).toHaveLength(1)
    expect(one.driver.identity()).toEqual({
      name: PREFIX,
      udid: xcode.named(PREFIX)?.udid ?? '',
    })

    forgetLoaded()
    expect(await phone({ helper: () => null }).driver.check()).toMatchObject({
      reason: 'helper_missing',
    })
    const other = phone()
    const failing = other.driver.check()
    await until(() => other.events.includes('helper'))
    other.hear({ is: 'failed', stage: 'load', detail: 'not signed' })
    expect(await failing).toMatchObject({ status: 'needs_setup', reason: 'helper_missing' })
  })

  test('starts with its name, and runs with its first frame', async () => {
    const one = phone()
    await one.up()
    expect(one.states).toEqual([
      { status: 'starting', name: 'iPhone 18 Pro' },
      {
        status: 'running',
        name: 'iPhone 18 Pro',
        screen: { width: 1206, height: 2622 },
        scale: 3,
      },
    ])
    expect(one.frames).toHaveLength(1)
    one.driver.refresh()
    expect(one.told.at(-1)).toEqual({ do: 'refresh' })
    const stop = stream(one.frame)
    await new Promise((resolve) => setTimeout(resolve, 100))
    stop()
    expect(last(one.states).status).toBe('running')
  })

  test('runs only once it can be touched', async () => {
    const one = phone()
    const starting = one.start()
    await until(() => one.events.some((each) => each.startsWith('keep')))
    one.boot()
    await until(() => one.told.some((each) => each.do === 'start'))
    one.hear({ is: 'screen', width: 1206, height: 2622 })
    one.frame()
    one.frame()
    expect(one.states.map(({ status }) => status)).toEqual(['starting'])
    one.hear({ is: 'ready' })
    one.frame()
    await starting
    expect(one.states.map(({ status }) => status)).toEqual(['starting', 'running'])

    // Its screen is there, but touches never will be.
    const two = phone()
    const failing = two.start()
    await until(() => two.events.some((each) => each.startsWith('keep')))
    two.boot()
    await until(() => two.told.some((each) => each.do === 'start'))
    two.hear({ is: 'screen', width: 1206, height: 2622 })
    two.frame()
    two.hear({ is: 'failed', stage: 'input', detail: 'No keyboard' })
    await expect(failing).rejects.toMatchObject({ reason: 'stream_failed' })
  })

  test('a screen that’s too late says that, not that Xcode is at fault', async () => {
    const one = phone({ screenMs: 20 })
    const starting = one.start()
    await until(() => one.events.some((each) => each.startsWith('keep')))
    one.boot()
    await expect(starting).rejects.toMatchObject({
      reason: 'stream_failed',
      message: 'The iPhone took too long to show its screen. Try again.',
    })
  })

  test('a phone that stops taking input fails, and can be tried again', async () => {
    const one = phone()
    await one.up()
    one.hear({ is: 'failed', stage: 'input', detail: 'No answer' })
    expect(last(one.states)).toEqual({
      status: 'failed',
      reason: 'stream_failed',
      message: 'The iPhone stopped taking touches and typing. Try again.',
    })
  })

  test('input is settled when the helper says so, and Home with it', async () => {
    const one = phone()
    await one.up()
    const stop = stream(one.frame)
    const answer = (ok: boolean) => {
      const asked = one.told.at(-1)
      if (asked?.do !== 'settle') throw new Error('Not asked')
      one.hear({ is: 'settled', id: asked.id, ok })
    }
    let done = false
    const settling = one.driver.settled().then(() => {
      done = true
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(done).toBe(false)
    answer(true)
    await settling
    const missing = one.driver.settled()
    answer(false)
    await expect(missing).rejects.toThrow('may not have taken all of that')
    xcode.fail = { launch: new RunError(1, 'no') }
    one.driver.input({ kind: 'key', key: 'home' })
    const home = one.driver.settled()
    answer(true)
    await expect(home).rejects.toThrow('may not have taken all of that')
    // Disposed, whoever waits is told.
    const waiting = one.driver.settled()
    void one.driver.dispose()
    await expect(waiting).rejects.toThrow('may not have taken all of that')
    await expect(one.driver.settled()).rejects.toThrow('isn’t running')
    stop()
  })

  test('a simulator that can’t boot, or stops, is said so', async () => {
    const one = phone()
    const starting = one.start()
    await until(() => one.events.some((each) => each.startsWith('keep')))
    one.refuse(new Error('wedged'))
    await expect(starting).rejects.toThrow('wedged')
    const two = phone()
    await two.up()
    two.endKeeper()
    await until(() => two.states.length === 3)
    expect(last(two.states)).toMatchObject({ status: 'failed', reason: 'boot_failed' })
  })

  test('a screen that can’t be read fails with a sentence about Xcode', async () => {
    for (const stage of ['screen', 'input'] as const) {
      const one = phone()
      const starting = one.start()
      await until(() => one.events.some((each) => each.startsWith('keep')))
      one.boot()
      one.hear({ is: 'failed', stage, detail: 'no such class' })
      await expect(starting).rejects.toMatchObject({
        reason: 'stream_failed',
        message: expect.stringContaining('Xcode'),
      })
    }
  })

  test('a silent screen, a dead helper and a phone shut down elsewhere each end it, once', async () => {
    const silent = phone()
    await silent.up()
    await until(() => silent.states.length === 3)
    expect(last(silent.states)).toMatchObject({ status: 'failed', reason: 'stream_failed' })

    const crashed = phone()
    await crashed.up()
    crashed.endHelper()
    await until(() => crashed.states.length === 3)
    expect(last(crashed.states)).toMatchObject({ status: 'failed', reason: 'stream_failed' })

    const shut = phone()
    shut.rootIs(999999)
    await shut.up()
    const stop = stream(shut.frame)
    await until(() => shut.states.length === 3)
    stop()
    expect(last(shut.states)).toMatchObject({ status: 'failed', reason: 'boot_failed' })
    const { length } = shut.frames
    shut.frame()
    expect(shut.frames).toHaveLength(length)
    await new Promise((resolve) => setTimeout(resolve, 80))
    for (const { states } of [silent, crashed, shut]) expect(states).toHaveLength(3)
  })

  test('at quit the helper is killed and the simulator let go before anything is awaited', async () => {
    const one = phone()
    await one.up()
    let gone = false
    void one.driver.dispose().then(() => {
      gone = true
    })
    expect(one.events.slice(-2)).toEqual(['kill', 'release'])
    one.endHelper()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(gone).toBe(false)
    const file = join(xcode.named(PREFIX)?.dataPath ?? '', 'gui-owner')
    expect(await readFile(file, 'utf8')).toBe(String(process.pid))
    one.endKeeper()
    await until(() => gone)
    await expect(readFile(file, 'utf8')).rejects.toThrow()
    expect(one.states.map(({ status }) => status)).toEqual(['starting', 'running'])
    // Nothing after it throws, nor does anything.
    const { length } = one.told
    one.driver.input({ kind: 'text', text: 'a' })
    one.driver.refresh()
    await one.driver.open('http://localhost:1/')
    await expect(one.driver.screenshot()).rejects.toThrow()
    expect(one.told).toHaveLength(length)
  })

  test('disposed while it finds its simulator or boots, it starts nothing more', async () => {
    const one = phone()
    const starting = one.start()
    const disposed = one.driver.dispose()
    await expect(starting).rejects.toThrow()
    await disposed
    expect(one.events).toEqual([])

    const two = phone()
    const booting = two.start()
    await until(() => two.events.some((each) => each.startsWith('keep')))
    const ended = two.driver.dispose()
    await expect(booting).rejects.toThrow()
    two.endHelper()
    two.endKeeper()
    await ended
    expect(two.told).toEqual([])
    expect(two.events.slice(-2)).toEqual(['kill', 'release'])
  })

  test('opening a page is tried until the phone is ready', async () => {
    const one = phone()
    await one.up()
    const stop = stream(one.frame)
    xcode.fail = { openurl: new RunError(1, 'not ready') }
    const opening = one.driver.open('http://127.0.0.1:5173/')
    await until(() => xcode.ran.some((each) => each.includes('openurl')))
    xcode.fail = {}
    await opening
    stop()
    expect(xcode.ran.filter((each) => each.includes('openurl'))).toHaveLength(2)
  })

  test('an app is installed when the phone has no such version, and launched afresh', async () => {
    const one = phone()
    await one.up()
    const stop = stream(one.frame)
    const folder = join(home, 'installed')
    await mkdir(folder)
    await writeFile(join(folder, 'Expo Go'), '')
    const app = { id: 'go', version: '58.0.7', path: '/new.app', refused: 'Update it.' }
    const commands = () =>
      xcode.ran.splice(0).flatMap((each) => each.match(/simctl ((?:install|launch) .*)/)?.[1] ?? [])
    xcode.fail = { get_app_container: new RunError(2, 'No such app') }
    xcode.ran.splice(0)
    await one.driver.launch(app, ['--initialUrl', 'exp://127.0.0.1:8081'])
    const launched =
      'launch --terminate-running-process udid-1 go --initialUrl exp://127.0.0.1:8081'
    expect(commands()).toEqual(['install udid-1 /new.app', launched])
    xcode.fail = {}
    xcode.answers = { get_app_container: folder, VersionString: '58.0.6', Identifier: 'go' }
    xcode.answers.CFBundleExecutable = 'Expo Go'
    await one.driver.launch(app, [])
    expect(commands()[0]).toBe('install udid-1 /new.app')
    xcode.answers.VersionString = '58.0.7'
    await one.driver.launch(app, [])
    expect(commands()).toEqual(['launch --terminate-running-process udid-1 go'])
    // One for a newer iOS is given up, in the app's own words; anything else is tried again.
    xcode.answers.VersionString = '1'
    const said = `An error was encountered processing the command (domain=IXUserPresentableErrorDomain, code=16):
App installation failed: “Expo Go” Requires a Newer Version of iOS
You need to update this iPhone to iOS 99.0 to install this app.
The system version is lower than the minimum OS version specified for bundle at /staging/Expo.app. Have 27.2; need 99.0`
    xcode.fail = { 'simctl install': new RunError(16, said) }
    xcode.ran.splice(0)
    await expect(one.driver.launch(app, [])).rejects.toThrow('Update it.')
    expect(commands()).toEqual(['install udid-1 /new.app'])
    xcode.fail = { 'simctl install': new RunError(28, 'No space left on device') }
    const launching = one.driver.launch(app, [])
    const tries = () => xcode.ran.filter((each) => each.includes('simctl install')).length
    for (let count = 1; count < 7; count++) await until(() => tries() >= count)
    xcode.fail = {}
    await launching
    expect(commands().at(-1)).toBe('launch --terminate-running-process udid-1 go')
    stop()
  }, 15_000)

  test('a simulator’s Safari starts by itself once, before its first page', async () => {
    const asked = () => xcode.ran.flatMap((each) => each.match(/launch|openurl/)?.[0] ?? [])
    const open = async (one: ReturnType<typeof phone>) => {
      const stop = stream(one.frame)
      await one.driver.open('http://127.0.0.1:5173/')
      stop()
    }
    const one = phone()
    await one.up()
    xcode.fail = { launch: new RunError(1, 'not ready') }
    const opening = open(one)
    await until(() => asked().length > 0)
    xcode.fail = {}
    await opening
    await open(one)
    expect(asked()).toEqual(['launch', 'launch', 'openurl', 'openurl'])
    one.endHelper()
    one.endKeeper()
    await one.driver.dispose()

    const two = phone()
    await two.up()
    await open(two)
    expect(asked().slice(4)).toEqual(['openurl'])
  })

  test('touches and text go to the helper, Home to the simulator', async () => {
    const one = phone()
    const down = { kind: 'touch', phase: 'down', pointer: 0, at: devicePoint(1, 2) } as const
    one.driver.input(down)
    await one.up()
    const { length } = one.told
    one.driver.input(down)
    one.driver.input({ kind: 'text', text: 'hi\n\b' })
    expect(one.told.slice(length)).toEqual([
      { do: 'input', input: down },
      { do: 'input', input: { kind: 'text', text: 'hi\n\b' } },
    ])
    xcode.fail = { launch: new RunError(1, 'no') }
    one.driver.input({ kind: 'key', key: 'home' })
    expect(xcode.ran.at(-1)).toContain('com.apple.springboard')
    expect(one.told.at(-1)).toEqual({ do: 'dropKeys' })
  })

  test('a screenshot is the helper’s, and fails when the helper does', async () => {
    const one = phone()
    await one.up()
    const asked = one.driver.screenshot()
    one.hear({ is: 'picture', id: 1, png: new Uint8Array([9]) })
    expect(await asked).toEqual(new Uint8Array([9]))
    const lost = one.driver.screenshot()
    one.endHelper()
    await expect(lost).rejects.toThrow('couldn’t be read')
  })
})

describe('H.264', () => {
  test('packets become Annex B, with a key frame’s parameter sets first', () => {
    const avcC = new Uint8Array([1, 0x64, 0, 0x33, 0xff, 0xe1, 0, 2, 0x67, 1, 1, 0, 1, 0x68, 0xfd])
    const { codec, parameterSets } = readAvcC(avcC)
    expect(codec).toBe('avc1.640033')
    expect([...parameterSets]).toEqual([0, 0, 0, 1, 0x67, 1, 0, 0, 0, 1, 0x68])
    const packet = new Uint8Array([0, 0, 0, 1, 0x65, 0, 0, 0, 2, 7, 8])
    expect([...annexB(packet)]).toEqual([0, 0, 0, 1, 0x65, 0, 0, 0, 1, 7, 8])
    expect([...annexB(packet, new Uint8Array([5]))].slice(0, 6)).toEqual([5, 0, 0, 0, 1, 0x65])
    expect([...packet.slice(5, 9)]).toEqual([0, 0, 0, 2])
  })

  test('what’s cut short is refused', () => {
    expect(() => readAvcC(new Uint8Array([1, 0x64, 0, 0x33, 0xff, 0xe1, 0, 9, 1]))).toThrow()
    expect(() => readAvcC(new Uint8Array())).toThrow()
    expect(() => annexB(new Uint8Array([0, 0, 0, 9, 1]))).toThrow()
    expect(() => annexB(new Uint8Array([0, 0]))).toThrow()
  })
})

describe('input', () => {
  const touch = (fingers: Fingers, phase: 'down' | 'move' | 'up', pointer: number, x: number) => {
    const call = fingers.touch({ kind: 'touch', phase, pointer, at: devicePoint(x, 0) })
    return call && `${call.phase} ${call.points.map((point) => point.x).join(',')}`
  }

  test('one finger, then two, ending as one gesture', () => {
    const fingers = new Fingers()
    expect(touch(fingers, 'move', 0, 1)).toBeNull()
    expect(touch(fingers, 'down', 0, 1)).toBe('begin 1')
    expect(touch(fingers, 'move', 0, 2)).toBe('move 2')
    expect(touch(fingers, 'down', 1, 8)).toBe('begin 2,8')
    expect(touch(fingers, 'down', 2, 9)).toBeNull()
    expect(touch(fingers, 'move', 1, 7)).toBe('move 2,7')
    expect(touch(fingers, 'up', 0, 3)).toBe('end 3,7')
    expect(touch(fingers, 'move', 1, 6)).toBeNull()
    expect(touch(fingers, 'up', 1, 6)).toBeNull()
    expect(touch(fingers, 'down', 1, 5)).toBe('begin 5')
    expect(touch(fingers, 'up', 1, 5)).toBe('end 5')
  })

  test('every printable ASCII character has its key', () => {
    for (let code = 32; code < 127; code++) {
      expect(keyFor(String.fromCharCode(code))).toBeDefined()
    }
    expect(keyFor('a')).toEqual({ usage: 4, shift: false })
    expect(keyFor('Z')).toEqual({ usage: 0x1d, shift: true })
    expect(keyFor('\n')?.usage).toBe(0x28)
    expect(keyFor('\b')?.usage).toBe(0x2a)
    expect(keyFor(' ')?.usage).toBe(0x2c)
    expect(keyFor('?')).toEqual({ usage: 0x38, shift: true })
    expect(keyFor('~')).toEqual({ usage: 0x35, shift: true })
    expect(keyFor('|')).toEqual({ usage: 0x31, shift: true })
    expect(keyFor('é')).toBeUndefined()
  })

  test('what has no key is named as it’s read, once', () => {
    expect(untypeable('abc XYZ 123 ~`|\n\b\t')).toEqual([])
    expect(untypeable('a\r\nb')).toEqual(['\r\n'])
    expect(untypeable('café – café')).toEqual(['é', '–'])
    expect(untypeable('cafe\u0301 👍🏽 日本')).toEqual(['e\u0301', '👍🏽', '日', '本'])
  })
})
