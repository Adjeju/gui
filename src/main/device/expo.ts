import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, open, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { app } from 'electron'
import {
  MAX_EXPO_GO_ARCHIVE,
  MAX_EXPO_GO_KEPT,
  MAX_EXPO_GO_UNPACKED,
  MAX_EXPO_VERSIONS,
} from '../../shared/bounded'
import type { ProjectInfo } from '../../shared/types'
import { replaceFile } from '../atomic-file'
import { download, downloadText, type MayFetch, NoConnection } from '../download'
import { appRoot, readPackageJson } from '../project'
import { type DeviceDriver, DeviceError, type PhoneApp } from './driver'
import type { Opening } from './session'
import { bundleOf, type Run, RunError, run } from './simulators'

/**
 * An Expo app on a phone, in Expo Go: the app of Expo's that runs a project from its server.
 * Each Expo SDK has its own, which Gui downloads from Expo and keeps in its own data.
 */

const EXPO_GO = 'host.exp.Exponent'
const VERSIONS = 'https://api.expo.dev/v2/versions/latest'
const TAR = '/usr/bin/tar'
/** Files and folders alone, with nothing on them that could keep Gui from deleting them */
const UNPACK = [
  ...['--no-mac-metadata', '--no-acls', '--no-xattrs', '--no-fflags'],
  ...['--no-same-permissions', '--no-same-owner'],
]
const CHMOD = '/bin/chmod'
const USTAR_AT = 257
const VERSIONS_MS = 20_000
/** How long what Expo says is the newest is taken as that, and a failed download as failing */
const FRESH_MS = 60 * 60_000
const UNPACK_MS = 5 * 60_000

const problem = (message: string) => new DeviceError('open_failed', message)
const OFFLINE = 'Gui couldn’t get Expo Go: check your internet connection and try again.'
const NO_ROOM = 'Gui couldn’t get Expo Go: free some disk space and try again.'
const UNEXPECTED = 'Expo’s download of Expo Go wasn’t what Gui expected. Try again later.'
const NO_SDK =
  'Gui couldn’t find which Expo version this project uses: install its dependencies and try again.'
const GETTING = 'Getting Expo Go…'
const OPENING = 'Opening your app…'

/** Why there's no Expo Go, for the user. */
function whyNot(error: unknown): string {
  const { code, name } = error as { code?: unknown; name?: unknown }
  const said = error instanceof RunError ? error.stderr : ''
  if (code === 'ENOSPC' || code === 'EDQUOT' || /No space left|quota exceeded/i.test(said))
    return NO_ROOM
  return error instanceof NoConnection || name === 'TimeoutError' ? OFFLINE : UNEXPECTED
}

/** Where Expo publishes Expo Go: what its API names. */
function expoGoAddress({ protocol, hostname, port, pathname, username, password }: URL): boolean {
  if (protocol !== 'https:' || port || username || password) return false
  if (/%2f|%5c|\.\./i.test(pathname)) return false
  if (hostname === 'dpq5q02fu5f55.cloudfront.net') return true
  return (
    hostname === 'github.com' && pathname.startsWith('/expo/expo-go-releases/releases/download/')
  )
}

/**
 * Where Expo Go comes from. GitHub keeps everyone's release files at one host: what's there is
 * Expo's only when Expo's own release sends for it.
 */
export const mayFetchExpoGo: MayFetch = (url, from) => {
  if (!from) return expoGoAddress(url)
  const { protocol, hostname, port, username, password } = url
  return (
    expoGoAddress(from) &&
    from.hostname === 'github.com' &&
    hostname === 'release-assets.githubusercontent.com' &&
    protocol === 'https:' &&
    !port &&
    !username &&
    !password
  )
}

/** The Expo SDK `app` uses, the installed one: its own, or its monorepo's. */
export async function expoSdk(root: string, app: string): Promise<number | null> {
  for (let dir = app; ; dir = dirname(dir)) {
    const installed = await readPackageJson(join(dir, 'node_modules', 'expo'))
    if (installed) return Number.parseInt(String(installed.version), 10) || null
    if (dir === root || dir === dirname(dir)) return null
  }
}

/** The app's address as Expo Go opens it; a page of it is a link into it. */
export function expoUrl(url: string): string {
  const { port, pathname, search } = new URL(url)
  const path = pathname === '/' ? '' : `/--${pathname}`
  return `exp://127.0.0.1:${port || 80}${path}${search}`
}

