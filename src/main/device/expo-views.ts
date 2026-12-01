import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { MAX_EXPO_ANSWER, MAX_EXPO_SOURCE } from '../../shared/bounded'
import type { ViewPoint } from '../../shared/coords'
import type { Rect, SourceLocation } from '../../shared/types'
import { BackgroundWorker } from '../background-worker'
import { readCapped } from '../capped-body'
import { enclosingTag, mayBeSame, offsetOf, placeOf, sameComponent, tagAt } from '../jsx-source'
import type { MetroMapAnswer, MetroMapRequest, Place } from '../metro-map-protocol'
import { type Fiber, type Frame, type Frames, type Run, readRun, readView } from './expo-answer'
import { ExpoDebugger } from './expo-debugger'
import { RUN_SCRIPT, viewScript } from './expo-script'

/**
 * Which of an Expo app's views is at a point, and where the project wrote it. The app says
 * where in the code it loaded, and a source map where that is in the project. Metro's own
 * answers (`/symbolicate`) are of the code as it is now, so the map of what the app loaded is
 * fetched as soon as it has, and Metro is only asked about code loaded since (hot reload).
 * Whatever comes of it is checked in the file before it's believed.
 */

const TICK_MS = 2000
const SYMBOLICATE_MS = 5000
const MAP_MS = 90_000
const MAP_HEAP_MB = 512
const FILES_MS = 5000
/** A file saved this lately may not be on the phone yet. */
const SETTLE_MS = 2000
const RELOAD_MS = 30_000
const AGAIN_MS = 6000
const LOOK_MS = 300
/** In points, what one view's frame may be off by before and after a reload */
const SAME_PLACE = 2
const MAX_COMPONENTS = 6
/** Where elements are made on their way from what's written to React */
const FACTORY =
  /[/\\]node_modules[/\\](?:react|react-native-css-interop|nativewind|@emotion[/\\]react)[/\\]|[/\\]jsx-(?:dev-)?runtime/

/** A view of the app, confirmed in the project's source. `box` is in points of the screen. */
export interface FoundView {
  /** As the source writes it: "Text" */
  tag: string
  source: SourceLocation
  /** The project's components around it, innermost first */
  components: string[]
  text: string
  box: Rect
}

/** A view; or only where there's one; or why there's none: another debugger, or no answer. */
export type ViewAt =
  | { kind: 'view'; view: FoundView }
  | { kind: 'area'; box: Rect }
  | { kind: 'none'; taken: boolean }

/** What one look finds. `stale`: what's known is of other code than the file's, `file`. */
type Look =
  | Exclude<ViewAt, { kind: 'view' }>
  | { kind: 'view'; view: FoundView; name: string | null }
  | { kind: 'stale'; name: string | null; box: Rect; file: string }

interface Site extends Place {
  /** As the map has it: an absolute path */
  file: string
  /** Of the code the app started with, rather than loaded since */
  entry: boolean
}

/** The run of the app Gui knows: `sources` are the files it's of, `sound` whether the map is too. */
interface Loaded {
  run: Run
  sources: string[]
  sound: boolean
}

type Checked = { offset: number; text: string; file: string; entry: boolean }

/** The source map of the code at `bundle`, if that's the server's at `port`. */
export function mapUrl(bundle: string, port: number): string | null {
  const parts =
    /^http:\/\/(?:127\.0\.0\.1|localhost):(\d+)(\/[\w@.%+~/-]+)\.bundle(?:\/\/&|\?)([\w@.%+~/=&,*-]*)$/.exec(
      bundle,
    )
  if (!parts || Number(parts[1]) !== port || parts[2]?.includes('..')) return null
  return `http://127.0.0.1:${port}${parts[2]}.map?${parts[3]}`
}

/** When a file was last written, moved or replaced. */
const changedAt = ({ mtimeMs, ctimeMs }: { mtimeMs: number; ctimeMs: number }) =>
  Math.max(mtimeMs, ctimeMs)

/** When the newest of `paths` was; one that's no file, or is gone, says nothing. */
async function newestOf(paths: string[]): Promise<number> {
  const CHUNK = 64
  let newest = 0
  for (let i = 0; i < paths.length; i += CHUNK) {
    const times = paths.slice(i, i + CHUNK).map(async (path) => {
      const info = await stat(path).catch(() => null)
      return info?.isFile() ? changedAt(info) : 0
    })
    newest = Math.max(newest, ...(await Promise.all(times)))
  }
  return newest
}

