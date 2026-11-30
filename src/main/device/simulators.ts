import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { execFile } from '../process'
import { DeviceError } from './driver'

/** A command's run, rejecting with its stderr as the message when it fails. */
export type Run = (
  file: string,
  args: string[],
  options?: { signal?: AbortSignal; timeout?: number },
) => Promise<string>

/** A command's failure: its exit code, ENOENT when there's no such command, null when killed. */
export class RunError extends Error {
  constructor(
    readonly code: number | string | null,
    readonly stderr: string,
  ) {
    super(stderr.trim() || `Exited with ${code}`)
  }
}

export const run: Run = (file, args, { signal, timeout = 60_000 } = {}) =>
  new Promise((resolve, reject) => {
    const options = { signal, timeout, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 } as const
    execFile(file, args, options, (error, stdout, stderr) => {
      if (!error) return resolve(stdout)
      reject(new RunError(error.code ?? null, stderr))
    })
  })

export const XCRUN = '/usr/bin/xcrun'

/** An app bundle's id and version; null for a folder that isn't a whole one. */
export async function bundleOf(run: Run, path: string) {
  const read = (key: string) =>
    run('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', join(path, 'Info.plist')])
  try {
    const [id, version, binary] = await Promise.all(
      ['CFBundleIdentifier', 'CFBundleShortVersionString', 'CFBundleExecutable'].map(read),
    )
    if (!id || !version || !binary || !existsSync(join(path, binary.trim()))) return null
    return { id: id.trim(), version: version.trim() }
  } catch {
    return null
  }
}

interface Runtime {
  identifier: string
  platform?: string
  version: string
  isAvailable: boolean
  supportedDeviceTypes?: { identifier: string; name: string; productFamily?: string }[]
}

interface DeviceType {
  identifier: string
  name: string
  bundlePath: string
  modelIdentifier?: string
}

interface Device {
  udid: string
  name: string
  state: string
  isAvailable: boolean
  dataPath: string
  deviceTypeIdentifier?: string
}

interface Listing {
  runtimes: Runtime[]
  devicetypes: DeviceType[]
  devices: Record<string, Device[]>
}

/** The simulator a session has to itself until it's released. */
export interface Claim {
  udid: string
  /** The simulator's name in Xcode: "Gui iPhone" */
  name: string
  /** The iPhone it is: "iPhone 18 Pro" */
  model: string
  /** Device pixels per point */
  scale: number
  /** Safari never opened a page here. */
  isNew: boolean
  opened(): Promise<void>
  /** For others once `after` has settled; a claim made meanwhile may wait for it. */
  release(after?: Promise<unknown>): Promise<void>
}

const numbers = (text: string) => (text.match(/\d+/g) ?? []).map(Number)

function compare(a: number[], b: number[]) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0)
    if (difference) return difference
  }
  return 0
}

const iPhones = (runtime: Runtime) =>
  (runtime.supportedDeviceTypes ?? []).filter((type) => type.productFamily === 'iPhone')

/** The newest iOS an iPhone can run; a special iPhone's own iOS after one for many. */
export function newestRuntime({ runtimes }: Pick<Listing, 'runtimes'>): Runtime | undefined {
  return runtimes
    .filter((each) => each.isAvailable && each.platform === 'iOS' && iPhones(each).length > 0)
    .sort(
      (a, b) =>
        compare(numbers(b.version), numbers(a.version)) || iPhones(b).length - iPhones(a).length,
    )[0]
}

/**
 * The newest iPhone `runtime` runs. Of a year's, the first by model number (an iPhone19,2
 * before an iPhone19,4): the main one, not the largest or the folding one.
 */
export function newestIPhone(listing: Listing, runtime: Runtime): DeviceType | undefined {
  const supported = new Set(iPhones(runtime).map((type) => type.identifier))
  const model = ({ modelIdentifier = '' }: DeviceType) => numbers(modelIdentifier)
  return listing.devicetypes
    .filter((type) => supported.has(type.identifier))
    .sort((a, b) => {
      const [yearA = 0, numberA = 0] = model(a)
      const [yearB = 0, numberB = 0] = model(b)
      return yearB - yearA || numberA - numberB
    })[0]
}

/**
 * Text is typed as it's given (shared/device.ts): what iOS would change of it is off, for the
 * screen's keyboard and for a connected one. Read on the device's first boot.
 */
