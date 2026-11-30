import { randomUUID } from 'node:crypto'
import { mkdir, readdir, rename, rm, stat, utimes } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { app } from 'electron'
import { MAX_EXPO_GO_ARCHIVE, MAX_EXPO_GO_KEPT, MAX_EXPO_GO_UNPACKED } from '../../shared/bounded'
import type { ProjectInfo } from '../../shared/types'
import { portOf } from '../app-address'
import { download } from '../download'
import { expoServerAt } from '../expo-server'
import { appRoot, readPackageJson } from '../project'
import { DeviceError, type PhoneApp } from './driver'
import { type Opening, openPage } from './session'
import { bundleOf, type Run, run } from './simulators'

/**
 * An Expo app on a phone, in Expo Go: the app of Expo's that runs a project from its server.
 * Each Expo SDK has its own, which Gui downloads from Expo and keeps in its own data.
 */

const EXPO_GO = 'host.exp.Exponent'
const VERSIONS = 'https://api.expo.dev/v2/versions/latest'
const TAR = '/usr/bin/tar'
const VERSIONS_MS = 20_000
/** How long what Expo says is the newest is taken as that */
const FRESH_MS = 60 * 60_000
const UNPACK_MS = 5 * 60_000

const problem = (message: string) => new DeviceError('open_failed', message)
const OFFLINE = 'Gui couldn’t get Expo Go: check your internet connection and try again.'
const UNPACKED = 'Gui couldn’t unpack Expo Go: free some disk space and try again.'
const NO_SDK =
  'Gui couldn’t find which Expo version this project uses: install its dependencies and try again.'

