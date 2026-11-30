import { release } from 'node:os'
import type { DeviceProblem, DeviceReason } from '../../shared/device'
import { NO_RUNTIME, newestRuntime, type Run, RunError, type Simulators } from './simulators'

/** macOS 14's kernel: the native code needs that one. */
const MIN_DARWIN = 23
const NO_XCODE =
  'iPhone previews need Xcode. Install it from the App Store and open it once, then try again.'
const NOT_SELECTED =
  'Xcode isn’t the Mac’s selected developer tools. In a terminal, run: sudo xcode-select -s /Applications/Xcode.app'
const LICENCE =
  'Xcode’s license hasn’t been accepted. Open Xcode and agree to it, or run: sudo xcodebuild -license accept'
const FIRST_LAUNCH = 'Xcode isn’t finished installing. Open it once and let it finish.'
const NO_HELPER = 'This copy of Gui is missing what it shows an iPhone with. Install Gui again.'

/** Developer folders whose Xcode was found ready: a licence stays accepted. */
const ready = new Set<string>()

const problem = (reason: DeviceReason, message: string): DeviceProblem => ({
  status: 'needs_setup',
  reason,
  message,
})

export interface Machine {
  platform: string
  arch: string
  kernel: string
}

/**
 * What an iPhone preview needs and this Mac doesn't have; null when it has it all. Never
 * runs `xcrun` before a developer folder is known to be there: without one, it asks the user
 * to install the command line tools, in a window.
 */
export async function iPhoneProblem(
  run: Run,
  simulators: Simulators,
  helperLoads: () => Promise<boolean>,
  signal: AbortSignal,
  machine: Machine = { platform: process.platform, arch: process.arch, kernel: release() },
): Promise<DeviceProblem | null> {
  if (machine.platform !== 'darwin') return problem('unsupported_os', 'iPhone previews need macOS.')
  if (machine.arch !== 'arm64') {
    return problem('unsupported_os', 'iPhone previews need a Mac with Apple silicon.')
  }
  if (Number.parseInt(machine.kernel, 10) < MIN_DARWIN) {
    return problem('unsupported_os', 'iPhone previews need macOS 14 or later.')
  }
  const options = { signal, timeout: 30_000 }
  let folder: string
  try {
    folder = (await run('/usr/bin/xcode-select', ['-p'], options)).trim()
  } catch {
    return problem('no_xcode', NO_XCODE)
  }
  if (!folder || folder.includes('/CommandLineTools')) {
    const installed = await run('/bin/ls', ['-d', '/Applications/Xcode.app'], options).then(
      () => true,
      () => false,
    )
    return problem('no_xcode', installed ? NOT_SELECTED : NO_XCODE)
  }
  // Xcode was moved or deleted: the Mac still names its folder, but nothing in it can be run.
  try {
    await run('/bin/ls', ['-d', folder], options)
  } catch {
    return problem('no_xcode', NO_XCODE)
  }
  if (!ready.has(folder)) {
    const xcodebuild = `${folder}/usr/bin/xcodebuild`
    try {
      await run(xcodebuild, ['-license', 'check'], options)
    } catch (error) {
      if (error instanceof RunError && error.code === 'ENOENT') return problem('no_xcode', NO_XCODE)
      return problem('licence', LICENCE)
    }
    try {
      await run(xcodebuild, ['-checkFirstLaunchStatus'], options)
    } catch {
      return problem('licence', FIRST_LAUNCH)
    }
    ready.add(folder)
  }
  let listing: Awaited<ReturnType<Simulators['list']>>
  try {
    listing = await simulators.list(signal)
  } catch (error) {
    if (error instanceof RunError && /license/i.test(error.stderr)) {
      ready.delete(folder)
      return problem('licence', LICENCE)
    }
    console.error('[gui] simctl failed', error)
    return problem('no_xcode', 'Xcode’s simulators didn’t answer. Open Xcode once, then try again.')
  }
  if (!newestRuntime(listing)) return problem('no_runtime', NO_RUNTIME)
  if (!(await helperLoads())) return problem('helper_missing', NO_HELPER)
  return null
}

/** No phone can be kept on this Mac: it can't run one, or Xcode isn't there to. */
export const neverHadIPhones = ({ reason, message }: DeviceProblem) =>
  reason === 'unsupported_os' || message === NO_XCODE

/** Tests only: what was found ready is looked at again. */
export const forgetReady = () => ready.clear()