/** Opens `url`, without Expo Go's own welcome, menu or button over the app. */
export const expoGoArgs = (url: string) => [
  ...['--initialUrl', expoUrl(url)],
  ...['-EXDevMenuIsOnboardingFinished', 'YES'],
  ...['-EXHomeIsNuxFinishedDefaultsKey', 'YES'],
  ...['-EXDevMenuShowFloatingActionButton', 'NO'],
  ...['-EXDevMenuShowsAtLaunch', 'NO'],
]

/** A tar's entry for the folder it's unpacked to */
const FIRST_ENTRY = (() => {
  const header = Buffer.alloc(512)
  const fields: [string, number][] = [
    ['./', 0],
    ['0000755\0', 100],
    ['0000000\0', 108],
    ['0000000\0', 116],
    ['00000000000\0', 124],
    ['00000000000\0', 136],
    ['        ', 148],
    ['5', 156],
    ['ustar\x0000', USTAR_AT],
  ]
  for (const [text, at] of fields) header.write(text, at)
  const sum = header.reduce((total, byte) => total + byte, 0)
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
  return header
})()

/**
 * Unzips `archive` to `tar`, a plain tar of at most `max` bytes. macOS's tar would read any
 * kind of archive, and unzip one in another; behind an entry of Gui's own it reads only a tar.
 */
export async function unzip(
  archive: string,
  tar: string,
  signal: AbortSignal,
  max = MAX_EXPO_GO_UNPACKED,
) {
  let bytes = 0
  const bounded = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length
      callback(bytes > max ? new Error('Larger than Expo Go') : null, chunk)
    },
  })
  await writeFile(tar, FIRST_ENTRY, { mode: 0o600 })
  const out = createWriteStream(tar, { flags: 'a' })
  await pipeline(createReadStream(archive), createGunzip(), bounded, out, { signal })
  const file = await open(tar)
  try {
    const { buffer } = await file.read(Buffer.alloc(5), 0, 5, FIRST_ENTRY.length + USTAR_AT)
    if (buffer.toString('latin1') !== 'ustar') throw new Error('Not a tar')
  } finally {
    await file.close()
  }
}

/**
 * Whether what `tar -tv` lists may be unpacked: plain files and folders that are the user's to
 * read and delete, in the folder it's unpacked to, and no more of them than Expo Go is.
 */