const KEYBOARD_OFF = [
  'KeyboardAutocapitalization',
  'KeyboardAutocorrection',
  'KeyboardCheckSpelling',
  'KeyboardInlineCompletion',
  'KeyboardPeriodShortcut',
  'KeyboardPrediction',
  'SmartQuotesEnabled',
  'SmartDashesEnabled',
  'HWKeyboardAutocapitalization',
  'HWKeyboardAutocorrection',
  'HWKeyboardPeriodShortcut',
]
const KEYBOARD_PREFS = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>${KEYBOARD_OFF.map((key) => `<key>${key}</key><false/>`).join('')}
<key>DidShowContinuousPathIntroduction</key><true/></dict></plist>
`

const OWNER_FILE = 'gui-owner'
const OPENED_FILE = 'gui-opened'
/** A phone's simulator is booted well before this: an owner file this old needs it booted. */
const BOOTING_MS = 2 * 60_000
const SHUTDOWN_MS = 30_000
/** Longer than a phone takes to let go of its simulator, unless it's still booting. */
const RELEASE_MS = 45_000

function alive(pid: number) {
  try {
    // One of another user's isn't Gui (EPERM): the pid was used again.
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Gui's own simulators, which Xcode lists beside the user's: "Gui iPhone", "Gui iPhone 2"….
 * A session has one to itself, marked by a file with Gui's pid in its folder, since another
 * Gui (a development copy, a test) shares them. No other simulator is ever touched.
 */
export class Simulators {
  private readonly claimed = new Set<string>()
  /** Of the claimed, those being let go: each settles once it's free. */
  private readonly releasing = new Map<string, Promise<void>>()
  private turn: Promise<unknown> = Promise.resolve()
  private readonly named: RegExp

  /** `prefix`: "Gui iPhone"; a development copy has its own. */
  constructor(
    private readonly prefix: string,
    private readonly run: Run,
    private readonly releaseMs = RELEASE_MS,
  ) {
    this.named = new RegExp(`^${prefix}(?: (\\d+))?$`)
  }

  /**
   * Whether one of Gui's simulators is on this Mac, read from CoreSimulator's own folder: an
   * Xcode that isn't ready can't be asked.
   */
  async onDisk(folder = join(homedir(), 'Library/Developer/CoreSimulator/Devices')) {
    const devices = await readdir(folder).catch(() => [])
    for (const device of devices) {
      const about = await readFile(join(folder, device, 'device.plist'), 'latin1').catch(() => '')
      if (new RegExp(`>${this.prefix}(?: \\d+)?<`).test(about)) return true
    }
    return false
  }

  async list(signal?: AbortSignal): Promise<Listing> {
    const args = ['simctl', 'list', '-j']
    return JSON.parse(await this.run(XCRUN, args, { signal, timeout: 30_000 })) as Listing
  }

  /** A simulator for one session, shut down; made when none is free. One caller at a time. */
  claim(signal?: AbortSignal): Promise<Claim> {
    return this.inTurn(() => this.take(signal))
  }

  /** Erases what's kept on the phones no session has: Safari's data above all. */
  erase(): Promise<void> {
    return this.inTurn(async () => {
      await this.released(Promise.all(this.releasing.values()))
      let kept = false
      for (const device of this.ours(await this.list())) {
        const { udid } = device
        if (this.claimed.has(udid) || (await this.owned(device))) continue
        const gone = device.isAvailable
          ? (await this.free(device).catch(() => false)) && (await this.simctl(['erase', udid]))
          : await this.simctl(['delete', udid])
        if (!gone) kept = true
      }
      if (kept) throw new Error('An iPhone simulator of Gui’s couldn’t be erased.')
    })
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.turn.then(work)
    this.turn = done.catch(() => undefined)
    return done
  }

  private ours({ devices }: Listing) {
    return Object.values(devices)
      .flat()
      .filter((device) => this.named.test(device.name))
      .sort((a, b) => this.numberOf(a) - this.numberOf(b))
  }

  private async take(signal?: AbortSignal): Promise<Claim> {
    let listing = await this.list(signal)
    let device = await this.found(listing, signal)
    if (!device && this.releasing.size > 0) {
      await this.released(Promise.race(this.releasing.values()), signal)
      listing = await this.list(signal)
      device = await this.found(listing, signal)
    }
    // Not interrupted part way: a device half made would be left.
    device ??= await this.create(listing)
    signal?.throwIfAborted()
    return this.own(device, listing)
  }

  /** The first that's free. One whose iOS is gone can't boot again, and is deleted. */
  private async found(listing: Listing, signal?: AbortSignal): Promise<Device | undefined> {
    for (const device of this.ours(listing)) {
      if (this.claimed.has(device.udid)) continue
      if (!device.isAvailable) await this.simctl(['delete', device.udid], signal)
      else if (await this.free(device, signal)) return device
    }
  }

  /** No one's, and shut down: one left running by a Gui that crashed is now, if it can be. */
  private async free(device: Device, signal?: AbortSignal) {
    if (await this.owned(device)) return false
    return device.state === 'Shutdown' || this.shutDown(device, signal)
  }

  /** Waits until `freed`, though not for a phone that never lets go. */
  private async released(freed: Promise<unknown>, signal?: AbortSignal) {
    signal?.throwIfAborted()
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, this.releaseMs)
      function done() {
        clearTimeout(timer)
        resolve()
      }
      signal?.addEventListener('abort', done, { once: true })
      void freed.then(done)
    })
    signal?.throwIfAborted()
  }

  private numberOf({ name }: Device) {
    return Number(this.named.exec(name)?.[1] ?? 1)
  }

  private async create(listing: Listing): Promise<Device> {
    const runtime = newestRuntime(listing)
    const type = runtime && newestIPhone(listing, runtime)
    if (!runtime || !type) throw new DeviceError('no_runtime', NO_RUNTIME)
    const taken = new Set(this.ours(await this.list()).map((device) => this.numberOf(device)))
    let number = 1
    while (taken.has(number)) number++
    const name = number === 1 ? this.prefix : `${this.prefix} ${number}`
    const args = ['simctl', 'create', name, type.identifier, runtime.identifier]
    let udid: string
    try {
      udid = (await this.run(XCRUN, args)).trim()
    } catch (error) {
      console.error('[gui] no simulator made', error)
      throw new DeviceError('boot_failed', 'Xcode couldn’t make an iPhone simulator for Gui.')
    }
    const device = this.ours(await this.list()).find((each) => each.udid === udid)
    if (!device) throw new DeviceError('boot_failed', 'The iPhone simulator Gui made is gone.')
    return device
  }

  /** The keyboard's preferences, on a new or an erased device: one that has booted has moved them. */
  private async prepare({ dataPath }: Device) {
    const folder = join(dataPath, 'Library', 'Preferences')
    await mkdir(folder, { recursive: true })
    const file = join(folder, 'com.apple.Preferences.plist')
    await writeFile(file, KEYBOARD_PREFS, { flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
  }

  private async own(device: Device, listing: Listing): Promise<Claim> {
    const file = join(device.dataPath, OWNER_FILE)
    const openedFile = join(device.dataPath, OPENED_FILE)
    const { udid } = device
    this.claimed.add(udid)
    const type = listing.devicetypes.find((each) => each.identifier === device.deviceTypeIdentifier)
    try {
      await mkdir(device.dataPath, { recursive: true })
      await writeFile(file, String(process.pid))
      await this.prepare(device)
      const scale = type ? await this.scaleOf(type) : 3
      return {
        udid,
        name: device.name,
        model: type?.name ?? device.name,
        scale,
        isNew: !existsSync(openedFile),
        opened: () => writeFile(openedFile, '').catch(() => undefined),
        release: (after = Promise.resolve()) => {
          const freed = Promise.allSettled([after])
            .then(() => rm(file, { force: true }))
            .catch(() => undefined)
            .then(() => {
              this.claimed.delete(udid)
              this.releasing.delete(udid)
            })
          this.releasing.set(udid, freed)
          return freed
        },
      }
    } catch (error) {
      this.claimed.delete(udid)
      throw error
    }
  }

  /** Whether another Gui that's running has it. */
  private async owned({ dataPath, state }: Device) {
    const file = join(dataPath, OWNER_FILE)
    try {
      const pid = Number(await readFile(file, 'utf8'))
      if (!pid || pid === process.pid || !alive(pid)) return false
      // Not Gui, if it doesn't run what it has: the pid was used again.
      return state !== 'Shutdown' || Date.now() - (await stat(file)).mtimeMs < BOOTING_MS
    } catch {
      return false
    }
  }

  private async shutDown({ udid }: Device, signal?: AbortSignal) {
    const until = Date.now() + SHUTDOWN_MS
    while (Date.now() < until && !signal?.aborted) {
      await this.simctl(['shutdown', udid], signal)
      const { devices } = await this.list(signal)
      const device = Object.values(devices)
        .flat()
        .find((each) => each.udid === udid)
      if (!device || device.state === 'Shutdown') return Boolean(device)
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    return false
  }

  private async simctl(args: string[], signal?: AbortSignal) {
    try {
      await this.run(XCRUN, ['simctl', ...args], { signal })
      return true
    } catch {
      return false
    }
  }

  private async scaleOf({ bundlePath }: DeviceType) {
    const file = join(bundlePath, 'Contents', 'Resources', 'capabilities.plist')
    const key = 'capabilities.ScreenDimensionsCapability.main-screen-scale'
    const args = ['-extract', key, 'raw', '-o', '-', file]
    const scale = Number(await this.run('/usr/bin/plutil', args).catch(() => ''))
    // Every iPhone since 2017 that isn't a low-cost one
    return scale >= 1 ? scale : 3
  }
}

export const NO_RUNTIME =
  'Install iOS for the simulator: in Xcode, open Settings, then Components, and get iOS.'