/** A file's text and when it changed; null when it's too large, or is no file. */
async function readSource(path: string): Promise<{ text: string; at: number } | null> {
  // A FIFO's other end may never come.
  const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > MAX_EXPO_SOURCE) return null
    const text = await file.readFile('utf8')
    // As it's written it's a file that just changed.
    return { text, at: changedAt(await file.stat()) }
  } finally {
    await file.close()
  }
}

/** `work`, or null once it has taken that long. */
async function within<T>(ms: number, work: Promise<T>): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms)
  })
  return Promise.race([work, late]).finally(() => clearTimeout(timer))
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const NEVER = new AbortController().signal

const rectOf = ([x, y, width, height]: NonNullable<Fiber['box']>): Rect => ({
  x,
  y,
  width,
  height,
})

const holds = ({ x, y, width, height }: Rect, at: ViewPoint) =>
  at.x >= x - 1 && at.y >= y - 1 && at.x <= x + width + 1 && at.y <= y + height + 1

const samePlace = (a: Rect, b: Rect) =>
  (['x', 'y', 'width', 'height'] as const).every((key) => Math.abs(a[key] - b[key]) <= SAME_PLACE)

/** A map kept by a thread of its own, for as long as it's kept. */
const mapWorker = () =>
  new BackgroundWorker<MetroMapRequest, MetroMapAnswer>(
    new URL(
      import.meta.url.endsWith('.ts') ? '../metro-map-worker.ts' : './metro-map-worker.js',
      import.meta.url,
    ),
    MAP_MS,
    32,
    MAP_HEAP_MB,
    Number.POSITIVE_INFINITY,
  )

/** What the tests do otherwise. */
interface Timing {
  tickMs: number
  settleMs: number
  reloadMs: number
  againMs: number
  lookMs: number
}

const TIMING: Timing = {
  tickMs: TICK_MS,
  settleMs: SETTLE_MS,
  reloadMs: RELOAD_MS,
  againMs: AGAIN_MS,
  lookMs: LOOK_MS,
}

export class ExpoViews {
  private app: ExpoDebugger | null = null
  private timer: NodeJS.Timeout | null = null
  private map: ReturnType<typeof mapWorker> | null = null
  private loaded: Loaded | null = null
  /** The newest file when Gui last started the app afresh to be sure */
  private reopenedFor = 0
  /** The project's folder, as Metro names it */
  private real = ''
  private loading: { id: number; done: Promise<void> } | null = null

  /**
   * `root` is the project's folder: nothing outside it is named. `reopen` starts the app afresh
   * on its phone, as Gui's Reload does. (The debugger's own reload leaves an app of SDK 55
   * blank, and Metro's reloads it on every phone.)
   */
  constructor(
    private readonly root: string,
    private readonly reopen: () => void,
    private readonly timing: Timing = TIMING,
  ) {}

  /** The app was opened on `device`, from its server at `port`: its code is what it starts with. */
  open(port: number, device: string) {
    if (this.app?.port !== port || this.app.device !== device) {
      this.close()
      this.app = new ExpoDebugger(port, device)
      this.map = mapWorker()
    }
    this.app.started()
    this.follow()
  }