export function safeArchive(listing: string): boolean {
  let bytes = 0
  const lines = listing.split('\n').filter(Boolean)
  for (const line of lines) {
    if (!/^(?:-r|drwx)/.test(line) || / link to /.test(line)) return false
    // A name is the line's end: it starts at a space, and anywhere else a `/` follows a name.
    if (/\s\//.test(line) || /(?:^|[\s/])\.\.(?:\/|$)/.test(line)) return false
    const size = Number(line.split(/\s+/)[4])
    if (!Number.isSafeInteger(size) || size < 0) return false
    bytes += size
  }
  return lines.length > 0 && bytes <= MAX_EXPO_GO_UNPACKED
}

interface Build {
  url: URL
  version: string
}

/** What Expo's API says is Expo Go for `sdk`. */
export function buildFor(sdk: number, answer: unknown): Build {
  const { data } = (answer ?? {}) as { data?: { sdkVersions?: Record<string, unknown> } }
  if (!data?.sdkVersions) throw problem(UNEXPECTED)
  const found = data.sdkVersions[`${sdk}.0.0`] as Record<string, unknown> | undefined
  const { iosClientUrl, iosClientVersion: version } = found ?? {}
  if (!iosClientUrl)
    throw problem(
      `Expo Go has no version for Expo SDK ${sdk}: update the project’s Expo version and try again.`,
    )
  if (typeof iosClientUrl !== 'string' || typeof version !== 'string') throw problem(UNEXPECTED)
  if (!URL.canParse(iosClientUrl) || !/^\d+(?:\.\d+){1,3}$/.test(version)) throw problem(UNEXPECTED)
  return { url: new URL(iosClientUrl), version }
}

/** What Expo Go's copies need; the tests give their own. */
export interface ExpoGoTools {
  run: Run
  /** Gui's copies */
  folder: string
  versions: string
  mayFetch: MayFetch
  download: typeof download
}

type Asked = Pick<Opening, 'signal' | 'busy'>

/** Those who want one SDK's Expo Go: one at a time, as what one gets the next needn't. */
interface Queue {
  turn: Promise<unknown>
  asking: Set<Asked>
  /** What they're shown while it's downloaded */
  doing: string
}

/** Its folder's time is when it was last used. */
const used = (path: string) => utimes(path, new Date(), new Date()).catch(logged)
const logged = (error: unknown) => console.error('[gui] Expo Go’s copies', error)

/** Expo Go, one for each SDK in use, kept as `<sdk>-<version>.app`. */
export class ExpoGo {
  private readonly queues = new Map<number, Queue>()
  private answer: { at: number; value: unknown } | null = null
  private swept: Promise<void> | null = null
  /** Being installed on a phone: how often */
  private readonly inUse = new Map<string, number>()
  /** When a copy to be downloaded turned out no good, by its path */
  private readonly bad = new Map<string, number>()

  constructor(private readonly tools: ExpoGoTools) {}

  /** Expo Go for `sdk`, until `done`. */
  get(sdk: number, asked: Asked): Promise<{ app: PhoneApp; done: () => void }> {
    const queue = this.queues.get(sdk) ?? { turn: Promise.resolve(), asking: new Set(), doing: '' }
    this.queues.set(sdk, queue)
    queue.asking.add(asked)
    if (queue.doing) asked.busy(queue.doing)
    const mine = queue.turn.then(async () => {
      try {
        asked.signal.throwIfAborted()
        const app = await this.find(sdk, queue, asked.signal)
        const { path } = app
        await this.prune(sdk)
        this.inUse.set(path, (this.inUse.get(path) ?? 0) + 1)
        return { app, done: () => void this.inUse.set(path, (this.inUse.get(path) ?? 1) - 1) }
      } finally {
        queue.asking.delete(asked)
        queue.doing = ''
      }
    })
    queue.turn = mine.catch(() => undefined)
    return mine
  }

  private async find(sdk: number, queue: Queue, signal: AbortSignal): Promise<PhoneApp> {
    const { folder } = this.tools
    try {
      await mkdir(folder, { recursive: true })
      this.swept ??= this.sweep()
      await this.swept
      const build = buildFor(sdk, await this.versions(signal))
      const path = join(folder, `${sdk}-${build.version}.app`)
      const kept = await this.kept(path, sdk)
      if (kept) return kept
      const failed = Date.now() - (this.bad.get(path) ?? 0) < FRESH_MS
      const other = failed ? await this.newest(sdk) : null
      return other ?? (await this.fetch(sdk, path, build.url, queue, signal))
    } catch (error) {
      signal.throwIfAborted()
      console.error('[gui] no newest Expo Go', error)
      const other = await this.newest(sdk)
      if (!other) throw error instanceof DeviceError ? error : problem(whyNot(error))
      if (queue.doing) this.show(queue, OPENING)
      return other
    }
  }

  /** The newest version that's kept for `sdk`. */
  private async newest(sdk: number): Promise<PhoneApp | null> {
    const names = await this.named(new RegExp(`^${sdk}-.*\\.app$`))
    const order = new Intl.Collator('en', { numeric: true })
    for (const name of names.sort((a, b) => order.compare(b, a))) {
      const app = await this.kept(join(this.tools.folder, name), sdk)
      if (app) return app
    }
    return null
  }

  private async kept(path: string, sdk: number): Promise<PhoneApp | null> {
    const app = await this.appAt(path, sdk)
    if (app) await used(path)
    return app
  }

  private async fetch(sdk: number, path: string, url: URL, queue: Queue, signal: AbortSignal) {
    const { folder, run } = this.tools
    const part = join(folder, `.part-${randomUUID()}`)
    const archive = join(part, 'archive')
    const tar = join(part, 'tar')
    const unpacked = join(part, 'app')
    this.show(queue, GETTING)
    try {
      await mkdir(unpacked, { recursive: true })
      await this.tools.download(url.toString(), archive, {
        what: 'Expo Go',
        algorithm: 'sha256',
        encoding: 'hex',
        signal,
        maxBytes: MAX_EXPO_GO_ARCHIVE,
        mayFetch: this.tools.mayFetch,
        onProgress: ({ received, total }) => {
          if (total) this.show(queue, `${GETTING} ${Math.floor((received / total) * 100)}%`)
        },
      })
      await unzip(archive, tar, signal)
      await rm(archive)
      const options = { signal, timeout: UNPACK_MS }
      if (!safeArchive(await run(TAR, ['--numeric-owner', '-tvf', tar], options)))
        throw new Error('Not an archive Gui unpacks')
      await run(TAR, [...UNPACK, '-xf', tar, '-C', unpacked], options)
      const app = await this.appAt(unpacked, sdk)
      if (!app) throw new Error('Not Expo Go')
      await this.remove(path)
      await replaceFile(unpacked, path)
      this.show(queue, OPENING)
      await used(path)
      return { ...app, path }
    } catch (error) {
      if (!signal.aborted && !(error instanceof NoConnection)) this.bad.set(path, Date.now())
      throw error
    } finally {
      // Not left behind with a folder that can't be deleted.
      for (const file of [archive, tar]) await rm(file, { force: true }).catch(logged)
      await this.remove(part)
    }
  }

  private show(queue: Queue, doing: string) {
    if (doing === queue.doing) return
    queue.doing = doing
    for (const each of queue.asking) each.busy(doing)
  }

  private async appAt(path: string, sdk: number): Promise<PhoneApp | null> {
    const bundle = await bundleOf(this.tools.run, path)
    if (bundle?.id !== EXPO_GO) return null
    const refused = `This iPhone can’t run Expo Go for Expo SDK ${sdk}: update the project’s Expo version and try again.`
    return { ...bundle, path, refused }
  }

  /** What Expo's API says now, or said last if it doesn't answer. */
  private async versions(signal: AbortSignal): Promise<unknown> {
    const { answer } = this
    if (answer && Date.now() - answer.at < FRESH_MS) return answer.value
    try {
      const text = await downloadText(this.tools.versions, {
        what: 'Expo’s versions',
        signal: AbortSignal.any([signal, AbortSignal.timeout(VERSIONS_MS)]),
        maxBytes: MAX_EXPO_VERSIONS,
      })
      const value: unknown = JSON.parse(text)
      this.answer = { at: Date.now(), value }
      return value
    } catch (error) {
      signal.throwIfAborted()
      if (!answer) throw error
      console.error('[gui] no Expo versions', error)
      return answer.value
    }
  }

  /** Those last used stay, any a phone is being given, and any of an SDK just asked for. */
  private async prune(sdk: number) {
    const kept = await this.named(/\.app$/)
    for (const name of kept.slice(MAX_EXPO_GO_KEPT)) {
      const path = join(this.tools.folder, name)
      const other = Number.parseInt(name, 10)
      const asked = other !== sdk && this.queues.get(other)?.asking.size
      if (!asked && !this.inUse.get(path)) await this.remove(path)
    }
  }

  /** What's left of a download Gui quit during. */
  private async sweep() {
    for (const name of await this.named(/^\.part-/))
      await this.remove(join(this.tools.folder, name))
  }

  /** What's kept by such a name, the last used first. */
  private async named(pattern: RegExp): Promise<string[]> {
    const { folder } = this.tools
    const names = (await readdir(folder).catch(() => [])).filter((name) => pattern.test(name))
    const found = await Promise.all(
      names.map(async (name) => ({
        name,
        at: await stat(join(folder, name)).then(
          ({ mtimeMs }) => mtimeMs,
          () => 0,
        ),
      })),
    )
    return found.sort((a, b) => b.at - a.at).map(({ name }) => name)
  }

  private async remove(path: string) {
    const gone = () => rm(path, { recursive: true, force: true })
    try {
      await gone().catch(async () => {
        // Folders that aren't writable keep what's in them.
        await this.tools.run(CHMOD, ['-R', 'u+rwX', path])
        await gone()
      })
    } catch (error) {
      logged(error)
    }
  }
}

let shared: ExpoGo | null = null
function expoGo() {
  // Tests only: an unpackaged build gets Expo Go from a server of theirs on this machine.
  const test = app.isPackaged ? undefined : process.env.GUI_E2E_EXPO_VERSIONS
  shared ??= new ExpoGo({
    run,
    folder: join(app.getPath('userData'), 'expo-go'),
    versions: test ?? VERSIONS,
    mayFetch: test ? ({ origin }) => origin === new URL(test).origin : mayFetchExpoGo,
    download,
  })
  return shared
}

/** Opens the Expo app in `app`, whose server is at `url`, in Expo Go; what it's on. */
export async function openExpoApp(
  url: string,
  phone: Opening,
  project: ProjectInfo,
  copies = expoGo(),
): Promise<DeviceDriver | null> {
  phone.busy()
  const sdk = await expoSdk(project.root, appRoot(project))
  if (!sdk) throw problem(NO_SDK)
  const { app: go, done } = await copies.get(sdk, phone)
  try {
    const driver = await phone.ready()
    await driver?.launch(go, expoGoArgs(url))
    return driver
  } finally {
    done()
  }
}
