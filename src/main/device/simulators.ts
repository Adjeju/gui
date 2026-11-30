import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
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
  /** The iPhone it is: "iPhone 18 Pro" */
  model: string
  /** Device pixels per point */
  scale: number
  /** Safari never opened a page here. */
  isNew: boolean
  opened(): Promise<void>
  release(): Promise<void>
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
  private turn: Promise<unknown> = Promise.resolve()
  private readonly named: RegExp

  /** `prefix`: "Gui iPhone"; a development copy has its own. */
  constructor(
    private readonly prefix: string,
    private readonly run: Run,
  ) {
    this.named = new RegExp(`^${prefix}(?: (\\d+))?$`)
  }

  async list(signal?: AbortSignal): Promise<Listing> {
    const args = ['simctl', 'list', '-j']
    return JSON.parse(await this.run(XCRUN, args, { signal, timeout: 30_000 })) as Listing
  }

  /** A simulator for one session, shut down; made when none is free. One caller at a time. */
  claim(signal?: AbortSignal): Promise<Claim> {
    const claim = this.turn.then(() => this.take(signal))
    this.turn = claim.catch(() => undefined)
    return claim
  }

  private async take(signal?: AbortSignal): Promise<Claim> {
    const listing = await this.list(signal)
    const ours = Object.values(listing.devices)
      .flat()
      .filter((device) => this.named.test(device.name))
      .sort((a, b) => this.numberOf(a) - this.numberOf(b))
    const taken = new Set<number>()
    for (const device of ours) {
      taken.add(this.numberOf(device))
      if (this.claimed.has(device.udid)) continue
      if (!device.isAvailable) {
        // The iOS it ran is gone, and it can't boot again.
        if (await this.simctl(['delete', device.udid], signal)) taken.delete(this.numberOf(device))
        continue
      }
      if (await this.owned(device)) continue
      // Left running by a Gui that crashed, or shutting down.
      if (device.state !== 'Shutdown' && !(await this.shutDown(device, signal))) continue
      return this.own(device, listing)
    }
    let number = 1
    while (taken.has(number)) number++
    return this.own(await this.create(listing, number, signal), listing)
  }

  private numberOf({ name }: Device) {
    return Number(this.named.exec(name)?.[1] ?? 1)
  }

  private async create(listing: Listing, number: number, signal?: AbortSignal): Promise<Device> {
    const runtime = newestRuntime(listing)
    const type = runtime && newestIPhone(listing, runtime)
    if (!runtime || !type) throw new DeviceError('no_runtime', NO_RUNTIME)
    const name = number === 1 ? this.prefix : `${this.prefix} ${number}`
    const args = ['simctl', 'create', name, type.identifier, runtime.identifier]
    let udid: string
    try {
      udid = (await this.run(XCRUN, args, { signal })).trim()
    } catch (error) {
      console.error('[gui] no simulator made', error)
      throw new DeviceError('boot_failed', 'Xcode couldn’t make an iPhone simulator for Gui.')
    }
    const device = Object.values((await this.list(signal)).devices)
      .flat()
      .find((each) => each.udid === udid)
    if (!device) throw new DeviceError('boot_failed', 'The iPhone simulator Gui made is gone.')
    const preferences = join(device.dataPath, 'Library', 'Preferences')
    await mkdir(preferences, { recursive: true })
    await writeFile(join(preferences, 'com.apple.Preferences.plist'), KEYBOARD_PREFS)
    return device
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
      const scale = type ? await this.scaleOf(type) : 3
      return {
        udid,
        model: type?.name ?? device.name,
        scale,
        isNew: !existsSync(openedFile),
        opened: () => writeFile(openedFile, '').catch(() => undefined),
        release: async () => {
          await rm(file, { force: true }).catch(() => undefined)
          this.claimed.delete(udid)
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
