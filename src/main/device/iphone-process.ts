import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { endInput, forkUtility, killProcessGroup, killUtility, spawnProcess } from '../process'
import { DeviceError } from './driver'
import type { FromHelper, ToHelper } from './iphone-protocol'
import { XCRUN } from './simulators'

/** A simulator kept running until it's let go. */
export interface Keeper {
  /** Booted; rejects when it couldn't be. */
  booted: Promise<void>
  /** Settles once the simulator was told to shut down and has. */
  over: Promise<void>
  /** Shuts it down. Nothing needs to wait for it, nor to be alive to see it done. */
  release(): void
}

/**
 * Boots the simulator, then shuts it down when its stdin closes: let go, or Gui gone, however
 * it ended (a quit waits for nothing, and a crash runs nothing). The one process of a phone's
 * that outlives Gui, by the second the shutdown takes. `boot` has always ended by then, so
 * the shutdown can't come before it.
 */
const KEEP = `trap '' PIPE HUP INT TERM
"$2" simctl boot "$1" || exit 1
echo booted
read -r _
"$2" simctl shutdown "$1"
exit 0`

/** A wedged CoreSimulator: Gui stops waiting. Counted once it has booted, which may take minutes. */
const SHUTDOWN_MS = 20_000
/** How long one let go while it boots has to boot: some never do. */
const BOOT_MS = 5 * 60_000

/** The tests give their own `xcrun` and shorter limits. */
export function keepBooted(
  udid: string,
  xcrun = XCRUN,
  limit = SHUTDOWN_MS,
  bootLimit = BOOT_MS,
): Keeper {
  // Its own group: what ends Gui (Ctrl-C in a terminal) mustn't end it.
  const child = spawnProcess('/bin/sh', ['-c', KEEP, 'gui-iphone', udid, xcrun], {
    cwd: '/',
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  let up = false
  let released = false
  let timer: NodeJS.Timeout | undefined
  child.stderr?.on('data', (data: Buffer) => {
    stderr = (stderr + data).slice(-2000)
  })
  child.stdin?.on('error', () => undefined)
  const over = new Promise<void>((resolve) => {
    child.once('error', () => resolve())
    child.once('exit', (_code, signal) => {
      clearTimeout(timer)
      if (!signal) return resolve()
      // Killed, it may not have shut the simulator down, whether or not it had booted.
      const shutdown = spawnProcess(xcrun, ['simctl', 'shutdown', udid], {
        stdio: 'ignore',
        timeout: limit,
        killSignal: 'SIGKILL',
      })
      shutdown.once('error', () => resolve())
      shutdown.once('exit', () => resolve())
    })
  })
  const endWithin = (ms: number) => {
    clearTimeout(timer)
    const { pid } = child
    if (!pid || child.exitCode !== null || child.signalCode !== null) return
    timer = setTimeout(() => {
      console.error('[gui] simulator not let go in time', udid)
      killProcessGroup(pid, 'SIGKILL', true)
    }, ms)
  }
  const booted = new Promise<void>((resolve, reject) => {
    child.stdout?.once('data', () => {
      up = true
      if (released) endWithin(limit)
      resolve()
    })
    void over.then(() => {
      if (up) return
      console.error('[gui] simulator not booted', stderr.trim())
      reject(new DeviceError('boot_failed', 'The iPhone simulator couldn’t boot. Try again.'))
    })
  })
  booted.catch(() => undefined)
  return {
    booted,
    over,
    release: () => {
      if (released) return
      released = true
      endInput(child)
      endWithin(up ? limit : bootLimit)
    },
  }
}

/** The process that reads a phone's screen and touches it (iphone-helper.ts). */
export interface Helper {
  send(message: ToHelper): void
  kill(): void
  over: Promise<void>
}

/** serve-sim's native code; null where it isn't installed (it's for Apple silicon only). */
function nativeCode(): string | null {
  try {
    const entry = createRequire(import.meta.url).resolve('@expo/serve-sim/middleware')
    const folder = dirname(entry).replace('app.asar', 'app.asar.unpacked')
    const file = join(folder, 'native', 'serve-sim-native.node')
    return existsSync(file) ? file : null
  } catch {
    return null
  }
}

/** Null where there's nothing to run. */
export function startHelper(hear: (message: FromHelper) => void): Helper | null {
  const native = process.platform === 'darwin' ? nativeCode() : null
  if (!native) return null
  const script = fileURLToPath(new URL('./iphone-helper.js', import.meta.url))
  const child = forkUtility(script, [native], 'Gui iPhone')
  child.on('message', (message: FromHelper) => hear(message))
  return {
    send: (message) => child.postMessage(message),
    kill: () => killUtility(child),
    over: new Promise((resolve) => child.once('exit', () => resolve())),
  }
}