/** Where Expo Go comes from: what Expo's API names, and where GitHub keeps a release's files. */
export function expoGoHost({ protocol, hostname, port, pathname, username }: URL): boolean {
  if (protocol !== 'https:' || port || username) return false
  if (hostname === 'github.com') return pathname.startsWith('/expo/expo-go-releases/')
  return (
    hostname === 'release-assets.githubusercontent.com' ||
    hostname === 'dpq5q02fu5f55.cloudfront.net'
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

/**
 * Whether what `tar -tvz` lists may be unpacked: plain files and folders, in the folder it's
 * unpacked to, and no more of them than Expo Go is.
 */
export function safeArchive(listing: string): boolean {
  let bytes = 0
  const lines = listing.split('\n').filter(Boolean)
  for (const line of lines) {
    if (!/^[-d]/.test(line) || / link to /.test(line)) return false
    // A name is the line's end: it starts at a space, and anywhere else a `/` follows a name.
    if (/\s\//.test(line) || /(?:^|[\s/])\.\.(?:\/|$)/.test(line)) return false
    const fields = line.split(/\s+/)
    // BSD's has links and a group of their own; GNU's has `owner/group`.
    const size = Number(fields[1]?.includes('/') ? fields[2] : fields[4])
    if (!Number.isSafeInteger(size) || size < 0) return false
    bytes += size
  }
  return lines.length > 0 && bytes <= MAX_EXPO_GO_UNPACKED
}

interface Build {
  url: URL
  version: string
}

/** What Expo's API says is Expo Go for `sdk`; null when it has none. */
export function buildFor(sdk: number, answer: unknown): Build | null {
  const { data } = (answer ?? {}) as { data?: { sdkVersions?: Record<string, unknown> } }
  const found = data?.sdkVersions?.[`${sdk}.0.0`] as Record<string, unknown> | undefined
  const { iosClientUrl, iosClientVersion: version } = found ?? {}
  if (typeof iosClientUrl !== 'string' || typeof version !== 'string') return null
  if (!URL.canParse(iosClientUrl) || !/^\d+(?:\.\d+){1,3}$/.test(version)) return null
  return { url: new URL(iosClientUrl), version }
}

/** What Expo Go's copies need; the tests give their own. */
export interface ExpoGoTools {
  run: Run
  /** Gui's copies */
  folder: string
  /** The Expo CLI's, which are only read */
  theirs: string
  versions: string
  mayFetch: (url: URL) => boolean
  download: typeof download
}

/** Its folder's time is when it was last used. */
const used = (path: string) => utimes(path, new Date(), new Date())

type Asked = Pick<Opening, 'signal' | 'busy'>

/** Expo Go, one for each SDK in use, kept as `<sdk>-<version>.app`. */
export class ExpoGo {
  private turn: Promise<unknown> = Promise.resolve()
  private answer: { at: number; value: unknown } | null = null
  private swept = false
  /** Being installed on a phone: how often */
  private readonly inUse = new Map<string, number>()

  constructor(private readonly tools: ExpoGoTools) {}

  /** Expo Go for `sdk`, until `done`. One at a time: what one gets, the next needn't. */
  get(sdk: number, asked: Asked): Promise<{ app: PhoneApp; done: () => void }> {
    const mine = this.turn.then(async () => {
      asked.signal.throwIfAborted()
      const app = await this.find(sdk, asked)
      const { path } = app
      this.inUse.set(path, (this.inUse.get(path) ?? 0) + 1)
      await this.prune()
      return { app, done: () => void this.inUse.set(path, (this.inUse.get(path) ?? 1) - 1) }
    })
    this.turn = mine.catch(() => undefined)
    return mine
  }

  private async find(sdk: number, asked: Asked): Promise<PhoneApp> {
    const { folder, theirs } = this.tools
    await mkdir(folder, { recursive: true })
    if (!this.swept) for (const name of await this.named(/^\.part-/)) await this.remove(name)
    this.swept = true
    const answer = await this.versions(asked.signal)
    const build = answer === null ? null : buildFor(sdk, answer)
    if (answer !== null && !build)
      throw problem(
        `Expo Go has no version for Expo SDK ${sdk}: update the project’s Expo version and try again.`,
      )
    // Without an answer, the newest there is will do.
    const kept = build ? [`${sdk}-${build.version}.app`] : await this.named(new RegExp(`^${sdk}-`))
    for (const name of kept) {
      const path = join(folder, name)
      const app = await this.appAt(path, sdk)
      if (!app) continue
      await used(path)
      return app
    }
    if (!build) throw problem(OFFLINE)
    const name = basename(build.url.pathname).replace(/\.gz$/, '')
    const app = await this.appAt(join(theirs, `${name}.app`), sdk)
    return app?.version === build.version ? app : this.fetch(sdk, build, asked)
  }

  private async fetch(sdk: number, { url, version }: Build, asked: Asked): Promise<PhoneApp> {
    const { folder, run } = this.tools
    const part = join(folder, `.part-${randomUUID()}`)
    const archive = join(part, 'archive')
    const unpacked = join(part, 'app')
    let shown = ''
    const show = (text: string) => {
      if (text !== shown) asked.busy(text)
      shown = text
    }
    show('Getting Expo Go…')
    try {
      await mkdir(unpacked, { recursive: true })
      const options = { signal: asked.signal, timeout: UNPACK_MS }
      try {
        await this.tools.download(url.toString(), archive, {
          what: 'Expo Go',
          algorithm: 'sha256',
          encoding: 'hex',
          signal: asked.signal,
          maxBytes: MAX_EXPO_GO_ARCHIVE,
          mayFetch: this.tools.mayFetch,
          onProgress: ({ received, total }) => {
            if (total) show(`Getting Expo Go… ${Math.floor((received / total) * 100)}%`)
          },
        })
      } catch (error) {
        console.error('[gui] no Expo Go', error)
        throw problem(OFFLINE)
      }
      try {
        if (!safeArchive(await run(TAR, ['--numeric-owner', '-tvzf', archive], options)))
          throw new Error('Not an archive Gui unpacks')
        await run(TAR, ['-xzf', archive, '-C', unpacked], options)
        const app = await this.appAt(unpacked, sdk)
        if (!app) throw new Error('Not Expo Go')
        const path = join(folder, `${sdk}-${version}.app`)
        await rm(path, { recursive: true, force: true })
        await rename(unpacked, path)
        show('Opening your app…')
        await used(path)
        return { ...app, path }
      } catch (error) {
        console.error('[gui] Expo Go not unpacked', error)
        throw problem(UNPACKED)
      }
    } finally {
      await rm(part, { recursive: true, force: true })
    }
  }

  private async appAt(path: string, sdk: number): Promise<PhoneApp | null> {
    const bundle = await bundleOf(this.tools.run, path)
    if (bundle?.id !== EXPO_GO) return null
    const refused = `This iPhone can’t run Expo Go for Expo SDK ${sdk}: update the project’s Expo version and try again.`
    return { ...bundle, path, refused }
  }

  /** What Expo's API says now; null when it doesn't answer. */
  private async versions(signal: AbortSignal): Promise<unknown> {
    const { answer } = this
    if (answer && Date.now() - answer.at < FRESH_MS) return answer.value
    try {
      const response = await fetch(this.tools.versions, {
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(VERSIONS_MS)]),
      })
      if (!response.ok) throw new Error(`Expo's API answered ${response.status}`)
      const value: unknown = await response.json()
      this.answer = { at: Date.now(), value }
      return value
    } catch (error) {
      signal.throwIfAborted()
      console.error('[gui] no Expo versions', error)
      return answer?.value ?? null
    }
  }

  /** Those last used, and any a phone is being given. */
  private async prune() {
    const kept = await this.named(/\.app$/)
    for (const name of kept.slice(MAX_EXPO_GO_KEPT))
      if (!this.inUse.get(join(this.tools.folder, name))) await this.remove(name)
  }

  /** What's kept by such a name, the last used first. */
  private async named(pattern: RegExp): Promise<string[]> {
    const { folder } = this.tools
    const names = (await readdir(folder)).filter((name) => pattern.test(name))
    const found = await Promise.all(
      names.map(async (name) => ({ name, at: (await stat(join(folder, name))).mtimeMs })),
    )
    return found.sort((a, b) => b.at - a.at).map(({ name }) => name)
  }

  private remove(name: string) {
    return rm(join(this.tools.folder, name), { recursive: true, force: true })
  }
}

let shared: ExpoGo | null = null
function expoGo() {
  // Tests only: an unpackaged build gets Expo Go from a server of theirs on this machine.
  const test = app.isPackaged ? undefined : process.env.GUI_E2E_EXPO_VERSIONS
  shared ??= new ExpoGo({
    run,
    folder: join(app.getPath('userData'), 'expo-go'),
    theirs: join(homedir(), '.expo', 'ios-simulator-app-cache'),
    versions: test ?? VERSIONS,
    mayFetch: test ? ({ origin }) => origin === new URL(test).origin : expoGoHost,
    download,
  })
  return shared
}

/** Opens the Expo app in `app`, whose server is at `url`, in Expo Go. */
export async function openExpoApp(
  url: string,
  phone: Opening,
  project: ProjectInfo,
  copies = expoGo(),
): Promise<void> {
  phone.busy()
  // A start command of the user's may serve a web page instead.
  if (project.custom && !(await expoServerAt(portOf(url)))) return openPage(url, phone)
  const sdk = await expoSdk(project.root, appRoot(project))
  if (!sdk) throw problem(NO_SDK)
  const { app: go, done } = await copies.get(sdk, phone)
  try {
    const driver = await phone.ready()
    await driver?.launch(go, expoGoArgs(url))
  } finally {
    done()
  }
}