  /** Lets go of the app and its server. */
  close() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.app?.close()
    this.app = null
    this.map?.close()
    this.map = null
    this.loaded = null
    this.loading = null
  }

  /**
   * What's at `at`, in points of the screen. May start the app afresh to be sure; `signal` ends
   * that, and whatever else it takes.
   */
  async viewAt(at: ViewPoint, signal: AbortSignal = NEVER): Promise<ViewAt> {
    if (signal.aborted) return { kind: 'none', taken: false }
    let stop = () => {}
    const stopped = new Promise<ViewAt>((resolve) => {
      stop = () => resolve({ kind: 'none', taken: false })
    })
    signal.addEventListener('abort', stop, { once: true })
    return Promise.race([this.find(at, signal), stopped]).finally(() =>
      signal.removeEventListener('abort', stop),
    )
  }

  private async find(at: ViewPoint, signal: AbortSignal): Promise<ViewAt> {
    let first = await this.look(at, signal)
    let newest = await this.newest(first)
    const settling = newest + this.timing.settleMs - Date.now()
    if (first.kind === 'stale' && settling > 0) {
      // What was just written may not be on the phone yet.
      await pause(Math.min(settling, this.timing.settleMs))
      first = await this.look(at, signal)
      newest = await this.newest(first)
    }
    if (first.kind === 'view') return { kind: 'view', view: first.view }
    if (first.kind !== 'stale') return first
    const area: ViewAt = { kind: 'area', box: first.box }
    // Started afresh with nothing written since, it would say the same.
    if (newest < (this.loaded?.run.started ?? 0) || newest === this.reopenedFor) return area
    this.reopenedFor = newest
    if (!(await this.reload(signal))) return { kind: 'none', taken: this.app?.taken ?? false }
    const until = Date.now() + this.timing.againMs
    let last: Look = { kind: 'none', taken: false }
    // It may take a while to be back where it was; another view there by then isn't the one.
    do {
      last = await this.look(at, signal)
      if (last.kind === 'view') {
        const { view, name } = last
        if (name === first.name && samePlace(view.box, first.box)) return { kind: 'view', view }
      }
      if (last.kind === 'none' && last.taken) return last
      await pause(this.timing.lookMs)
    } while (Date.now() < until && this.app && !signal.aborted)
    const back = last.kind !== 'none' && last.kind !== 'view' && samePlace(last.box, first.box)
    return back ? area : { kind: 'none', taken: false }
  }

  /** When the newest of the project's files was written, of those the app has and `look`'s. */
  private async newest(look: Look): Promise<number> {
    if (look.kind !== 'stale') return 0
    const paths = [...(this.loaded?.sources ?? []), look.file]
    return (await within(FILES_MS, newestOf(paths))) ?? 0
  }

  /** Keeps up with the app: connected to it, with the map of what it runs. */
  private follow() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.current()
        .catch(() => null)
        .finally(() => {
          if (this.app && !this.timer) this.follow()
        })
    }, this.timing.tickMs)
    this.timer.unref()
  }

  /** The app's run as it is now, with its map; null when there's no app to ask. */
  private async current(): Promise<Loaded | null> {
    const { app } = this
    if (!app || !(await app.connected())) return null
    const run = readRun(await app.evaluate(RUN_SCRIPT))
    if (this.app !== app) return null
    if (!run || !mapUrl(run.bundle, app.port)) {
      await app.follow()
      return null
    }
    if (this.loaded?.run.id === run.id) return this.loaded
    if (this.loading?.id !== run.id) {
      this.loading = { id: run.id, done: this.load(run) }
    }
    await this.loading.done
    return this.loaded?.run.id === run.id ? this.loaded : null
  }

  private async load(run: Run) {
    const { app, map } = this
    const url = app && mapUrl(run.bundle, app.port)
    let sources: string[] = []
    let sound = false
    if (url && map) {
      try {
        const root = await realpath(this.root)
        const answer = await map.run({ load: url })
        const all = ('sources' in answer && answer.sources) || []
        sources = all.filter((source) => normalizeFsPath(source).startsWith(root + sep))
        // The map is of what the app loaded: none of the project's code was written since.
        const newest = await within(FILES_MS, newestOf(sources))
        sound = newest !== null && newest < run.started
      } catch (error) {
        console.error('[gui] no source map of the Expo app', error)
      }
    }
    if (this.map === map && this.loading?.id === run.id) this.loaded = { run, sources, sound }
  }

  private async reload(signal: AbortSignal): Promise<boolean> {
    const { app } = this
    const before = this.loaded?.run.id
    if (!app || before === undefined || signal.aborted) return false
    this.reopen()
    const until = Date.now() + this.timing.reloadMs
    while (Date.now() < until && this.app === app && !app.taken && !signal.aborted) {
      await pause(this.timing.lookMs)
      const now = await this.current().catch(() => null)
      if (now && now.run.id !== before) return true
    }
    return false
  }

  private async look(at: ViewPoint, signal: AbortSignal): Promise<Look> {
    const none = (): Look => ({ kind: 'none', taken: this.app?.taken ?? false })
    const loaded = await this.current().catch(() => null)
    const answer = loaded && readView(await this.app?.evaluate(viewScript(at), signal))
    if (!answer || answer.run !== loaded.run.id || signal.aborted) return none()
    this.real = await realpath(this.root).catch(() => this.root)
    const sites = await this.sites(answer.found.flat(), loaded.run, signal)
    let area: Rect | null = null
    for (const fibers of answer.found) {
      for (const [i, fiber] of fibers.entries()) {
        const box = fiber.box && rectOf(fiber.box)
        if (!box || !holds(box, at)) continue
        area ??= box
        const site = this.siteOf(fiber.frames, sites)
        // Whatever is around a view with a place that can't be told isn't it.
        if (site === 'lost') return { kind: 'area', box }
        if (!site || !this.mayBeOwn(site.file)) continue
        const found = await this.confirm(fiber, site, sites, loaded)
        if (found === 'stale') return { kind: found, name: fiber.name, box, file: site.file }
        if (!found) return { kind: 'area', box }
        const components = this.components(fibers.slice(i), sites)
        const view = { ...found, components, text: fiber.text, box }
        return { kind: 'view', view, name: fiber.name }
      }
    }
    return area ? { kind: 'area', box: area } : none()
  }

  /** Where the project wrote it; null: nowhere that can be told. */
  private async confirm(
    fiber: Fiber,
    site: Site,
    sites: Map<string, Site>,
    loaded: Loaded,
  ): Promise<Pick<FoundView, 'tag' | 'source'> | 'stale' | null> {
    const at = (checked: Checked) => {
      const tag = tagAt(checked.text, checked.offset)
      const { line, column } = placeOf(checked.text, checked.offset)
      return tag ? { tag, source: { file: checked.file, line, column, approximate: false } } : null
    }
    // What a component returns, React keeps no element of: it's the tag around its child.
    const inner = !fiber.current && fiber.child ? this.siteOf(fiber.child, sites) : null
    if (inner === 'lost') return null
    if (inner && this.mayBeOwn(inner.file)) {
      const child = await this.check(inner, true, loaded)
      if (child && typeof child !== 'string' && tagAt(child.text, child.offset)) {
        const offset = enclosingTag(child.text, child.offset, fiber.name)
        if (offset >= 0) return at({ ...child, offset })
      }
    }
    const checked = await this.check(site, fiber.current, loaded)
    if (!checked || typeof checked === 'string') return checked
    const tag = tagAt(checked.text, checked.offset)
    const named = tag !== null && sameComponent(tag, fiber.name, checked.text)
    // A library's component may go by a name of its own; then the code has to be the same for sure.
    if (named || (tag && checked.entry && mayBeSame(tag, fiber.name))) return at(checked)
    return checked.entry ? null : 'stale'
  }

  /** The file there, if it's the project's and as it was when the app loaded it. */
  private async check(
    site: Site,
    current: boolean,
    { run, sound }: Loaded,
  ): Promise<Checked | 'stale' | null> {
    try {
      const places = Promise.all([realpath(this.root), realpath(site.file)])
      const [root, path] = (await within(FILES_MS, places)) ?? []
      if (!root || !path) return null
      const file = relative(root, path).split(sep).join('/')
      if (!ownPath(file) || path !== join(root, file)) return null
      const source = await within(FILES_MS, readSource(path))
      if (!source) return null
      const { text, at } = source
      const since = at >= run.started
      if (since && Date.now() - at < this.timing.settleMs) return 'stale'
      if (site.entry ? since || !sound : since && !current) return 'stale'
      const offset = offsetOf(text, site.line, site.column)
      if (offset < 0) return site.entry ? null : 'stale'
      return { offset, text, file, entry: site.entry }
    } catch {
      return null
    }
  }

  /** Whose names are the project's components: those whose own code called for the element. */
  private components(fibers: Fiber[], sites: Map<string, Site>): string[] {
    const names: string[] = []
    for (const { owner, frames } of fibers) {
      const outermost = frames.whole ? frames.at.at(-1) : undefined
      const site = outermost && sites.get(keyOf(outermost))
      if (!owner || !site || !this.mayBeOwn(site.file) || names.at(-1) === owner) continue
      names.push(owner)
      if (names.length === MAX_COMPONENTS) break
    }
    return names
  }

  /**
   * The place an element was written: the first that isn't of what makes elements. `lost`: it
   * has one, and it can't be told.
   */
  private siteOf(frames: Frames, sites: Map<string, Site>): Site | 'lost' | null {
    for (const frame of frames.at) {
      const site = sites.get(keyOf(frame))
      if (!site) return 'lost'
      if (!FACTORY.test(site.file)) return site
    }
    return null
  }

  /** By its path alone; `check` looks at the file. */
  private mayBeOwn(file: string) {
    const normalized = normalizeFsPath(file)
    return (
      normalized.startsWith(this.real + sep) &&
      ownPath(
        normalized
          .slice(this.real.length + 1)
          .split(sep)
          .join('/'),
      )
    )
  }

  /** Where in the sources each of the fibers' places is. */
  private async sites(fibers: Fiber[], run: Run, signal: AbortSignal): Promise<Map<string, Site>> {
    const frames = new Map<string, Frame>()
    for (const fiber of fibers)
      for (const frame of [...fiber.frames.at, ...(fiber.child?.at ?? [])])
        frames.set(keyOf(frame), frame)
    const all = [...frames.values()]
    const started = all.filter(({ url }) => url === run.bundle)
    const since = all.filter(({ url, line }) => url !== run.bundle && line > 0)
    const [fromMap, fromMetro] = await Promise.all([
      this.mapped(started),
      this.symbolicated(since, signal),
    ])
    const sites = new Map<string, Site>()
    for (const [places, frames, entry] of [
      [fromMap, started, true],
      [fromMetro, since, false],
    ] as const) {
      frames.forEach((frame, i) => {
        const place = places[i]
        if (place) sites.set(keyOf(frame), { ...place, entry })
      })
    }
    return sites
  }

  private async mapped(frames: Frame[]): Promise<(Omit<Site, 'entry'> | null)[]> {
    if (!frames.length) return []
    const find = frames.map(({ line, column }) => ({ line, column }))
    const answer = await this.map?.run({ find }).catch(() => null)
    if (!answer || !('found' in answer)) return []
    return answer.found.map((each) => each && { file: each.source, ...each })
  }

  private async symbolicated(
    frames: Frame[],
    signal: AbortSignal,
  ): Promise<(Omit<Site, 'entry'> | null)[]> {
    const port = this.app?.port
    if (!frames.length || !port) return []
    try {
      const ours = new RegExp(`^http://(?:127\\.0\\.0\\.1|localhost):${port}/`)
      const stack = frames.map(({ url, line, column }) => ({
        file: ours.test(url) ? url : '',
        lineNumber: line,
        column: column - 1,
        methodName: '',
      }))
      const response = await fetch(`http://127.0.0.1:${port}/symbolicate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ stack }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(SYMBOLICATE_MS)]),
        redirect: 'error',
      })
      const body = response.ok && response.body
      const text = body ? await readCapped(body, MAX_EXPO_ANSWER) : null
      const answer = JSON.parse(text ?? '{}') as { stack?: unknown }
      if (!Array.isArray(answer.stack) || answer.stack.length !== frames.length) return []
      return answer.stack.map((each) => {
        const { file, lineNumber, column } = each ?? {}
        // What Metro can't place it gives back as it was.
        if (
          typeof file !== 'string' ||
          !isAbsoluteSourcePath(file) ||
          !Number.isInteger(lineNumber) ||
          !Number.isInteger(column)
        )
          return null
        return { file, line: lineNumber, column: column + 1 }
      })
    } catch {
      return []
    }
  }
}

const keyOf = ({ url, line, column }: Frame) => `${line}:${column}:${url}`

const normalizeFsPath = (path: string) => (sep === '\\' ? path.replaceAll('/', '\\') : path)

const isAbsoluteSourcePath = (path: string) => path.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(path)

/** A path from the project's folder to a file in it. */
export const ownPath = (path: string) =>
  path !== '' &&
  !path.startsWith('/') &&
  !path.startsWith('\\') &&
  !/^[a-zA-Z]:/.test(path) &&
  !path.split(/[/\\]/).some((part) => part === '..' || part === 'node_modules')
