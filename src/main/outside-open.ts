import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { FeedbackCallback } from './outside-feedback'
import type { OutsideTarget } from './outside-mcp'
import { parseRemotePreviewUrl } from './remote-url'

// gui_open / gui_open_url: an agent outside Gui opens a project, canvas, or remote preview URL
// itself, without a chat (no agent of Gui's starts for it until the user shows the chat). It goes
// where the user would put it, in the front window, which shows without taking the keyboard from
// the app they're typing in. A folder or remote origin Gui has never opened asks the user first,
// on that tab's start screen. The Electron side is index.ts's.

/** How long the start screen waits for the user to answer before it counts as no. */
export const OPEN_ASK_MS = 120_000

/** What gui_open / gui_open_url is asked to open: a canvas by id, a folder, or a remote URL. */
export type OpenRequest = (
  | { canvas: string }
  | { folder: string }
  | { url: string; title?: string; root?: string; remoteRequest?: boolean }
) & { signal?: AbortSignal; feedbackCallback?: FeedbackCallback }

export interface RemoteOpenSpec {
  url: string
  origin: string
  host: string
  title?: string
  root?: string
}

export interface OpenableTab {
  readonly hasProject: boolean
  readonly projectRoot: string | null
  readonly remoteOrigin?: string | null
  readonly previewUrl?: string | null
  outsideTarget(): OutsideTarget | null
  getState(): { openRequest: { id: string } | null }
  answerOpenRequest(id: string, yes: boolean): void
  askToOpenFolder(folder: string, timeoutMs: number): Promise<boolean>
  askToOpenUrl?(
    origin: string,
    url: string,
    title: string | undefined,
    timeoutMs: number,
  ): Promise<boolean>
  navigateRemote?(url: string, title?: string, root?: string): Promise<void>
  markOpenedByOutsideAgent?(): void
  setFeedbackCallback?(callback: FeedbackCallback | null): void
}

export interface OpenableWindow<T extends OpenableTab> {
  readonly tabs: readonly T[]
  readonly activeTab: T
  /** A start-screen tab at the end of the strip, shown */
  newTab(): T
  showTab(tab: T): void
}

export interface OpenDeps<T extends OpenableTab, W extends OpenableWindow<T>> {
  windows(): readonly W[]
  /** The focused window, or the one focused last */
  front(): W | undefined
  /** A new window, shown without taking the keyboard */
  newWindow(): W
  /** Shows the window, without taking the keyboard or bringing Gui to the front */
  reveal(win: W): void
  closeTab(win: W, tab: T): void
  isDirectory(path: string): Promise<boolean>
  /** A canvas's folder by its id; null for an id that isn't one */
  canvasRoot(id: string): Promise<string | null>
  /** The folder a canvas opens at, when `path` is one (it holds a canvas.json); null otherwise */
  canvasAt(path: string): Promise<string | null>
  /** The folder a project opens at: its real path, or its monorepo's root */
  projectRoot(folder: string): Promise<string>
  /** Gui has opened this project before (it's recent, or trusted) */
  known(root: string): Promise<boolean>
  /** It's on its way into a tab already */
  opening(root: string): boolean
  /** Opens it in `tab` without a chat; `path` is the folder asked for (a monorepo's app) */
  open(tab: T, kind: 'canvas' | 'project', path: string): Promise<void>
  /** Remote origin already approved by the user (`prefs.trustedRemoteOrigins`) */
  knownRemoteOrigin?(origin: string): boolean | Promise<boolean>
  /** Remembers an approved remote origin (`prefs.trustedRemoteOrigins`) */
  trustRemoteOrigin?(origin: string): void | Promise<void>
  /** Opens a validated remote dev server URL in `tab` without a chat */
  openRemote?(tab: T, remote: RemoteOpenSpec): Promise<void>
}

export const declined = (what: string) =>
  `The user declined to open ${what} in Gui. Don't open it another way; ask them about it.`

/** The tab it goes in: the front window's start screen, or a new tab there, or a new window. */
export function tabForOpening<T extends OpenableTab, W extends OpenableWindow<T>>(
  deps: Pick<OpenDeps<T, W>, 'front' | 'newWindow'>,
): { win: W; tab: T; fresh: boolean } {
  const front = deps.front()
  if (!front) {
    const win = deps.newWindow()
    return { win, tab: win.activeTab, fresh: false }
  }
  if (!front.activeTab.hasProject) return { win: front, tab: front.activeTab, fresh: false }
  return { win: front, tab: front.newTab(), fresh: true }
}

/** A folder the agent named: absolute, or under ~/. */
function folderPath(folder: string) {
  const path = folder === '~' || folder.startsWith('~/') ? join(homedir(), folder.slice(1)) : folder
  if (!isAbsolute(path)) throw new Error(`Give the folder's full path, not ${folder}.`)
  return resolve(path)
}

async function waitForOpenConsent(
  tab: OpenableTab,
  signal: AbortSignal | undefined,
  ask: () => Promise<boolean>,
) {
  signal?.throwIfAborted()
  const answer = ask()
  const id = tab.getState().openRequest?.id
  if (!id || !signal) return answer
  // Pass the prompt ID so an old caller's disconnect cannot dismiss a replacement prompt.
  const cancel = () => tab.answerOpenRequest(id, false)
  signal.addEventListener('abort', cancel, { once: true })
  try {
    if (signal.aborted) cancel()
    return await answer
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

/** Opens a validated remote preview URL for an outside agent. */
async function openRemoteForOutside<T extends OpenableTab, W extends OpenableWindow<T>>(
  request: Extract<OpenRequest, { url: string }>,
  deps: OpenDeps<T, W>,
): Promise<OutsideTarget> {
  const parsed = parseRemotePreviewUrl(request.url)
  if (request.remoteRequest && !parsed.isTailscale) {
    throw new Error(
      'Remote Tailscale callers cannot open loopback URLs on Gui’s machine. Pass your machine’s Tailscale URL instead.',
    )
  }
  const title = request.title?.trim() || undefined
  const root = request.root?.trim() || undefined
  const trusted = (await deps.knownRemoteOrigin?.(parsed.origin)) ?? false
  const { signal } = request
  signal?.throwIfAborted()

  // Deduplicate by exact origin only while the origin is still trusted (so revoking trust
  // requires re-approval rather than silently reusing an existing tab).
  if (trusted) {
    for (const win of deps.windows()) {
      const tab = win.tabs.find((each) => each.remoteOrigin === parsed.origin)
      if (!tab) continue
      win.showTab(tab)
      deps.reveal(win)
      if (tab.navigateRemote && (tab.previewUrl !== parsed.url || title || root)) {
        await tab.navigateRemote(parsed.url, title, root)
      }
      if (request.feedbackCallback) tab.setFeedbackCallback?.(request.feedbackCallback)
      const target = tab.outsideTarget()
      if (target) return target
      throw new Error(`Gui is still opening ${parsed.origin}. Call gui_status in a moment.`)
    }
  }
  if (deps.opening(parsed.origin)) {
    throw new Error(`Gui is opening ${parsed.origin}. Call gui_status in a moment.`)
  }

  let { win, tab, fresh } = tabForOpening<T, W>(deps)
  deps.reveal(win)
  if (!trusted) {
    const ask = tab.askToOpenUrl?.bind(tab)
    if (!ask) throw new Error(`Gui couldn't ask to open ${parsed.origin}.`)
    const yes = await waitForOpenConsent(tab, signal, () =>
      ask(parsed.origin, parsed.url, title, OPEN_ASK_MS),
    )
    if (!yes) {
      if (fresh && !tab.hasProject && !tab.getState().openRequest && win.tabs.includes(tab)) {
        deps.closeTab(win, tab)
      }
      signal?.throwIfAborted()
      throw new Error(declined(parsed.origin))
    }
    signal?.throwIfAborted()
    await deps.trustRemoteOrigin?.(parsed.origin)
    signal?.throwIfAborted()
    // The user opened something else there meanwhile, or closed it: it goes where it would now.
    if (tab.hasProject || !win.tabs.includes(tab)) ({ win, tab } = tabForOpening<T, W>(deps))
    win.showTab(tab)
    deps.reveal(win)
  }

  if (!deps.openRemote) throw new Error(`Gui couldn't open ${parsed.url}.`)
  await deps.openRemote(tab, {
    url: parsed.url,
    origin: parsed.origin,
    host: parsed.host,
    title,
    root,
  })
  tab.markOpenedByOutsideAgent?.()
  if (request.feedbackCallback) tab.setFeedbackCallback?.(request.feedbackCallback)
  const target = tab.outsideTarget()
  if (target?.kind !== 'remote') throw new Error(`Gui couldn't open ${parsed.url}.`)
  return target
}

/** Opens `request` for an agent outside Gui and says what the calls now act on. */
export async function openForOutside<T extends OpenableTab, W extends OpenableWindow<T>>(
  request: OpenRequest,
  deps: OpenDeps<T, W>,
): Promise<OutsideTarget> {
  const { signal } = request
  signal?.throwIfAborted()
  if ('url' in request) return openRemoteForOutside(request, deps)

  let kind: 'canvas' | 'project'
  let root: string
  let path: string
  if ('canvas' in request) {
    const board = await deps.canvasRoot(request.canvas)
    if (!board || !(await deps.isDirectory(board)))
      throw new Error(`Gui has no canvas ${request.canvas}. gui_list lists them.`)
    kind = 'canvas'
    root = path = board
  } else {
    path = folderPath(request.folder)
    if (!(await deps.isDirectory(path))) throw new Error(`${path} is not a folder.`)
    const board = await deps.canvasAt(path)
    kind = board ? 'canvas' : 'project'
    root = board || (await deps.projectRoot(path))
  }

  signal?.throwIfAborted()
  // Open in a tab already: that tab shows, as it is.
  for (const win of deps.windows()) {
    const tab = win.tabs.find((each) => each.projectRoot === root)
    if (!tab) continue
    win.showTab(tab)
    deps.reveal(win)
    if (request.feedbackCallback) tab.setFeedbackCallback?.(request.feedbackCallback)
    const target = tab.outsideTarget()
    if (target) return target
    throw new Error(`Gui is still opening ${root}. Call gui_status in a moment.`)
  }
  if (deps.opening(root)) throw new Error(`Gui is opening ${root}. Call gui_status in a moment.`)

  const needsConsent = kind === 'project' && !(await deps.known(root))
  signal?.throwIfAborted()
  let { win, tab, fresh } = tabForOpening<T, W>(deps)
  deps.reveal(win)
  if (needsConsent) {
    const yes = await waitForOpenConsent(tab, signal, () => tab.askToOpenFolder(root, OPEN_ASK_MS))
    if (!yes) {
      if (fresh && !tab.hasProject && !tab.getState().openRequest && win.tabs.includes(tab)) {
        deps.closeTab(win, tab)
      }
      signal?.throwIfAborted()
      throw new Error(declined(root))
    }
    signal?.throwIfAborted()
    // The user opened something else there meanwhile, or closed it: it goes where it would now.
    if (tab.hasProject || !win.tabs.includes(tab)) ({ win, tab } = tabForOpening<T, W>(deps))
    win.showTab(tab)
    deps.reveal(win)
  }
  await deps.open(tab, kind, path)
  tab.markOpenedByOutsideAgent?.()
  if (request.feedbackCallback) tab.setFeedbackCallback?.(request.feedbackCallback)
  const target = tab.outsideTarget()
  if (!target || target.root !== root) throw new Error(`Gui couldn't open ${root}.`)
  return target
}
